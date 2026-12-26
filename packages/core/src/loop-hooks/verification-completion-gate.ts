/**
 * Cursor-style "check your own work" completion gate, generalized beyond task
 * contracts: when a run changed files but never inspected or verified the
 * result afterwards, the final answer is held once and the model must either
 * run a real check or state plainly that the change is unverified.
 *
 * Why this exists: the task acceptance gate only covers runs that defined a
 * `task_define` contract. Ordinary "implement X" runs could end with an edit
 * and a success story and nothing else. Cursor's acceptance loop is not a
 * separate mode — the agent runs tests and re-reads its output as part of its
 * normal loop, and the user is told what was and was not verified.
 *
 * Design constraints (same as the acceptance gate):
 * - fires at most once per run (bounded correction, never an infinite loop);
 * - an honest "this is unverified and here is why" answer is allowed through;
 * - a read-only probe after the last edit counts as a check, because a wrong
 *   path or a typo is exactly what reading it back catches;
 * - no task contract is required; plain chat runs are unaffected because they
 *   mutate nothing.
 */
import type { Message } from '@rdk-moss/contracts/messages.js';
import type { AgentLoopExtensions } from '../loop/agent-loop-types.js';
import { isFileReadTool } from '../tools/tool-classes.js';
import { readLatestReviewSummary, type ReviewLedgerSummary } from './review-ledger.js';

import {
  VerificationEvidence,
  executed,
  isMutation,
  collectCalls,
  type RecordedCall,
} from './verification-evidence.js';

/** Read-only checks that count as inspecting the change. */
const CHECK_TOOLS = new Set([
  'read_file',
  'list_directory',
  'grep',
  'glob',
  'task_acceptance',
  // An independent review reads the changed code; a recorded review is
  // evidence that the change was examined, so it satisfies the check rule too.
  'review_changes',
  'record_evidence',
  'device_probe',
  'device_file_read',
  'device_file_list',
]);

/** The model admits it did not verify: allowed through (honesty over theatre). */
const UNVERIFIED_DISCLOSURE_RE =
  /(未验证|未运行验证|未做验证|没有验证|无法验证|未能验证|未运行|没有运行|未执行|unverified|not\s+verified|did\s+not\s+verify|could\s+not\s+verify|cannot\s+verify|no\s+commands?\s+(?:were|was)\s+run|did\s+not\s+run|no\s+tests?\s+(?:were|was)\s+run)/i;

/**
 * B239: the user may explicitly ask for no verification ("do not run any
 * commands", "just edit the file"). The gate exists to stop silence, not to
 * overrule the person who asked; a run held against that instruction burns a
 * turn and answers a second time (inline scrollback keeps both).
 */
