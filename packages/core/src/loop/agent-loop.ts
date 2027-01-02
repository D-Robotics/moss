import type { EventStream } from '@rdk-moss/ai/provider/pi-ai-types.js';
import { getRootLogger } from '@rdk-moss/foundation/logger.js';
import { shortHash } from '@rdk-moss/foundation/utils/short-hash.js';
import { errorMessage, ErrorCode, MossError } from '@rdk-moss/foundation/errors.js';
import { toMossErrorOutcome } from './agent-error-outcome.js';

const log = getRootLogger().child('agent:loop');
import type { Message } from '@rdk-moss/contracts/messages.js';
import type { ProviderErrorSurface } from '@rdk-moss/ai/provider/error-classify.js';
import { describeError, isContextOverflowError } from '@rdk-moss/ai/provider/errors.js';
import { classifyLlmError } from '@rdk-moss/ai/provider/llm-error-classifier.js';
import {
  ensureKeepAliveDispatcherInstalled,
  hasProxyConfigured,
  wasConnectionReused,
} from '@rdk-moss/ai/provider/keep-alive-dispatcher.js';
import { resolveToolFollowupBypassCap } from '@rdk-moss/foundation/utils/max-agent-turns.js';
import { uiText } from '@rdk-moss/foundation/utils/ui-language.js';
import { checkRunBudgetBreach } from './agent-loop-types.js';
import { resolveContextCharsPerTokenUnit } from '@rdk-moss/context/tokens.js';
import {
  createMiniAgentStream,
  type MiniAgentEvent,
  type MiniAgentResult,
} from './agent-events.js';
import { bumpAgentLoopRunEpoch, guardMiniAgentStreamPush } from './agent-loop-push-guard.js';
import { PendingToolAbortStore } from './pending-tool-aborts.js';
import { getEffectiveContextWindowTokens } from '@rdk-moss/context/window-economics.js';
import {
  assessPromptCacheEligibility,
  isPromptPrefixDebugEnabled,
} from '@rdk-moss/ai/llm/prompt-prefix-cache.js';
import { createToolLoopGuardState } from '../tools/tool-loop-guard.js';
import type { AgentLoopHardCaps, TurnEngineParams } from './agent-loop-types.js';
import {
  createInitialLoopState,
  MAX_CLAIM_RECOVERY_TURNS,
  resetIterationState,
} from './agent-loop-state.js';
import {
  lastMessageNeedsToolFollowUpLlm,
  prepareProjectionWire,
  prepareTurnContext,
  shouldIncludeThinkingInBudget,
} from './agent-loop-context-prep.js';
import { executeLlmTurn } from './agent-loop-llm-call.js';
import { createVersionedTextDraft } from './versioned-text-draft.js';
import { processLlmResponse } from './agent-loop-response.js';
import type { TurnDisposition } from './agent-loop-response.js';
import {
  deliverBackgroundCompletions,
  hasPendingBackgroundCompletions,
  ensureBackgroundCompletionTracker,
} from './background-completion.js';
import { isNudgeDisabled } from './nudges/disable.js';
import { resolveModelOutputBudget } from './output-limit.js';
import { abortable } from '@rdk-moss/foundation/utils/abort-signals.js';

const defaults = new WeakMap<object, PendingToolAbortStore>();
export type {
  AgentLoopDeps,
  AgentLoopExtensions,
  AgentLoopHardCaps,
  AgentLoopIdentity,
  AgentLoopParams,
  AgentLoopPlatformConfig,
  AgentLoopPolicy,
  AgentLoopPromptInput,
  AgentLoopProviderInput,
  AgentLoopToolInput,
  LoopPorts,
  TurnEngineParams,
} from './agent-loop-types.js';

const DEFAULT_TOOL_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_TOOL_HEARTBEAT_INTERVAL_MS = 30_000;
export function resolveEffectiveCaps(hardCaps?: AgentLoopHardCaps) {
  const positive = (value: number | undefined, fallback: number) =>
    value !== undefined && value > 0 ? value : fallback;
  return {
    maxMessageCount: positive(hardCaps?.maxMessageCount, 200),
    maxTotalTokens: positive(hardCaps?.maxTotalTokens, 0),
    maxConsecutiveTurnErrors: positive(hardCaps?.maxConsecutiveTurnErrors, 2),
    maxOutputContinuations: positive(hardCaps?.maxOutputContinuations, 3),
  };
}

export { lastMessageNeedsToolFollowUpLlm };

/**
 * B240: every harness correction buys another model turn. Without a rule, that
 * turn re-summarizes the whole task in a second answer block (a real run printed
 * three near-identical summaries for one edit) and inline scrollback cannot
 * retract the earlier ones. One short rule, applied centrally, keeps the retried
 * answer to the delta — gate corrections (B238) carried their own copy already.
 */
export const CORRECTION_ANSWER_RULE =
  'Add only what is new in your next message — do not restate or re-print your earlier answer.';

