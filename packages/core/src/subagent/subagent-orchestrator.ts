import type { ContentBlock, Message, ToolExecutionReceipt } from '@rdk-moss/contracts/messages.js';
import { hasSuccessfulToolOutcome, pairToolResults } from '../task/conclusion.js';
import { isMutation } from '../loop-hooks/verification-evidence.js';
import type { SpawnToolScope } from './spawn-profile.js';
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

/** Assess the terminal child, never the claims in its report. Commands are for the host only. */
export function assessSubagentResult(
  child: Awaited<ReturnType<NonNullable<ToolContext['spawnSubagent']>>>,
  options: {
    signal?: AbortSignal;
    requireEvidence?: boolean;
    acceptReceipt?: (receipt: ToolExecutionReceipt) => boolean;
  } = {}
) {
  const { runId, sessionKey, summary, messages = [], toolResults = 0 } = child;
  const seen = new Set<string>();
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
  if (!summary?.trim() || summary.trim() === '(no output)')
    return result('child returned no summary');
  if (!messages.length || !Number.isSafeInteger(toolResults) || toolResults < 1)
    return result(
      options.requireEvidence === false && !options.acceptReceipt
        ? undefined
        : 'no successful tool receipt'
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
    for (const { call, name, result: part } of pairToolResults(calls, parts, child)) {
      const exec = name === 'exec' || name === 'device_exec';
      const input = call.input;
      const path = input?.path ?? input?.file;
      const cmd = input?.command ?? input?.cmd;
      const command = typeof cmd === 'string' ? cmd.trim() : '';
      if (!name || (exec && !command)) continue;
      const check = typeof path === 'string' && path ? name + ' ' + path : name;
      const receipt = part?.receipt;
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
        !receipt?.receiptId ||
        seen.has(receipt.receiptId) ||
        part?.outcome !== 'ok' ||
        (part.name && part.name !== name) ||
        !hasSuccessfulToolOutcome(part) ||
        (['diagnostics', 'run_tests'].includes(name) &&
          (receipt.verification ?? part.verification) !== 'passed') ||
        (options.acceptReceipt && options.acceptReceipt(receipt) !== true)
      )
        continue;
      seen.add(receipt.receiptId);
      if (exec) commands.set(command, receipt);
      else {
        checks.set(name, receipt);
        checks.set(check, receipt);
      }
    }
  }
  return result(commands.size || checks.size ? undefined : 'no successful tool receipt');
}
