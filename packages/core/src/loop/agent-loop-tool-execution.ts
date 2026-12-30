import type { JudgeToolResult, RuntimeJudgeRun } from '../agent/runtime-judge.js';
import { truncateWithRecoveryPath } from '@rdk-moss/context/tool-output-spill.js';
import { getRootLogger } from '@rdk-moss/foundation/logger.js';
import type { LLMMessage } from '@rdk-moss/ai/llm/llm-provider.js';
import type { MiniAgentEvent } from './agent-events.js';
import type { ExecuteToolCallDeps } from '../tools/execute-tool-call.js';
import { maybeSuppressRedundantWebFetchAfterOpenUrl } from '../tools/open-url-web-fetch-guard.js';
import type { PendingToolAbortStore } from './pending-tool-aborts.js';
import type { AgentLoopMutableState } from './agent-loop-state.js';
import type { AgentLoopToolInput, LoopPorts } from './agent-loop-types.js';
import type { Message, ContentBlock } from '@rdk-moss/contracts/messages.js';
import type { Tool, ToolContext } from '../tools/tool-types.js';
import type { ToolHookRegistry } from '../tools/tool-hooks.js';
import {
  findReplayableToolResultContent,
  stableSerializeToolInput,
} from '../tools/tool-idempotent-replay.js';
import {
  formatToolResultForSsePreview,
  groupToolCallsForExecution,
  syncAssistantToolUseInput,
} from './agent-loop-tool-helpers.js';
import {
  formatToolLoopGuardMessage,
  markFreshObservationUnverified,
  recordFreshObservationOutcome,
  recordToolLoopOutcome,
  shouldShortCircuitToolCall,
  type ToolLoopGuardState,
} from '../tools/tool-loop-guard.js';
import { deliverBackgroundCompletions } from './background-completion.js';
import { editReview } from '../tools/tool-pipeline.js';
import {
  modelToolResultText,
  outcomeToResult,
  type ExecuteToolCallOutcome,
} from '../tools/message-convert.js';
import {
  FILE_UNCHANGED_STUB,
  FILE_UNCHANGED_TRUNCATED_STUB,
} from '@rdk-moss/contracts/file-read-observation.js';

const log = getRootLogger().child('agent:loop');

export interface AgentLoopToolExecutionMetrics {
  totalToolCalls: number;
  toolErrors: number;
  consecutiveToolErrors: number;
  toolCallsByName: Record<string, number>;
  prepNextTurnParallelMs: number;
}

export interface ExecuteAgentLoopToolCallsParams {
  initialToolResults?: ContentBlock[];
  assertExecutionCurrent?: () => void;
  assertMutationAllowed?: ExecuteToolCallDeps['assertMutationAllowed'];
  registerToolInvocation?(
    id: string,
    name: string,
    mutates: boolean,
    scope?: Tool['mutationScope']
  ): () => void;
  runId: string;
  sessionKey: string;
  turnIndex: number;
  taskRevision?: number;
  currentMessages: Message[];
  assistantContent: ContentBlock[];
  toolCalls: { id: string; name: string; input: Record<string, unknown> }[];
  resolveToolsForRun: () => Tool[];
  toolCtx: ToolContext;
  toolHooks?: ToolHookRegistry;
  abortSignal: AbortSignal;
  toolTimeoutMs: number;
  toolHeartbeatIntervalMs: number;
  skipHeartbeatToolNames: Set<string>;
  checkToolApproval?: AgentLoopToolInput['checkToolApproval'];
  toolStartGuard?: ExecuteToolCallDeps['toolStartGuard'];
  runtimeJudge?: RuntimeJudgeRun;
  buildCorrectionMessage?: (text: string) => Message;
  toolAbortSignalFor?: (toolCallId: string) => AbortSignal | undefined;
  enrichToolContext?: (baseCtx: ToolContext, sessionKey: string) => ToolContext;
  parallelSafeTools: Set<string>;
  loadToolsMetaName?: string;
  toolLoopGuard: ToolLoopGuardState;
  state: AgentLoopMutableState;
  maxToolCalls?: number;
  metrics: AgentLoopToolExecutionMetrics;
  appendMessage: (sessionKey: string, msg: Message) => Promise<void>;
  push: (event: MiniAgentEvent) => void;
  pendingToolAborts: PendingToolAbortStore;
}

