// The outcome protocol is pure and lives with the other message converters, so
// the turn engine can use it without loading this executor.
import type { ExecuteToolCallOutcome, ObservedToolFacts } from './message-convert.js';
import { toolInvocationId } from '@rdk-moss/contracts/messages.js';
import type { RuntimeJudgeRun } from '../agent/runtime-judge.js';
import type {
  ProcessExit,
  ProtectedPathChangeReport,
  Tool,
  ToolContext,
  ToolContentBlock,
} from './tool-types.js';
import type { MiniAgentEvent } from '../loop/agent-events.js';
import { abortable, combineAbortSignals } from '@rdk-moss/foundation/utils/abort-signals.js';
import { describeError, isTimeoutError, isTransientError } from '@rdk-moss/ai/provider/errors.js';
import { getRootLogger } from '@rdk-moss/foundation/logger.js';
import { commandBinding, validateToolInputObject, type editReview } from './tool-pipeline.js';
import type { ToolApprovalRequest, EditSequence } from '../agent/agent-hooks.js';
import { runPreToolHookChain, type ToolHookRegistry } from './tool-hooks.js';
import {
  MossError,
  ErrorCode,
  errorMessage,
  isMossError,
  wrapAsMoss,
} from '@rdk-moss/foundation/errors.js';
import { isEffectiveUiZh } from '@rdk-moss/foundation/utils/ui-language.js';
import { toolDenial, type DenialClass, type DenialKind } from '@rdk-moss/contracts/tool-denial.js';
import { createStreamingTextRedactor } from '@rdk-moss/foundation/safety/redact-stream.js';
import { ToolSuspension } from './tool-suspension.js';
import {
  assertTaskExecutionCurrent,
  isTaskExecutionSupersededError,
  withTaskExecutionGuard,
} from '../task/task-execution-guard.js';
import {
  taskObservationWaitMs,
  waitForTaskObservation,
  type ToolWaitTimeout,
} from './task-observation.js';

/** Preserve the blocked/denied prefix. Only user refusal ends dispatch.
 * Mode, workspace policy and missing approval channels have distinct recovery paths. */
const DENIED_GUIDANCE: Record<DenialClass | 'unspecified', { en: string; zh: string }> = {
  user: {
    en: 'The user declined this call. Do not retry it unchanged; adjust the request (narrower, safer, or read-only) or ask the user how to proceed.',
    zh: '用户拒绝了这次调用；不要原样重试，改为调整请求（更窄、更安全或只读）或询问用户下一步。',
  },
  mode: {
    en: 'The current interaction mode blocks this action. Do not reach the same effect through another tool; if it is genuinely needed, ask the user to switch modes and then run it again.',
    zh: '当前交互模式拦截了该操作；不要换工具绕行，确有必要时请用户切换模式后再执行。',
  },
  policy: {
    en: 'A configured policy or protected-path rule blocks this. Do not route around it with another tool; run /permissions to see the matching rule and relax it (or use an allowed path), then retry — or tell the user which rule blocked it.',
    zh: '已配置的策略或受保护路径规则拦截了该操作；不要用其他工具绕行，运行 /permissions 查看并放宽匹配的规则（或改用允许的路径）后重试，或告诉用户是哪条规则拦截的。',
  },
  headless: {
    en: 'No interactive approver is available in this run. Do not retry; choose an action that needs no approval, or report what you would need from the user.',
    zh: '本次运行没有人可以批准该操作；不要重试，改用无需批准的做法，或说明需要用户提供什么。',
  },
  unspecified: {
    en: 'Do not retry this call unchanged; adjust the request (narrower, safer, or read-only) or ask the user how to proceed.',
    zh: '不要原样重试这次调用；调整请求（更窄、更安全或只读）或询问用户下一步。',
  },
};

/** Drop the reason's trailing punctuation so the guidance never prints ".." or "。。". */
function trimTrailingPunctuation(text: string): string {
  return text.replace(/[.。!！?？;；,，\s]+$/u, '');
}

export function deniedToolResultText(
  reason: string | undefined,
  zh = isEffectiveUiZh(),
  denialClass?: DenialClass
): string {
  const r = reason?.trim();
  const guidance = DENIED_GUIDANCE[denialClass ?? 'unspecified'];
  // A hook's own copy already carries its handling instructions and its own
  // decision source; appending a second, differently-scoped instruction is the
  // contradiction this function exists to remove.
  if (zh && r?.startsWith('已拦截')) return r;
  if (!zh && r && /^blocked\b/i.test(r)) return r;
  if (!r) {
    return zh
      ? `已拦截：用户拒绝了这次工具调用。${guidance.zh}`
      : `Tool execution denied by user. ${guidance.en}`;
  }
  if (zh) return `已拦截：${trimTrailingPunctuation(r)}。${guidance.zh}`;
  return `Tool execution denied: ${trimTrailingPunctuation(r)}. ${guidance.en}`;
}

const logger = getRootLogger();
const MAX_LIVE_TOOL_OUTPUT_BYTES = 256 * 1024;

const TRANSIENT_RETRY_TOOLS = new Set([
  'read_file',
  'search_code',
  'search_files',
  'list_directory',
  'grep',
  'web_search',
  'web_fetch',
  'codegraph_search',
  'codegraph_callers',
  'codegraph_callees',
  'codegraph_trace',
  'codegraph_impact',
  'codegraph_node',
  'codegraph_context',
  'codegraph_explore',
  'codegraph_files',
  'codegraph_status',
  'device_info',
  'device_file_read',
  'device_file_list',
  'device_temperature',
  'device_resources',
  'device_processes',
  'device_network',
  'device_cameras',
  'ros2_topic_list',
  'ros2_topic_echo',
  'ros2_topic_hz',
  'ros2_node_list',
  'ros2_service_list',
  'ros2_pkg_list',
  'mesh_list_peers',
]);

function retrySetting(raw: string | undefined, fallback: number, min: number, max = Infinity) {
  const value = Number.parseInt(raw ?? '', 10);
  return Number.isInteger(value) && value >= min && value <= max ? value : fallback;
}

const MAX_RETRY_ATTEMPTS = retrySetting(process.env.MOSS_TOOL_RETRY_MAX, 2, 0, 5);
const RETRY_BACKOFF_BASE_MS = retrySetting(process.env.MOSS_TOOL_RETRY_BACKOFF_BASE_MS, 200, 50);
const RETRY_BACKOFF_MAX_MS = retrySetting(process.env.MOSS_TOOL_RETRY_BACKOFF_MAX_MS, 5_000, 100);

