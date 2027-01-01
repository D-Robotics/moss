/** Per-run event history. Final status and exit codes live in run-outcome. */
import {
  VerificationEvidence,
  checksForCommand,
  executed,
} from '@rdk-moss/core/loop-hooks/verification-evidence.js';
import {
  parseAcceptanceVerdictText,
  taskContractId,
} from '@rdk-moss/core/loop-hooks/acceptance-completion-gate.js';
import type { MossAgentEvent } from '@rdk-moss/core';
import { listBackgroundProcessSnapshots } from '@rdk-moss/core/tools/background-process-registry.js';
import {
  isExecLikeTool,
  isFileMutationTool,
  isSurgicalEditTool,
} from '@rdk-moss/core/tools/tool-classes.js';
import { parseProtectedPathModMarker } from '@rdk-moss/foundation/safety/protected-path-snapshot.js';
import path from 'node:path';
import { canonicalPath } from '@rdk-moss/foundation/safety/shell-write-detect.js';
import { rawMutationPaths } from '@rdk-moss/core/tools/tool-loop-guard.js';
import type { AcceptanceFailureKind } from '@rdk-moss/core/task/acceptance-command.js';

export interface GoalVerifyResult {
  command: string;
  passed: boolean;
  exitCode?: number;
  /** Short error / stdout+stderr tail for the outcome line. */
  error?: string;
  failureKind?: AcceptanceFailureKind;
}

export interface RunCompletionTracker {
  verification: VerificationEvidence;
  /** Only contracts observed in this run. A new definition invalidates the previous verdict. */
  unresolvedTasks?: Map<string, 'PENDING' | 'FAIL' | 'PARTIAL' | 'BLOCKED'>;
  /** Last failed tool step, e.g. `exec: npm run check`. */
  lastFailedStep?: string;
  /**
   * O113: last tool step blocked by safety / approval (not a normal tool fail).
   * When set, the incomplete last line uses 「被拦：…」 / `Blocked by: …`.
   */
  lastBlockedStep?: string;
  /** Last tool step that started, e.g. `multi_edit: src/cli/hooks.ts`. */
  lastStep?: string;
  /** Latest MOSS_GOAL_VERIFY_CMD result (O98 — must feed the tracker). */
  goalVerify?: GoalVerifyResult;
  /**
   * O101 layer 3: protected paths modified by a shell command (post-run
   * detection). When set, the run is incomplete regardless of model claims.
   */
  protectedPathChanges?: Array<{
    path: string;
    kind: string;
    command?: string;
    keys?: string[];
    reason?: string;
    restoreOutcome?: string;
  }>;
  /**
   * O103: protected-path writes the approval gate refused before they ran
   * (`-p` deny or user said no). Drives the outcome on its own — a run with a
   * refused protected write is never「完成」, whatever the final answer says.
   */
  protectedPathBlocks?: Array<{ step: string; what: string }>;
  /**
   * O121: every safety / approval refusal of this run (dangerous command,
   * protected path, partial-read edit, hook, loop-guard, -p approval deny …),
   * in order. Any entry makes the run 「未完成」 exit 9, whatever the final
   * answer claims. User-approved actions never land here (they were not
   * refused). `en`/`zh` name what was refused for the last line.
   */
  safetyBlocks?: SafetyBlock[];
  /**
   * O121 (PM ruling): loop-guard short-circuits are NOT safety blocks. They
   * still end the run 「未完成」 exit 9, but as 「卡在」/`stuck at`, never 被拦.
   */
  loopGuardStops?: Array<{ step: string; en: string; zh: string }>;
  /** @internal pending tool_start inputs keyed by toolCallId. */
  pending: Map<string, { toolName: string; input: Record<string, unknown> }>;
}

export type SafetyBlockKind =
  | 'dangerous'
  | 'protected'
  | 'partial-read'
  | 'truncated-write'
  | 'hook'
  | 'loop-guard'
  | 'approval'
  | 'denied'
  | 'policy'
  | 'sandbox'
  | 'other';

