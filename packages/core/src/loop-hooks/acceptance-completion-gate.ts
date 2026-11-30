/**
 * Acceptance completion gate (robotics closed loop P0-2/P0-9): when the agent
 * defined a task contract this run, the final answer is held back until a
 * recorded acceptance verdict exists. The gate blocks at most once per run —
 * it forces the acceptance/repair loop to actually run, then lets an honest
 * failure report through instead of holding the run hostage.
 */

import type { Message } from '@rdk-moss/contracts/messages.js';
import type { AgentLoopExtensions } from '../loop/agent-loop-types.js';
import { isNudgeDisabled } from '../loop/nudges/disable.js';
import { readAcceptanceVerdict } from './acceptance-verdict-ledger.js';

/** Extract readable text from a tool_result content block. */
function toolResultText(block: { content?: unknown }): string {
  const content = block.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part && typeof part === 'object' && typeof (part as { text?: unknown }).text === 'string'
          ? (part as { text: string }).text
          : ''
      )
      .join('\n');
  }
  return '';
}

export type AcceptanceGateDecision =
  | { ok: true }
  | {
      ok: false;
      reason: string;
      correction: string;
      retryLimit: 1 | 2;
      /** Which gate held the answer (ledger `gates[]`, B155). */
      gate?: 'acceptance';
      kind: 'no-verdict' | 'unrepaired-fail';
    };

/** Tools that count as entering the diagnose → repair loop after a FAIL. */
const REPAIR_AFTER_FAIL = new Set(['record_failure', 'record_repair', 'record_evidence']);

function unrepairedFailDecision(): AcceptanceGateDecision {
  return {
    ok: false,
    gate: 'acceptance',
    kind: 'unrepaired-fail',
    reason: 'acceptance failed and the repair loop has not started',
    correction:
      'task_acceptance returned FAIL and nothing since has entered the repair loop. ' +
      'Do not end the run on the first red verdict. Record the failure (record_failure), repair the cause, ' +
      'record fresh evidence (record_evidence), then re-run task_acceptance. ' +
      'If the task genuinely cannot pass, record that failure and then report the FAIL honestly — do not claim success.',
    retryLimit: 2,
  };
}

function repairedAfterExternalFail(messages: Message[], recordedAt: number): boolean {
  const repairIds = new Set<string>();
  for (const message of messages) {
    if (
      message.role === 'assistant' &&
      message.timestamp >= recordedAt &&
      Array.isArray(message.content)
    ) {
      for (const block of message.content) {
        if (
          block.type === 'tool_use' &&
          typeof block.id === 'string' &&
          block.name &&
          REPAIR_AFTER_FAIL.has(block.name)
        ) {
          repairIds.add(block.id);
        }
      }
    }
  }
  return messages.some(
    (message) =>
      message.role === 'user' &&
      message.timestamp >= recordedAt &&
      Array.isArray(message.content) &&
      message.content.some(
        (block) =>
          block.type === 'tool_result' &&
          typeof block.tool_use_id === 'string' &&
          repairIds.has(block.tool_use_id) &&
          block.is_error !== true &&
          block.outcome !== 'error' &&
          !block.aborted
      )
  );
}

/**
 * Latest acceptance verdict, and whether a repair-path tool was invoked
 * after that FAIL result. A PASS, or a FAIL that was followed by repair
 * work, is enough to let the run finish.
 */
function acceptanceProgress(messages: Message[]): {
  outcome: 'none' | 'pass' | 'fail' | 'other';
  repairedAfterFail: boolean;
} {
  let outcome: 'none' | 'pass' | 'fail' | 'other' = 'none';
  let failedTaskId: string | undefined;
  let repairedAfterFail = false;
  const acceptanceIds = new Map<string, string | undefined>();
  const repairIds = new Map<string, string | undefined>();
  for (const message of messages) {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!block || typeof block !== 'object') continue;
      const typed = block as {
        type?: string;
        name?: string;
        id?: string;
        input?: { task_id?: unknown };
      };
      if (typed.type !== 'tool_use' || typeof typed.id !== 'string') continue;
      const taskId =
        typeof typed.input?.task_id === 'string' ? typed.input.task_id.trim() : undefined;
      if (typed.name === 'task_acceptance') acceptanceIds.set(typed.id, taskId || undefined);
      if (typed.name && REPAIR_AFTER_FAIL.has(typed.name))
        repairIds.set(typed.id, taskId || undefined);
    }
  }
  for (const message of messages) {
    if (message.role !== 'user' || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!block || typeof block !== 'object') continue;
      const typed = block as {
        type?: string;
        tool_use_id?: string;
        is_error?: boolean;
        isError?: boolean;
        outcome?: string;
        aborted?: unknown;
        _synthetic?: string;
      };
      if (typed.type !== 'tool_result' || typeof typed.tool_use_id !== 'string') continue;
      if (
        typed.aborted ||
        typed._synthetic === 'missing_tool_result' ||
        (typed.outcome !== undefined && typed.outcome !== 'ok' && typed.outcome !== 'error')
      )
        continue;
      const failed = typed.is_error === true || typed.isError === true || typed.outcome === 'error';
      if (acceptanceIds.has(typed.tool_use_id)) {
        const verdict = parseAcceptanceVerdictText(
          toolResultText(block as { content?: unknown }),
          acceptanceIds.get(typed.tool_use_id)
        );
        if (!verdict || (failed && verdict.outcome !== 'FAIL')) continue;
        outcome =
          verdict.outcome === 'PASS' ? 'pass' : verdict.outcome === 'FAIL' ? 'fail' : 'other';
        failedTaskId = verdict.taskId;
        repairedAfterFail = false;
      } else if (
        !failed &&
        outcome === 'fail' &&
        failedTaskId &&
        repairIds.get(typed.tool_use_id) === failedTaskId
      ) {
        repairedAfterFail = true;
      }
    }
  }
  return { outcome, repairedAfterFail };
}

