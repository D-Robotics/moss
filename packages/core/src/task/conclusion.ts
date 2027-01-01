import { createHash } from 'node:crypto';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { EvidenceRecord } from '@rdk-moss/contracts/evidence.js';
import { ErrorCode } from '@rdk-moss/foundation/errors.js';
import { editEntryPath } from '@rdk-moss/foundation/safety/sandbox-paths.js';
import { parsePatch } from '@rdk-moss/foundation/utils/apply-patch-core.js';
import {
  evaluateAcceptance,
  type AcceptanceCriterion,
  type CriterionVerdict,
} from '@rdk-moss/contracts/task.js';
import { isResumableTaskPhase, type TaskStateSnapshot } from '@rdk-moss/contracts/task-runtime.js';
import type { ChatResult } from '../agent/moss-agent-types.js';
import { isFileMutationTool } from '../tools/tool-classes.js';
import { normalizeEditBatch } from '../tools/tool-pipeline.js';
import { captureAcceptanceInputs } from './acceptance-inputs.js';
import {
  VerificationEvidence,
  executed,
  isMutation,
  verificationScope,
  successfulReceipt,
  type VerificationCheck,
} from '../loop-hooks/verification-evidence.js';

export interface TaskConclusion {
  taskId: string;
  revision: number;
  status:
    | 'accepted'
    | 'failed'
    | 'partial'
    | 'incomplete'
    | 'unverified'
    | 'denied'
    | 'blocked'
    | 'cancelled'
    | 'unknown';
  criteria: CriterionVerdict[];
  unmet: CriterionVerdict[];
  evidenceIds: string[];
  verificationGaps?: {
    metric: string;
    scope: 'device' | 'local';
    reason: 'masked_exit' | 'missing_report';
    turn: number;
    receiptId: string;
  }[];
  reason?: string;
  recovery: {
    resumable: boolean;
    needsReplan: boolean;
    sessionKey?: string;
    continuationId?: string;
    /** Earlier unexecuted policy proposals superseded by a later authorized action. */
    supersededProposalIds?: string[];
  };
}

export interface ChatAcceptance {
  criteria: readonly AcceptanceCriterion[];
  revision?: number;
  targetDeviceId?: string;
  /** Called after the last tool. Evidence must carry this run id and revision. */
  collectEvidence?: (input: {
    taskId: string;
    revision: number;
    signal?: AbortSignal;
    /** Paired, foreground receipts from this run and revision. No answer or tool output. */
    receipts: readonly Readonly<Receipt>[];
  }) => readonly EvidenceRecord[] | Promise<readonly EvidenceRecord[]>;
}

function conclude(
  taskId: string,
  revision: number,
  status: TaskConclusion['status'],
  criteria: CriterionVerdict[],
  recovery: TaskConclusion['recovery'],
  reason?: string,
  verificationGaps?: TaskConclusion['verificationGaps']
): TaskConclusion {
  return {
    taskId,
    revision,
    status,
    criteria,
    unmet: criteria.filter((c) => c.result !== 'pass'),
    evidenceIds: [...new Set(criteria.flatMap((c) => (c.evidenceId ? [c.evidenceId] : [])))],
    ...(reason ? { reason } : {}),
    recovery,
    ...(verificationGaps?.length && { verificationGaps }),
  };
}

function pending(criteria: readonly AcceptanceCriterion[]): CriterionVerdict[] {
  return criteria.map((c) => ({ ...c, required: c.required !== false, result: 'no-evidence' }));
}

