/**
 * Plan-mode end protocol (backlog B04).
 *
 * Cursor/Claude Code make "this turn submits an approvable plan" a hard
 * contract: the turn ends with `ExitPlanMode` (or a concrete question), not
 * with prose asking "shall I proceed?". Moss had the `exit_plan` tool and its
 * version fingerprint, but nothing required it: a plan-mode turn that read a
 * file and then answered in prose ended with no submitted plan, so the user had
 * nothing to approve and the TUI's approval receipt had to invent a fallback
 * version hash.
 *
 * The rule is deliberately narrow, mirroring the acceptance gates:
 * - only in plan mode;
 * - only for turns that did real work (`totalToolCalls > 0`), so plain
 *   read-only questions and greetings are never forced into a fake plan;
 * - a submitted `exit_plan` (or a question awaiting the user) satisfies it;
 * - fires at most once per run — bounded correction, never a loop.
 */
import type { Message } from '@rdk-moss/contracts/messages.js';
import type { AgentLoopExtensions } from '../loop/agent-loop-types.js';

import { collectCalls } from './verification-evidence.js';

export interface PlanEndProtocolDecision {
  ok: boolean;
  reason: string;
  correction?: string;
  /** Which gate held the answer (ledger `gates[]`, B155). */
  gate?: 'plan';
  kind?: 'missing-plan';
}

/** Contract text shared by the prompt layer and the gate correction. */
export const PLAN_END_CORRECTION =
  'Plan mode requires an approvable plan before the turn ends. Restate the plan concisely and call ' +
  'exit_plan with its one-paragraph summary so the user can approve that specific version — do not just ' +
  'ask "shall I proceed?" in prose, and do not edit files. If a decision is genuinely required from the ' +
  'user before a plan exists, ask one concrete question instead.';

export function evaluatePlanEndProtocol(
  request: { messages: readonly Message[]; totalToolCalls: number },
  planMode: boolean
): PlanEndProtocolDecision {
  if (!planMode) return { ok: true, reason: 'not in plan mode' };
  if (request.totalToolCalls === 0) {
    return { ok: true, reason: 'no tool work happened, so there is no plan to submit' };
  }
  const calls = collectCalls(request);
  if (calls.some((call) => call.name === 'exit_plan' && !call.isError)) {
    return { ok: true, reason: 'the plan was submitted with exit_plan' };
  }
  // A concrete question awaiting the user is the other legitimate ending.
  if (calls.some((call) => call.name === 'ask_user_question' && !call.isError)) {
    return { ok: true, reason: 'the turn ended by asking the user' };
  }
  return {
    ok: false,
    gate: 'plan',
    kind: 'missing-plan',
    reason: 'plan mode did real work but never submitted the plan',
    correction: PLAN_END_CORRECTION,
  };
}

export function createPlanCompletionGate(options: {
  planModeActive: () => boolean;
}): NonNullable<AgentLoopExtensions['completionGate']> {
  let held = false;
  return async (request) => {
    const decision = evaluatePlanEndProtocol(request, options.planModeActive());
    if (decision.ok) return { ok: true as const };
    const retryLimit = held ? 0 : Number.MAX_SAFE_INTEGER;
    held = true;
    return { ...decision, ok: false as const, retryLimit };
  };
}