/** Legacy string tools signal errors in the prefix. Later lines may be quoted logs. */
export function isStringToolFailureResult(text: string | undefined): boolean {
  if (!text) return false;
  const head = text.slice(0, 400);
  // Prefix-only failure encodings (start of the tool result).
  if (/^\s*Error:/i.test(head)) return true;
  if (/^\s*Command failed\b/i.test(head)) return true;
  // exec timeout / signal kill are marked structurally via ctx.markResultError
  // (builtin exec catch branch) — never by matching stdout text (O96).
  if (/^\s*Command blocked:/i.test(head)) return true;
  if (/^\s*Patch rejected\b/i.test(head)) return true;
  // exec non-zero exit is emitted as the first line: "exit_code: N\n..."
  if (/^\s*exit_code:\s*([1-9]\d*)\b/i.test(head)) return true;
  if (/^\s*Operation blocked by workspace policy\./i.test(head)) return true;
  // harness-tools / diagnostics structured status near the top of the result
  if (/Test Results:\s*❌/i.test(head)) return true;
  if (/Test Results:\s*⚠️\s*NO TESTS EXECUTED/i.test(head)) return true;
  if (/Verify Fix:\s*❌/i.test(head)) return true;
  if (/Verify Fix:\s*⚠️\s*NO (?:TESTS|STEPS) EXECUTED/i.test(head)) return true;
  if (/❌\s+\d+\s+FAILED\b/i.test(head)) return true;
  if (/❌\s+ISSUES FOUND\b/i.test(head)) return true;
  if (/(?:^|\n)\s*(?:Build|Typecheck|Tests):\s*❌\s*FAIL\b/i.test(head)) return true;
  // A verification command's "Result: FAIL" is its own status line near the top
  if (/(?:^|\n)\s*Result:\s*FAIL\b/i.test(head)) return true;
  // create_subagent / subagent_status / fan_out child failure banners
  if (/\[Sub-agent[^\]]*\]\s*FAILED/i.test(head)) return true;
  if (/Error:\s*\[Sub-agent/i.test(head)) return true;
  if (/Error:\s*\[fan_out_subagents\]/i.test(head)) return true;
  return false;
}

function progressiveBackoffDelay(attemptIndex: number): number {
  const computed = RETRY_BACKOFF_BASE_MS * 2 ** attemptIndex;
  const capped = Math.min(computed, RETRY_BACKOFF_MAX_MS);
  const jitter = Math.floor(Math.random() * capped * 0.5) - Math.floor(capped * 0.25);
  return Math.max(0, capped + jitter);
}

const MAX_UNKNOWN_TOOL_SUGGESTIONS = 40;

function formatAvailableToolNames(toolsForRun: Tool[]): string {
  const toolNames = [...new Set(toolsForRun.map((tool) => tool.name).filter(Boolean))].sort(
    (a, b) => a.localeCompare(b)
  );
  if (toolNames.length === 0) return '(none registered)';
  const visible = toolNames.slice(0, MAX_UNKNOWN_TOOL_SUGGESTIONS);
  const suffix =
    toolNames.length > visible.length ? ` ... (${toolNames.length - visible.length} more)` : '';
  return `${visible.join(', ')}${suffix}`;
}

function resolveMaxMissedHeartbeats(
  toolTimeoutMs: number,
  heartbeatIntervalMs: number,
  explicitMaxMissed?: number
): number {
  if (explicitMaxMissed !== undefined) return Math.max(1, explicitMaxMissed);
  const normalizedIntervalMs = Math.max(1, heartbeatIntervalMs);
  return Math.max(1, Math.ceil(toolTimeoutMs / normalizedIntervalMs));
}

function textFromStructuredContent(content: ToolContentBlock[]): string {
  const text = content
    .map((block) => {
      if (block.type === 'text') return block.text;
      if (block.type === 'resource' && typeof block.text === 'string') return block.text;
      return '';
    })
    .filter((part) => part.length > 0)
    .join('\n');
  if (text) return text;
  if (content.length > 0) {
    return `[${content.length} content block(s): ${content.map((block) => block.type).join(', ')}]`;
  }
  return '';
}

// A system error's code identifies its cause; path and dest are untrusted data
// and may themselves contain words used by the text-based classifiers.
function pathSystemError(err: unknown): { code: string; message?: string } | undefined {
  const seen = new Set<object>();
  let current = err;
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current);
    const cause = current as {
      cause?: unknown;
      code?: unknown;
      message?: unknown;
      errno?: unknown;
      syscall?: unknown;
      path?: unknown;
      dest?: unknown;
    };
    if (
      current instanceof Error &&
      typeof cause.code === 'string' &&
      typeof cause.errno === 'number' &&
      typeof cause.syscall === 'string' &&
      (typeof cause.path === 'string' || typeof cause.dest === 'string')
    ) {
      return {
        code: cause.code.toUpperCase(),
        ...(typeof cause.message === 'string' ? { message: cause.message } : {}),
      };
    }
    current = cause.cause;
  }
  return undefined;
}

type ToolFailureClassification = {
  kind: 'blocked' | 'aborted' | 'timeout' | 'failure';
  retryable: boolean;
};

function refused(reason: string | undefined, denialClass?: DenialClass, kind?: DenialKind) {
  const denial = toolDenial(denialClass, kind);
  const text = deniedToolResultText(reason?.trim(), undefined, denial?.denialClass);
  return {
    kind: 'denied' as const,
    ...(denial ? { denial } : {}),
    text,
    error: new MossError({ code: ErrorCode.TOOL_NOT_ALLOWED, message: text }),
  };
}

const changedSequence = {
  approved: false,
  decision: 'deny',
  denialClass: 'policy' as const,
  reason: 'The reviewed edit sequence changed or stopped. Review the remaining edits again.',
};

function invalidInput(text: string, message = text): ExecuteToolCallOutcome {
  return {
    kind: 'pre-blocked',
    text,
    error: new MossError({ code: ErrorCode.USER_INPUT_INVALID, message }),
  };
}