/** Project the committed decision. Reading it never reruns a command. */
export function taskConclusion(
  snapshot: TaskStateSnapshot,
  failureDetail?: string
): TaskConclusion {
  const { taskId, revision, phase, lastVerdict, needsReplan } = snapshot;
  const current =
    !needsReplan &&
    lastVerdict &&
    (lastVerdict.taskRevision ?? 0) === revision &&
    (phase === 'accepted' || phase === 'failed')
      ? lastVerdict
      : undefined;
  const criteria = current?.criteriaResults ?? pending(snapshot.acceptanceCriteria);
  let status: TaskConclusion['status'] = 'incomplete';
  if (phase === 'accepted') status = 'accepted';
  else if (phase === 'abandoned' || snapshot.outcome === 'aborted') status = 'cancelled';
  else if (phase === 'blocked') status = snapshot.blockedKind === 'denied' ? 'denied' : 'blocked';
  else if (phase === 'failed') status = current?.verdict === 'partial' ? 'partial' : 'failed';
  return conclude(
    taskId,
    revision,
    status,
    criteria,
    { resumable: isResumableTaskPhase(phase), needsReplan },
    snapshot.blockedReason ?? (phase === 'failed' ? failureDetail : undefined)
  );
}

export const verificationMetrics: Readonly<Record<VerificationCheck, string>> = Object.freeze({
  script: 'edited_script_exit_ok',
  test: 'tests_pass',
  build: 'build_ok',
  typecheck: 'typecheck_ok',
  lint: 'lint_ok',
  format: 'format_ok',
  check: 'check_ok',
});

type ToolResult = ChatResult['toolResults'][number];
type ToolCall = ChatResult['toolCalls'][number];

/** A rejected proposal never wrote anything. Only later readback of every target resolves it. */
function rejectedEditPaths(call: ToolCall, row: ToolResult): [path: string, deletion: boolean][] {
  if (row.error?.context?.filePreflight !== true) return [];
  if (call.name === 'apply_patch') {
    if (typeof call.input.patch !== 'string') return [];
    const { hunks, errors } = parsePatch(call.input.patch);
    if (errors.length) return [];
    // Only a subsequent Add for the exact path in this proposal denotes a
    // replacement. A separate write cannot resolve a real deletion.
    const targets = new Map<string, boolean>();
    for (const { path, type } of hunks) {
      if (
        !path ||
        (type === 'delete' && targets.has(path)) ||
        (targets.get(path) && type !== 'add')
      )
        return [];
      targets.set(path, type === 'delete');
    }
    return [...targets];
  }
  if (!['edit_file', 'multi_edit', 'write_file'].includes(call.name)) return [];
  const { edits } = call.input;
  const fallback = call.input.path ?? call.input.file_path ?? call.input.filePath;
  // A rejected mixed proposal can name a separate file in its single edit.
  const batch = call.name !== 'write_file' && Array.isArray(edits) ? edits : [call.input];
  const targets =
    typeof normalizeEditBatch(call.input) === 'string' &&
    typeof fallback === 'string' &&
    fallback.trim()
      ? [fallback]
      : [];
  for (const edit of batch) {
    const target = editEntryPath(edit, fallback);
    if (!target) return [];
    targets.push(target);
  }
  return targets.map((file) => [file, false]);
}

type Observation = Partial<
  Pick<ToolResult, 'receipt' | 'verification' | 'execution' | 'denial' | 'isError'>
> & {
  is_error?: boolean;
  aborted?: unknown;
  outcome?: unknown;
  _synthetic?: unknown;
};
type Scope = { runId: string; sessionKey: string };

function identified(receipt?: Receipt) {
  return typeof receipt?.receiptId === 'string' && !!receipt.receiptId.trim();
}

/** Retain the ambiguity marker even if a third row reuses the same identity. */
function uniqueRows<T>(rows: readonly T[], keyOf: (row: T) => string | undefined) {
  const index = new Map<string, T | undefined>();
  for (const row of rows) {
    const key = keyOf(row);
    if (key) index.set(key, index.has(key) ? undefined : row);
  }
  return index;
}

/** Preserve call order and unconfirmed writes. Ambiguous ids never supply evidence. */
export function pairToolResults<
  C extends { id?: unknown; name?: unknown; turn?: number },
  R extends {
    toolUseId?: unknown;
    tool_use_id?: unknown;
    receipt?: ToolResult['receipt'];
  },