export function buildCorrectionMessage(systemText: string, unpublished = false): Message {
  // B203: every harness correction is marked `[System]` so transcript replay and
  // the internal-text filter can tell it apart from something the user typed.
  // Some gates (e.g. verification) shipped bare text, which resurfaced as a
  // fake user turn after `--continue`.
  const prefixed = /^\s*\[System\]/.test(systemText) ? systemText : `[System] ${systemText}`;
  const text = unpublished
    ? `${prefixed} The draft was withheld. Give a complete answer to the original request using the latest evidence, including the requested results.`
    : /do not restate|不要重述/i.test(prefixed)
      ? prefixed
      : `${prefixed} ${CORRECTION_ANSWER_RULE}`;
  return {
    role: 'user',
    content: [{ type: 'text', text }],
    timestamp: Date.now(),
  };
}

class InboxError extends MossError {
  constructor(message: string, cause: unknown) {
    super({ code: ErrorCode.EXECUTION_STATE_INVALID, message, cause });
  }
}

class InvalidToolArguments extends MossError {
  constructor() {
    super({
      code: ErrorCode.PROVIDER_UPSTREAM_ERROR,
      message: 'Invalid tool arguments. The batch was not executed.',
    });
  }
}

export function correctionTextForTurnError(err: unknown): string {
  if (err instanceof InvalidToolArguments && !isNudgeDisabled('truncated-tool-json')) {
    return '[System] Tool arguments were not a complete JSON object. No calls in the batch were executed.';
  }
  return '[System] An internal error occurred processing the last response. Please re-state your last action concisely.';
}