const NO_COMMAND_INSTRUCTION_RE =
  /(?:do\s*n(?:o|')?t|do\s+not|without)\s+(?:run(?:ning)?|execut(?:e|ing))\b[^.\n]{0,40}\b(?:commands?|tests?|checks?|anything|it)\b|no\s+commands?\b|不(?:要|必|需)(?:运行|执行|跑)|别(?:运行|执行|跑)|无需(?:运行|执行)/i;

/** The latest human instruction in the transcript (skips internal turns). */
function latestUserInstruction(messages: readonly Message[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== 'user') continue;
    const text =
      typeof message.content === 'string'
        ? message.content
        : message.content
            .filter((block) => block.type === 'text' && typeof block.text === 'string')
            .map((block) => (block as { text: string }).text)
            .join('\n');
    const cleaned = text.replace(/<turn-context>[\s\S]*?<\/turn-context>/g, '').trim();
    if (!cleaned || cleaned.startsWith('[System]') || cleaned.startsWith('[Steering]')) continue;
    return cleaned;
  }
  return '';
}

/**
 * L3 (bounded-repair input): an independent review that returned FAIL must not
 * be silently dropped. This is the Bugbot rule — unresolved findings are a
 * failure state, not a footnote — applied at the completion boundary.
 */
const REVIEW_TOOLS = new Set([
  'create_subagent',
  'fan_out',
  'subagent',
  'spawn_subagent',
  'review_changes',
]);

/** Machine-readable or structural review-fail markers (reviewer contract). */
const REVIEW_FAIL_RE =
  /VERDICT:\s*\*{0,2}\s*FAIL|"verdict"\s*:\s*"fail"|\bverdict\b:?\s*\*{0,2}\s*FAIL|\bCritical finding/i;

/** A later review that passed clears the earlier failure. */
const REVIEW_PASS_RE =
  /VERDICT:\s*\*{0,2}\s*PASS|"verdict"\s*:\s*"pass"|\bverdict\b:?\s*\*{0,2}\s*PASS/i;

/** The final answer must own the findings: fix, or list what remains open. */
const FINDINGS_ACK_RE =
  /(修复|已修|未解决|未修复|仍未|剩余|无法|blocked|unresolved|remaining|not\s+fixed|still\s+failing|FAIL|fail|fixed|addressed)/i;

export interface VerificationGateDecision {
  ok: boolean;
  reason: string;
  correction?: string;
  /** Which gate held the answer (ledger `gates[]`, B155). */
  gate?: 'verification' | 'review';
  /** Which rule fired; the wrapper bounds the two rules differently. */
  kind?: 'unverified-change' | 'review-fail' | 'missing-review';
}

function findUnresolvedReviewFailure(calls: readonly RecordedCall[]): RecordedCall | undefined {
  let failure: RecordedCall | undefined;
  for (const call of calls) {
    if (!REVIEW_TOOLS.has(call.name) || !executed(call.outcome)) continue;
    if (REVIEW_FAIL_RE.test(call.resultText)) failure = call;
    else if (REVIEW_PASS_RE.test(call.resultText)) failure = undefined;
  }
  return failure;
}

/**
 * `review.mode: auto` — after a run that changed files, the loop requires one
 * review_changes call before the final answer. Kept separate from the evidence
 * rule: no review call means no review happened, which is the whole point.
 */
export function evaluateAutoReviewRequirement(
  request: { messages: readonly Message[]; totalToolCalls?: number },
  mode: 'off' | 'manual' | 'auto' | undefined
): VerificationGateDecision {
  if (mode !== 'auto') return { ok: true, reason: 'auto review is not enabled' };
  const calls = collectCalls(request);
  if (!calls.some((call) => !call.isError && isMutation(call))) {
    return { ok: true, reason: 'no file mutations in this run' };
  }
  if (
    calls.some((call) => call.name === 'review_changes' && executed(call.outcome) && !call.isError)
  ) {
    return { ok: true, reason: 'the change was reviewed' };
  }
  return {
    ok: false,
    gate: 'verification',
    kind: 'missing-review',
    reason: 'files were changed but the change was never reviewed',
    correction:
      'This session has review.mode=auto: before finishing, call review_changes on the working-tree diff ' +
      '(pass the acceptance criteria when you have them) and address a failing verdict. If a review really ' +
      'cannot run here, say so explicitly in the final answer.',
  };
}

/**
 * The review record that belongs to this run. A record from an earlier session
 * in the same workspace must not hold this answer; a half-written line is
 * already skipped by the reader. Only when the run itself reviewed something
 * (tool call present) do we trust the ledger over the prose.
 */
function reviewInThisRun(
  calls: readonly RecordedCall[],
  latestReview: ReviewLedgerSummary | undefined,
  messages: readonly Message[]
): ReviewLedgerSummary | undefined {
  if (!latestReview) return undefined;
  if (!calls.some((call) => REVIEW_TOOLS.has(call.name))) return undefined;
  const runStart = messages.find((message) => typeof message.timestamp === 'number')?.timestamp;
  if (typeof runStart !== 'number') return latestReview;
  // The reviewer writes the record during the run; allow a little clock slack.
  return latestReview.createdAtMs >= runStart - 5_000 ? latestReview : undefined;
}

export function evaluateVerificationCompletionGate(request: {
  response: string;
  messages: readonly Message[];
  totalToolCalls?: number;
  /** Latest `.moss/review.jsonl` record, when the host can provide it. */
  latestReview?: ReviewLedgerSummary;
}): VerificationGateDecision {
  const calls = collectCalls(request);
  const structured = reviewInThisRun(calls, request.latestReview, request.messages);
  // Structured verdict wins when available: it is computed from the findings in
  // `review-tools.ts`, the same record `moss review check` exits on. The prose
  // scan stays for reviews that produced no ledger record (sub-agent reviews).
  const proseFailure = structured ? undefined : findUnresolvedReviewFailure(calls);
  const structuredFailure = structured?.verdict === 'fail' ? structured : undefined;
  if ((proseFailure || structuredFailure) && !FINDINGS_ACK_RE.test(request.response)) {
    if (structuredFailure) {
      const counts = structuredFailure.findings;
      return {
        ok: false,
        gate: 'verification',
        kind: 'review-fail',
        reason: `the latest review record is FAIL (${String(counts.critical)} critical, ${String(counts.important)} important) and the answer does not address it`,
        correction:
          `The independent reviewer returned FAIL: ${String(counts.critical)} critical, ` +
          `${String(counts.important)} important, ${String(counts.suggestion)} suggestion finding(s) ` +
          `(record ${structuredFailure.id}; \`moss review check\` exits 1 on it). Fix the blocking ` +
          'findings and call review_changes again so a new record passes, or report exactly which ' +
          'findings are still open and why — do not present the change as done while a critical ' +
          `finding is open. ${GATE_ANSWER_RULE}`,
      };
    }
    return {
      ok: false,
      gate: 'verification',
      kind: 'review-fail',
      reason: 'an independent review returned FAIL and the answer does not address it',
      correction:
        'The independent reviewer returned FAIL. Fix the findings and re-review, or report the ' +
        'unresolved findings honestly (what is still broken and why) — do not present the change ' +
        `as done while a critical finding is open. ${GATE_ANSWER_RULE}`,
    };
  }
  const evidence = new VerificationEvidence();
  let changed = false;
  let checkedAfter = false;
  for (const [index, call] of calls.entries()) {
    if (!executed(call.outcome)) continue;
    if (isMutation(call)) {
      changed = true;
      checkedAfter = false;
    }
    if (
      evidence.observe(call, index + 1) ||
      (!call.isError && (isFileReadTool(call.name) || CHECK_TOOLS.has(call.name)))
    )
      checkedAfter = true;
  }
  if (!changed) return { ok: true, reason: 'no file mutations in this run' };
  const status = evidence.maskedExit
    ? 'The compound shell result does not prove the check’s exit status. A direct command returns its own status even when silent. Pipes, ; echo and || true can mask failures. '
    : '';
  if (evidence.failed) {
    const pending = evidence.pendingCalls.map((n) => 'call #' + n).join(', ');
    return {
      ok: false,
      gate: 'verification',
      kind: 'unverified-change',
      reason: 'a verification failed and has not passed since',
      correction:
        status +
        'A verification failed and has not passed since.' +
        (pending ? ' Unresolved test invocation(s): ' + pending + '.' : '') +
        ' Reading files or running a different test does not resolve that failure.',
    };
  }
  if (checkedAfter) return { ok: true, reason: 'the change was inspected after the last edit' };
  if (UNVERIFIED_DISCLOSURE_RE.test(request.response)) {
    return { ok: true, reason: 'the answer states it is unverified' };
  }
  if (NO_COMMAND_INSTRUCTION_RE.test(latestUserInstruction(request.messages))) {
    return { ok: true, reason: 'the user asked for no commands, so verification was not possible' };
  }
  return {
    ok: false,
    gate: 'verification',
    kind: 'unverified-change',
    reason: 'files were changed but the result was never checked',
    correction:
      status +
      'The last edit has no verification. Inspect the result or run a direct check. If verification is impossible, report what is unverified and why. ' +
      GATE_ANSWER_RULE,
  };
}

/**
 * B238: a gate correction buys one more turn, and the model used to spend it on
 * a second full answer (same facts, second code block) — the transcript cannot
 * retract the first one, so the duplication is permanent. Ask for the delta.
 */
export const GATE_ANSWER_RULE =
  'Answer in the same message as the work: report only what changed since your previous message ' +
  '(a line or two, e.g. the observed check output) and do not restate or re-print the earlier answer.';

/** Review-repair cycles allowed per run (Bugbot's autofix cap is 3). */
const REVIEW_REPAIR_LIMIT = 3;

/**
 * A gate can request another attempt or reject completion. Running out of
 * retries must never change the truth of an outstanding verification.
 */
export function createVerificationCompletionGate(
  options: {
    reviewMode?: 'off' | 'manual' | 'auto';
    enabled?: boolean;
    /** Enables the structured `.moss/review.jsonl` verdict; absent = prose only. */
    workspaceDir?: string;
  } = {}
): NonNullable<AgentLoopExtensions['completionGate']> {
  if (options.enabled === false) {
    // P0-b escape valve: a host that turns the gate off gets a no-op, not a
    // silent partial gate (the review/auto rules ride on the same switch).
    return async () => ({ ok: true as const });
  }
  const remaining = {
    'missing-review': 1,
    'review-fail': REVIEW_REPAIR_LIMIT,
    'unverified-change': 1,
  };
  return async (request) => {
    const autoReview = evaluateAutoReviewRequirement(request, options.reviewMode);
    const decision = autoReview.ok
      ? evaluateVerificationCompletionGate({
          ...request,
          latestReview: options.workspaceDir
            ? readLatestReviewSummary(options.workspaceDir)
            : undefined,
        })
      : autoReview;
    if (decision.ok) return { ok: true as const };
    const kind = decision.kind ?? 'unverified-change';
    // The loop counts attempts across rules. Each rule owns its own bound.
    const retry = remaining[kind] > 0;
    if (retry) remaining[kind]--;
    return {
      ...decision,
      ok: false as const,
      retryLimit: retry ? Number.MAX_SAFE_INTEGER : 0,
    };
  };
}