>(calls: readonly C[] = [], results: readonly R[] = [], scope?: Scope) {
  const legacy = new Set(calls.filter((c) => c.turn === undefined).map((c) => c.id));
  const key = (id: unknown, turn?: number) =>
    typeof id === 'string' && id.trim()
      ? JSON.stringify([id, legacy.has(id) ? null : turn])
      : undefined;
  const byCall = uniqueRows(calls, (c) => key(c.id, c.turn));
  const byResult = uniqueRows(results, (r) => key(r.toolUseId ?? r.tool_use_id, r.receipt?.turn));
  const byReceipt = uniqueRows(results, (r) => r.receipt?.receiptId);
  return calls.map((call) => {
    const id = typeof call.id === 'string' ? call.id : '';
    const name = String(call.name ?? '').trim();
    const identity = key(id, call.turn);
    const result = identity && byCall.get(identity) ? byResult.get(identity) : undefined;
    const receipt = result?.receipt;
    const matches = receipt
      ? (!receipt.receiptId || byReceipt.get(receipt.receiptId) === result) &&
        receipt.toolCallId === id &&
        (call.turn === undefined || receipt.turn === call.turn) &&
        receipt.toolName === name &&
        (!scope || (receipt.runId === scope.runId && receipt.sessionKey === scope.sessionKey))
      : !scope;
    return { call, id, name, result: matches ? result : undefined };
  });
}

/** Legacy results may lack receipts. A replay is never a fresh success. */
export function hasSuccessfulToolOutcome(result: Observation): boolean {
  const { receipt, execution, verification, outcome } = result;
  if (
    result.isError ||
    result.is_error ||
    result._synthetic ||
    result.aborted ||
    result.denial ||
    (outcome !== undefined && outcome !== 'ok') ||
    (verification && verification !== 'passed')
  )
    return false;
  if (execution && (execution === 'hook-blocked' || execution.timedOut || execution.exitCode !== 0))
    return false;
  return successfulReceipt(receipt);
}

/** Resolve passing criteria against only the caller's authorized tool results. */
export function verifiedToolEvidence(
  conclusion: TaskConclusion,
  rows: readonly { id: string; name: string; result?: Observation }[]
) {
  const byReceipt = uniqueRows(rows, (row) => row.result?.receipt?.receiptId);
  const { matches } = verificationScope(
    rows.map((row) => row.result),
    conclusion.revision
  );
  const sources = uniqueRows(rows, ({ id, name, result }) => {
    const facts = result?.receipt;
    if (
      !facts ||
      facts.runId !== conclusion.taskId ||
      facts.toolCallId !== id ||
      facts.toolName !== name ||
      facts.sessionKey !== conclusion.recovery.sessionKey ||
      !matches(facts) ||
      !identified(facts) ||
      !byReceipt.get(facts.receiptId)
    )
      return;
    return facts.evidenceIds?.[0] ?? facts.receiptId;
  });
  return conclusion.criteria.flatMap(({ metric, evidenceId, result }) => {
    if (result !== 'pass' || !evidenceId) return [];
    const source = sources.get(evidenceId);
    if (!source?.result?.receipt || !hasSuccessfulToolOutcome(source.result)) return [];
    const { turn, receiptId } = source.result.receipt;
    return [{ metric, id: source.id, name: source.name, turn, receiptId, evidenceId }];
  });
}

type EvaluationOptions = Scope & {
  workspaceDir?: string;
  acceptance?: ChatAcceptance;
  signal?: AbortSignal;
};

type Receipt = NonNullable<ToolResult['receipt']>;
type DeviceWriteRow = { name: string; call: { input?: unknown }; result?: Observation };

/** Match paired attempts only. A readback settles an undelivered proposal,
 * never an unknown mutation or the task's remaining verification criteria. */
export function recoveredDeviceWrites(rows: readonly DeviceWriteRow[]): Set<string> {
  return deviceWriteFacts(rows, false).recovered;
}

