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

// Only definitions issued in this run create obligations. Redefining an ID
// invalidates that ID's verdict, without discarding the other open contracts.
function acceptanceProgress(request: GateInput, bound?: string, externalFailAt?: number) {
  const calls = new Map<string, { name: string; taskId?: string; timestamp: number }>();
  type State = { outcome?: 'PASS' | 'FAIL' | 'PARTIAL' | 'BLOCKED'; repaired?: boolean };
  const states = new Map<string, State>();
  const definitions: string[] = [];
  const externalRepairs = new Set<string>();
  for (const { role, content, timestamp } of request.messages) {
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (role === 'assistant' && block.type === 'tool_use' && block.id && block.name) {
        const id = block.input?.task_id;
        calls.set(block.id, {
          name: block.name,
          taskId: typeof id === 'string' ? id.trim() : undefined,
          timestamp,
        });
        continue;
      }
      if (role !== 'user' || block.type !== 'tool_result' || !block.tool_use_id) continue;
      const call = calls.get(block.tool_use_id);
      calls.delete(block.tool_use_id);
      if (
        !call ||
        block.aborted ||
        block._synthetic ||
        (block.outcome && !['ok', 'error'].includes(block.outcome))
      )
        continue;
      const error =
        block.is_error ||
        block.outcome === 'error' ||
        ('isError' in block && block.isError === true);
      if (call.name === 'task_define') {
        const id = bound || call.taskId || (!error && taskContractId(toolResultText(block))) || '';
        definitions.push(id);
        states.set(id, {});
      } else if (call.name === 'task_acceptance') {
        const result = parseAcceptanceVerdictText(toolResultText(block), call.taskId || bound);
        if (!result || (error && result.outcome !== 'FAIL')) continue;
        states.set(result.taskId, { outcome: result.outcome });
        if (states.has('') && !states.get('')?.outcome) states.set('', { outcome: result.outcome });
      } else if (!error && REPAIR_AFTER_FAIL.has(call.name)) {
        const id = call.taskId || bound || '';
        const state = states.get(id);
        if (state?.outcome === 'FAIL') state.repaired = true;
        if (
          externalFailAt !== undefined &&
          call.timestamp >= externalFailAt &&
          timestamp >= externalFailAt
        )
          externalRepairs.add(id);
      }
    }
  }
  const active = [...new Set(definitions.slice(-request.toolCallsByName.task_define!))];
  // A host may retain the verdict but have compacted the definition.
  if (!active.length) active.push(bound || (states.size === 1 ? [...states.keys()][0]! : ''));
  return active.map((id) => ({
    id,
    outcome: states.get(id)?.outcome,
    repaired: states.get(id)?.repaired || externalRepairs.has(id),
  }));
}

type GateInput = { messages: Message[]; toolCallsByName: Record<string, number> };
export function evaluateAcceptanceCompletionGate(request: GateInput): AcceptanceGateDecision {
  return decide(request);
}

function decide(
  request: GateInput,
  bound?: string,
  recorded?: ReturnType<typeof readAcceptanceVerdict>
): AcceptanceGateDecision {
  if (isNudgeDisabled('acceptance-gate') || !request.toolCallsByName.task_define)
    return { ok: true };
  const progress = acceptanceProgress(
    request,
    bound,
    recorded?.verdict === 'fail' ? recorded.recordedAt : undefined
  );
  // A run-scoped host receipt has no task ID. It cannot cover multiple tasks.
  const missing: string[] = [];
  let unrepaired = false;
  for (const { id, outcome, repaired } of progress) {
    const verdict =
      outcome?.toLowerCase() ?? (progress.length === 1 ? recorded?.verdict : undefined);
    if (!verdict) missing.push(id);
    if (verdict === 'fail' && !repaired) unrepaired = true;
  }
  if (!missing.length) return unrepaired ? unrepairedFailDecision() : { ok: true };
  return {
    ok: false,
    gate: 'acceptance',
    kind: 'no-verdict',
    reason: 'task contract defined but acceptance never evaluated',
    correction:
      'A task was defined without an acceptance verdict. Run task_acceptance for that task and report its actual result.' +
      (missing.some(Boolean) ? ' Missing task IDs: ' + missing.filter(Boolean).join(', ') : ''),
    retryLimit: 1,
  };
}

export function createAcceptanceCompletionGate(
  options: { workspaceDir?: string; taskId?: string } = {}
): NonNullable<AgentLoopExtensions['completionGate']> {
  const held = new Set<string>();
  return async (request) => {
    const decision = decide(
      request,
      options.taskId,
      readAcceptanceVerdict(request.sessionKey, request.runId)
    );
    if (decision.ok) return decision;
    if (options.workspaceDir && options.taskId) {
      const { getTaskStateSnapshot } = await import('../task/task-store.js');
      const state = await getTaskStateSnapshot(options.workspaceDir, options.taskId);
      if (
        state?.phase === 'accepted' ||
        state?.phase === 'blocked' ||
        (state?.phase === 'failed' && state.lastVerdict)
      )
        return { ok: true };
    }
    if (held.has(decision.kind)) return { ...decision, retryLimit: 0 };
    held.add(decision.kind);
    return decision;
  };
}

export function taskContractId(text: string): string | undefined {
  return /^Task contract (\S+) /.exec(text)?.[1];
}

/** Parse only the tool-generated header, never untrusted command output. */
export function parseAcceptanceVerdictText(
  text: string,
  taskId?: string
): { taskId: string; outcome: 'FAIL' | 'PASS' | 'PARTIAL' | 'BLOCKED' } | undefined {
  const match = /^Task acceptance \(([^)]*)\): (FAIL|PASS|PARTIAL)(?:\r?\n|$)/.exec(text);
  const blocked =
    /^Task acceptance \(([^)]*)\): BLOCKED — (?:acceptance_timeout|acceptance_command_unavailable|workspace_unconfirmed)(?:\r?\n|$)/.exec(
      text
    );
  if (blocked && (!taskId || blocked[1] === taskId))
    return { taskId: blocked[1]!, outcome: 'BLOCKED' };
  if (match && (!taskId || match[1] === taskId))
    return { taskId: match[1]!, outcome: match[2] as 'FAIL' | 'PASS' | 'PARTIAL' };
  // Command verdicts carry no task ID; only attribute them to an explicit task ID.
  if (taskId && /^acceptance command failed \(exit [^\r\n)]*\)(?:\r?\n|$)/.test(text)) {
    return { taskId, outcome: 'FAIL' };
  }
  if (taskId && text === 'acceptance command exited 0') return { taskId, outcome: 'PASS' };
  return undefined;
}
