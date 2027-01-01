import type { ContentBlock, Message, ToolExecutionReceipt } from '@rdk-moss/contracts/messages.js';
import { hasSuccessfulToolOutcome, pairToolResults } from '../task/conclusion.js';
import {
  analyzeVerificationCommand,
  isMutation,
  VerificationEvidence,
  verificationScope,
} from '../loop-hooks/verification-evidence.js';
import type { SpawnToolScope } from './spawn-profile.js';
import { DEFAULT_MAX_SUBAGENT_STARTS_PER_RUN } from './spawn-budget.js';
import type {
  ProtectedPathChangeReport,
  SubagentRunProgress,
  ToolContext,
} from '../tools/tool-types.js';

export interface SubAgentConfig {
  runId: string;

  parentRunId: string;

  scope: SpawnToolScope;

  task: string;

  /**
   * Prior child conversation to replay before `task`. `subagent_resume` loads
   * the persisted transcript of a finished sub-agent here, so a follow-up keeps
   * what the child already saw instead of starting from nothing.
   */
  priorMessages?: readonly Message[];

  /** Parent-relative coordination hints; not an enforced write boundary. */
  writePaths?: readonly string[];

  /**
   * Run this writable sub-agent in an isolated git worktree detached at the
   * parent's HEAD; changes come back as a lease patch the parent merges with
   * `git apply --3way` (worktree-isolation.ts). Concurrent writers cannot
   * stomp each other or the parent workspace.
   */
  worktree?: boolean;

  /** Optional exact host allowlist, always intersected with the selected scope. */
  allowedTools?: readonly string[];

  /**
   * Tools removed after the allowlist. Applies even when `allowedTools` is
   * omitted. `mcp__` entries match that prefix; `(...)` suffixes are stripped.
   */
  deniedTools?: readonly string[];

  /** Optional model override for this sub-agent (e.g. a cheaper model for
   *  exploration, a stronger model for a critical decision). The runner clones
   *  the parent's modelDef with this id; the provider routes by model id, so
   *  the sub-agent actually runs on the overridden model. Context-window
   *  re-detection for the override is a follow-up (parent's contextTokens is
   *  used as a fallback). */
  model?: string;

  /** Optional per-call system-prompt override. When set, the child agent runs
   *  with this as its system prompt instead of the parent's, used by the
   *  plan-critic to inject its critique prompt without touching parent state.
   *  When set, childSystemPromptParts is undefined (the override is a single
   *  block, not split into stable/dynamic for prefix-cache). */
  systemPromptOverride?: string;

  /** Host-trusted expert instructions appended without replacing base safety policy. */
  expertPrompt?: string;

  /** Optional context-tokens override paired with `model` (the host resolves
   *  the overridden model's context window and injects it here). Falls back to
   *  the parent's contextTokens when unset. */
  contextTokens?: number;

  maxTurns?: number;

  timeoutMs?: number;

  previousStepResult?: {
    runId: string;
    summary: string;
    success: boolean;
  };

  onProgress?: (progress: SubagentRunProgress) => void;
}

export interface SubAgentResult {
  runId: string;
  /** Full child conversation (user/assistant/tool messages), for resume. */
  messages?: readonly Message[];
  summary: string;
  toolResults: number;
  turns: number;
  durationMs: number;
  success: boolean;
  protectedPathChanges?: readonly ProtectedPathChangeReport[];
  error?: string;
  workspaceLeaseId?: string;
  workspacePath?: string;
  patchId?: string;
  patchRef?: string;
  patchDigest?: string;
  changedPaths?: readonly string[];
}

export type SubAgentRunner = (
  config: SubAgentConfig,
  signal: AbortSignal
) => Promise<SubAgentResult>;