function deviceWriteFacts(rows: readonly DeviceWriteRow[], checkFiles: boolean) {
  const pending = new Map<string, Receipt[]>();
  const recovered = new Set<string>();
  const confirmed = new Set<string>();
  for (const { name, call, result } of rows) {
    const r = result?.receipt;
    if (
      name !== 'device_file_write' ||
      !r?.mutating ||
      !r.target ||
      !r.sessionKey ||
      !r.runId ||
      !r.receiptId ||
      !Number.isSafeInteger(r.turn) ||
      r.mutationOutcome ||
      r.denial ||
      result?.aborted ||
      result?.denial ||
      result?.execution ||
      r.backgroundId
    )
      continue;
    const input = call.input as Record<string, unknown> | undefined;
    if (
      typeof input?.path !== 'string' ||
      !input.path.startsWith('/') ||
      typeof input.content !== 'string' ||
      input.local_path !== undefined
    )
      continue;
    const missed =
      r.status === 'not_executed' &&
      r.dispatched === false &&
      r.exitCode === undefined &&
      r.errorCode === ErrorCode.TOOL_EXECUTION_FAILED &&
      result?.outcome === 'error' &&
      !result._synthetic &&
      !r.changes?.length &&
      !r.verification &&
      !result.verification;
    if (
      !missed &&
      ((!checkFiles && !pending.size) ||
        result?.outcome !== 'ok' ||
        !r.dispatched ||
        r.status !== 'succeeded' ||
        r.errorCode ||
        !hasSuccessfulToolOutcome(result))
    )
      continue;
    const digest = createHash('sha256').update(input.content).digest('hex');
    const version = `sha256:${digest}:${Buffer.byteLength(input.content)}`;
    const key = JSON.stringify([
      r.runId,
      r.sessionKey,
      r.taskId,
      r.taskRevision,
      r.target,
      input.path,
      input.mode,
      version,
    ]);
    if (missed) {
      const group = pending.get(key) ?? [];
      group.push(r);
      pending.set(key, group);
    } else {
      const change = r.changes?.[0];
      if (
        r.changes?.length !== 1 ||
        change?.kind !== 'device_write' ||
        change.path !== input.path ||
        change.afterVersion !== version
      )
        continue;
      confirmed.add(r.receiptId);
      for (const prior of pending.get(key) ?? []) {
        if (prior.turn < r.turn) recovered.add(prior.receiptId);
      }
      pending.delete(key);
    }
  }
  return { recovered, confirmed };
}

export function rejectedBeforeDispatch(
  row: ToolResult,
  receipt: Receipt,
  code = ErrorCode.USER_INPUT_INVALID
) {
  return (
    row.outcome === 'blocked' &&
    row.isError === true &&
    row.error?.code === code &&
    !row.error.context?.unsettledMutation &&
    receipt.errorCode === code &&
    receipt.status === 'not_executed' &&
    receipt.dispatched === false &&
    !row.execution &&
    receipt.exitCode === undefined &&
    !receipt.backgroundId &&
    !receipt.verification &&
    !receipt.changes?.length &&
    !receipt.denial &&
    !receipt.mutationOutcome &&
    !row.denial &&
    !row.aborted &&
    !row.verification
  );
}

type MissingCommand = {
  call: ToolCall;
  receipt: Receipt;
  binding: NonNullable<Receipt['commandBinding']>;
};

/** Only the original validator can attest a missing admission field. Legacy
 * errors and failures after a hook or approval rewrite stay terminal. */
function missingCommand(call: ToolCall, receipt: Receipt): MissingCommand | undefined {
  const binding = receipt.commandBinding;
  if (
    !binding?.target ||
    !binding.workspaceRef ||
    !Array.isArray(binding.missing) ||
    !binding.missing.length ||
    (receipt.target !== undefined && receipt.target !== binding.target) ||
    typeof call.input.command !== 'string' ||
    !call.input.command.trim() ||
    call.input.run_in_background ||
    call.input.background
  )
    return;
  return { call, receipt, binding };
}

function correctsCommand(prior: MissingCommand, call: ToolCall, receipt: Receipt) {
  const { binding, receipt: original } = prior;
  if (
    call.name !== prior.call.name ||
    original.turn >= receipt.turn ||
    receipt.taskId !== original.taskId ||
    receipt.taskRevision !== original.taskRevision ||
    receipt.target !== binding.target ||
    receipt.commandBinding?.target !== binding.target ||
    receipt.commandBinding.workspaceRef !== binding.workspaceRef ||
    receipt.commandBinding.missing
  )
    return false;
  const input = { ...call.input };
  for (const field of binding.missing!) {
    if (
      Object.hasOwn(prior.call.input, field) ||
      !Object.hasOwn(input, field) ||
      input[field] === undefined
    )
      return false;
    delete input[field];
  }
  return isDeepStrictEqual(input, prior.call.input);
}