/**
 * Pure decision: block completion only when a task contract was defined this
 * run and no acceptance verdict has been recorded since. A FAIL/PARTIAL
 * verdict counts as recorded — the agent is then expected to report that
 * failure honestly (the verdict text is in its context).
 */
export function evaluateAcceptanceCompletionGate(request: {
  messages: Message[];
  toolCallsByName: Record<string, number>;
}): AcceptanceGateDecision {
  if (isNudgeDisabled('acceptance-gate')) return { ok: true };
  if ((request.toolCallsByName['task_define'] ?? 0) === 0) {
    return { ok: true };
  }
  const progress = acceptanceProgress(request.messages);
  if (progress.outcome === 'pass' || progress.outcome === 'other') {
    return { ok: true };
  }
  if (progress.outcome === 'fail' && progress.repairedAfterFail) {
    return { ok: true };
  }
  if (progress.outcome === 'fail') {
    return unrepairedFailDecision();
  }
  return {
    ok: false,
    gate: 'acceptance',
    kind: 'no-verdict',
    reason: 'task contract defined but acceptance never evaluated',
    correction:
      'You defined a task contract (task_define). This goal is plan, then implement, then verify — ' +
      'do not stop after the plan and do not ask the user whether to continue. ' +
      'Implement the plan, record evidence with record_evidence (task_id=...), then run task_acceptance. ' +
      'If the task genuinely cannot pass (device unreachable, environment gap), the recorded FAIL verdict is the honest outcome — report it, do not claim success.',
    retryLimit: 1,
  };
}

/**
 * Per-run wrapper: the gate blocks at most once. After one correction the
 * agent may finish (with an acceptance verdict if it complied, or plainly if
 * it could not) — this never escalates into a thrown completion rejection.
 *
 * Task OS M4: with a workspaceDir the gate also consults the unified task
 * runtime — a verdict may have been recorded by the engine (or a settled
 * lifecycle phase reached) even when the message history carries no
 * task_acceptance tool result.
 */
export function createAcceptanceCompletionGate(
  options: { workspaceDir?: string } = {}
): NonNullable<AgentLoopExtensions['completionGate']> {
  let blockedNoVerdict = false;
  let blockedUnrepairedFail = false;
  return async (request) => {
    const decision = evaluateAcceptanceCompletionGate(request);
    if (!decision.ok && decision.kind === 'no-verdict') {
      const recorded = readAcceptanceVerdict(request.sessionKey, request.runId);
      if (recorded) {
        if (
          recorded.verdict !== 'fail' ||
          repairedAfterExternalFail(request.messages, recorded.recordedAt)
        ) {
          return { ok: true as const };
        }
        if (blockedUnrepairedFail) return { ok: true as const };
        blockedUnrepairedFail = true;
        return unrepairedFailDecision();
      }
    }
    if (!decision.ok && options.workspaceDir) {
      const settled = await runtimeHasSettledAcceptance(options.workspaceDir);
      if (settled) return { ok: true as const };
    }
    if (decision.ok) return decision;
    if (decision.kind === 'no-verdict') {
      if (blockedNoVerdict) return { ok: true as const };
      blockedNoVerdict = true;
      return decision;
    }
    if (blockedUnrepairedFail) return { ok: true as const };
    blockedUnrepairedFail = true;
    return decision;
  };
}

/**
 * True when the most recently updated task in the runtime has a recorded
 * acceptance verdict whose latest lifecycle state is terminal — the engine
 * (or an earlier run) already settled acceptance outside this run's context.
 */
async function runtimeHasSettledAcceptance(workspaceDir: string): Promise<boolean> {
  try {
    const { listTaskStateSnapshots } = await import('../task/task-store.js');
    const snapshots = await listTaskStateSnapshots(workspaceDir);
    if (snapshots.length === 0) return false;
    const latest = snapshots.reduce((a, b) => (b.updatedAt >= a.updatedAt ? b : a));
    return (
      latest.phase === 'accepted' || (latest.lastVerdict !== undefined && latest.phase === 'failed')
    );
  } catch {
    return false;
  }
}

/** Parse only the tool-generated header, never untrusted command output. */
export function parseAcceptanceVerdictText(
  text: string,
  taskId?: string
): { taskId: string; outcome: 'FAIL' | 'PASS' | 'PARTIAL' } | undefined {
  const match = /^Task acceptance \(([^)]*)\): (FAIL|PASS|PARTIAL)(?:\r?\n|$)/.exec(text);
  if (match) return { taskId: match[1]!, outcome: match[2] as 'FAIL' | 'PASS' | 'PARTIAL' };
  // Command verdicts carry no task ID; only attribute them to an explicit task ID.
  if (taskId && /^acceptance command failed \(exit [^\r\n)]*\)(?:\r?\n|$)/.test(text)) {
    return { taskId, outcome: 'FAIL' };
  }
  if (taskId && text === 'acceptance command exited 0') return { taskId, outcome: 'PASS' };
  return undefined;
}
