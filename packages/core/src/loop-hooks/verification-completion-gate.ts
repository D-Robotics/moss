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
  observedDeviceCommand,
  sameDevice,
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
  'record_evidence',
  'device_probe',
  'device_file_read',
  'device_file_list',
]);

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

/** An explicitly configured auto-review must cover the latest edit. */
export function evaluateAutoReviewRequirement(
  request: Omit<GateRequest, 'response'>,
  mode: 'off' | 'manual' | 'auto' | undefined
): VerificationGateDecision {
  if (mode !== 'auto') return { ok: true, reason: 'auto review is not enabled' };
  const calls = collectCalls(request);
  return autoReview(calls, recordedReview(calls, request, request.workspaceDir)?.call);
}

function autoReview(calls: RecordedCall[], reviewed?: RecordedCall): VerificationGateDecision {
  const after = reviewed ? calls.slice(calls.indexOf(reviewed) + 1) : calls;
  if (!after.some((call) => !call.isError && isMutation(call)))
    return { ok: true, reason: 'no outstanding edits to review' };
  return hold(
    'missing-review',
    'files were changed but the change was never reviewed',
    'This session requires a review_changes result for the current changes.'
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

/** A shared workspace may contain reviews from other runs. Only the dispatched
 * review_changes receipt identifies the record for this invocation. */
function recordedReview(
  calls: readonly RecordedCall[],
  request: Omit<GateRequest, 'response'>,
  workspaceDir?: string
) {
  for (let i = calls.length - 1; i >= 0; i--) {
    const call = calls[i]!;
    if (call.name !== 'review_changes' || call.isError || call.outcome !== 'ok') continue;
    const r = call.receipt;
    if (
      !r?.receiptId ||
      !r.runId ||
      !r.sessionKey ||
      !inScope(call, request) ||
      r.toolCallId !== call.id ||
      r.toolName !== call.name ||
      !successfulReceipt(r) ||
      r.backgroundId ||
      r.evidenceIds?.length !== 1
    )
      continue;
    const [id] = r.evidenceIds;
    if (!id) continue;
    const record = workspaceDir ? readLatestReviewSummary(workspaceDir, id) : request.latestReview;
    if (record?.id === id && record.reviewerSuccess && record.verdict !== 'unknown')
      return { call, record };
  }
}

export function evaluateVerificationCompletionGate(request: GateRequest): VerificationGateDecision {
  return evaluateGate(request);
}

function inScope(call: RecordedCall, request: Pick<GateRequest, 'runId' | 'sessionKey'>) {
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
  const scope = verificationScope(recorded, request.taskIntentBinding?.revision);
  const calls = recorded.filter((call) => scope.matches(call.receipt));
  const review = recordedReview(calls, request, options?.workspaceDir);
  if (options?.reviewMode === 'auto') {
    const decision = autoReview(calls, review?.call);
    if (!decision.ok) return decision;
  }
  if (
    review?.record.verdict === 'fail' &&
    (!options?.modelDecides || calls.some((call) => !call.isError && isMutation(call)))
  ) {
    const { critical, important, suggestion } = review.record.findings;
    const counts = `${critical} critical, ${important} important, ${suggestion} suggestions`;
    return hold(
      'review-fail',
      `Recorded review failed (${counts})`,
      `Review ${review.record.id} failed with ${counts}. Report the open findings. If a repair is authorized, review the changed diff again.`
    );
  }
  // Verification on a board cannot recover a masked local exit (or vice versa).
  const { workspaceDir, taskId } = options ?? request;
  const local = new VerificationEvidence(workspaceDir);
  const devices = new Map<string | undefined, VerificationEvidence>();
  let inspected = false;
  let pendingEdits: RecordedCall[] = [];
  let changed = false;
  for (const [index, call] of calls.entries()) {
    if (!executed(call.outcome)) continue;
    let evidence = local;
    if (call.name === 'device_exec' || call.name === 'device_file_write') {
      const target = call.receipt?.target;
      evidence = devices.get(target) ?? new VerificationEvidence();
      devices.set(target, evidence);
    }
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
      pendingEdits = pendingEdits.filter((change) => !verifiedDownload(call, change));
      continue;
    }
    const mutation = isMutation(call);
    if (mutation) {
      pendingEdits.push(call);
      changed = true;
    }
    if (
      evidence.observe(call, index + 1, mutation) ||
      (inRun && compiledDeviceEdits(pendingEdits, call)) ||
      (review?.call === call && review.record.verdict === 'pass') ||
      (!call.isError && (isFileReadTool(call.name) || CHECK_TOOLS.has(call.name)))
    ) {
      // The shared ledger treats commands such as ls as inspections. An
      // arbitrary board mutation requires a measured check on that target.
      const measured =
        inRun &&
        observedDeviceCommand(call) &&
        [...evidence.results.values()].some((check) => check.passed && check.ordinal === index + 1);
      pendingEdits = pendingEdits.filter(
        (change) =>
          change.name === 'device_exec' &&
          !(measured && (change === call || sameDevice(change, call)))
      );
    }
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
        call.name.startsWith('device_') &&
        !(inScope(call, request) && (observedDeviceCommand(call) || confirmedDeviceWrite(call)))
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
    return hold(
      'failed-check',
      'a verification failed and has not passed since',
      status +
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
  /** Read the exact review record named by a review_changes receipt. */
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
      options.modelDecides &&
      (kind === 'unverified-change' ||
        kind === 'failed-check' ||
        (kind === 'review-fail' && options.reviewMode !== 'auto')) &&
      !request.toolCallsByName?.task_define;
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