interface PreflightContext {
  taskGuard: LoopPorts['taskGuard'];
  assertExecutionCurrent?: () => void;
  maxToolCalls?: number;
  metrics: AgentLoopToolExecutionMetrics;
  toolLoopGuard: ToolLoopGuardState;
  sessionKey: string;
  historyBeforeAssistant: LLMMessage[];
  requireFreshExecution: boolean;
}

interface OutcomeRecordingContext {
  runId: string;
  sessionKey: string;
  turn: number;
  taskId?: string;
  taskRevision?: number;
  runtimeJudge?: RuntimeJudgeRun;
  judgeResults: JudgeToolResult[];
  assistantContent: ContentBlock[];
  /** When set, a truncated result gets a spilled copy so its middle stays readable. */
  workspaceDir?: string;
  /** B70: effective prompt budget, so tiny windows cap the result size. */
  contextWindowTokens?: number;
  push: (event: MiniAgentEvent) => void;
  toolLoopGuard: ToolLoopGuardState;
  metrics: AgentLoopToolExecutionMetrics;
  state: AgentLoopMutableState;
  toolsForRun: Tool[];
  originalInputs: WeakMap<ToolCallRef, string>;
}

type ToolCallRef = { id: string; name: string; input: Record<string, unknown> };

function isFreshObservation(tool: Tool | undefined): boolean {
  const meta = tool?.metadata;
  return (
    meta?.freshObservation === true && meta.noReplay === true && meta.sideEffectClass === 'readonly'
  );
}

function hasRepeatedFreshObservation(calls: ToolCallRef[], tools: Tool[]): boolean {
  const seen = new Set<string>();
  for (const call of calls) {
    if (!isFreshObservation(tools.find((tool) => tool.name === call.name))) continue;
    const signature = `${call.name}:${stableSerializeToolInput(call.input)}`;
    if (seen.has(signature)) return true;
    seen.add(signature);
  }
  return false;
}

export function parallelToolCallsWithinBudget(
  groupSize: number,
  metrics: Pick<AgentLoopToolExecutionMetrics, 'totalToolCalls'>,
  maxToolCalls?: number
): boolean {
  return maxToolCalls === undefined || metrics.totalToolCalls + groupSize <= maxToolCalls;
}

/**
 * The loop's identical-call replay lookup. O122/O128: tools marked
 * `noReplay` (read_file) always execute, so their side state (read scope) is
 * recorded; every other read-only tool still replays.
 */
export function findLoopReplay(
  history: LLMMessage[],
  toolName: string,
  input: Record<string, unknown>,
  toolMeta: Tool['metadata'] | undefined
): string | null {
  if (toolMeta?.noReplay || toolMeta?.canSuspend || toolMeta?.taskObservation) return null;
  return findReplayableToolResultContent(history, toolName, input, 32, toolMeta?.sideEffectClass);
}