/** Coordination hints are workspace-relative names. They never grant access. */
export function validateSubagentWritePaths(
  scope: SpawnToolScope,
  writePaths?: readonly string[],
  options: { parallel?: boolean } = {}
): string | undefined {
  if (writePaths !== undefined && !Array.isArray(writePaths)) return 'writePaths must be an array.';
  if (options.parallel && scope === 'full' && !writePaths?.length)
    return 'Parallel full-scope sub-agents require declared writePaths.';
  for (const path of writePaths ?? []) {
    if (
      typeof path !== 'string' ||
      /[\x00-\x1f:*?"<>|\\]/.test(path) ||
      path
        .split('/')
        .some((part) => !part || part !== part.trim() || ['.', '..', '~'].includes(part))
    )
      return 'writePaths must contain unambiguous workspace-relative paths using forward slashes.';
  }
}

interface FanOutAssignment {
  task: string;
  scope?: SpawnToolScope;
  expert?: string;
  writePaths?: readonly string[];
  requiredChecks?: readonly string[];
  model?: string;
  worktree?: boolean;
}

/** Keep caller order and report any work that will not start. Scheduling does
 * not acquire a host lease or replace per-tool approval. */
export function planSubagentFanOut<T extends FanOutAssignment>(
  input: readonly T[],
  options: {
    maxTasks?: number;
    maxConcurrency?: number;
    strategy?: 'auto' | 'speed' | 'balanced' | 'quality' | 'economy';
    deduplicate?: boolean;
  } = {}
) {
  const limit = Math.max(
    0,
    Math.min(
      options.maxTasks ?? DEFAULT_MAX_SUBAGENT_STARTS_PER_RUN,
      DEFAULT_MAX_SUBAGENT_STARTS_PER_RUN
    )
  );
  const eligible = input.slice(0, limit);
  const seen = new Set<string>();
  const tasks =
    options.deduplicate === false
      ? eligible
      : eligible.filter((item) => {
          const key = JSON.stringify([
            item.task.trim(),
            item.scope ?? 'explore',
            item.expert,
            item.writePaths,
            item.requiredChecks,
            item.model,
            item.worktree,
          ]);
          if (seen.has(key)) return false;
          seen.add(key);
          return true;
        });
  const writes: string[] = [];
  const conflicts = new Set<string>();
  for (const item of tasks) {
    if (item.scope !== 'full' || item.worktree) continue;
    const paths = (item.writePaths ?? []).map((entry) => entry.normalize('NFC').toLowerCase());
    for (const path of paths)
      if (
        writes.some(
          (prior) => prior === path || prior.startsWith(path + '/') || path.startsWith(prior + '/')
        )
      )
        conflicts.add(path);
    writes.push(...paths);
  }
  const n = tasks.length;
  const policies = {
    auto: [n, n <= 3 ? 1200 : 1800],
    speed: [n, 1400],
    balanced: [n <= 5 ? 3 : 4, 2000],
    quality: [n <= 6 ? 4 : 5, 2500],
    economy: [2, 1000],
  };
  const [requested, maxSummaryChars] =
    options.strategy && Object.hasOwn(policies, options.strategy)
      ? policies[options.strategy]
      : policies.auto;
  return {
    tasks,
    dropped: input.slice(limit),
    merged: eligible.length - n,
    conflicts: [...conflicts],
    concurrency: Math.max(
      0,
      Math.min(n, requested, options.maxConcurrency ?? n, conflicts.size ? 1 : n)
    ),
    maxSummaryChars,
  };
}

/** Assess the terminal child, never the claims in its report. Commands are for the host only. */
export function assessSubagentResult(
  child: Awaited<ReturnType<NonNullable<ToolContext['spawnSubagent']>>>,
  options: {
    signal?: AbortSignal;
    requireEvidence?: boolean;
    requireCheck?: boolean;
    requiredChecks?: readonly string[];
    acceptReceipt?: (receipt: ToolExecutionReceipt) => boolean;
  } = {}
) {
  const { runId, sessionKey, summary, messages = [], toolResults = 0 } = child;
  const seen = new Set<string>();
  const required = new Set(options.requiredChecks?.map((name) => name.trim()));
  const verify = options.requireCheck || required.size > 0;
  const callsByTurn = new Set<string>();
  const unresolved = new Map<string, number>();
  const commands = new Map<string, ToolExecutionReceipt>();
  const checks = new Map<string, ToolExecutionReceipt>();
  const result = (error?: string) => ({
    success: error === undefined,
    error,
    receipts: [...new Set([...commands.values(), ...checks.values()])],
    commands: [...commands.keys()],
    checks: [...checks.keys()],
  });
  if (options.signal?.aborted) return result('cancelled');
  if (!child.success || child.error) return result(child.error || summary || 'child failed');
  if (!runId?.trim() || !sessionKey?.trim()) return result('child returned no run identity');
  if (!summary?.trim()) return result('child returned no summary');
  if (!messages.length || !Number.isSafeInteger(toolResults) || toolResults < 1)
    return result(
      !verify && options.requireEvidence === false && !options.acceptReceipt
        ? undefined
        : 'no successful tool receipt'
    );

  const { matches } = verificationScope(
    messages.flatMap((m) =>
      m.role === 'user' && Array.isArray(m.content)
        ? m.content.filter(
            (p) =>
              p.type === 'tool_result' &&
              p.receipt?.runId === runId &&
              p.receipt.sessionKey === sessionKey
          )
        : []
    )
  );
  // Call ids are turn-local. A retry invalidates the earlier observation even when unanswered.
  for (const [i, message] of messages.entries()) {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    const calls = message.content.filter((b) => b.type === 'tool_use');
    const parts: ContentBlock[] = [];
    for (let j = i + 1; messages[j]?.role === 'user'; j++) {
      const blocks = messages[j].content;
      if (Array.isArray(blocks)) parts.push(...blocks.filter((b) => b.type === 'tool_result'));
    }
    // Earlier transcripts provide context, not evidence or failures for this run.
    if (
      !seen.size &&
      parts.length &&
      parts.every((part) => part.receipt && part.receipt.runId !== runId)
    )
      continue;
    for (const { call, name, result: part } of pairToolResults(calls, parts, child)) {
      const exec = name === 'exec' || name === 'device_exec';
      const native = name === 'run_tests' || name === 'diagnostics';
      const input = call.input;
      const path = input?.path ?? input?.file;
      const cmd = input?.command ?? input?.cmd;
      const command = typeof cmd === 'string' ? cmd.trim() : '';
      if (!name || (exec && !command)) continue;
      const check = typeof path === 'string' && path ? name + ' ' + path : name;
      const receipt = part?.receipt;
      if (receipt && !matches(receipt)) continue;
      if (receipt?.receiptId) {
        const callKey = JSON.stringify([receipt.turn, receipt.toolCallId]);
        if (seen.has(receipt.receiptId) || callsByTurn.has(callKey)) {
          commands.clear();
          checks.clear();
          return result('ambiguous child receipt');
        }
        seen.add(receipt.receiptId);
        callsByTurn.add(callKey);
      }
      if (
        verify &&
        (part?.aborted ||
          part?.outcome === 'denied' ||
          receipt?.denial ||
          receipt?.mutationOutcome ||
          receipt?.status === 'unknown' ||
          receipt?.status === 'denied' ||
          receipt?.status === 'cancelled')
      )
        return result('verification was interrupted or refused');
      const identity =
        verify && (exec || native)
          ? JSON.stringify([
              name === 'run_tests' && command ? 'exec' : name,
              receipt?.target,
              receipt?.taskId,
              receipt?.taskRevision,
              input?.cwd,
              command,
              path,
            ])
          : undefined;
      if (
        receipt?.mutationOutcome ||
        isMutation({ name, input: input ?? {}, receipt, isError: !!part?.is_error })
      ) {
        checks.clear();
        commands.clear();
      }
      if (exec) commands.delete(command);
      else {
        checks.delete(name);
        checks.delete(check);
      }
      if (
        typeof receipt?.receiptId !== 'string' ||
        !receipt.receiptId.trim() ||
        part?.outcome !== 'ok' ||
        (part.name && part.name !== name) ||
        !hasSuccessfulToolOutcome(part) ||
        receipt.backgroundId ||
        receipt.errorCode ||
        (native && (receipt.verification ?? part.verification) !== 'passed') ||
        (options.acceptReceipt && options.acceptReceipt(receipt) !== true)
      ) {
        if (identity) unresolved.set(identity, receipt?.turn ?? Infinity);
        continue;
      }
      if (verify && (exec || native)) {
        const evidence = new VerificationEvidence();
        const observed = evidence.observe({
          id: receipt.toolCallId,
          name,
          input: exec ? { ...input, command } : (input ?? {}),
          outcome: part.outcome,
          verification: part.verification,
          receipt,
          isError: false,
        });
        const customExit =
          exec &&
          required.has(command) &&
          receipt.exitCode === 0 &&
          !analyzeVerificationCommand(command).discovery;
        if (
          evidence.maskedExit ||
          evidence.gaps.size ||
          evidence.failed ||
          input?.run_in_background === true ||
          input?.background === true ||
          (name === 'run_tests' && command && (input?.file || input?.suite))
        ) {
          if (identity) unresolved.set(identity, receipt.turn);
          continue;
        }
        if ((!observed || !evidence.checks.size) && !customExit) continue;
      }
      if (identity && (unresolved.get(identity) ?? Infinity) < receipt.turn)
        unresolved.delete(identity);
      if (exec || (name === 'run_tests' && command)) commands.set(command, receipt);
      if (!exec) {
        checks.set(name, receipt);
        checks.set(check, receipt);
      }
    }
  }
  if (verify) {
    if (unresolved.size) return result('unresolved verification attempt');
    const passed = new Set(commands.keys());
    for (const [key, receipt] of checks)
      if (receipt.toolName === 'run_tests' || receipt.toolName === 'diagnostics') passed.add(key);
    if (!passed.size || [...required].some((name) => !passed.has(name)))
      return result('missing required check receipt');
  }
  return result(commands.size || checks.size ? undefined : 'no successful tool receipt');
}