function classifyThrownToolFailure(
  err: unknown,
  rawMessage: string,
  userAborted: boolean,
  deadlineElapsed: boolean
): ToolFailureClassification {
  if (userAborted) return { kind: 'aborted', retryable: false };
  if (isMossError(err) && err.code === ErrorCode.TOOL_NOT_ALLOWED) {
    return { kind: 'blocked', retryable: false };
  }
  // abortable() can surface USER_ABORTED when our own deadline aborts its
  // signal; the observed deadline takes precedence over that derived error.
  if (deadlineElapsed) return { kind: 'timeout', retryable: true };
  if (isMossError(err) && err.code === ErrorCode.USER_ABORTED) {
    return { kind: 'aborted', retryable: false };
  }

  const systemError = pathSystemError(err);
  const systemMessage = systemError?.message;
  const systemIndex = systemMessage ? rawMessage.indexOf(systemMessage) : -1;
  // Only use the native code when its full message is present; otherwise the
  // outer message may describe an independent failure and retains precedence.
  const systemCode = systemIndex >= 0 ? systemError?.code : undefined;
  const diagnostic =
    systemMessage && systemIndex >= 0
      ? rawMessage.slice(0, systemIndex) + rawMessage.slice(systemIndex + systemMessage.length)
      : rawMessage;
  const explicitTimeout = isMossError(err) && err.code === ErrorCode.TOOL_EXECUTION_TIMEOUT;
  const isTimeout = explicitTimeout || systemCode === 'ETIMEDOUT' || /timed out/i.test(diagnostic);
  const retryable =
    !/Device connection lost/i.test(diagnostic) &&
    (explicitTimeout ||
      systemCode === 'EAGAIN' ||
      systemCode === 'EWOULDBLOCK' ||
      isTransientError(diagnostic) ||
      isTransientError(systemCode));
  return { kind: isTimeout ? 'timeout' : 'failure', retryable };
}

function policyBlockedToolResult(error: MossError): string {
  if (error.context?.unsettledMutation === true) return errorMessage(error);
  return [
    'Operation blocked by workspace policy. The tool did not inspect the target: its existence is unknown and no contents were read.',
    `Reason: ${errorMessage(error)}`,
  ].join('\n');
}

const mutationRecoveryHint =
  'The write may have taken effect. Do not repeat it. Check the original target with a read-only tool and report the evidence or gaps. Conflicting writes require user reconciliation.';

function withRecoveryHint(text: string, facts?: ObservedToolFacts): string {
  return facts?.mutationOutcome === 'unknown' && !text.includes(mutationRecoveryHint)
    ? `${text}\n${mutationRecoveryHint}`
    : text;
}

function toolTimeoutHint(dispatchedMutation: boolean): string {
  if (dispatchedMutation) return mutationRecoveryHint;
  return (
    'Narrow the call (page a file with offset/limit, shorten the command) and retry, or run long work ' +
    'with exec_background and poll it with exec_logs/exec_wait. The default per-call limit is 5 minutes.'
  );
}

export interface ToolStartGuard {
  prepare(signal: AbortSignal): Promise<void>;
  denialReason(tool: Tool): string | undefined;
  superseded(): boolean;
  allowsPriorRecovery(): boolean;
}

export interface ExecuteToolCallDeps {
  assertExecutionCurrent?: () => void;
  assertMutationAllowed?(scope?: Tool['mutationScope']): void;
  toolsForRun: Tool[];
  toolCtx: ToolContext;
  sessionKey: string;
  /** Canonical run identifier; falls back to `toolCtx.runId` for old callers. */
  runId?: string;
  /** Canonical zero-or-greater turn index; loop callers always provide it. */
  turnIndex?: number;
  toolHooks?: ToolHookRegistry;
  abortSignal: AbortSignal;
  toolTimeoutMs: number;

  enableHeartbeat: boolean;

  heartbeatIntervalMs: number;

  skipHeartbeatToolNames: ReadonlySet<string>;

  toolAbortSignalFor?: (toolCallId: string) => AbortSignal | undefined;

  enrichToolContext?: (baseCtx: ToolContext, sessionKey: string) => ToolContext;
  toolStartGuard?: ToolStartGuard;
  runtimeJudge?: RuntimeJudgeRun;

  review?: ReturnType<typeof editReview>;
  groupIndex?: number;
  checkToolApproval?: (
    call: Pick<
      ToolApprovalRequest,
      | 'abortSignal'
      | 'fileChanges'
      | 'prepareFileChanges'
      | 'prepareEditSequence'
      | 'approvedEditSequence'
    > & {
      id: string;
      name: string;
      input: unknown;
      /** Set when the executor already resolved the tool, including a late MCP tool. */
      tool?: Tool;
    }
  ) => Promise<{
    approved: boolean;
    editSequence?: EditSequence;
    decision: string;
    reason?: string;
    denialClass?: DenialClass;
    denialKind?: DenialKind;
    /** PreToolUse hook rewrite: replaces the whole tool input before execution. */
    updatedInput?: Record<string, unknown>;
  } | null>;

  push: (event: MiniAgentEvent) => void;

  registerToolInvocation?(
    id: string,
    name: string,
    mutates: boolean,
    scope?: Tool['mutationScope']
  ): () => void;

  onBeforeStartEmit?: (mutatedInput: Record<string, unknown>) => void;

  maxMissedHeartbeats?: number;
}

export async function executeOneToolCall(
  call: { id: string; name: string; input: Record<string, unknown> },
  deps: ExecuteToolCallDeps
): Promise<ExecuteToolCallOutcome> {
  try {
    return await (deps.assertExecutionCurrent
      ? withTaskExecutionGuard(deps.assertExecutionCurrent, () =>
          executeOneToolCallInner(call, deps)
        )
      : executeOneToolCallInner(call, deps));
  } catch (error) {
    if (!isTaskExecutionSupersededError(error)) throw error;
    return {
      kind: 'completed',
      text: '[Task intent superseded] Not executed or interrupted before a task commit: newer user input replaced this call.',
      isError: true,
      durationMs: 0,
      outcome: 'suppressed',
    };
  }
}

