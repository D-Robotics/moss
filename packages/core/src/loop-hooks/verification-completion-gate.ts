/**
 * Ordinary chat leaves completion to the model. A failed check can prompt
 * one correction without erasing the answer. Device checks still require
 * evidence for acceptance. Only strict runs can withhold the final report.
 */
import type { Message } from '@rdk-moss/contracts/messages.js';
import type { AgentLoopExtensions } from '../loop/agent-loop-types.js';
import { pendingCommandCheck } from '../task/acceptance-authority.js';
import {
  compiledDeviceEdits,
  confirmedDeviceWrite,
  inspectedDeviceOperation,
  verifiedDownload,
} from './device-inspection.js';
import { isFileReadTool } from '../tools/tool-classes.js';
import { readLatestReviewSummary, type ReviewLedgerSummary } from './review-ledger.js';

import {
  VerificationEvidence,
  executed,
  isMutation,
  collectCalls,
  successfulReceipt,
  verificationScope,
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
  /(?:do\s*n(?:o|')?t|do\s+not|without)\s+(?:run(?:ning)?|execut(?:e|ing))\b[^.\n]{0,40}\b(?:commands?|tests?|checks?|anything|it)\b|no\s+commands?\b|(?:不(?:要|必|需)|(?<!分)别|无需)(?:运行|执行|跑)/i;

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
  kind?: 'unverified-change' | 'review-fail' | 'missing-review' | 'failed-check';
}

function hold(
  kind: NonNullable<VerificationGateDecision['kind']>,
  reason: string,
  correction: string
): VerificationGateDecision {
  return { ok: false, gate: 'verification', kind, reason, correction };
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
  return autoReview(collectCalls(request));
}

function autoReview(calls: RecordedCall[]): VerificationGateDecision {
  if (!calls.some((call) => !call.isError && isMutation(call))) {
    return { ok: true, reason: 'no file mutations in this run' };
  }
  if (calls.some((call) => call.name === 'review_changes' && !call.isError)) {
    return { ok: true, reason: 'the change was reviewed' };
  }
  return hold(
    'missing-review',
    'files were changed but the change was never reviewed',
    'This session has review.mode=auto: before finishing, call review_changes on the working-tree diff ' +
      '(pass the acceptance criteria when you have them) and address a failing verdict. If a review really ' +
      'cannot run here, say so explicitly in the final answer.'
  );
}

interface GateRequest {
  runId?: string;
  sessionKey?: string;
  response: string;
  taskIntentBinding?: { revision: number };
  taskId?: string;
  messages: readonly Message[];
  workspaceDir?: string;
  totalToolCalls?: number;
  /** Latest `.moss/review.jsonl` record, when the host can provide it. */
  latestReview?: ReviewLedgerSummary;
}

/** Only trust a review record when this run invoked the reviewer. */
function reviewFailure(
  calls: readonly RecordedCall[],
  request: GateRequest,
  options?: GateOptions
): ReviewLedgerSummary | 'prose' | undefined {
  const reviews = calls.filter((call) => REVIEW_TOOLS.has(call.name));
  if (!reviews.length) return;
  // Structured verdict wins when available. Allow clock slack for the
  // record written during this run, never trust an older review.
  const review = options
    ? options.workspaceDir && readLatestReviewSummary(options.workspaceDir)
    : request.latestReview;
  if (review) {
    const start = request.messages.find(
      (message) => typeof message.timestamp === 'number'
    )?.timestamp;
    if (start === undefined || review.createdAtMs >= start - 5_000)
      return review.verdict === 'fail' ? review : undefined;
  }
  // Sub-agent reviews may have only prose. The newest explicit verdict wins.
  for (let i = reviews.length - 1; i >= 0; i--) {
    const call = reviews[i]!;
    if (!executed(call.outcome)) continue;
    if (REVIEW_FAIL_RE.test(call.resultText)) return 'prose';
    if (REVIEW_PASS_RE.test(call.resultText)) return;
  }
}

export function evaluateVerificationCompletionGate(request: GateRequest): VerificationGateDecision {
  return evaluateGate(request);
}

function inScope(call: RecordedCall, request: GateRequest) {
  const r = call.receipt;
  return (
    !!r &&
    (!request.runId || r.runId === request.runId) &&
    (!request.sessionKey || r.sessionKey === request.sessionKey)
  );
}

function modelCompletion(
  calls: RecordedCall[],
  ledger: VerificationEvidence,
  request: GateRequest
) {
  const failed = ledger.pendingCalls.flatMap((n) => {
    const call = calls[n - 1];
    const r = call?.receipt;
    if (
      !r?.dispatched ||
      !inScope(call, request) ||
      r.toolCallId !== call.id ||
      r.toolName !== call.name ||
      r.backgroundId ||
      !['succeeded', 'failed'].includes(r.status)
    )
      return [];
    if (r.exitCode != null && r.exitCode !== 0)
      return ['call #' + n + ' (exit ' + r.exitCode + ')'];
    return r.verification === 'failed' ? ['call #' + n + ' (failed check)'] : [];
  });
  if (
    !failed.length ||
    calls.some(
      (c) => c.outcome === 'denied' || c.receipt?.denial || c.receipt?.status === 'cancelled'
    )
  )
    return { ok: true, reason: 'ordinary chat completion' };
  return hold(
    'failed-check',
    'a measured check failed',
    'Unresolved checks: ' +
      failed.join(', ') +
      '. Use the tool errors to decide whether to repair and retest or explain the remaining failure. Do not repeat side effects.'
  );
}

/** A missing inspection can be repaired by reading the changed files. Only
 * name paths observed in this run, never guesses from shell code or output. */
function inspectionCorrection(edits: readonly RecordedCall[], request: GateRequest) {
  const local = new Set<string>();
  const device = new Set<string>();
  const onDevice = (call: RecordedCall) =>
    call.name === 'device_file_write' || call.name === 'device_exec';
  for (const call of edits) {
    const r = call.receipt;
    if (
      !r?.mutating ||
      !r.receiptId ||
      r.toolCallId !== call.id ||
      r.toolName !== call.name ||
      !r.runId ||
      !r.sessionKey ||
      !inScope(call, request) ||
      call.isError ||
      call.outcome !== 'ok' ||
      !successfulReceipt(r)
    )
      continue;
    for (const file of r.changes ?? []) {
      if (
        !file.afterVersion ||
        !file.path ||
        file.path.length > 512 ||
        local.size + device.size >= 12
      )
        continue;
      if (
        file.kind === 'device_write' &&
        r.target &&
        call.name === 'device_file_write' &&
        file.path === call.input.path
      )
        device.add(file.path);
      else if (!onDevice(call) && (file.kind === 'create' || file.kind === 'update'))
        local.add(file.path);
    }
  }
  const list = (paths: Set<string>) =>
    paths.size ? ' including ' + JSON.stringify([...paths]) + '.' : '.';
  return [
    'The last edit has no verification.',
    edits.some((call) => !onDevice(call)) &&
      'Read back each changed local file with read_file' + list(local),
    edits.some(onDevice) &&
      'On the same device, read back each changed file with device_file_read' + list(device),
    'For tests, run the suite directly with a complete report. Inline commands do not establish test coverage.',
    'Do not repeat writes or transfers. If verification is impossible, report what is unverified and why.',
  ]
    .filter(Boolean)
    .join(' ');
}

function evaluateGate(request: GateRequest, options?: GateOptions): VerificationGateDecision {
  const recorded = collectCalls(request);
  if (options?.reviewMode === 'auto') {
    const decision = autoReview(recorded);
    if (!decision.ok) return decision;
  }
  const scope = verificationScope(recorded, request.taskIntentBinding?.revision);
  const calls = recorded.filter((call) => scope.matches(call.receipt));
  const failure = reviewFailure(calls, request, options);
  if (failure && !FINDINGS_ACK_RE.test(request.response)) {
    if (failure !== 'prose') {
      const counts = failure.findings;
      return hold(
        'review-fail',
        `the latest review record is FAIL (${String(counts.critical)} critical, ${String(counts.important)} important) and the answer does not address it`,
        `The independent reviewer returned FAIL: ${String(counts.critical)} critical, ` +
          `${String(counts.important)} important, ${String(counts.suggestion)} suggestion finding(s) ` +
          `(record ${failure.id}; \`moss review check\` exits 1 on it). Fix the blocking ` +
          'findings and call review_changes again so a new record passes, or report exactly which ' +
          'findings are still open and why — do not present the change as done while a critical ' +
          'finding is open.'
      );
    }
    return hold(
      'review-fail',
      'an independent review returned FAIL and the answer does not address it',
      'The independent reviewer returned FAIL. Fix the findings and re-review, or report the ' +
        'unresolved findings honestly (what is still broken and why) — do not present the change ' +
        'as done while a critical finding is open.'
    );
  }
  // Verification on a board cannot recover a masked local exit (or vice versa).
  const { workspaceDir, taskId } = options ?? request;
  const local = new VerificationEvidence(workspaceDir);
  const devices = new Map<string | undefined, VerificationEvidence>();
  let inspected = false;
  const pendingEdits: RecordedCall[] = [];
  let changed = false;
  for (const [index, call] of calls.entries()) {
    if (!executed(call.outcome)) continue;
    let evidence = local;
    if (call.name === 'device_exec' || call.name === 'device_file_write') {
      const target = call.receipt?.target;
      evidence = devices.get(target) ?? new VerificationEvidence();
      devices.set(target, evidence);
    }
    // A checked download or an observed diagnostic output is not another source edit.
    // Preserve the outstanding check for any earlier, unrelated change.
    const receipt = call.receipt;
    const inRun = inScope(call, request);
    if (
      inRun &&
      receipt &&
      receipt.status === 'not_executed' &&
      !receipt.dispatched &&
      !receipt.mutationOutcome &&
      receipt.toolName === call.name &&
      receipt.toolCallId === call.id
    )
      continue;
    if (inRun && verifiedDownload(call)) {
      inspected = true;
      continue;
    }
    const mutation = isMutation(call);
    if (mutation && inRun && inspectedDeviceOperation(call, calls.slice(index + 1))) {
      inspected = true;
      // A compound shell may ALSO contain a failed or obscured test.
      evidence.observe(call, index + 1, mutation);
      continue;
    }
    if (mutation) {
      pendingEdits.push(call);
      changed = true;
    }
    if (
      evidence.observe(call, index + 1, mutation) ||
      (inRun && compiledDeviceEdits(pendingEdits, call)) ||
      (!call.isError && (isFileReadTool(call.name) || CHECK_TOOLS.has(call.name)))
    )
      pendingEdits.length = 0;
  }
  const ledgers = [local, ...devices.values()];
  const missing = ledgers.filter((entry) => entry.gaps.size);
  const deviceCheck = [...devices.values()].some((entry) => entry.failed || entry.gaps.size);
  // An earlier failure must not request a replay after a later dispatch lost
  // its result. The conclusion retains the unknown outcome.
  if (
    options?.modelDecides &&
    calls.some((call) => {
      const r = call.receipt;
      return (
        call.name.startsWith('device_') &&
        r?.dispatched &&
        inScope(call, request) &&
        r.toolCallId === call.id &&
        r.toolName === call.name &&
        (r.status === 'unknown' || r.mutationOutcome === 'unknown')
      );
    })
  )
    return { ok: true, reason: 'device outcome unknown; do not retry' };
  if (
    options?.modelDecides &&
    !deviceCheck &&
    !pendingEdits.some(
      (call) =>
        call.name.startsWith('device_') && !(inScope(call, request) && confirmedDeviceWrite(call))
    ) &&
    !calls.some((call) => call.name === 'task_define' && !call.isError)
  )
    return modelCompletion(calls, local, request);
  if (!changed && !missing.length && !inspected && !deviceCheck)
    return { ok: true, reason: 'no file mutations in this run' };
  const maskedExit = ledgers.some((entry) => entry.maskedExit);
  const status = maskedExit
    ? 'The compound shell result does not prove the check’s exit status. Run just the check in the original working directory, with no redirection, pipe, echo, tail, semicolon or || true. The tool captures output and exit status itself. '
    : '';
  const unverified = (reason: string, correction: string) =>
    hold('unverified-change', reason, status + correction);
  if (ledgers.some((entry) => entry.failed)) {
    const pending = ledgers
      .flatMap((entry) => entry.pendingCalls)
      .map((n) => {
        const call = calls[n - 1];
        const label = 'call #' + n;
        if (call?.name !== 'device_exec') return label;
        const r = call.receipt;
        const measured =
          r?.dispatched &&
          inScope(call, request) &&
          r.toolCallId === call.id &&
          r.toolName === call.name &&
          r.status === 'failed' &&
          r.exitCode != null;
        return label + ' (device)' + (measured ? ' exit ' + r.exitCode : '');
      })
      .join(', ');
    return unverified(
      'a verification failed and has not passed since',
      'A verification failed and has not passed since.' +
        (pending ? ' Unresolved checks: ' + pending + '.' : '') +
        ' After fixing the cause, rerun the failing check on the same target as a standalone command. Do not replay setup or mutations. Reading files or running a different test does not resolve that failure.'
    );
  }
  if (!changed && inspected && !missing.length)
    return { ok: true, reason: 'device operation inspected; no outstanding edit' };
  if (!pendingEdits.length && !missing.length)
    return { ok: true, reason: 'the change was inspected after the last edit' };
  if (!maskedExit && !missing.length && pendingCommandCheck(workspaceDir, taskId))
    return { ok: true, reason: 'the task runtime will verify this edit' };
  if (UNVERIFIED_DISCLOSURE_RE.test(request.response)) {
    return { ok: true, reason: 'the answer states it is unverified' };
  }
  if (NO_COMMAND_INSTRUCTION_RE.test(latestUserInstruction(request.messages))) {
    return { ok: true, reason: 'the user asked for no commands, so verification was not possible' };
  }
  if (missing.length) {
    const checks = missing.map(
      (entry) =>
        (entry === local ? 'local workspace' : 'device') +
        ': ' +
        [...entry.missingChecks].join(', ')
    );
    return unverified(
      'a check lacks an independent exit status or a complete report',
      'Missing direct checks (' +
        checks.join('; ') +
        '). Reading logs with read_file cannot recover a process exit. Rerun only those checks on their original targets as standalone commands with complete reports. Do not repeat setup, writes or transfers.'
    );
  }
  return unverified(
    'files were changed but the result was never checked',
    inspectionCorrection(pendingEdits, request)
  );
}

/** Review-repair cycles allowed per run (Bugbot's autofix cap is 3). */
const REVIEW_REPAIR_LIMIT = 3;

interface GateOptions {
  modelDecides?: boolean;
  turnLimit?: number;
  reviewMode?: 'off' | 'manual' | 'auto';
  enabled?: boolean;
  taskId?: string;
  /** Enables the structured `.moss/review.jsonl` verdict; absent = prose only. */
  workspaceDir?: string;
}

/** Releasing an advisory correction leaves the failed receipt in the verdict. */
export function createVerificationCompletionGate(
  options: GateOptions = {}
): NonNullable<AgentLoopExtensions['completionGate']> {
  if (options.enabled === false) {
    // P0-b escape valve: a host that turns the gate off gets a no-op, not a
    // silent partial gate (the review/auto rules ride on the same switch).
    return async () => ({ ok: true as const });
  }
  const remaining = {
    'failed-check': 1,
    'missing-review': 1,
    'review-fail': REVIEW_REPAIR_LIMIT,
    'unverified-change': 1,
  };
  return async (request) => {
    const decision = evaluateGate(request, options);
    if (decision.ok) return { ok: true as const };
    const kind = decision.kind ?? 'unverified-change';
    // Device evidence can still block acceptance without discarding the report.
    // Share one correction across local and remote checks in ordinary chat.
    const advisory =
      kind === 'failed-check' ||
      (options.modelDecides &&
        kind === 'unverified-change' &&
        !request.toolCallsByName?.task_define);
    const budget = advisory ? 'failed-check' : kind;
    const retry = remaining[budget] > 0;
    if (advisory && (!retry || request.turn >= (options.turnLimit ?? Infinity)))
      return { ok: true as const };
    if (retry) remaining[budget]--;
    return {
      ...decision,
      ok: false as const,
      retryLimit: retry ? Number.MAX_SAFE_INTEGER : 0,
    };
  };
}
