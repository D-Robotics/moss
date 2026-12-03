import type {
  Context as PiContext,
  Model,
  StopReason,
  StreamFunction,
  ThinkingLevel,
} from '@rdk-moss/ai/provider/pi-ai-types.js';
import type { MiniAgentEvent } from './agent-events.js';
import type { ContentBlock, Message } from '@rdk-moss/contracts/messages.js';
import type { Tool } from '../tools/tool-types.js';
import type { AgentLoopMutableState } from './agent-loop-state.js';
import { resolveRoutedModel, type ModelTiers } from './agent-loop-types.js';
import type { SkillEffort } from '../skills/skill-run-policy.js';
import type { CompactHookRegistry } from './compact-hooks.js';
import { isContextOverflowError, describeError } from '@rdk-moss/ai/provider/errors.js';
import { totalPromptTokens } from '@rdk-moss/ai/llm/usage.js';
import { runAgentLoopLlmTurn } from './agent-loop-stream-helpers.js';
import { runOverflowRecovery } from './overflow-recovery.js';
import type { LoopControlSignal } from './agent-loop-context-prep.js';
import type { AgentLoopLlmUsage } from './agent-loop-types.js';

export interface ExecuteLlmTurnParams {
  state: AgentLoopMutableState;
  modelDef: Model<any>;
  piContext: PiContext;
  streamFn: StreamFunction;
  apiKey?: string;
  temperature?: number;
  reasoning?: ThinkingLevel;
  reasoningBudget?: 'off' | 'adaptive' | 'high' | 'max';
  modelTiers?: ModelTiers;
  maxLLMRetries?: number;
  topP?: number;
  abortSignal: AbortSignal;
  messagesForModel: Message[];
  toolsForRun: Tool[];
  sessionKey: string;
  runId: string;
  runStartMs: number;
  push: (event: MiniAgentEvent) => void;
  currentMessages: Message[];
  prepareCompaction: (params: {
    messages: Message[];
    sessionKey: string;
    runId: string;
    forceCompaction?: boolean;
    includeThinking?: boolean;
    skipLlmCompaction?: boolean;
    abortSignal?: AbortSignal;
  }) => Promise<{
    summary?: string;
    summaryMessage?: Message;
    messages?: Message[];
    droppedMessages?: number;
    checkpointOutline?: string[];
    usage?: AgentLoopLlmUsage[];
  }>;
  replaceMessages?: (sessionKey: string, messages: Message[]) => Promise<void>;
  compactHooks?: CompactHookRegistry;
  lastMessageNeedsToolFollowUpLlm: (messages: Message[]) => boolean;
  suppressVisibleDeltas?: boolean;
  preserveSourceHistory?: boolean;
  decisionRepair?: boolean;
  /** Per-call output cap. Overrides modelDef.maxTokens when recovery escalates. */
  maxTokens?: number;
}

export interface ExecuteLlmTurnResult {
  control: LoopControlSignal;
  assistantContent: ContentBlock[];
  messageThinkingChunks: string[];
  toolCalls: { id: string; name: string; input: Record<string, unknown> }[];
  turnTextParts: string[];
  streamStopReason: StopReason | undefined;
  /** Model id the gateway put on the response, when it sent one. */
  responseModel?: string;
}

function emptyResult(control: LoopControlSignal): ExecuteLlmTurnResult {
  return {
    control,
    assistantContent: [],
    messageThinkingChunks: [],
    toolCalls: [],
    turnTextParts: [],
    streamStopReason: undefined,
  };
}