function preflightToolCall(
  call: ToolCallRef,
  ctx: PreflightContext,
  resolvedTools: Tool[]
): ExecuteToolCallOutcome | null {
  try {
    ctx.taskGuard.assertCurrent();
    ctx.assertExecutionCurrent?.();
  } catch (error) {
    if (!ctx.taskGuard.isSuperseded(error)) throw error;
    return supersededToolOutcome();
  }
  if (ctx.maxToolCalls !== undefined && ctx.metrics.totalToolCalls >= ctx.maxToolCalls) {
    return {
      kind: 'completed',
      text: `Tool budget reached (${ctx.maxToolCalls}); answer with the evidence already gathered instead of calling more tools.`,
      isError: true,
      durationMs: 0,
      outcome: 'blocked',
    };
  }

  const tool = resolvedTools.find((item) => item.name === call.name);
  const loopReason = shouldShortCircuitToolCall(ctx.toolLoopGuard, call.name, call.input, {
    freshObservation: isFreshObservation(tool),
  });
  if (loopReason) {
    // The guard routinely short-circuits redundant tool calls (e.g. the model
    // re-requesting the same file in a turn). It's a normal internal event,
    // not a warning — log.info (suppressed by default at level 'warn') so it
    // doesn't clutter the user's terminal. Opt in with MOSS_LOG_LEVEL=info.
    log.info('tool loop guard short-circuited tool call', {
      tool: call.name,
      reason: loopReason,
      sessionKey: ctx.sessionKey,
    });
    const text = formatToolLoopGuardMessage(loopReason, call.name);
    return { kind: 'pre-blocked', text };
  }

  const fetchSuppressed =
    call.name === 'web_fetch'
      ? maybeSuppressRedundantWebFetchAfterOpenUrl(
          ctx.historyBeforeAssistant,
          String((call.input as Record<string, unknown>)?.url ?? '')
        )
      : null;
  if (fetchSuppressed) {
    log.info('web_fetch suppressed (open_url already opened the page)', {
      url: (call.input as Record<string, unknown>)?.url,
    });
    return {
      kind: 'completed',
      text: fetchSuppressed,
      isError: false,
      durationMs: 0,
      outcome: 'suppressed',
    };
  }

  const toolMeta = tool?.metadata;
  // Verification evidence must describe an actual execution, not a cached read.
  if (ctx.requireFreshExecution) return null;
  const replayed = findLoopReplay(ctx.historyBeforeAssistant, call.name, call.input, toolMeta);
  if (replayed) {
    log.info('tool replay: reusing recent identical-params result', {
      tool: call.name,
    });
    return {
      kind: 'completed',
      text: replayed,
      isError: false,
      durationMs: 0,
      outcome: 'replayed',
    };
  }

  return null;
}