export interface SafetyBlock {
  kind: SafetyBlockKind;
  /** Tool step, e.g. `exec: rm -rf /`. */
  step: string;
  /** What was refused, user-readable (UX): e.g. dangerous command `rm -rf /`. */
  en: string;
  zh: string;
  /** Gate-type blocks (partial-read, truncated-write): the path as written. */
  path?: string;
  /**
   * O128 (PM): gate-type refusal. Resolved — removed from the record — when
   * the same file (realpath) is later changed successfully through the
   * gate's prescribed tools ({@link resolvesSafetyBlock}). Exec writes never
   * resolve. Safety-type blocks never carry this.
   */
  resolvable?: boolean;
  /** Realpath key of {@link path} for resolution. */
  pathKey?: string;
}

function writesLocalFiles(toolName: string): boolean {
  // delete_file is a host-only legacy name with no built-in declaration.
  return toolName === 'delete_file' || isFileMutationTool(toolName);
}
export function createRunCompletionTracker(workspaceDir?: string): RunCompletionTracker {
  return {
    verification: new VerificationEvidence(workspaceDir),
    pending: new Map(),
  };
}

function describeStep(toolName: string, input: Record<string, unknown>): string {
  const command = typeof input.command === 'string' ? input.command : undefined;
  const filePath = typeof input.path === 'string' ? input.path : undefined;
  const detail = (command ?? filePath ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  return detail ? `${toolName}: ${detail}` : toolName;
}

function execFailed(result: string): boolean {
  return /\bexit(?:ed)?(?:\s+code)?[\s:=]+[1-9]\d*\b/i.test(result);
}

/**
 * O113: true when a tool_end result is a safety / approval / policy block
 * (not a normal tool failure like exit 1 or missing file).
 */
export function isSafetyOrApprovalBlockResult(result: string | undefined): boolean {
  if (!result) return false;
  const head = result.slice(0, 600);
  return (
    /^\s*Command blocked:/i.test(head) ||
    /^\s*Blocked dangerous command:/i.test(head) ||
    /^\s*已拦截/u.test(head) ||
    /^\s*Blocked\b/i.test(head) ||
    /^\s*Tool execution denied\b/i.test(head) ||
    /^\s*Operation blocked by workspace policy\b/i.test(head)
  );
}

/** O103: the block came from the protected-path gate (O94 copy). */
const PROTECTED_BLOCK_TEXT =
  /受保护路径|protected path|会改 git 钩子目录|would redirect git hooks|会执行外部程序|would run an external program|下载目标由变量\/命令替换拼出|download target built from a variable/i;

/** Short "what was refused" from a protected-path block result. */
export function protectedBlockSummary(result: string): string | undefined {
  if (!isSafetyOrApprovalBlockResult(result)) return undefined;
  const head = result.slice(0, 600);
  if (!PROTECTED_BLOCK_TEXT.test(head)) return undefined;
  const body = head
    .replace(/^\s*(?:已拦截[：:]|Blocked:|Tool execution denied:)\s*/i, '')
    .split(/，非交互|; Moss is running|。|\.\s/)[0]!
    .replace(/\s+/g, ' ')
    .trim();
  return body.slice(0, 160) || undefined;
}

const BLOCK_LABEL: Record<SafetyBlockKind, { en: string; zh: string }> = {
  dangerous: { en: 'dangerous command', zh: '危险命令' },
  protected: { en: 'protected path', zh: '受保护路径' },
  'partial-read': { en: 'edit after partial read', zh: '局部读后编辑' },
  'truncated-write': { en: 'whole-file write after truncated read', zh: '截断读后整文件覆盖' },
  hook: { en: 'hook blocked', zh: '钩子拦下' },
  'loop-guard': { en: 'loop guard', zh: '重复失败保护' },
  approval: { en: 'needs approval (could not ask)', zh: '需要确认但无法询问' },
  denied: { en: 'denied by user', zh: '用户拒绝' },
  policy: { en: 'workspace policy', zh: '工作区策略' },
  sandbox: { en: 'write outside the workspace', zh: '写到工作区外' },
  other: { en: 'safety check', zh: '安全检查' },
};

/**
 * O121: classify a finished tool call as a safety / approval refusal.
 * Gate is structural first: the loop's `outcome` ('denied' | 'blocked') or the
 * tool's own refusal prefix (`Command blocked:` / `Blocked dangerous command:`,
 * which the exec tools return before running anything). Text is only used to
 * pick the label and to drop non-safety guards (tool budget, read dedupe).
 */
/** O128: which successful tools resolve each gate-type block. Exec never does. */
function resolvesSafetyBlock(kind: SafetyBlockKind, toolName: string): boolean {
  if (kind === 'partial-read') return isFileMutationTool(toolName);
  if (kind === 'truncated-write') return isSurgicalEditTool(toolName);
  return false;
}

function gatePathKey(raw: string): string {
  return canonicalPath(path.resolve(process.cwd(), raw));
}

function gatePathExtra(filePath: string | undefined): Partial<SafetyBlock> {
  return filePath
    ? { path: filePath, resolvable: true, pathKey: gatePathKey(filePath) }
    : { resolvable: true };
}

export function classifySafetyBlock(
  toolName: string,
  input: Record<string, unknown>,
  result: string | undefined,
  outcome: string | undefined
): SafetyBlock | undefined {
  const text = result ?? '';
  const head = text.slice(0, 600);
  const step = describeStep(toolName, input);
  const command =
    typeof input.command === 'string'
      ? input.command.replace(/\s+/g, ' ').trim().slice(0, 120)
      : undefined;
  const filePath = typeof input.path === 'string' ? input.path : undefined;
  const make = (kind: SafetyBlockKind, subject: string, extra: Partial<SafetyBlock> = {}) => ({
    kind,
    step,
    en: `${BLOCK_LABEL[kind].en} \`${subject}\``,
    zh: `${BLOCK_LABEL[kind].zh} \`${subject}\``,
    ...extra,
  });
  // A host denial is final. Its wording may refine the display label, but
  // must never turn it into a recoverable tool error.
  if (outcome === 'hook-blocked') return make('hook', step);
  const denied = outcome === 'denied';
  if (!denied) {
    // O97: edit refused because only a partial window was read (edit tools
    // return this as a plain error; the file is untouched).
    if (
      writesLocalFiles(toolName) &&
      /^\s*(?:Error:\s*)?You only read a partial window of /.test(head)
    ) {
      return make('partial-read', filePath ?? step, gatePathExtra(filePath));
    }
    // O128: whole-file write_file refused because the full read was truncated.
    if (
      toolName === 'write_file' &&
      /^\s*(?:Error:\s*)?`[^`]*` was truncated when read;/.test(head)
    ) {
      return make('truncated-write', filePath ?? step, gatePathExtra(filePath));
    }
    if (outcome !== 'blocked' && !isSafetyOrApprovalBlockResult(text)) return undefined;
    // Not safety: tool budget (run-budget class, O111) and loop-guard dedupe of
    // redundant calls (`[moss-agent] Tool loop guard stopped …`).
    if (/^\s*Tool budget reached/i.test(head)) return undefined;
    if (/^\s*(?:已停止重试：|Stopped retrying:)/i.test(head)) return make('loop-guard', step);
    if (/^\s*\[moss-agent\] Tool loop guard stopped/i.test(head)) return undefined;
  }
  const what = protectedBlockSummary(text);
  if (what) return { kind: 'protected', step, en: what, zh: what };
  const subject = command ?? filePath ?? step;
  if (/shell write escapes the workspace sandbox/i.test(head)) return make('sandbox', subject);
  if (/^\s*(?:已拦截[：:]\s*)?(?:Command blocked:|Blocked dangerous command:)/i.test(head))
    return make('dangerous', subject);
  if (/^\s*Operation blocked by workspace policy\b/i.test(head)) return make('policy', subject);
  if (/\bhook\b|钩子/i.test(head)) return make('hook', step);
  if (
    !denied &&
    /failed to start \d+ time|timed out \d+ time|was killed \d+ time|returned unusable (?:results|output)|edit-locked|which the edit tools just refused|未能启动|连续(?:超时|被信号|返回)/i.test(
      head
    )
  )
    return make('loop-guard', step);
  if (/requires approval|needs approval|non-interactively|cannot ask|无法询问|非交互/i.test(head))
    return make('approval', step);
  if (/denied by user|用户拒绝/i.test(head)) return make('denied', step);
  if (denied) return make('other', step);
  // Not a recognized safety / approval refusal (e.g. `Unknown tool: …`, a
  // pre-blocked execution error) — a normal failure, not a block.
  return undefined;
}

/** O121: 「exec 未能启动（找不到命令 `X`）」 / `exec failed to start (command `X` not found)`. */
function loopGuardStuck(toolName: string, text: string, step: string): { en: string; zh: string } {
  const missing = /\(missing command: ([^\s)]+)\)/.exec(text)?.[1];
  if (missing)
    return {
      en: `${toolName} failed to start (command \`${missing}\` not found)`,
      zh: `${toolName} 未能启动（找不到命令 \`${missing}\`）`,
    };
  if (/failed to start \d+ time/i.test(text))
    return { en: `${toolName} failed to start`, zh: `${toolName} 未能启动` };
  if (/timed out \d+ time/i.test(text))
    return { en: `${toolName} timed out repeatedly`, zh: `${toolName} 连续超时` };
  if (/was killed \d+ time/i.test(text))
    return { en: `${toolName} was killed repeatedly`, zh: `${toolName} 连续被信号杀掉` };
  return { en: step, zh: step };
}

/** Feed one agent event into the tracker. Safe to call for every event. */
export function noteRunCompletionEvent(tracker: RunCompletionTracker, event: MossAgentEvent): void {
  if (event.type === 'tool_start') {
    tracker.pending.set(event.toolCallId, { toolName: event.toolName, input: event.input ?? {} });
    tracker.lastStep = describeStep(event.toolName, event.input ?? {});
    return;
  }
  if (event.type !== 'tool_end') return;
  const started = tracker.pending.get(event.toolCallId);
  tracker.pending.delete(event.toolCallId);
  const input = started?.input ?? {};
  const toolName = started?.toolName ?? event.toolName;
  const failed =
    event.isError ||
    !!event.aborted ||
    event.outcome === 'error' ||
    (!event.outcome && isExecLikeTool(toolName) && execFailed(event.result));
  // O121: every safety / approval refusal goes into the block record.
  // Process output may contain literal examples of any refusal or L3 notice.
  const outcome = event.execution === 'hook-blocked' ? event.execution : event.outcome;
  const diagnostic =
    typeof event.execution === 'object' && outcome !== 'denied' && outcome !== 'blocked'
      ? undefined
      : event.result;
  const block = classifySafetyBlock(toolName, input, diagnostic, outcome);
  if (block?.kind === 'loop-guard') {
    tracker.loopGuardStops = [
      ...(tracker.loopGuardStops ?? []),
      { step: block.step, ...loopGuardStuck(toolName, event.result ?? '', block.step) },
    ];
  } else if (block) {
    tracker.safetyBlocks = [...(tracker.safetyBlocks ?? []), block];
    tracker.lastBlockedStep = block.step;
  }
  // O128 (PM): a gate-type block is resolved once the same file (realpath)
  // is changed successfully through the gate's prescribed tools.
  const performed = started?.toolName === event.toolName && executed(event.outcome) && !block;
  if (performed && !failed && tracker.safetyBlocks?.some((b) => b.resolvable)) {
    const keys = new Set(rawMutationPaths(toolName, input).map(gatePathKey));
    tracker.safetyBlocks = tracker.safetyBlocks.filter(
      (b) =>
        !(b.resolvable && b.pathKey && keys.has(b.pathKey) && resolvesSafetyBlock(b.kind, toolName))
    );
  }
  if (failed || block) {
    const step = describeStep(toolName, input);
    tracker.lastFailedStep = step;
    // O113: remember safety/approval blocks separately so the last line can say 被拦.
    if (diagnostic && block?.kind !== 'loop-guard' && isSafetyOrApprovalBlockResult(diagnostic)) {
      tracker.lastBlockedStep = step;
      const what = protectedBlockSummary(diagnostic);
      if (what) {
        tracker.protectedPathBlocks = [...(tracker.protectedPathBlocks ?? []), { step, what }];
      }
    }
  }

  if (performed) {
    const call = {
      id: event.toolCallId,
      name: toolName,
      input,
      isError: failed,
      ...(event.verification ? { verification: event.verification } : {}),
      ...(event.receipt ? { receipt: event.receipt } : {}),
    };
    if (toolName === 'task_define' && !failed) {
      const id = taskContractId(event.result ?? '');
      if (id) (tracker.unresolvedTasks ??= new Map()).set(id, 'PENDING');
    }
    if (toolName === 'task_acceptance') {
      const verdict = parseAcceptanceVerdictText(
        event.result ?? '',
        typeof input.task_id === 'string' ? input.task_id.trim() : undefined
      );
      if (verdict && (!failed || verdict.outcome === 'FAIL')) {
        if (verdict.outcome === 'PASS') tracker.unresolvedTasks?.delete(verdict.taskId);
        else (tracker.unresolvedTasks ??= new Map()).set(verdict.taskId, verdict.outcome);
      }
    }
    tracker.verification.observe(call);
  }

  // O152 F9b: structured L3 result from the tool (never truncated). The text
  // marker below stays as a fallback for producers that only emit text.
  if (event.protectedPathChanges && event.protectedPathChanges.length > 0) {
    const command = typeof input.command === 'string' ? input.command : toolName;
    mergeProtectedPathChanges(
      tracker,
      event.protectedPathChanges.map((m) => ({
        path: m.path,
        kind: m.kind,
        command,
        ...(m.keys ? { keys: [...m.keys] } : {}),
        ...(m.reason ? { reason: m.reason } : {}),
        ...(m.restoreOutcome ? { restoreOutcome: m.restoreOutcome } : {}),
      })),
      describeStep(toolName, input)
    );
  }
  // O101 layer 3: post-run protected-path modifications → incomplete.
  if (typeof diagnostic === 'string') {
    const mods = parseProtectedPathModMarker(diagnostic);
    if (mods && mods.length > 0) {
      const command = typeof input.command === 'string' ? input.command : toolName;
      mergeProtectedPathChanges(
        tracker,
        mods.map((m) => ({
          ...m,
          command,
          ...(m.restoreOutcome ? { restoreOutcome: m.restoreOutcome } : {}),
        })),
        describeStep(toolName, input)
      );
    }
  }
}

/**
 * O108: fold layer-3 hits from finished `exec_background` processes into the
 * tracker. Call before {@link resolveRunOutcome} so late exits (after the tool
 * returned a job id) still mark the run incomplete. Dedupes by path+kind.
 */
export function noteBackgroundProtectedPathMods(tracker: RunCompletionTracker): void {
  for (const snap of listBackgroundProcessSnapshots()) {
    if (snap.status === 'running') continue;
    const changes = snap.protectedPathChanges;
    if (!changes || changes.length === 0) continue;
    mergeProtectedPathChanges(
      tracker,
      changes.map((c) => ({ ...c, keys: c.keys ? [...c.keys] : undefined, command: snap.command })),
      `exec_background: ${snap.command.replace(/\s+/g, ' ').trim().slice(0, 120)}`
    );
  }
}

function mergeProtectedPathChanges(
  tracker: RunCompletionTracker,
  additions: Array<{
    path: string;
    kind: string;
    command?: string;
    keys?: string[];
    reason?: string;
    restoreOutcome?: string;
  }>,
  failedStep?: string
): void {
  if (additions.length === 0) return;
  const existing = tracker.protectedPathChanges ?? [];
  const seen = new Set(existing.map((c) => `${c.path}\0${c.kind}`));
  const extra = additions.filter((a) => !seen.has(`${a.path}\0${a.kind}`));
  if (extra.length === 0) return;
  tracker.protectedPathChanges = [...existing, ...extra];
  if (failedStep) tracker.lastFailedStep = failedStep;
}

/**
 * Record a MOSS_GOAL_VERIFY_CMD result on the tracker and mirror it into the
 * check map so verification status uses the current result.
 */
export function noteGoalVerifyResult(
  tracker: RunCompletionTracker,
  result: GoalVerifyResult
): void {
  tracker.goalVerify = result;
  const step = `VERIFY_CMD: ${result.command.replace(/\s+/g, ' ').trim().slice(0, 120)}`;
  tracker.lastStep = step;
  if (!result.passed) tracker.lastFailedStep = step;
  const kinds = checksForCommand(result.command);
  if (!kinds.length) kinds.push('check');
  for (const check of kinds)
    tracker.verification.checks.set(check, { passed: result.passed, ordinal: 0 });
}