export async function executeLlmTurn(params: ExecuteLlmTurnParams): Promise<ExecuteLlmTurnResult> {
  const {
    state,
    modelDef,
    piContext,
    streamFn,
    apiKey,
    temperature,
    reasoning,
    maxLLMRetries,
    topP,
    abortSignal,
    messagesForModel,
    toolsForRun,
    sessionKey,
    runId,
    runStartMs,
    push,
    currentMessages,
    prepareCompaction,
    replaceMessages,
    compactHooks,
    lastMessageNeedsToolFollowUpLlm,
    suppressVisibleDeltas,
  } = params;

  const turnGapMs =
    state.lastLlmActivityMs !== undefined ? Date.now() - state.lastLlmActivityMs : undefined;

  // v0.12 model routing: same pressure signal as adaptive reasoning — cheap
  // tier on clean rounds, strong tier under pressure (per-round, at the
  // round boundary; absent tiers keep the configured model).
  // D11: a loaded skill may pin the model/effort for the rest of the run. The
  // policy outranks adaptive routing — it is an explicit instruction, not a
  // pressure heuristic.
  const skillPolicy = state.ports.getSkillRunPolicy();
  const routedModel =
    skillPolicy?.model ??
    resolveRoutedModel({
      tiers: params.modelTiers,
      defaultModel: modelDef.id,
      pressure: (state.failingVerifyStreak?.count ?? 0) >= 1 || state.consecutiveTurnErrors > 0,
    });
  const requestModel = routedModel === modelDef.id ? undefined : routedModel;

  // A configured budget can pin the level of every call: `high` and `max`
  // force it. `off` and `adaptive` leave the level alone. `adaptive` used to
  // raise it to `high` after a failed verification or a turn error, which also
  // turned a chosen `off` into `high` and lowered `max` to `high`.
  const budget = params.reasoningBudget ?? 'adaptive';
  let effectiveReasoning = reasoning;
  if (budget === 'max') {
    effectiveReasoning = 'max';
  } else if (budget === 'high') {
    effectiveReasoning = 'high';
  }
  // O13: after a thinking-only turn, the next request runs with less (or no)
  // reasoning. One-shot: cleared as soon as it is consumed.
  if (
    state.reasoningOverrideNextTurn &&
    effectiveReasoning !== undefined &&
    effectiveReasoning !== null &&
    effectiveReasoning !== 'off' &&
    (effectiveReasoning !== 'minimal' || state.reasoningOverrideNextTurn === 'off')
  ) {
    effectiveReasoning = state.reasoningOverrideNextTurn;
  }
  state.reasoningOverrideNextTurn = undefined;
  if (skillPolicy?.effort) effectiveReasoning = skillPolicy.effort as SkillEffort;
  // B75: stamp the run-relative instant the first request goes out, so the
  // first-token number can be split into prompt assembly vs provider round-trip.
  if (state.promptReadyMs === null) state.promptReadyMs = Date.now() - runStartMs;
  try {
    const llmTurn = await runAgentLoopLlmTurn({
      requestModel,
      stream: { push },
      modelDef,
      piContext,
      streamFn,
      apiKey,
      temperature,
      reasoning: effectiveReasoning,
      maxLLMRetries: params.decisionRepair ? 0 : maxLLMRetries,
      topP,
      abortSignal,
      messagesForModel,
      toolsForRun,
      sessionKey,
      turn: state.turns,
      runStartMs,
      firstTokenMs: state.firstTokenMs,
      suppressVisibleDeltas,
      ...(params.maxTokens !== undefined ? { maxTokens: params.maxTokens } : {}),
      logDebug: () => {},
    });

    state.firstTokenMs = llmTurn.firstTokenMs;
    state.lastLlmActivityMs = Date.now();
    const servedModel = llmTurn.responseModel?.trim();
    if (llmTurn.usage) {
      state.budgetTokensUsed +=
        totalPromptTokens(llmTurn.usage) + (llmTurn.usage.outputTokens ?? 0);
      state.lastReportedPromptTokens = totalPromptTokens(llmTurn.usage);
      state.lastReportedMessageCount = messagesForModel.length;
      push({
        type: 'llm_usage',
        inputTokens: llmTurn.usage.inputTokens,
        outputTokens: llmTurn.usage.outputTokens,
        cacheReadTokens: llmTurn.usage.cacheReadTokens,
        cacheCreationTokens: llmTurn.usage.cacheCreationTokens,
        ttftMs: llmTurn.ttftMs,
        generationMs: llmTurn.generationMs,
        turnGapMs,
        model: routedModel,
        ...(servedModel ? { servedModel } : {}),
      });
    }

    return {
      control: 'continue',
      assistantContent: llmTurn.assistantContent,
      messageThinkingChunks: llmTurn.messageThinkingChunks,
      toolCalls: llmTurn.toolCalls,
      turnTextParts: llmTurn.turnTextParts,
      streamStopReason: llmTurn.streamStopReason,
      ...(servedModel ? { responseModel: servedModel } : {}),
    };
  } catch (llmError) {
    const errorText = describeError(llmError);
    if (
      !params.decisionRepair &&
      !params.preserveSourceHistory &&
      isContextOverflowError(errorText) &&
      state.overflowState.level < 3 &&
      !lastMessageNeedsToolFollowUpLlm(currentMessages)
    ) {
      const outcome = await runOverflowRecovery({
        state: state.overflowState,
        errorText,
        currentMessages,
        sessionKey,
        runId,
        prepareCompaction,
        compactHooks,
        push,
        replaceMessages,
        abortSignal,
      });
      if (outcome.kind === 'retry-same-turn') {
        if (outcome.replacedSummaryMessage) {
          state.compactionSummary = outcome.replacedSummaryMessage;
        }

        state.proactiveCompactionAttempted = false;
        state.promptPruneCompactionAttempted = false;

        state.lastReportedPromptTokens = 0;
        state.lastReportedMessageCount = 0;
        return emptyResult('retry');
      }
    }
    throw llmError;
  }
}