function recordToolOutcome(
  call: ToolCallRef,
  outcome: ExecuteToolCallOutcome,
  ctx: OutcomeRecordingContext,
  toolResults: ContentBlock[]
) {
  if (outcome.kind === 'completed' && outcome.waitTimeout) {
    ctx.state.taskWaitTimeout = outcome.waitTimeout;
  }
  syncAssistantToolUseInput(ctx.assistantContent, call);
  if (!('dispatched' in outcome)) {
    ctx.push({
      type: 'tool_execution_start',
      toolCallId: call.id,
      toolName: call.name,
      args: call.input,
    });
  }

  const tool = ctx.toolsForRun.find((entry) => entry.name === call.name);
  const result = outcome.text;
  const {
    receipt,
    structuredContent,
    structuredContentTruncated,
    toolOutcome,
    execution,
    durationMs,
    verification,
    isError,
    error,
    protectedPathChanges,
  } = outcomeToResult(outcome, call, ctx, tool?.metadata?.sideEffectClass);
  if (ctx.runtimeJudge) {
    ctx.judgeResults.push(
      ctx.runtimeJudge.recordToolResult({
        id: call.id,
        name: call.name,
        input: call.input,
        output: result,
        outcome: toolOutcome,
        failed: isError || (outcome.kind === 'completed' && Boolean(outcome.aborted)),
        fileMutation: tool?.metadata?.classification?.fileMutation === true,
      })
    );
  }
  const truncatedResult = truncateWithRecoveryPath({
    toolName: call.name,
    input: call.input,
    text: result,
    workspaceDir: ctx.workspaceDir,
    ...(ctx.contextWindowTokens === undefined
      ? {}
      : { contextWindowTokens: ctx.contextWindowTokens }),
  });
  const originalInput = ctx.originalInputs.get(call);
  if (isFreshObservation(tool) && originalInput !== undefined) {
    if (
      outcome.kind === 'completed' &&
      !isError &&
      !outcome.aborted &&
      (outcome.outcome === undefined || outcome.outcome === 'ok') &&
      originalInput === stableSerializeToolInput(call.input)
    ) {
      recordFreshObservationOutcome(
        ctx.toolLoopGuard,
        call.name,
        call.input,
        modelToolResultText(truncatedResult, structuredContent, structuredContentTruncated),
        {
          unchanged:
            call.name === 'read_file' &&
            !outcome.structuredContent &&
            (result === FILE_UNCHANGED_STUB || result === FILE_UNCHANGED_TRUNCATED_STUB),
        }
      );
    } else {
      markFreshObservationUnverified(ctx.toolLoopGuard, call.name, originalInput);
    }
  }
  const superseded =
    outcome.kind === 'completed' &&
    outcome.outcome === 'suppressed' &&
    result.startsWith('[Task intent superseded]');
  if (!superseded) {
    ctx.metrics.totalToolCalls++;
    ctx.metrics.toolCallsByName[call.name] = (ctx.metrics.toolCallsByName[call.name] ?? 0) + 1;
    if (isError) {
      ctx.metrics.toolErrors++;
      ctx.metrics.consecutiveToolErrors++;
    } else {
      ctx.metrics.consecutiveToolErrors = 0;
    }

    recordToolLoopOutcome(
      ctx.toolLoopGuard,
      call.name,
      isError,
      result,
      call.input,
      process.platform,
      {
        outputTruncated: truncatedResult !== result,
      }
    );
    // Only the authorized command can be retried. Refusals and failed
    // preconditions never authorize a second attempt via best-of-n.
    if (call.name === 'exec' || call.name === 'run_tests') {
      const observed =
        outcome.kind === 'completed' &&
        !outcome.aborted &&
        (call.name === 'exec'
          ? outcome.processExit?.exitCode != null && !outcome.processExit.timedOut
          : outcome.verification === 'passed' || outcome.verification === 'failed');
      if (observed) recordFailingVerifyStreak(ctx.state, call.name, call.input, result, isError);
      else ctx.state.failingVerifyStreak = undefined;
    }
  }

  const preview =
    outcome.kind === 'hook-blocked' || outcome.kind === 'denied'
      ? truncatedResult
      : formatToolResultForSsePreview(truncatedResult, isError);

  ctx.push({
    type: 'tool_execution_end',
    toolCallId: call.id,
    toolName: call.name,
    result: preview,
    isError,
    args: call.input,
    outcome: toolOutcome,
    receipt,
    ...(execution ? { execution } : {}),
    ...(outcome.kind === 'denied' && outcome.denial ? { denial: outcome.denial } : {}),
    ...(verification ? { verification } : {}),
    durationMs,
    content: truncatedResult,
    ...(outcome.kind === 'completed' && outcome.aborted ? { aborted: outcome.aborted } : {}),
    ...(structuredContent ? { structuredContent } : {}),
    ...(error ? { error } : {}),
    ...(protectedPathChanges ? { protectedPathChanges } : {}),
  });
  toolResults.push({
    type: 'tool_result',
    tool_use_id: call.id,
    name: call.name,
    content: truncatedResult,
    is_error: isError,
    outcome: toolOutcome,
    receipt,
    ...(verification ? { verification } : {}),
    durationMs,
    ...(outcome.kind === 'completed' && outcome.aborted ? { aborted: outcome.aborted } : {}),
    ...(structuredContent ? { structuredContent } : {}),
    ...(structuredContentTruncated !== undefined
      ? { _structuredContentTruncated: structuredContentTruncated }
      : {}),
  });
  return receipt;
}

function supersededToolOutcome(): ExecuteToolCallOutcome {
  return {
    kind: 'completed',
    text: '[Task intent superseded] Not executed: newer user input or a revised plan replaced this call.',
    isError: true,
    durationMs: 0,
    outcome: 'suppressed',
  };
}