async function executeOneToolCallInner(
  call: { id: string; name: string; input: Record<string, unknown> },
  deps: ExecuteToolCallDeps
): Promise<ExecuteToolCallOutcome> {
  try {
    let tool = deps.toolsForRun.find((t) => t.name === call.name);
    if (!tool && deps.toolCtx.resolveMissingTool) {
      const resolved = await deps.toolCtx.resolveMissingTool(call.name, deps.abortSignal);
      if (resolved) tool = resolved;
    }
    if (!tool) {
      const reason = deps.toolCtx.describeMissingTool?.(call.name);
      const text =
        reason ??
        `Unknown tool: ${call.name}. Available tools: ${formatAvailableToolNames(deps.toolsForRun)}. Use only registered tool names.`;
      return {
        kind: 'unknown-tool',
        text,
        error: new MossError({ code: ErrorCode.TOOL_NOT_FOUND, message: text }),
      };
    }

    const startGuard = deps.toolStartGuard;
    deps.runtimeJudge?.setPendingTool(tool.name);
    if (startGuard) {
      await startGuard.prepare(deps.abortSignal);
      const reason = startGuard.denialReason(tool);
      if (reason) {
        return {
          kind: 'pre-blocked',
          text: reason,
          error: new MossError({ code: ErrorCode.TOOL_NOT_ALLOWED, message: reason }),
        };
      }
    }

    const schemaCheck = validateToolInputObject(tool, call.input);
    if (!schemaCheck.ok) {
      return {
        kind: 'pre-blocked',
        text: schemaCheck.message,
        commandBinding:
          schemaCheck.missing && commandBinding(tool, deps.toolCtx, schemaCheck.missing),
        error: new MossError({
          code: ErrorCode.USER_INPUT_INVALID,
          message: schemaCheck.message,
          ...(schemaCheck.filePreflight && { context: { filePreflight: true } }),
        }),
      };
    }

    const hooked = await runPreToolHookChain(call.name, schemaCheck.value, deps.sessionKey);
    if (!hooked.ok) {
      return {
        kind: 'hook-blocked',
        text: hooked.message,
        error: new MossError({ code: ErrorCode.TOOL_NOT_ALLOWED, message: hooked.message }),
      };
    }
    const globallyHookedSchemaCheck = validateToolInputObject(tool, hooked.input);
    if (!globallyHookedSchemaCheck.ok) return invalidInput(globallyHookedSchemaCheck.message);
    call.input = globallyHookedSchemaCheck.value;

    const perToolAbortSignal = deps.toolAbortSignalFor?.(call.id);
    const effectiveAbortSignal =
      combineAbortSignals(deps.abortSignal, perToolAbortSignal) ?? deps.abortSignal;
    let callToolCtx: ToolContext = {
      ...deps.toolCtx,
      approvedEditSequence: undefined,
      abortSignal: effectiveAbortSignal,
      toolCallId: call.id,
      toolCallTurn: deps.turnIndex,
    };
    if (deps.enrichToolContext) {
      callToolCtx = deps.enrichToolContext(callToolCtx, deps.sessionKey);
    }

    if (deps.toolHooks) {
      const { decision, hookName } = await deps.toolHooks.runPreHooks({
        tool,
        input: call.input,
        ctx: callToolCtx,
        sessionId: deps.sessionKey,
      });
      if (decision.action === 'block') {
        const text = `[${hookName}] ${decision.reason}`;
        return {
          kind: 'hook-blocked',
          text,
          error: new MossError({ code: ErrorCode.TOOL_NOT_ALLOWED, message: text }),
        };
      }
      if (decision.action === 'modify') {
        call.input = decision.input;
      }
    }

    // The execution-boundary schema check runs after every input-mutating
    // hook and before approval. This ensures the user approves exactly the
    // validated action that can reach the tool implementation.
    const finalSchemaCheck = validateToolInputObject(tool, call.input);
    if (!finalSchemaCheck.ok) return invalidInput(finalSchemaCheck.message);
    call.input = finalSchemaCheck.value;

    if (
      tool.metadata?.usesCommandExecution &&
      callToolCtx.requireExecutionAdapter &&
      !callToolCtx.executionAdapter
    ) {
      const text = 'Command blocked: a host execution adapter is required.';
      return {
        kind: 'pre-blocked',
        text,
        error: new MossError({ code: ErrorCode.TOOL_NOT_ALLOWED, message: text }),
      };
    }

    const effect = tool.metadata?.sideEffectClass;
    // Approval may replace the input. Neither the initial classification nor a
    // successful check before a dialog can authorize a later dispatch.
    const willMutate = (input: Record<string, unknown>) =>
      effect !== 'readonly' &&
      effect !== 'runtime_state' &&
      !(
        (effect === 'device_mutation' || effect === 'local_write') &&
        tool.isReadOnlyInvocation?.(input) === true
      );
    const checkMutation = (input: Record<string, unknown>) => {
      assertTaskExecutionCurrent();
      if (deps.assertMutationAllowed && willMutate(input))
        deps.assertMutationAllowed(tool.mutationScope);
    };
    let approvalTriggered = false;
    if (effectiveAbortSignal.aborted)
      throw new MossError({ code: ErrorCode.USER_ABORTED, message: 'Cancelled before approval' });
    checkMutation(call.input);
    if (deps.checkToolApproval) {
      const prepare = tool.prepareFileChanges;
      let approvedFileChanges: ToolContext['approvedFileChanges'];
      const prepareFileChanges =
        prepare &&
        (async (input: Record<string, unknown>) => {
          const validated = validateToolInputObject(tool, input);
          if (!validated.ok)
            throw new MossError({ code: ErrorCode.USER_INPUT_INVALID, message: validated.message });
          const changes = await abortable(
            prepare(validated.value, callToolCtx),
            effectiveAbortSignal
          );
          if (typeof changes === 'string')
            throw new MossError({
              code: ErrorCode.USER_INPUT_INVALID,
              message: changes,
              // An approval hook may propose a different target. Its failure cannot be
              // resolved by a later edit of the original model-supplied path.
              context: { filePreflight: input === call.input },
            });
          approvedFileChanges = Object.freeze(
            changes.map((change) => Object.freeze({ ...change }))
          );
          return approvedFileChanges;
        });
      const fileChanges = await prepareFileChanges?.(call.input);
      effectiveAbortSignal.throwIfAborted();
      if (prepareFileChanges) checkMutation(call.input);
      const { review, groupIndex = 0, checkToolApproval } = deps;
      const prior = review?.sequence;
      const match = () => review?.match(groupIndex, call, tool, callToolCtx, approvedFileChanges);
      const decide = (prepareEditSequence?: ToolApprovalRequest['prepareEditSequence']) =>
        abortable(
          checkToolApproval({
            ...call,
            tool,
            abortSignal: effectiveAbortSignal,
            ...(fileChanges ? { fileChanges, prepareFileChanges } : {}),
            ...(prior && { approvedEditSequence: prior }),
            ...(prepareEditSequence && { prepareEditSequence }),
          }),
          effectiveAbortSignal
        );
      let approval: Awaited<ReturnType<typeof checkToolApproval>>;
      if (prior && !match()) approval = changedSequence;
      else if (review && groupIndex === 0)
        approval = await review.offer(tool, callToolCtx, fileChanges, decide);
      else approval = await decide();
      if (approvedFileChanges) callToolCtx = { ...callToolCtx, approvedFileChanges };
      if (approval?.approved !== false && (prior || approval?.editSequence)) {
        // A host wrapper can still require consent at dispatch.
        const item = match();
        if (
          !item ||
          !approval ||
          approval.editSequence !== review?.sequence ||
          approval.updatedInput
        )
          approval = changedSequence;
        else {
          call.input = item.input;
          callToolCtx.approvedEditSequence = approval.editSequence;
          approval = null;
        }
      }
      if (approval !== null) {
        approvalTriggered = true;
        const decision = approval.decision as 'allow-once' | 'allow-always' | 'deny';
        deps.push({
          type: 'tool_approval_request',
          toolCallId: call.id,
          toolName: call.name,
          args: call.input,
        });
        deps.push({
          type: 'tool_approval_resolved',
          toolCallId: call.id,
          toolName: call.name,
          decision,
        });
        if (!approval.approved) {
          return refused(approval.reason, approval.denialClass, approval.denialKind);
        }
        // A PreToolUse hook may rewrite the whole input. The user/hook validates
        // the rewritten action, so the execution-boundary schema check runs
        // again and a rewrite that does not fit the schema is refused.
        if (approval.updatedInput) {
          const rewritten = validateToolInputObject(tool, approval.updatedInput);
          if (!rewritten.ok)
            return invalidInput(
              rewritten.message,
              `hook updatedInput rejected: ${rewritten.message}`
            );
          call.input = rewritten.value;
        }
      }
    }

    let startEmitted = false;
    const emitStart = () => {
      if (startEmitted) return;
      startEmitted = true;
      deps.onBeforeStartEmit?.(call.input);
      deps.push({
        type: 'tool_execution_start',
        toolCallId: call.id,
        toolName: call.name,
        args: call.input,
      });
    };

    const startMs = Date.now();
    let text = '';
    let errFlag = false;
    let reachedExecute = false;
    let dispatchedMutation = false;
    let processExit: ProcessExit | undefined;
    let facts: ObservedToolFacts | undefined;
    let aborted: { by: 'user' | 'timeout' } | undefined;
    let structuredBlocks: ToolContentBlock[] | undefined;
    let verification: import('./tool-types.js').ToolResult['verification'];
    let toolError: MossError | undefined;
    let waitTimeout: ToolWaitTimeout | undefined;
    let observationStarted = false;
    const observationPolicy =
      tool.metadata?.sideEffectClass === 'readonly' ? tool.metadata.taskObservation : undefined;
    const attemptTimeoutMs = observationPolicy
      ? taskObservationWaitMs(observationPolicy) + deps.toolTimeoutMs
      : deps.toolTimeoutMs;
    // O152 F9b: structured L3 result (survives output truncation).
    const protectedPathChanges: ProtectedPathChangeReport[] = [];

    const skipAgentHeartbeat = !deps.enableHeartbeat || deps.skipHeartbeatToolNames.has(call.name);

    let retriesUsed = 0;
    const eligibleForRetry =
      tool.metadata?.sideEffectClass === 'readonly' &&
      (tool.metadata.transientRetry ?? TRANSIENT_RETRY_TOOLS.has(call.name)) &&
      !approvalTriggered;

    for (let attempt = 0; attempt <= MAX_RETRY_ATTEMPTS; attempt++) {
      if (deps.abortSignal.aborted) {
        aborted = { by: 'user' };
        text = text || 'Execution error: aborted_by_user: cancelled before retry';
        errFlag = true;
        toolError = new MossError({
          code: ErrorCode.USER_ABORTED,
          message: 'Tool execution was cancelled before retry.',
        });
        break;
      }

      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      let heartbeatHandle: ReturnType<typeof setInterval> | null = null;
      let attemptErrFlag = false;
      verification = undefined;
      processExit = undefined;
      facts = undefined;
      let attemptText = '';
      let attemptTimeout = false;
      let attemptError: MossError | undefined;
      let failureClassification: ToolFailureClassification | undefined;
      const workspaceRecoveryPaths = new Set<string>();

      structuredBlocks = undefined;
      const timeoutAbortCtrl = new AbortController();
      const outputRedactor = createStreamingTextRedactor();
      let outputOpen = true;
      let outputBytes = 0;
      let outputCapped = false;
      const publishOutput = (chunk: string) => {
        if (
          !chunk ||
          !outputOpen ||
          effectiveAbortSignal.aborted ||
          timeoutAbortCtrl.signal.aborted
        )
          return;
        deps.push({
          type: 'tool_execution_progress',
          toolCallId: call.id,
          toolName: call.name,
          elapsed_sec: Math.round((Date.now() - startMs) / 1000),
          chunk,
        });
        callToolCtx.onToolOutput?.(chunk);
      };

      try {
        const toolTimeoutPromise = new Promise<never>(
          (_, reject) =>
            (timeoutHandle = setTimeout(() => {
              try {
                timeoutAbortCtrl.abort();
              } catch {}
              reject(
                new MossError({
                  code: ErrorCode.TOOL_EXECUTION_TIMEOUT,
                  message: `Tool ${call.name} timed out (${deps.toolTimeoutMs / 1000}s)`,
                  hint: toolTimeoutHint(dispatchedMutation),
                })
              );
            }, attemptTimeoutMs))
        );

        const attemptSignal =
          combineAbortSignals(effectiveAbortSignal, timeoutAbortCtrl.signal) ??
          effectiveAbortSignal;
        let structuralError = false;
        const attemptCtx: ToolContext = {
          ...callToolCtx,
          abortSignal: attemptSignal,
          onToolOutput: (chunk) => {
            if (!outputOpen || outputCapped || attemptSignal.aborted) return;
            outputBytes += Buffer.byteLength(chunk, 'utf8');
            if (outputBytes > MAX_LIVE_TOOL_OUTPUT_BYTES) {
              outputCapped = true;
              // Never slice and settle an uncertain secret at the preview cap.
              outputRedactor.reset();
              publishOutput('\n[Live output limit reached; further output omitted.]\n');
              return;
            }
            publishOutput(outputRedactor.push(chunk));
          },
          onToolWait: (toolWait) => {
            if (!outputOpen || attemptSignal.aborted) return;
            deps.push({
              type: 'tool_execution_progress',
              toolCallId: call.id,
              toolName: call.name,
              elapsed_sec: Math.round((Date.now() - startMs) / 1000),
              toolWait,
            });
            callToolCtx.onToolWait?.(toolWait);
          },
          markResultError: () => {
            structuralError = true;
          },
          reportProtectedPathChanges: (changes) => {
            protectedPathChanges.push(...changes.map((c) => ({ ...c })));
          },
          reportWorkspaceRecoveryPath: (workspacePath) => {
            workspaceRecoveryPaths.add(workspacePath);
          },
        };
        if (!skipAgentHeartbeat) {
          const heartbeatIntervalMs = Math.max(1, deps.heartbeatIntervalMs);
          const maxMissed = resolveMaxMissedHeartbeats(
            attemptTimeoutMs,
            heartbeatIntervalMs,
            deps.maxMissedHeartbeats
          );
          let beatsFired = 0;
          heartbeatHandle = setInterval(() => {
            const elapsed = Math.round((Date.now() - startMs) / 1000);
            beatsFired++;
            deps.push({
              type: 'tool_execution_progress',
              toolCallId: call.id,
              toolName: call.name,
              elapsed_sec: elapsed,
            });

            if (beatsFired >= maxMissed) {
              logger.warn(
                `[execute-tool-call] watchdog: ${call.name}(${call.id}) exceeded ${maxMissed} heartbeats — force aborting`
              );
              try {
                timeoutAbortCtrl.abort();
              } catch {}
            }
          }, heartbeatIntervalMs);
        }

        let invocationIndex = 0;
        const runInvocation = async (input: Record<string, unknown>, signal = attemptSignal) => {
          assertTaskExecutionCurrent();
          const validation = validateToolInputObject(tool, input);
          if (!validation.ok) {
            throw new MossError({
              code: ErrorCode.USER_INPUT_INVALID,
              message: validation.message,
            });
          }
          const constraint = await deps.runtimeJudge?.beforeTool(call.id, tool, validation.value);
          if (constraint)
            throw new MossError({ code: ErrorCode.TOOL_NOT_ALLOWED, message: constraint });
          if (startGuard) {
            await startGuard.prepare(signal);
            signal.throwIfAborted();
          }
          signal.throwIfAborted();
          assertTaskExecutionCurrent();
          emitStart();
          const reason =
            startGuard?.denialReason(tool) ??
            (!startGuard && deps.runtimeJudge?.deniesUnclassifiedTool()
              ? 'A new user instruction must be applied before this tool can start.'
              : undefined);
          if (reason) throw new MossError({ code: ErrorCode.TOOL_NOT_ALLOWED, message: reason });
          const rpcDeadline = AbortSignal.timeout(deps.toolTimeoutMs);
          const rpcSignal = AbortSignal.any([signal, rpcDeadline]);
          const rpcCtx: ToolContext = { ...attemptCtx, abortSignal: rpcSignal };
          const judge = deps.runtimeJudge;
          if (judge) {
            judge.noteStart(call.id);
            rpcCtx.observeApproval = async (toolName, finalInput, where) => {
              if (toolName !== tool.name || finalInput !== validation.value) return undefined;
              return judge.observeApproval(call.id, toolName, finalInput, where, rpcSignal);
            };
            rpcCtx.assessApproval = async (toolName, finalInput, where) => {
              if (toolName !== tool.name || finalInput !== validation.value) return;
              return judge.assessApproval(call.id, toolName, finalInput, where, rpcSignal);
            };
          }
          structuralError = false;
          let exit: ProcessExit | undefined;
          const observed: ObservedToolFacts = {};
          const binding = commandBinding(tool, rpcCtx);
          facts = observed;
          rpcCtx.reportExecutionFacts = (value) => {
            if (value.backgroundId) observed.backgroundId = value.backgroundId;
            if (value.target) observed.target = value.target;
            if (value.version) observed.version = value.version;
            if (value.diagnosticChecks) observed.diagnosticChecks = value.diagnosticChecks;
            if (value.changes) observed.changes = [...(observed.changes ?? []), ...value.changes];
            if (value.evidenceIds)
              observed.evidenceIds = [...(observed.evidenceIds ?? []), ...value.evidenceIds];
          };
          let reportedVerification: typeof verification;
          rpcCtx.reportVerification = (target, status) => {
            if (target) observed.verificationTarget = target;
            reportedVerification = status === 'unknown' ? undefined : status;
            judge?.noteVerification(call.id, target, status);
          };
          let unknownMutation = false;
          rpcCtx.reportProcessExit = (exitCode, timedOut) => {
            exit = { exitCode, timedOut };
            // A planned environment alone is not a dispatch fact. The host
            // can still veto the call before starting a process.
            if (binding) observed.commandBinding = binding;
            if (timedOut || exitCode === null) unknownMutation = true;
          };
          rpcSignal.throwIfAborted();
          let mutates = false;
          rpcCtx.reportUnknownMutation = () => {
            unknownMutation = true;
          };
          let settle: (() => void) | undefined;
          let dispatched = false;
          let closed = false;
          const assertOpen = () => {
            rpcSignal.throwIfAborted();
            if (closed || dispatched) {
              throw new MossError({
                code: ErrorCode.EXECUTION_STATE_INVALID,
                message: 'Tool dispatch is no longer available.',
              });
            }
          };
          const beginDispatch = () => {
            assertOpen();
            assertTaskExecutionCurrent();
            mutates = willMutate(validation.value);
            settle = deps.registerToolInvocation?.(
              toolInvocationId(deps.runId, deps.turnIndex, call.id, attempt, invocationIndex++),
              call.name,
              mutates,
              tool.mutationScope
            );
            dispatched = true;
            reachedExecute = true;
            dispatchedMutation ||= mutates;
          };
          const checkResult = (isError: boolean) => {
            if (!dispatched && !isError)
              throw new MossError({
                code: ErrorCode.EXECUTION_STATE_INVALID,
                message: 'Host tool returned without starting dispatch.',
              });
            return isError;
          };
          if (tool.dispatchBoundary === 'host') {
            rpcCtx.assertToolDispatchAllowed = () => {
              assertOpen();
              checkMutation(validation.value);
            };
            rpcCtx.assertToolDispatchAllowed();
            rpcCtx.beginToolDispatch = beginDispatch;
          } else beginDispatch();
          try {
            if (tool.executeStructured) {
              const structured = await abortable(
                tool.executeStructured(validation.value, rpcCtx),
                rpcSignal
              );
              if (structured.mutationOutcome === 'unknown') unknownMutation = true;
              structuredBlocks = structured.content;
              verification = unknownMutation
                ? undefined
                : (structured.verification ?? reportedVerification);
              return {
                text: textFromStructuredContent(structured.content),
                isError: checkResult(
                  unknownMutation ||
                    structured.isError ||
                    structuralError ||
                    !!(exit && (exit.exitCode !== 0 || exit.timedOut))
                ),
              };
            }
            const text = await abortable(tool.execute(validation.value, rpcCtx), rpcSignal);
            verification = unknownMutation ? undefined : reportedVerification;
            return {
              text,
              isError: checkResult(
                unknownMutation ||
                  structuralError ||
                  (exit ? exit.exitCode !== 0 || exit.timedOut : isStringToolFailureResult(text))
              ),
            };
          } catch (error) {
            // A host-provided device tool may throw after dispatch. Normal nonzero
            // exits and preflight refusals are returned as completed results.
            if (
              dispatched &&
              effect === 'device_mutation' &&
              !(error instanceof MossError && error.context?.deviceDispatch === 'not_started')
            )
              unknownMutation = true;
            if (rpcDeadline.aborted && !signal.aborted) {
              throw new MossError({
                code: ErrorCode.TOOL_EXECUTION_TIMEOUT,
                message: `Tool ${call.name} timed out (${deps.toolTimeoutMs / 1000}s)`,
                cause: error,
              });
            }
            throw error;
          } finally {
            closed = true;
            processExit = exit;
            // A failed observation is still an error, but cannot leave a write to reconcile.
            if (dispatched && mutates && (unknownMutation || rpcSignal.aborted))
              observed.mutationOutcome = 'unknown';
            else settle?.();
          }
        };
        const invocation = async () => {
          const initial = await runInvocation(call.input);
          if (!observationPolicy) return initial;
          const observed = await waitForTaskObservation({
            input: call.input,
            initial,
            policy: {
              ...observationPolicy,
              ...(attemptCtx.taskObservationDeadlineAt !== undefined
                ? {
                    maxWaitMs: Math.max(
                      1,
                      Math.min(
                        taskObservationWaitMs(observationPolicy),
                        attemptCtx.taskObservationDeadlineAt - Date.now()
                      )
                    ),
                  }
                : {}),
            },
            execute: runInvocation,
            signal: attemptSignal,
            onProgress: (progress) => {
              observationStarted = true;
              attemptCtx.onToolWait?.(progress);
            },
          });
          waitTimeout = observed.waitTimeout;
          if (observed.text !== initial.text && structuredBlocks) {
            structuredBlocks = [
              { type: 'text', text: observed.text },
              ...structuredBlocks.filter((block) => block.type !== 'text'),
            ];
          }
          return observed;
        };
        const executed = await Promise.race([invocation(), toolTimeoutPromise]);
        attemptText = executed.text;
        if (executed.isError) {
          attemptErrFlag = true;
          attemptError = new MossError({
            code: ErrorCode.TOOL_EXECUTION_FAILED,
            message: attemptText || `Tool ${call.name} returned an error result.`,
          });
        }
        if (!attemptSignal.aborted) publishOutput(outputRedactor.flush());
      } catch (err) {
        if (isTaskExecutionSupersededError(err)) throw err;
        if (
          err instanceof ToolSuspension &&
          tool.metadata?.canSuspend &&
          !deps.abortSignal.aborted
        ) {
          return {
            kind: 'completed',
            text: '',
            isError: false,
            durationMs: 0,
            suspendedTool: { ...err.continuation, toolCallId: call.id, toolName: call.name },
          };
        }
        const rawMessage = errorMessage(err);
        const userAborted = deps.abortSignal.aborted || !!perToolAbortSignal?.aborted;
        const deadlineElapsed = timeoutAbortCtrl.signal.aborted && !userAborted;
        failureClassification = classifyThrownToolFailure(
          err,
          rawMessage,
          userAborted,
          deadlineElapsed
        );
        if (failureClassification.kind === 'aborted') {
          aborted = { by: 'user' };
          if (isMossError(err) && err.code === ErrorCode.USER_ABORTED) {
            attemptText = `Execution error: ${rawMessage}`;
            attemptError = err;
          } else {
            attemptText = 'Execution error: aborted_by_user: cancelled during execution';
            attemptError = new MossError({
              code: ErrorCode.USER_ABORTED,
              message: 'Tool execution was cancelled by the user.',
              cause: err,
            });
          }
        } else if (failureClassification.kind === 'blocked' && isMossError(err)) {
          // Some transports obtain final consent inside execute. Only an explicit
          // refusal before execution facts exist can be treated as not dispatched.
          if (
            !processExit &&
            !Object.keys(facts ?? {}).length &&
            !verification &&
            !deadlineElapsed &&
            err.context?.denialClass === 'user'
          )
            return {
              ...refused(err.message, 'user'),
              ...(startEmitted ? { dispatched: false as const } : {}),
            };
          attemptText = policyBlockedToolResult(err);
          attemptError = err;
        } else if (failureClassification.kind === 'timeout') {
          attemptTimeout = true;
          if (deadlineElapsed) {
            attemptText = `Execution error: Tool ${call.name} timed out (${deps.toolTimeoutMs / 1000}s)`;
            attemptError =
              isMossError(err) && err.code === ErrorCode.TOOL_EXECUTION_TIMEOUT
                ? err
                : new MossError({
                    code: ErrorCode.TOOL_EXECUTION_TIMEOUT,
                    message: `Tool ${call.name} timed out (${deps.toolTimeoutMs / 1000}s)`,
                    hint: toolTimeoutHint(dispatchedMutation),
                    cause: err,
                  });
          } else {
            attemptText = `Execution error: ${rawMessage}`;
            attemptError = new MossError({
              code: ErrorCode.TOOL_EXECUTION_TIMEOUT,
              message: rawMessage,
              hint: toolTimeoutHint(dispatchedMutation),
              cause: err,
            });
          }
        } else {
          attemptText = `Execution error: ${rawMessage}`;
          attemptError = wrapAsMoss(err, ErrorCode.TOOL_EXECUTION_FAILED, {
            message: rawMessage,
          });
        }
        // B20: a failed tool result is what the model reads, so carry the
        // actionable hint (MossError.hint) into it instead of only into the
        // thrown error the user may never see. Skipped when the text already
        // contains the guidance (policy-blocked results render their own).
        if (
          isMossError(attemptError) &&
          attemptError.hint &&
          !attemptText.includes(attemptError.hint)
        ) {
          attemptText += `\n${attemptError.hint}`;
        }
        if (attemptTimeout || aborted) {
          for (const workspacePath of workspaceRecoveryPaths) {
            attemptText += `\n[worktree preserved: ${workspacePath}]`;
          }
        }
        attemptErrFlag = true;
      } finally {
        // Late callbacks from timed-out or retried tools cannot publish into
        // the next attempt. Only normal completion settles a partial line.
        outputOpen = false;
        outputRedactor.reset();
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (heartbeatHandle) clearInterval(heartbeatHandle);
      }

      if (
        attemptErrFlag &&
        eligibleForRetry &&
        !observationStarted &&
        attempt < MAX_RETRY_ATTEMPTS &&
        !aborted
      ) {
        const rawMsg = attemptText.replace(/^Execution error:\s*/, '');
        const retryable =
          failureClassification?.retryable ??
          (!/Device connection lost/i.test(rawMsg) &&
            (isTransientError(rawMsg) || isTimeoutError(rawMsg)));
        if (retryable) {
          retriesUsed++;
          const delayMs = progressiveBackoffDelay(retriesUsed - 1);
          logger.debug(
            `[execute-tool-call] retry #${retriesUsed}/${MAX_RETRY_ATTEMPTS} for ${call.name}(${call.id}) after ${delayMs}ms (progressive backoff): ${rawMsg.slice(0, 120)}`
          );

          let backoffTimer: ReturnType<typeof setTimeout> | undefined;
          let onBackoffAbort: (() => void) | undefined;
          await new Promise<void>((resolve) => {
            backoffTimer = setTimeout(resolve, delayMs);
            onBackoffAbort = () => resolve();
            deps.abortSignal.addEventListener('abort', onBackoffAbort, { once: true });
          });
          if (backoffTimer) clearTimeout(backoffTimer);
          if (onBackoffAbort) deps.abortSignal.removeEventListener('abort', onBackoffAbort);

          if (deps.abortSignal.aborted) {
            aborted = { by: 'user' };
            text = 'Execution error: aborted_by_user: cancelled during retry backoff';
            errFlag = true;
            toolError = new MossError({
              code: ErrorCode.USER_ABORTED,
              message: 'Tool execution was cancelled during retry backoff.',
              cause: attemptError,
            });
            break;
          }
          continue;
        }
      }

      if (attemptTimeout && !aborted) {
        aborted = { by: 'timeout' };
      }
      text = withRecoveryHint(attemptText, facts);
      errFlag = attemptErrFlag;
      toolError = attemptError;
      break;
    }

    emitStart();

    let postHookModified = false;
    const textBeforePostHooks = text;
    if (deps.toolHooks && (reachedExecute || !startGuard)) {
      text = await deps.toolHooks.runPostHooks({
        tool,
        input: call.input,
        result: text,
        isError: errFlag,
        durationMs: Date.now() - startMs,
        ctx: callToolCtx,
        sessionId: deps.sessionKey,
        onModified: () => {
          postHookModified = true;
        },
      });
    }

    if (errFlag && deps.toolHooks && reachedExecute) {
      text = await deps.toolHooks.runPostFailureHooks({
        tool,
        input: call.input,
        result: text,
        durationMs: Date.now() - startMs,
        ctx: callToolCtx,
        sessionId: deps.sessionKey,
        onModified: () => {
          postHookModified = true;
        },
      });
    }

    return {
      kind: 'completed',
      text,
      isError: errFlag,
      durationMs: Date.now() - startMs,
      dispatched: reachedExecute,
      ...(reachedExecute ? { mutating: dispatchedMutation } : {}),
      ...(facts ? { facts } : {}),
      ...(processExit ? { processExit } : {}),
      ...(!processExit && toolError?.code === ErrorCode.TOOL_NOT_ALLOWED
        ? { outcome: 'blocked' as const }
        : {}),
      ...(aborted ? { aborted } : {}),
      ...(verification && !aborted ? { verification } : {}),
      ...(!postHookModified && text === textBeforePostHooks && !aborted && structuredBlocks
        ? { structuredContent: structuredBlocks }
        : {}),
      ...(toolError ? { error: toolError } : {}),
      ...(protectedPathChanges.length > 0 ? { protectedPathChanges } : {}),
      ...(waitTimeout ? { waitTimeout } : {}),
    };
  } catch (err) {
    if (isTaskExecutionSupersededError(err)) throw err;
    if (
      isMossError(err) &&
      err.code === ErrorCode.TOOL_NOT_ALLOWED &&
      err.context?.unsettledMutation
    ) {
      return {
        kind: 'completed',
        text: err.message,
        outcome: 'blocked',
        dispatched: false,
        isError: true,
        durationMs: 0,
        error: err,
      };
    }
    if (isMossError(err) && err.code === ErrorCode.USER_ABORTED) {
      return {
        kind: 'completed',
        text: 'Execution error: aborted_by_user: cancelled before tool execution completed',
        isError: true,
        durationMs: 0,
        aborted: { by: 'user' },
        error: err,
      };
    }
    const text = `Execution error: ${describeError(err)}`;
    return {
      kind: 'pre-blocked',
      text,
      error: wrapAsMoss(err, ErrorCode.TOOL_EXECUTION_FAILED, { message: describeError(err) }),
    };
  }
}