export function runTurnEngine(
  params: TurnEngineParams
): EventStream<MiniAgentEvent, MiniAgentResult> {
  const stream = createMiniAgentStream();
  const { backgroundJobs } = params.ports;
  const pendingToolAborts =
    params.pendingToolAborts ?? defaults.get(backgroundJobs) ?? new PendingToolAbortStore(true);
  if (!params.pendingToolAborts) defaults.set(backgroundJobs, pendingToolAborts);

  (async () => {
    // A custom SDK stream can issue its own first request, so keep the proxy
    // barrier here. Otherwise fetchWithConnectionContext schedules keep-alive
    // on actual HTTP use, leaving the host dispatcher alone for local turns.
    if (hasProxyConfigured()) await ensureKeepAliveDispatcherInstalled();
    const {
      runId,
      sessionKey,
      currentMessages,
      systemPrompt,
      systemPromptParts,
      getToolsForRun,
      toolCtx,
      modelDef,
      streamFn,
      apiKey,
      temperature,
      topP,
      reasoning,
      maxLLMRetries,
      maxTurns,
      maxToolCalls,
      contextTokens,
      getSteeringMessages,
      getFollowUpMessages,
      appendMessage,
      prepareCompaction,
      abortSignal,
      maxOutputTokens: maxOutputTokensParam,
      pruningSettings,
      compactHooks,
      systemPromptMeta,
      platform,
      hardCaps,
    } = params;

    let projectionOverflowRetries = 0;
    const persistCurrentMessages = async (messages?: Message[]): Promise<void> => {
      if (params.replaceMessages) {
        await params.replaceMessages(sessionKey, messages ?? currentMessages);
      }
    };

    const runEpoch = bumpAgentLoopRunEpoch(sessionKey, params.runEpochStore);
    guardMiniAgentStreamPush(stream, sessionKey, runEpoch, params.runEpochStore, (event) => {
      params.onAgentLoopEvent?.(event, { runId, sessionKey, agentId: params.agentId });
    });

    const parallelSafeTools = platform?.parallelSafeTools ?? new Set<string>();
    const toolTimeoutMs = platform?.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
    const toolHeartbeatIntervalMs =
      platform?.toolHeartbeatIntervalMs ?? DEFAULT_TOOL_HEARTBEAT_INTERVAL_MS;
    const skipHeartbeatToolNames = platform?.skipHeartbeatToolNames ?? new Set<string>();
    const loadToolsMetaName = platform?.loadToolsMetaName;

    const effectiveCaps = resolveEffectiveCaps(hardCaps);

    const state = createInitialLoopState(params.ports);
    state.compactionSummary = params.compactionSummary;
    const outputBudget = resolveModelOutputBudget({
      modelId: modelDef.id,
      contextTokens,
      configured: maxOutputTokensParam ?? modelDef.maxTokens,
      pinned: params.outputTokensPinned === true,
      providerLimit: params.maxOutputTokensCeiling,
      overrides: params.modelMaxOutputTokens,
    });
    state.outputTokenBudget = outputBudget.initial;
    state.outputTokenCeiling = outputBudget.ceiling;
    const toolFollowupBypassCap = resolveToolFollowupBypassCap(maxTurns);
    const budget = params.budget;
    const prefixDebugEnabled = platform?.promptPrefixDebug ?? isPromptPrefixDebugEnabled();

    let previousPrefixSnapshot: Message[] | null = null;
    let previousToolNames: string[] | null = null;
    const promptCacheTelemetry = {
      prefixChecks: 0,
      prefixChanges: 0,
      toolOrderChecks: 0,
      toolOrderChanges: 0,
    };

    const runStartMs = Date.now();
    const INTER_TURN_SILENCE_WINDOW = 50;
    const toolLoopGuard = createToolLoopGuardState({ workspaceDir: toolCtx.workspaceDir });

    const flushAssistantBuffer = async (buffer: Message[]): Promise<void> => {
      while (buffer.length > 0) {
        const msg = buffer.shift()!;
        try {
          await appendMessage(sessionKey, msg);
          currentMessages.push(msg);
        } catch (err) {
          // A failed append must not discard later messages in this turn.
          log.error('flush_assistant_message_failed', {
            error: describeError(err),
            remainingBuffer: buffer.length,
            sessionKey,
            messageRole: msg.role,
          });
        }
      }
    };

    let activeSystemPrompt = systemPrompt;
    let activeSystemPromptParts = systemPromptParts;
    const refreshActiveSystemPrompt = (tools: typeof params.toolsForRun): void => {
      if (params.getSystemPromptParts) {
        const parts = params.getSystemPromptParts(tools);
        const dynamic =
          parts.dynamic && parts.dynamic.trim().length > 0 ? parts.dynamic : undefined;
        activeSystemPrompt = dynamic ? `${parts.stable}\n\n${dynamic}` : parts.stable;
        activeSystemPromptParts = dynamic
          ? { stable: parts.stable, dynamic }
          : { stable: parts.stable };
        return;
      }
      if (!params.getSystemPrompt) return;
      const next = params.getSystemPrompt(tools);
      const mirrored =
        activeSystemPromptParts !== undefined &&
        activeSystemPromptParts.dynamic === undefined &&
        activeSystemPromptParts.stable === activeSystemPrompt;
      activeSystemPrompt = next;
      if (mirrored) activeSystemPromptParts = { stable: next };
    };

    const resolveToolsForRun = () => (getToolsForRun ? getToolsForRun() : params.toolsForRun);

    const activeOutputTokens = (): number =>
      state.outputTokenBudget > 0
        ? state.outputTokenBudget
        : (maxOutputTokensParam ?? modelDef.maxTokens ?? 8192);

    const publishTurnStop = (reason: string) => {
      if (state.claimRecovery && reason !== 'aborted_by_user') {
        state.finalText = uiText(
          'I could not verify the evidence needed to finish.',
          '没能确认完成任务所需的依据。'
        );
      }
      const decisionRepair =
        reason === 'task_intent_unresolved'
          ? params.taskIntentTurn?.repair?.timeoutEvidence
          : undefined;
      stream.push({
        type: 'turn_transition',
        turn: state.turns,
        reason,
        ...(decisionRepair && { decisionRepair }),
      });
    };

    try {
      const owner = { sessionKey, workspaceDir: toolCtx.workspaceDir };
      ensureBackgroundCompletionTracker(backgroundJobs);

      const key = pendingToolAborts.key(sessionKey, toolCtx.workspaceDir);
      for (const syn of pendingToolAborts.consumeSyntheticMessages(key)) {
        try {
          await appendMessage(sessionKey, syn);
        } catch (error) {
          if (Array.isArray(syn.content)) {
            const calls = syn.content.flatMap((r) =>
              r.type === 'tool_result' && r.tool_use_id
                ? [{ id: r.tool_use_id, name: r.name ?? '' }]
                : []
            );
            pendingToolAborts.note(key, calls, syn.content);
          }
          throw error;
        }
        currentMessages.push(syn);
      }

      const charsPerUnit = resolveContextCharsPerTokenUnit();
      // A host dequeue transfers ownership even if the turn budget expires.
      // Keep these messages independent of synthetic retry and tool guidance.
      const inbox: Message[] = [];
      const persistInput = async () => {
        for (const msg of inbox) {
          try {
            await appendMessage(sessionKey, msg);
          } catch (cause) {
            throw new InboxError('Input delivery could not be confirmed.', cause);
          }
          currentMessages.push(msg);
        }
        inbox.length = 0;
      };
      const collectSteering = async () => {
        if (!getSteeringMessages || params.taskIntentTurn?.repair || abortSignal.aborted)
          return false;
        let updates: Message[];
        try {
          updates = await getSteeringMessages();
        } catch (cause) {
          throw new InboxError('Cannot read steering messages.', cause);
        }
        if (!updates.length) return false;
        state.claimRecovery = undefined;
        inbox.push(...updates);
        return true;
      };
      const step = async (preparingAgain: boolean): Promise<TurnDisposition | 'reproject'> => {
        const turnAssistantBuffer: Message[] = [];
        // Escalate repeated failures of the same verification command once per run.
        if (
          params.bestOfNFix &&
          !params.taskIntentTurn?.repair &&
          (params.toolStartGuard?.allowsPriorRecovery() ?? true) &&
          !state.bestOfNEscalated &&
          state.failingVerifyStreak &&
          state.failingVerifyStreak.count >= 2 &&
          !abortSignal.aborted
        ) {
          state.bestOfNEscalated = true;
          const streak = state.failingVerifyStreak;
          log.warn('best-of-n fix escalation', {
            command: streak.command,
            consecutiveFailures: streak.count,
          });
          try {
            const outcome = await params.bestOfNFix({
              command: streak.command,
              outputTail: streak.outputTail,
            });
            state.failingVerifyStreak = undefined;
            state.pendingMessages.push(buildCorrectionMessage(outcome.message));
          } catch (err) {
            state.pendingMessages.push(
              buildCorrectionMessage(
                `[System] best-of-n fix engine crashed: ${
                  err instanceof Error ? err.message : String(err)
                }. Continue fixing directly; do not claim success without a green verification.`
              )
            );
          }
        }

        const repair = params.taskIntentTurn?.beginRepairTurn(runId, abortSignal);
        const repairSignal = repair && AbortSignal.any([abortSignal, repair.signal]);
        const roundsBeforeTurn = repair?.roundCount;
        const turnsBeforeThis = state.turns;
        let turnToolCalls: { id: string; name: string; input: Record<string, unknown> }[] = [];
        let textDraft: ReturnType<typeof createVersionedTextDraft> | undefined;
        try {
          if (abortSignal.aborted) {
            repair?.finishFailedTurn(runId, abortSignal);
            publishTurnStop('aborted_by_user');
            return 'stop';
          }
          if (maxTurns !== null && state.turns >= maxTurns) {
            const needsToolFollow =
              !repair && !state.claimRecovery && lastMessageNeedsToolFollowUpLlm(currentMessages);
            if (!needsToolFollow || state.turns >= toolFollowupBypassCap) {
              publishTurnStop(needsToolFollow ? 'tool_followup_cap_reached' : 'max_turns_reached');
              return 'stop';
            }
          }
          const usage = {
            tokensUsed: state.budgetTokensUsed,
            toolCalls: state.toolExecutionMetrics.totalToolCalls,
            turns: state.turns,
          };
          const budgetBreach = checkRunBudgetBreach({ budget, ...usage, runStartMs });
          if (budgetBreach) {
            log.warn('run budget exceeded, stopping gracefully', {
              reason: budgetBreach,
              ...usage,
            });
            publishTurnStop(budgetBreach);
            return 'stop';
          }
          if (state.claimRecovery && state.claimRecoveryTurns >= MAX_CLAIM_RECOVERY_TURNS) {
            publishTurnStop('budget_context_claim_recovery_reached');
            return 'stop';
          }

          // After steering, bind tools and the prompt to the same snapshot.
          if (!preparingAgain && getSteeringMessages && !repair) await collectSteering();
          repair?.assertCurrent();
          await abortable(params.taskIntentTurn?.prepare() ?? Promise.resolve(), repairSignal);
          repair?.assertCurrent();
          const toolsForTurn = [...resolveToolsForRun()];

          state.turns++;

          if (!preparingAgain && state.lastTurnEndMs !== null) {
            const silence = Date.now() - state.lastTurnEndMs;
            state.interTurnSilenceMs.push(silence);
            if (state.interTurnSilenceMs.length > INTER_TURN_SILENCE_WINDOW) {
              state.interTurnSilenceMs.shift();
            }
          }
          if (!preparingAgain)
            stream.push({
              type: 'turn_start',
              turn: state.turns,
              ...(params.harnessAdapterReceipt
                ? { harnessAdapter: params.harnessAdapterReceipt }
                : {}),
            });

          if (hasPendingBackgroundCompletions(backgroundJobs, owner)) {
            await deliverBackgroundCompletions(backgroundJobs, owner, async (text) => {
              if (!text) return;
              const msg = buildCorrectionMessage(text);
              await appendMessage(sessionKey, msg);
              currentMessages.push(msg);
            });
          }
          if (state.pendingMessages.length > 0) {
            for (const msg of state.pendingMessages) {
              await abortable(appendMessage(sessionKey, msg), repairSignal);
              currentMessages.push(msg);
            }
            state.pendingMessages = [];
          }
          if (inbox.length) await persistInput();

          const maxOut = activeOutputTokens();
          const effectiveContextTokens = getEffectiveContextWindowTokens(contextTokens, maxOut);

          repair?.assertCurrent();
          refreshActiveSystemPrompt(toolsForTurn);
          const wire = params.prepareContextProjection
            ? prepareProjectionWire({
                systemPrompt: activeSystemPrompt,
                systemPromptParts: activeSystemPromptParts,
                modelDef,
                tools: toolsForTurn,
                effectiveContextTokens,
              })
            : undefined;
          const projection =
            wire && params.prepareContextProjection
              ? await abortable(
                  params.prepareContextProjection({
                    window: Math.floor(contextTokens * Math.pow(0.85, projectionOverflowRetries)),
                    output: maxOut,
                    force: projectionOverflowRetries > 0,
                    repairSignal,
                    ephemeral: state.claimRecovery,
                    measure: (messages) =>
                      state.measurePrompt({
                        messages,
                        systemPrompt: activeSystemPrompt,
                        charsPerTokenUnit: charsPerUnit,
                        effectiveContextWindowTokens: effectiveContextTokens,
                        includeThinking: shouldIncludeThinkingInBudget(messages, modelDef),
                        toolsChars: wire.toolsChars,
                      }).units,
                  }),
                  repairSignal
                )
              : undefined;
          repair?.assertCurrent();
          const projectionRevision = projection?.revision;
          const ctxResult: Awaited<ReturnType<typeof prepareTurnContext>> | undefined =
            projection && wire
              ? undefined
              : await abortable(
                  prepareTurnContext({
                    state,
                    currentMessages,
                    systemPrompt: activeSystemPrompt,
                    systemPromptParts: activeSystemPromptParts,
                    effectiveContextTokens,
                    charsPerUnit,
                    modelDef,
                    getToolsForRun: () => toolsForTurn,
                    sessionKey,
                    runId,
                    prepareCompaction: repair
                      ? (input) => prepareCompaction({ ...input, skipLlmCompaction: true })
                      : prepareCompaction,
                    compactHooks,
                    persistCurrentMessages,
                    push: (e) => stream.push(e),
                    abortSignal: repairSignal ?? abortSignal,
                    pruningSettings,
                    hardCapMessageCount: effectiveCaps.maxMessageCount,
                    hardCapTotalTokens: effectiveCaps.maxTotalTokens,
                    previousPrefixSnapshot,
                    previousToolNames,
                    prefixDebugEnabled,
                    maxTurns: maxTurns ?? undefined,
                  }),
                  repairSignal
                );
          repair?.assertCurrent();

          if (ctxResult) {
            previousPrefixSnapshot = ctxResult.updatedSnapshots.previousPrefixSnapshot;
            previousToolNames = ctxResult.updatedSnapshots.previousToolNames;
            promptCacheTelemetry.prefixChecks += ctxResult.promptCacheTelemetry.prefixChecks;
            promptCacheTelemetry.prefixChanges += ctxResult.promptCacheTelemetry.prefixChanges;
            promptCacheTelemetry.toolOrderChecks += ctxResult.promptCacheTelemetry.toolOrderChecks;
            promptCacheTelemetry.toolOrderChanges +=
              ctxResult.promptCacheTelemetry.toolOrderChanges;

            if (ctxResult.control === 'break') return 'stop';
            if (ctxResult.control === 'retry') {
              state.compactionRetries++;
              state.turns--;
              return 'request';
            }
          }
          // A correction during projection invalidates both the prompt and its tool offer.
          // Reprepare the same logical turn before publishing any provider request.
          const changed =
            !abortSignal.aborted && !repair && getSteeringMessages && (await collectSteering());
          if (
            abortSignal.aborted ||
            (budget?.maxWallMs !== undefined && Date.now() - runStartMs >= budget.maxWallMs)
          ) {
            publishTurnStop(abortSignal.aborted ? 'aborted_by_user' : 'budget_wall_ms_reached');
            return 'stop';
          }
          if (changed) {
            state.turns--;
            return 'reproject';
          }
          if (projectionRevision !== undefined) params.assertContextRevision?.(projectionRevision);
          const projectedContext = projection && wire ? wire.build(projection.messages) : undefined;
          const bufferOutput = Boolean(
            params.guardAssistantOutput || params.shouldBufferAssistantOutput?.()
          );
          const intent = params.taskIntentTurn;
          const delayedVisibleDeltas = projection !== undefined || bufferOutput || Boolean(intent);
          if (
            params.streamVersionedDrafts &&
            projectionRevision !== undefined &&
            params.assertContextRevision &&
            !bufferOutput &&
            !repair &&
            !state.claimRecovery &&
            !state.carriedAssistantText
          ) {
            const assertIntent = intent?.draftGuard();
            textDraft = createVersionedTextDraft(
              (event) => stream.push(event),
              () => {
                params.assertContextRevision!(projectionRevision);
                assertIntent?.();
              },
              abortSignal,
              Boolean(intent?.needsDecision)
            );
          }
          if (state.claimRecovery) state.claimRecoveryTurns++;
          const llmResult = await executeLlmTurn({
            reasoningBudget: params.reasoningBudget,
            modelTiers: params.modelTiers,
            state,
            modelDef,
            piContext: projectedContext ?? ctxResult!.piContext,
            streamFn,
            apiKey,
            temperature,
            reasoning,
            maxLLMRetries,
            topP,
            decisionRepair: Boolean(repair),
            abortSignal: repairSignal ?? abortSignal,
            maxTokens: projection?.output ?? activeOutputTokens(),
            messagesForModel: projection?.messages ?? ctxResult!.messagesForModel,
            toolsForRun: ctxResult?.toolsForRun ?? toolsForTurn,
            ...(projection ? { preserveSourceHistory: true } : {}),
            sessionKey,
            runId,
            runStartMs,
            push: textDraft?.push ?? ((e) => stream.push(e)),
            currentMessages,
            prepareCompaction,
            replaceMessages: params.replaceMessages,
            compactHooks,
            lastMessageNeedsToolFollowUpLlm,
            // An installed completion gate alone must not suppress streaming.
            suppressVisibleDeltas: delayedVisibleDeltas && !textDraft,
          });

          if (llmResult.control === 'retry') {
            state.turns--;
            return 'request';
          }

          repair?.assertCurrent();

          // A completed generation no longer consumes the next generation’s recovery attempt.
          projectionOverflowRetries = 0;
          // Raw SDK hosts without an intent classifier cannot authorize a stale tool batch.
          // The request already happened, so keep its usage and turn in the budget.
          const rawBatch =
            llmResult.toolCalls.length &&
            getSteeringMessages &&
            !params.taskIntentTurn &&
            !params.toolStartGuard;
          if (rawBatch && (await collectSteering())) {
            stream.push({
              type: 'turn_end',
              turn: state.turns,
              totalToolCalls: state.toolExecutionMetrics.totalToolCalls,
            });
            state.lastTurnEndMs = Date.now();
            return 'request';
          }
          if (llmResult.invalidToolCall && llmResult.streamStopReason !== 'length') {
            throw new InvalidToolArguments();
          }
          turnToolCalls = llmResult.toolCalls;

          // Raw hosts can also receive a correction while an approval is open.
          // Share one destructive inbox read across concurrent tools in this batch.
          let startGuard = params.toolStartGuard;
          let poll: Promise<void> | undefined;
          if (rawBatch && !params.runtimeJudge) {
            let stale = false;
            startGuard = {
              async prepare() {
                if (!stale)
                  await (poll ??= collectSteering().then((changed) => {
                    stale = changed;
                    poll = undefined;
                  }));
              },
              denialReason: () =>
                stale ? 'New user input arrived before tool execution.' : undefined,
              superseded: () => stale,
              allowsPriorRecovery: () => !stale,
            };
          }
          const responseResult = await processLlmResponse({
            taskIntentTurn: params.taskIntentTurn,
            assertContextCurrent:
              projectionRevision === undefined
                ? undefined
                : () => params.assertContextRevision?.(projectionRevision),
            assertMutationAllowed: params.assertMutationAllowed,
            registerToolInvocation:
              projectionRevision === undefined || !params.registerToolInvocation
                ? undefined
                : (id, name, mutates, assertIntent, scope) =>
                    params.registerToolInvocation!(
                      projectionRevision,
                      id,
                      name,
                      mutates,
                      assertIntent,
                      scope
                    ),
            provider: modelDef.provider,
            modelId: modelDef.id,
            state,
            runId,
            assistantContent: llmResult.assistantContent,
            messageThinkingChunks: llmResult.messageThinkingChunks,
            toolCalls: llmResult.toolCalls,
            invalidToolCall: llmResult.invalidToolCall,
            turnTextParts: llmResult.turnTextParts,
            streamStopReason: llmResult.streamStopReason,
            ...(llmResult.responseModel ? { responseModel: llmResult.responseModel } : {}),
            maxTurns,
            maxOutputContinuations: effectiveCaps.maxOutputContinuations,
            abortSignal,
            sessionKey,
            currentMessages,
            assistantBuffer: turnAssistantBuffer,
            offeredTools: toolsForTurn,
            resolveToolsForRun,
            toolCtx: {
              ...toolCtx,
              ...(budget?.maxWallMs !== undefined
                ? { taskObservationDeadlineAt: runStartMs + budget.maxWallMs }
                : {}),
            },
            toolHooks: params.toolHooks,
            toolTimeoutMs,
            toolHeartbeatIntervalMs,
            skipHeartbeatToolNames,
            parallelSafeTools,
            loadToolsMetaName,
            toolLoopGuard,
            maxToolCalls,
            checkToolApproval: params.checkToolApproval,
            prepareToolBatch: params.prepareToolBatch,
            toolStartGuard: startGuard,
            runtimeJudge: params.runtimeJudge,
            guardAssistantOutput: params.guardAssistantOutput,
            completionGate: params.completionGate,
            delayedVisibleDeltas,
            settleTextDraft: textDraft?.settle,
            toolAbortSignalFor: params.toolAbortSignalFor,
            enrichToolContext: params.enrichToolContext,
            appendMessage,
            push: (e) => stream.push(e),
            buildCorrectionMessage,
            pendingToolAborts,
          });

          state.consecutiveTurnErrors = 0;

          // A tool may have converted an inbox failure to a receipt. Preserve
          // that receipt, then surface the host failure instead of retrying.
          if (poll) await poll;
          await flushAssistantBuffer(turnAssistantBuffer);

          if (state.taskWaitTimeout) {
            const waited = state.taskWaitTimeout;
            state.finalText = uiText(
              `Task ${waited.taskId} is still ${waited.status}. The observation window elapsed; the external task was not cancelled. Continue to check this task and resume the remaining work.`,
              `任务 ${waited.taskId} 的状态仍为 ${waited.status}。等待窗口已结束，外部任务未被取消；可继续查询此任务，并接着完成后续工作。`
            );
            stream.push({
              type: 'turn_transition',
              turn: state.turns,
              reason:
                budget?.maxWallMs !== undefined && Date.now() - runStartMs >= budget.maxWallMs
                  ? 'budget_wall_ms_reached'
                  : 'tool_wait_timeout',
            });
            return 'stop';
          }

          return responseResult;
        } catch (turnErr) {
          // Host delivery errors and final gate decisions must never retry the provider.
          if (turnErr instanceof InboxError) throw turnErr;
          if (turnErr instanceof MossError && turnErr.code === ErrorCode.EXECUTION_INCOMPLETE)
            throw turnErr;
          const activeRepair = params.taskIntentTurn?.repair;
          if (activeRepair) {
            if (repair === activeRepair && activeRepair.roundCount === roundsBeforeTurn) {
              state.turns = turnsBeforeThis;
            }
            const stop = activeRepair.finishFailedTurn(runId, abortSignal);
            if (stop === 'superseded') {
              params.taskIntentTurn?.clearRepair();

              return 'request';
            }
            if (stop) {
              publishTurnStop(stop);
              return 'stop';
            }
            throw turnErr;
          }
          if (
            params.prepareContextProjection &&
            !abortSignal.aborted &&
            (toMossErrorOutcome(turnErr).code === ErrorCode.PROVIDER_CONTEXT_OVERFLOW ||
              isContextOverflowError(describeError(turnErr))) &&
            projectionOverflowRetries < 1
          ) {
            projectionOverflowRetries++;
            state.turns--;
            return 'request';
          }
          if (abortSignal.aborted) {
            publishTurnStop('aborted_by_user');
            throw turnErr;
          }

          const classification =
            turnErr instanceof InvalidToolArguments
              ? { retryable: true, category: 'invalid_tool_arguments' }
              : classifyLlmError(turnErr);
          state.consecutiveTurnErrors++;
          if (
            !classification.retryable ||
            state.consecutiveTurnErrors > effectiveCaps.maxConsecutiveTurnErrors
          ) {
            log.debug('fatal or exhausted per-turn error, propagating', {
              error: describeError(turnErr),
              retryable: classification.retryable,
              category: classification.category,
              consecutiveTurnErrors: state.consecutiveTurnErrors,
              turn: state.turns,
              sessionKey,
            });
            throw turnErr;
          }

          log.warn('per-turn error, injecting recovery message', {
            error: describeError(turnErr),
            retryable: classification.retryable,
            category: classification.category,
            attempt: state.consecutiveTurnErrors,
            turn: state.turns,
            sessionKey,
          });
          stream.push({
            type: 'turn_end',
            turn: state.turns,
            stopReason: 'error',
            totalToolCalls: state.toolExecutionMetrics.totalToolCalls,
          });
          state.lastTurnEndMs = Date.now();

          const resolvedToolResultIds = new Set<string>();
          for (const m of currentMessages) {
            if (m.role !== 'user' || !Array.isArray(m.content)) continue;
            for (const b of m.content)
              if (b?.type === 'tool_result' && b.tool_use_id)
                resolvedToolResultIds.add(b.tool_use_id);
          }
          const pendingToolUses = turnToolCalls.filter((tc) => !resolvedToolResultIds.has(tc.id));
          const correctionMessages: Message[] = [];
          if (pendingToolUses.length > 0) {
            correctionMessages.push({
              role: 'user',
              content: pendingToolUses.map((tc) => ({
                type: 'tool_result',
                tool_use_id: tc.id,
                is_error: true,
                content: `Tool execution interrupted: ${describeError(turnErr)}`,
              })),
              timestamp: Date.now(),
            });
          }
          correctionMessages.push(buildCorrectionMessage(correctionTextForTurnError(turnErr)));
          state.pendingMessages = correctionMessages;
          return 'request';
        } finally {
          textDraft?.dispose();
          if (turnAssistantBuffer.length) await flushAssistantBuffer(turnAssistantBuffer);
        }
      };
      // Keep inbox I/O after a reply outside the provider retry boundary.
      let outcome: TurnDisposition | 'reproject' = 'request';
      while (true) {
        outcome = await step(outcome === 'reproject');
        if (outcome === 'stop' || abortSignal.aborted) break;
        if (outcome !== 'answered') continue;
        if (getSteeringMessages && (await collectSteering())) continue;
        if (hasPendingBackgroundCompletions(backgroundJobs, owner)) continue;
        if (!getFollowUpMessages || abortSignal.aborted) break;
        inbox.push(...(await getFollowUpMessages()));
        if (!inbox.length) {
          // A host may wait for queued work while steering or a job finishes.
          if (getSteeringMessages && (await collectSteering())) continue;
          if (hasPendingBackgroundCompletions(backgroundJobs, owner)) continue;
          break;
        }
        resetIterationState(state);
      }
      if (inbox.length) await persistInput();

      const maxOutMetrics = activeOutputTokens();
      const effMetrics = getEffectiveContextWindowTokens(contextTokens, maxOutMetrics);
      const promptCacheEligibility = assessPromptCacheEligibility(activeSystemPromptParts, {
        enabled: Boolean(activeSystemPromptParts?.stable),
      });
      stream.push({
        type: 'run_metrics',
        metrics: {
          runId,
          sessionKey,
          totalTurns: state.turns,
          totalToolCalls: state.toolExecutionMetrics.totalToolCalls,
          toolCallsByName: state.toolExecutionMetrics.toolCallsByName,
          toolErrors: state.toolExecutionMetrics.toolErrors,
          microcompactSavedChars: state.overflowState.microcompactTotalSavedChars,
          overflowRecoveries: state.overflowState.overflowRecoveries,
          totalDurationMs: Date.now() - runStartMs,
          firstTokenMs: state.firstTokenMs,
          promptReadyMs: state.promptReadyMs,
          firstTokenProviderMs:
            state.firstTokenMs !== null && state.promptReadyMs !== null
              ? Math.max(0, state.firstTokenMs - state.promptReadyMs)
              : null,
          contextCompactions: state.overflowState.contextCompactions,
          systemPromptChars: activeSystemPrompt.length,
          systemPromptHashShort:
            activeSystemPrompt === systemPrompt && systemPromptMeta?.hashShort
              ? systemPromptMeta.hashShort
              : shortHash(activeSystemPrompt),
          effectiveContextTokens: effMetrics,
          llmCompactionFailureStreak: state.overflowState.llmCompactionFailureStreak,
          systemPromptLayerCount: systemPromptMeta?.layerCount ?? 0,
          ...(systemPromptMeta?.layerHashes
            ? { systemPromptLayerHashes: systemPromptMeta.layerHashes }
            : {}),
          promptCacheEnabled: Boolean(activeSystemPromptParts?.stable),
          promptCacheDebug: prefixDebugEnabled,
          promptCacheStableChars: activeSystemPromptParts?.stable.length ?? 0,
          promptCacheDynamicChars: activeSystemPromptParts?.dynamic?.length ?? 0,
          promptCacheEligible: promptCacheEligibility.eligible,
          promptCacheEligibilityReason: promptCacheEligibility.reason,
          promptCacheMinStableChars: promptCacheEligibility.minStableChars,
          promptCacheMaxDynamicCharsRatio: promptCacheEligibility.maxDynamicCharsRatio,
          promptPrefixChecks: promptCacheTelemetry.prefixChecks,
          promptPrefixChanges: promptCacheTelemetry.prefixChanges,
          promptToolOrderChecks: promptCacheTelemetry.toolOrderChecks,
          promptToolOrderChanges: promptCacheTelemetry.toolOrderChanges,

          interTurnSilenceMs: state.interTurnSilenceMs,
          llmConnectionReused: wasConnectionReused(),
          prepNextTurnParallelMs: state.toolExecutionMetrics.prepNextTurnParallelMs,
        },
      });
      if (state.suspendedTool) {
        if (!params.replaceMessages)
          throw new Error('Suspension requires a durable session replacement port');
        await params.replaceMessages(sessionKey, currentMessages);
      } else if (state.overflowState.contextWritebackChars > 0 && params.replaceMessages) {
        // Every message is already durable through appendMessage; this write-back
        // only keeps the elisions. Losing it costs context, never the conversation.
        try {
          await persistCurrentMessages();
        } catch (error) {
          log.warn('deferred context write-back failed', { error: describeError(error) });
        }
      }
      stream.push({ type: 'agent_end', runId, messages: currentMessages });
      stream.end({
        finalText: state.finalText,
        ...(state.suspendedTool ? { suspendedTool: state.suspendedTool } : {}),
        ...(state.taskWaitTimeout ? { taskWaitTimeout: state.taskWaitTimeout } : {}),
        turns: state.turns,
        totalToolCalls: state.toolExecutionMetrics.totalToolCalls,
        messages: currentMessages,
      });
    } catch (err) {
      const errSurface =
        err &&
        typeof err === 'object' &&
        'surface' in err &&
        (err as { surface?: { category?: unknown } }).surface?.category
          ? (err as { surface: ProviderErrorSurface }).surface
          : undefined;
      stream.push({
        type: 'agent_error',
        runId,
        error: describeError(err),
        errorDetails: toMossErrorOutcome(err),
        ...(errSurface ? { surface: errSurface } : {}),
      });
      stream.end({
        finalText: state.finalText,
        turns: state.turns,
        totalToolCalls: state.toolExecutionMetrics.totalToolCalls,
        messages: currentMessages,
      });
    } finally {
      params.taskIntentTurn?.clearRepair();
    }
  })().catch((err) => {
    try {
      log.error(`fatal unhandled error: ${errorMessage(err)}`);
    } catch {}
    try {
      stream.push({
        type: 'agent_error',
        runId: params.runId ?? 'unknown',
        error: errorMessage(err),
        errorDetails: toMossErrorOutcome(err),
      });
      stream.end({ finalText: '', turns: 0, totalToolCalls: 0, messages: [] });
    } catch {}
  });
  return stream;
}