export async function executeAgentLoopToolCalls(
  params: ExecuteAgentLoopToolCallsParams
): Promise<{ pendingMessages: Message[] }> {
  const {
    runId,
    sessionKey,
    turnIndex,
    state,
    currentMessages,
    assistantContent,
    toolCalls,
    resolveToolsForRun,
    toolCtx,
    toolHooks,
    abortSignal,
    toolTimeoutMs,
    toolHeartbeatIntervalMs,
    skipHeartbeatToolNames,
    checkToolApproval,
    toolAbortSignalFor,
    enrichToolContext,
    parallelSafeTools,
    loadToolsMetaName,
    toolLoopGuard,
    maxToolCalls,
    metrics,
    appendMessage,
    push,
  } = params;

  const toolResults: ContentBlock[] = [...(params.initialToolResults ?? [])];
  const inline = new Set<string>();
  const context = {
    ...toolCtx,
    sessionKey,
    onInlineBackgroundResult: (id: string) => inline.add(id),
  };

  // Message[] -> LLMMessage[]: the two types are structurally compatible but TS cannot
  // infer it because Message is the session-jsonl persistence format and LLMMessage is
  // the LLM provider input format. This takes messages before the assistant turn for
  // preflight checks (replay/web_fetch suppression).
  const historyBeforeAssistant = currentMessages.slice(0, -1) as unknown as LLMMessage[];

  const preflightCtx: PreflightContext = {
    taskGuard: state.ports.taskGuard,
    assertExecutionCurrent: params.assertExecutionCurrent,
    maxToolCalls,
    metrics,
    toolLoopGuard,
    sessionKey,
    historyBeforeAssistant,
    requireFreshExecution: toolCtx.agentId === 'subagent:verify',
  };
  const toolsForRun = resolveToolsForRun();
  const originalInputs = new WeakMap<ToolCallRef, string>();
  for (const call of toolCalls) originalInputs.set(call, stableSerializeToolInput(call.input));
  const judgeResults: JudgeToolResult[] = [];
  const recordCtx: OutcomeRecordingContext = {
    runId,
    sessionKey,
    turn: turnIndex,
    taskId: toolCtx.taskId,
    taskRevision: params.taskRevision,
    runtimeJudge: params.runtimeJudge,
    judgeResults,
    assistantContent,
    workspaceDir: toolCtx.workspaceDir,
    ...(toolCtx.contextWindowTokens === undefined
      ? {}
      : { contextWindowTokens: toolCtx.contextWindowTokens }),
    push,
    toolLoopGuard,
    metrics,
    state,
    toolsForRun,
    originalInputs,
  };

  const readonlyToolNames = new Set(
    toolsForRun
      .filter((t) => t.metadata?.sideEffectClass === 'readonly' && !t.metadata.canSuspend)
      .map((t) => t.name)
  );
  const requestedParallelSafe = parallelSafeTools.size > 0 ? parallelSafeTools : readonlyToolNames;
  const effectiveParallelSafeTools = new Set(
    [...requestedParallelSafe].filter((name) => readonlyToolNames.has(name))
  );
  const toolCallDeps = (
    call: ToolCallRef,
    onBeforeStartEmit?: (input: Record<string, unknown>) => void
  ): ExecuteToolCallDeps => {
    const perToolTimeout = toolsForRun.find((tool) => tool.name === call.name)?.metadata?.timeoutMs;
    return {
      assertExecutionCurrent: params.assertExecutionCurrent,
      assertMutationAllowed: params.assertMutationAllowed,
      registerToolInvocation: params.registerToolInvocation,
      toolsForRun,
      toolCtx: context,
      runId,
      sessionKey,
      turnIndex,
      toolHooks,
      abortSignal,
      toolTimeoutMs: perToolTimeout ?? toolTimeoutMs,
      enableHeartbeat: true,
      heartbeatIntervalMs: toolHeartbeatIntervalMs,
      skipHeartbeatToolNames,
      checkToolApproval,
      toolStartGuard: params.toolStartGuard,
      runtimeJudge: params.runtimeJudge,
      toolAbortSignalFor,
      enrichToolContext,
      push,
      ...(onBeforeStartEmit ? { onBeforeStartEmit } : {}),
    };
  };
  const toolGroups = groupToolCallsForExecution(
    toolCalls,
    effectiveParallelSafeTools,
    loadToolsMetaName
  );
  const executeScoped = async (
    call: ToolCallRef,
    deps: ExecuteToolCallDeps
  ): Promise<ExecuteToolCallOutcome> => {
    if (abortSignal.aborted)
      return {
        kind: 'completed',
        text: 'Execution cancelled before dispatch.',
        isError: true,
        aborted: { by: 'user' },
        durationMs: 0,
      };
    const executed = await state.ports.taskGuard.inAcceptanceScope(toolCtx.workspaceDir, () =>
      state.ports.executeToolCall(call, deps)
    );
    if (executed.committed) {
      state.taskAcceptanceCommitted = true;
      state.finalText = executed.committed.detail;
    }
    if (executed.value.kind === 'denied' && executed.value.denial?.denialClass === 'user')
      state.userDenied = true;
    return executed.value;
  };
  const suspendedReason =
    'Not executed: another tool suspended this turn. Request again after continuation if still needed.';
  const skipRemainingToolCalls = (calls: ToolCallRef[], stopped?: string): void => {
    for (const skipped of calls) {
      if (!stopped) push({ type: 'tool_skipped', toolCallId: skipped.id, toolName: skipped.name });
      recordToolOutcome(
        skipped,
        {
          kind: 'pre-blocked',
          text:
            stopped ??
            (state.userDenied
              ? 'Not executed: user declined a tool call.'
              : state.taskWaitTimeout
                ? 'Task observation window elapsed; skipped remaining tool call. The external task was not cancelled.'
                : 'Task acceptance committed; skipped remaining tool call.'),
        },
        recordCtx,
        toolResults
      );
    }
  };

  // Finish every call this assistant message already made. Guidance for the
  // next turn is attached after the batch — it does not skip or error the rest
  // of the batch.
  for (const group of toolGroups) {
    if (state.suspendedTool) {
      skipRemainingToolCalls(group.calls, suspendedReason);
      continue;
    }
    if (state.userDenied || state.taskAcceptanceCommitted || state.taskWaitTimeout) {
      skipRemainingToolCalls(group.calls);
      continue;
    }
    if (
      group.parallel &&
      group.calls.length > 1 &&
      !hasRepeatedFreshObservation(group.calls, toolsForRun) &&
      parallelToolCallsWithinBudget(group.calls.length, metrics, maxToolCalls)
    ) {
      const settled = await Promise.allSettled(
        group.calls.map((call) => {
          const execCall = {
            id: call.id,
            name: call.name,
            input: { ...call.input },
          };
          const preflight = preflightToolCall(execCall, preflightCtx, toolsForRun);
          const deps = toolCallDeps(execCall, (input) => {
            execCall.input = input;
            syncAssistantToolUseInput(assistantContent, execCall);
          });
          if (preflight) return preflight;
          return executeScoped(execCall, deps).then((outcome) => {
            call.input = execCall.input;
            return outcome;
          });
        })
      );
      for (let j = 0; j < group.calls.length; j++) {
        const call = group.calls[j];
        const s = settled[j];
        const outcome: ExecuteToolCallOutcome =
          s.status === 'fulfilled'
            ? s.value
            : {
                kind: 'pre-blocked',
                text: `Execution error: ${String((s as PromiseRejectedResult).reason)}`,
              };
        recordToolOutcome(call, outcome, recordCtx, toolResults);
      }
    } else {
      const review =
        checkToolApproval && !group.parallel ? editReview(group.calls, recordCtx) : undefined;
      for (let gi = 0; gi < group.calls.length; gi++) {
        const call = group.calls[gi];
        const outcome =
          preflightToolCall(call, preflightCtx, toolsForRun) ??
          (await executeScoped(call, {
            ...toolCallDeps(call, (input) => {
              syncAssistantToolUseInput(assistantContent, { ...call, input });
            }),
            review,
            groupIndex: gi,
          }));
        if (outcome.kind === 'completed' && outcome.suspendedTool) {
          state.suspendedTool = outcome.suspendedTool;
          const block = assistantContent.find((b) => b.type === 'tool_use' && b.id === call.id);
          if (!block) throw new Error('Suspended tool has no persisted assistant call');
          const effect = toolsForRun.find((tool) => tool.name === call.name)?.metadata
            ?.sideEffectClass;
          block.continuation = {
            runId,
            turn: turnIndex,
            ...(toolCtx.taskId ? { taskId: toolCtx.taskId } : {}),
            ...(params.taskRevision !== undefined && { taskRevision: params.taskRevision }),
            mutating: effect !== 'readonly' && effect !== 'runtime_state',
            continuationId: outcome.suspendedTool.continuationId,
            ...(outcome.suspendedTool.payload ? { payload: outcome.suspendedTool.payload } : {}),
          };
          skipRemainingToolCalls(
            group.calls.slice(gi + 1),
            group.parallel ? 'Not executed: tool turn suspended.' : suspendedReason
          );
          break;
        }
        const receipt = recordToolOutcome(call, outcome, recordCtx, toolResults);
        if (state.userDenied || state.taskAcceptanceCommitted || state.taskWaitTimeout) {
          skipRemainingToolCalls(group.calls.slice(gi + 1));
          break;
        }
        if (review && !review.confirmed(receipt, gi)) {
          skipRemainingToolCalls(
            group.calls.slice(gi + 1),
            'Not executed: the reviewed edit sequence stopped.'
          );
          break;
        }
      }
    }
  }

  if (
    params.runtimeJudge &&
    !abortSignal.aborted &&
    !state.suspendedTool &&
    !state.taskWaitTimeout &&
    !state.taskAcceptanceCommitted
  ) {
    for (const item of judgeResults) {
      if (!item.started || abortSignal.aborted) continue;
      const filtered = await params.runtimeJudge.filterOutput(item, toolCtx.contextWindowTokens);
      if (filtered === undefined) continue;
      const block = toolResults.find(
        (entry) => entry.type === 'tool_result' && entry.tool_use_id === item.id
      );
      if (block) block.content = filtered;
    }
  }

  const resultMsg: Message = {
    role: 'user',
    content: toolResults,
    timestamp: Date.now(),
  };
  const parallelStartMs = Date.now();
  const pending = params.pendingToolAborts;
  const key = pending.key(sessionKey, toolCtx.workspaceDir);
  if (state.suspendedTool && !toolResults.length) return { pendingMessages: [] };
  try {
    if (toolResults.length)
      await deliverBackgroundCompletions(
        state.ports.backgroundJobs,
        context,
        async (text) => {
          if (text) toolResults.push({ type: 'text', text });
          await appendMessage(sessionKey, resultMsg);
        },
        inline
      );
  } catch (error) {
    if (!abortSignal.aborted || state.suspendedTool) throw error;
    pending.note(key, toolCalls, toolResults);
    return { pendingMessages: [] };
  }
  if (abortSignal.aborted && !state.suspendedTool) {
    const saved = new Set(
      toolResults.flatMap((r) => (r.type === 'tool_result' ? [r.tool_use_id] : []))
    );
    pending.note(
      key,
      toolCalls.filter((c) => !saved.has(c.id))
    );
    return { pendingMessages: [] };
  }
  currentMessages.push(resultMsg);
  const nextTurnGuidance: Message[] = [];
  if (
    !state.suspendedTool &&
    !state.taskAcceptanceCommitted &&
    !state.taskWaitTimeout &&
    params.runtimeJudge &&
    params.buildCorrectionMessage
  ) {
    const guidance = await params.runtimeJudge.progress(judgeResults);
    if (guidance) nextTurnGuidance.push(params.buildCorrectionMessage(guidance));
  }
  metrics.prepNextTurnParallelMs += Date.now() - parallelStartMs;
  return { pendingMessages: nextTurnGuidance };
}