/** External callers cannot exempt any receipt from run and session matching. */
export function evaluateChatConclusion(result: ChatResult, options: EvaluationOptions) {
  return evaluateAgentConclusion(result, options);
}

export async function evaluateAgentConclusion(
  result: ChatResult,
  options: EvaluationOptions & { intentRevision?: number },
  delivery?: Awaited<ReturnType<typeof import('../agent/continuation.js').deliverContinuation>>
): Promise<TaskConclusion> {
  const { runId: taskId, sessionKey, workspaceDir, acceptance, signal } = options;
  const verification = new VerificationEvidence(workspaceDir);
  let remote: VerificationEvidence | undefined;
  const deviceWrites = new Set<string | undefined>();
  const deviceTasks = new Set<string | undefined>();
  const failedWrites = new Set<unknown>();
  const pendingEdits = new Map<string, number>();
  const pendingCommands = new Set<MissingCommand>();
  const pendingProposals = new Set<Receipt>();
  const supersededProposalIds: string[] = [];
  const editKey = (file: string, { taskId, taskRevision }: Receipt, deletion: boolean) => {
    const target = workspaceDir ? path.resolve(workspaceDir, file) : file;
    return JSON.stringify([taskId, taskRevision, target, deletion]);
  };
  let localWrite = false;
  const calls = new Map<ToolResult, ToolCall>();
  // deliverContinuation authenticated the persisted original invocation. Keep
  // its identity intact and scope every fresh call to the resumed run.
  if (delivery && (!acceptance || identified(delivery.result.receipt)))
    calls.set(delivery.result, delivery.call);
  const fresh = delivery ? result.toolCalls.slice(1) : result.toolCalls;
  const results = delivery ? result.toolResults.slice(1) : result.toolResults;
  const paired = pairToolResults(fresh, results, options);
  const ordinary =
    !acceptance &&
    !delivery &&
    result.stopReason === 'end_turn' &&
    !paired.some(
      ({ name, result }) =>
        !result || result.receipt?.taskId || name === 'task_define' || name === 'task_acceptance'
    );
  let confirmedFilesOnly =
    !acceptance &&
    paired.every(
      ({ name, result }) =>
        name === 'device_file_write' || (name !== 'device_exec' && !result?.receipt?.mutating)
    );
  const { recovered, confirmed } = deviceWriteFacts(paired, confirmedFilesOnly);
  for (const { call, result: row } of paired)
    if (row && (!acceptance || identified(row.receipt))) calls.set(row, call);
  const { revision, matches } = verificationScope(
    calls.keys(),
    acceptance?.revision ?? options.intentRevision
  );
  let stop: TaskConclusion['status'] | undefined;
  let reason = result.stopReason;
  // A host may return results in completion order. Preserve order within a turn.
  const rows = [...result.toolResults];
  if (!delivery && rows.every((row) => Number.isSafeInteger(row.receipt?.turn))) {
    rows.sort((a, b) => a.receipt!.turn - b.receipt!.turn);
  }
  for (const [index, row] of rows.entries()) {
    const tool = calls.get(row);
    const receipt = row.receipt;
    const current = matches(receipt);
    if (tool && current && receipt && recovered.has(receipt.receiptId)) continue;
    const succeeded = tool && current && hasSuccessfulToolOutcome(row);
    if (!stop && tool && receipt?.runId === taskId) {
      const bound =
        current &&
        receipt.sessionKey === sessionKey &&
        tool.turn === receipt.turn &&
        Number.isSafeInteger(receipt.turn) &&
        !!receipt.receiptId;
      const fileMutation = receipt.mutating && isFileMutationTool(tool.name);
      // A policy refusal before dispatch remains in the transcript. Only a
      // later turn can have seen it and proceeded with an authorized action.
      if (ordinary && bound && rejectedBeforeDispatch(row, receipt, ErrorCode.TOOL_NOT_ALLOWED)) {
        pendingProposals.add(receipt);
        continue;
      }
      if (bound && rejectedBeforeDispatch(row, receipt)) {
        const pending = missingCommand(tool, receipt);
        if (pending) {
          pendingCommands.add(pending);
          continue;
        }
        const targets = fileMutation ? rejectedEditPaths(tool, row) : [];
        if (targets.length) {
          for (const [file, deletion] of targets)
            pendingEdits.set(editKey(file, receipt, deletion), receipt.turn);
          continue;
        }
      } else if (
        bound &&
        succeeded &&
        row.outcome === 'ok' &&
        !receipt.backgroundId &&
        !receipt.errorCode &&
        !row.error
      ) {
        for (const prior of pendingProposals) {
          if (
            receipt.turn <= prior.turn ||
            receipt.taskId !== prior.taskId ||
            receipt.taskRevision !== prior.taskRevision
          )
            continue;
          if (
            prior.toolName.startsWith('device_') &&
            (!prior.target || prior.target !== receipt.target || !tool.name.startsWith('device_'))
          )
            continue;
          pendingProposals.delete(prior);
          supersededProposalIds.push(prior.receiptId);
        }
        if (pendingCommands.size && receipt.exitCode === 0) {
          for (const prior of pendingCommands)
            if (correctsCommand(prior, tool, receipt)) pendingCommands.delete(prior);
        }
        if (fileMutation && pendingEdits.size) {
          for (const change of receipt.changes ?? []) {
            const deletion = change.kind === 'delete';
            const key = editKey(change.path, receipt, deletion);
            const rejectedAt = pendingEdits.get(key);
            if (
              rejectedAt !== undefined &&
              receipt.turn > rejectedAt &&
              (deletion
                ? change.beforeVersion && change.afterVersion === undefined
                : change.afterVersion &&
                  (change.kind === 'create' ||
                    (change.kind === 'update' && change.beforeVersion))) &&
              (!receipt.target || receipt.target === change.path) &&
              (!receipt.version || receipt.version === change.afterVersion) &&
              change.beforeVersion !== change.afterVersion
            )
              pendingEdits.delete(key);
          }
        }
      }
    }
    const status = receipt?.status;
    if (row.outcome === 'denied' || status === 'denied') stop = 'denied';
    else if (!stop) {
      if (status === 'unknown' || receipt?.mutationOutcome === 'unknown') stop = 'unknown';
      else if (
        status === 'timed_out' ||
        row.outcome === 'blocked' ||
        row.verification === 'blocked'
      )
        stop = 'blocked';
      else if (row.aborted) stop = row.aborted.by === 'user' ? 'cancelled' : 'blocked';
      else if (status === 'cancelled') stop = 'cancelled';
      else if (status === 'not_executed') stop = 'incomplete';
    }
    if (stop && (!reason || reason === 'end_turn' || reason === 'stop'))
      reason = row.error?.code ?? status ?? stop;
    if (
      !tool ||
      !current ||
      !executed(row.outcome) ||
      status === 'replayed' ||
      status === 'not_executed'
    )
      continue;
    const call = {
      ...tool,
      receipt,
      outcome: row.outcome,
      verification: row.verification,
      isError: !succeeded,
    };
    const mutation = isMutation(call);
    if (tool.name !== 'device_exec' && tool.name !== 'device_file_write') {
      localWrite ||= mutation;
      verification.observe(call, index, mutation);
      continue;
    }
    // Legacy runs consistently omit the host task id. A tagged write cannot
    // borrow a check from a different or unbound task on the same device.
    deviceTasks.add(receipt?.taskId);
    if (mutation) deviceWrites.add(receipt?.target);
    if (!receipt || !confirmed.has(receipt.receiptId)) confirmedFilesOnly = false;
    if (tool.name === 'device_file_write') {
      const path = tool.input.path;
      if (!receipt || call.isError) failedWrites.add(path);
      else if (typeof path === 'string') failedWrites.delete(path);
    }
    if (receipt?.target) (remote ??= new VerificationEvidence()).observe(call, index, mutation);
  }
  if (!stop && (pendingEdits.size || pendingCommands.size)) {
    stop = 'blocked';
    reason = ErrorCode.USER_INPUT_INVALID;
  }
  const suspended = result.suspendedTool;
  if (suspended) stop = 'blocked';
  if (signal?.aborted || ['aborted', 'cancelled', 'aborted_by_user'].includes(reason ?? ''))
    stop = 'cancelled';
  if (!stop && reason && reason !== 'end_turn' && reason !== 'stop')
    stop = reason === 'error' ? 'failed' : 'incomplete';
  const taskConflict = deviceWrites.size > 0 && deviceTasks.size > 1;
  if (!stop && (calls.size !== result.toolCalls.length || taskConflict)) {
    stop = 'incomplete';
    reason = 'missing_evidence';
  }
  const evidence: EvidenceRecord[] = [];
  const criteria = [...(acceptance?.criteria ?? [])];
  // A plain conversation can verify a single device edit. An explicit contract
  // still requires its own evidence, including any deployment or host checks.
  const targetDeviceId =
    acceptance?.targetDeviceId ??
    (!acceptance && deviceWrites.size === 1 ? deviceWrites.values().next().value : undefined);
  const implicitDevice = !acceptance && deviceWrites.size > 0;
  const transferOnly = implicitDevice && !!targetDeviceId && confirmedFilesOnly && !localWrite;
  if (
    !stop &&
    implicitDevice &&
    !transferOnly &&
    (!targetDeviceId ||
      failedWrites.size ||
      (localWrite && !verification.results.size) ||
      !remote?.results.size)
  ) {
    stop = 'incomplete';
    reason = 'missing_evidence';
  }
  // A device collector knows its metric, but cannot attest that it retried
  // the precise command and target of a masked or failed invocation.
  const unresolvedDevice = new Set<string>();
  const verificationGaps: NonNullable<TaskConclusion['verificationGaps']> = [];
  for (const [scope, ledger] of [
    ['local', verification],
    ['device', remote],
  ] as const) {
    if (!ledger) continue;
    const device = scope === 'device';
    const defaultScope = targetDeviceId ? 'device' : 'local';
    const requireCheck = (metric: string, gap = false) => {
      const existing = criteria.some(
        (c) =>
          c.metric === metric &&
          (c.scope ?? defaultScope) === scope &&
          !c.hostOnly &&
          (!gap || c.required !== false)
      );
      if (!existing) criteria.push({ metric, scope, expected: '==true' });
    };
    for (const [kind, { ordinal, passed }] of ledger.results) {
      const receipt = rows[ordinal]?.receipt;
      if (!receipt) continue;
      const metric = verificationMetrics[kind];
      const onTarget = !taskConflict && targetDeviceId && receipt.target === targetDeviceId;
      if (device && !implicitDevice) {
        if (!onTarget) continue;
        if (
          passed &&
          !criteria.some((c) => !c.hostOnly && c.scope !== 'local' && c.metric === metric)
        )
          continue;
      }
      requireCheck(metric);
      if (device && (!onTarget || receipt.toolName !== 'device_exec' || receipt.exitCode == null))
        continue;
      if (device && !passed) unresolvedDevice.add(metric);
      evidence.push({
        taskId,
        taskRevision: revision,
        metric,
        evidenceId: receipt.evidenceIds?.[0] ?? receipt.receiptId,
        source: device ? 'device_exec' : 'tool',
        observed: passed,
        result: passed ? 'pass' : 'fail',
        timestamp: ordinal,
        ...(device && {
          deviceId: targetDeviceId,
          deviceExecution: {
            deploymentId: null,
            exitCode: receipt.exitCode ?? null,
            timedOut: false,
          },
        }),
      });
    }
    for (const { ordinal, kinds, reason } of ledger.gaps.values()) {
      const receipt = rows[ordinal]?.receipt;
      if (!receipt) continue;
      const { turn, receiptId } = receipt;
      for (const kind of kinds) {
        const metric = verificationMetrics[kind];
        verificationGaps.push({ metric, scope, reason, turn, receiptId });
        requireCheck(metric, true);
        if (device) unresolvedDevice.add(metric);
      }
    }
  }
  if (!stop && acceptance?.collectEvidence) {
    const hostMetrics = new Set(criteria.filter((c) => c.hostOnly).map((c) => c.metric));
    const inputs =
      workspaceDir && hostMetrics.size
        ? await captureAcceptanceInputs(workspaceDir, signal, true)
        : undefined;
    const receipts = [...calls.keys()].flatMap((row: ToolResult & Observation) => {
      const { receipt, outcome, execution } = row;
      if (
        !receipt ||
        receipt.runId !== taskId ||
        receipt.sessionKey !== sessionKey ||
        !matches(receipt) ||
        !receipt.dispatched ||
        receipt.backgroundId ||
        receipt.denial ||
        receipt.mutationOutcome ||
        row._synthetic ||
        row.aborted ||
        row.denial ||
        execution === 'hook-blocked' ||
        execution?.timedOut ||
        (execution && execution.exitCode !== receipt.exitCode)
      )
        return [];
      // A failed dispatch is useful to a host. Never present a contradictory
      // success as a measurement by stripping the surrounding tool result.
      const valid =
        receipt.status === 'failed'
          ? outcome === 'error'
          : outcome === 'ok' && !row.error && !receipt.errorCode && hasSuccessfulToolOutcome(row);
      return valid ? [structuredClone(receipt)] : [];
    });
    const rows = await acceptance.collectEvidence({ taskId, revision, signal, receipts });
    const stable = !inputs || (!signal?.aborted && (await inputs()));
    for (const row of rows) {
      if (row.taskId !== taskId || (row.taskRevision ?? 0) !== revision) continue;
      if (
        unresolvedDevice.has(row.metric) ||
        (Object.values(verificationMetrics).includes(row.metric) && !row.deviceExecution)
      )
        continue;
      const stale =
        hostMetrics.has(row.metric) &&
        (!stable ||
          (row.hostInputVersion !== undefined && row.hostInputVersion !== inputs?.version));
      evidence.push({
        ...row,
        hostOrigin: true,
        ...(stale && { result: 'inconclusive', observed: undefined }),
      });
    }
    if (signal?.aborted) stop = 'cancelled';
  }
  const verdict = evaluateAcceptance(
    {
      taskId,
      goal: '',
      revision,
      targetDeviceId,
      acceptanceCriteria: criteria,
      status: 'active',
      createdAt: 0,
      updatedAt: 0,
    },
    evidence
  );
  const checks = verdict.criteriaResults;
  const recovery = {
    resumable: !!suspended,
    sessionKey,
    needsReplan: reason === 'intent_revised',
    ...(supersededProposalIds.length && { supersededProposalIds }),
    ...(suspended ? { continuationId: suspended.continuationId } : {}),
  };
  const finish = (status: TaskConclusion['status'], cause?: string) =>
    conclude(taskId, revision, status, checks, recovery, cause, verificationGaps);
  if (stop) return finish(stop, reason);
  if (verification.failed || (!acceptance && !deviceWrites.size && remote?.failed))
    return finish('failed', 'verification_failed');
  if (pendingProposals.size) return finish('blocked', ErrorCode.TOOL_NOT_ALLOWED);
  if (transferOnly || (!checks.length && !localWrite && !deviceWrites.size))
    return finish('unverified');
  // A successful alternative does not prove that the refused operation happened.
  if (verdict.verdict === 'pass')
    return finish(supersededProposalIds.length ? 'unverified' : 'accepted');
  if (verdict.verdict === 'partial') return finish('partial', 'missing_evidence');
  if (checks.some((c) => c.required && c.result === 'fail'))
    return finish('failed', 'criterion_failed');
  // Missing local checks are observations, not an implicit acceptance contract.
  if (
    !acceptance?.criteria.length &&
    !targetDeviceId &&
    !deviceWrites.size &&
    checks.every((check) => check.scope === 'local')
  )
    return finish('unverified');
  return finish('incomplete', 'missing_evidence');
}