// ── best-of-n trigger telemetry (v0.10 W2) ──────────────────────────────────

const TEST_COMMAND_RE =
  /(?:npm\s+(?:run\s+)?test|node\s+--test|node\s+\S*test\S*\.(?:mjs|js|ts)|jest|vitest|pytest|go\s+test|cargo\s+test)/i;

function effectiveVerifyCommand(name: string, input: Record<string, unknown>): string | null {
  if (name === 'run_tests') {
    // File and suite discovery can resolve a different command on every
    // target. Never invent a shell command from a path or missing argument.
    return typeof input.command === 'string' ? input.command.trim() || null : null;
  }
  if (name === 'exec') {
    const cmd = typeof input.command === 'string' ? input.command : '';
    return TEST_COMMAND_RE.test(cmd) ? cmd : null;
  }
  return null;
}

/**
 * Track consecutive failures of the same verification command. The streak
 * drives the best-of-n escalation (2 consecutive failures = stuck); a pass
 * or a different command resets it.
 */
export function recordFailingVerifyStreak(
  state: AgentLoopMutableState,
  toolName: string,
  input: Record<string, unknown>,
  result: string,
  isError: boolean
): void {
  const command = effectiveVerifyCommand(toolName, input);
  if (!command) return;
  const outputTail = result.slice(-2_000);
  if (isError) {
    const streak = state.failingVerifyStreak;
    state.failingVerifyStreak =
      streak && streak.command === command
        ? { command, outputTail, count: streak.count + 1 }
        : { command, outputTail, count: 1 };
  } else {
    state.failingVerifyStreak = undefined;
  }
}
