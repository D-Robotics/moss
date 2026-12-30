import path from 'node:path';
import type { EvidenceRecord } from '@rdk-moss/contracts/evidence.js';
import { ErrorCode } from '@rdk-moss/foundation/errors.js';
import {
  evaluateAcceptance,
  type AcceptanceCriterion,
  type CriterionVerdict,
} from '@rdk-moss/contracts/task.js';
import { isResumableTaskPhase, type TaskStateSnapshot } from '@rdk-moss/contracts/task-runtime.js';
import type { ChatResult } from '../agent/moss-agent-types.js';
import { isFileMutationTool } from '../tools/tool-classes.js';
import { captureAcceptanceInputs } from './acceptance-inputs.js';
import {
  VerificationEvidence,
  executed,
  isMutation,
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
  reason?: string;
  recovery: {
    resumable: boolean;
    needsReplan: boolean;
    sessionKey?: string;
    continuationId?: string;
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
  }) => readonly EvidenceRecord[] | Promise<readonly EvidenceRecord[]>;
}

function conclude(
  taskId: string,
  revision: number,
  status: TaskConclusion['status'],
  criteria: CriterionVerdict[],
  recovery: TaskConclusion['recovery'],
  reason?: string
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
  const status =
    phase === 'accepted'
      ? 'accepted'
      : phase === 'abandoned' || snapshot.outcome === 'aborted'
        ? 'cancelled'
        : phase === 'blocked'
          ? snapshot.blockedKind === 'denied'
            ? 'denied'
            : 'blocked'
          : current?.verdict === 'partial'
            ? 'partial'
            : phase === 'failed'
              ? 'failed'
              : 'incomplete';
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
function rejectedEditPaths(call: ToolCall, row: ToolResult): string[] {
  if (
    row.outcome !== 'blocked' ||
    row.error?.code !== ErrorCode.USER_INPUT_INVALID ||
    row.error.context?.filePreflight !== true ||
    row.receipt?.status !== 'not_executed' ||
    row.receipt.dispatched ||
    row.receipt.denial ||
    row.receipt.mutationOutcome ||
    row.denial ||
    row.aborted ||
    row.verification ||
    !['edit_file', 'multi_edit', 'write_file'].includes(call.name)
  )
    return [];
  const { path: fallback, edits } = call.input;
  const targets: string[] = [];
  const batch = call.name !== 'write_file' && Array.isArray(edits) ? edits : [call.input];
  for (const edit of batch) {
    if (!edit || typeof edit !== 'object') return [];
    const target: unknown = edit.path || fallback || edit.file_path;
    if (typeof target !== 'string' || !target.trim()) return [];
    targets.push(target);
  }
  return targets;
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

/** Preserve call order and unconfirmed writes. Ambiguous ids never supply evidence. */
export function pairToolResults<
  C extends { id?: unknown; name?: unknown; turn?: number },
  R extends {
    toolUseId?: unknown;
    tool_use_id?: unknown;
    receipt?: ToolResult['receipt'];
  },
>(calls: readonly C[] = [], results: readonly R[] = [], scope?: Scope) {
  const byId = new Map<string, R | undefined>();
  const legacy = new Set(calls.filter((c) => c.turn === undefined).map((c) => c.id));
  const key = (id: unknown, turn?: number) => JSON.stringify([id, legacy.has(id) ? null : turn]);
  for (const result of results) {
    const id = result.toolUseId ?? result.tool_use_id;
    if (typeof id !== 'string' || !id.trim()) continue;
    const identity = key(id, result.receipt?.turn);
    byId.set(identity, byId.has(identity) ? undefined : result);
  }
  const seen = new Set<string>();
  for (const { id, turn } of calls) {
    if (typeof id !== 'string') continue;
    const identity = key(id, turn);
    if (seen.has(identity)) byId.delete(identity);
    seen.add(identity);
  }
  return calls.map((call) => {
    const id = typeof call.id === 'string' ? call.id : '';
    const name = String(call.name ?? '').trim();
    const result = byId.get(key(id, call.turn));
    const receipt = result?.receipt;
    const matches = receipt
      ? receipt.toolCallId === id &&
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
  return (
    !receipt ||
    (receipt.status === 'succeeded' &&
      receipt.dispatched &&
      !receipt.denial &&
      !receipt.mutationOutcome &&
      (!['exec', 'device_exec', 'shell'].includes(receipt.toolName) || receipt.exitCode === 0) &&
      (!receipt.verification || receipt.verification === 'passed') &&
      (receipt.exitCode === undefined || receipt.exitCode === 0))
  );
}

/** Resolve passing criteria against only the caller's authorized tool results. */
export function verifiedToolEvidence(
  conclusion: TaskConclusion,
  rows: readonly { id: string; name: string; result?: Observation }[]
) {
  const sources = new Map<string, { id: string; name: string } | undefined>();
  for (const { id, name, result } of rows) {
    const facts = result?.receipt;
    if (
      !facts ||
      facts.runId !== conclusion.taskId ||
      facts.toolCallId !== id ||
      facts.toolName !== name ||
      facts.sessionKey !== conclusion.recovery.sessionKey
    )
      continue;
    const key = facts.evidenceIds?.[0] ?? facts.receiptId;
    sources.set(
      key,
      sources.has(key) || !hasSuccessfulToolOutcome(result) ? undefined : { id, name }
    );
  }
  return conclusion.criteria.flatMap(({ metric, evidenceId, result }) => {
    const source = evidenceId && sources.get(evidenceId);
    return source && result === 'pass' ? [{ metric, ...source }] : [];
  });
}

type EvaluationOptions = Scope & {
  workspaceDir?: string;
  acceptance?: ChatAcceptance;
  signal?: AbortSignal;
};

/** External callers cannot exempt any receipt from run and session matching. */
export function evaluateChatConclusion(result: ChatResult, options: EvaluationOptions) {
  return evaluateAgentConclusion(result, options);
}

export async function evaluateAgentConclusion(
  result: ChatResult,
  options: EvaluationOptions,
  delivery?: Awaited<ReturnType<typeof import('../agent/continuation.js').deliverContinuation>>
): Promise<TaskConclusion> {
  const { runId: taskId, sessionKey, workspaceDir, acceptance, signal } = options;
  const revision = acceptance?.revision ?? 0;
  const verification = new VerificationEvidence(workspaceDir);
  let remote: VerificationEvidence | undefined;
  const deviceWrites = new Set<string | undefined>();
  const failedWrites = new Set<unknown>();
  const pendingEdits = new Map<string, number>();
  const editKey = (file: string, task?: string) =>
    JSON.stringify([task, workspaceDir ? path.resolve(workspaceDir, file) : file]);
  let localWrite = false;
  const calls = new Map<ToolResult, ToolCall>();
  // deliverContinuation authenticated the persisted original invocation. Keep
  // its identity intact and scope every fresh call to the resumed run.
  if (delivery) calls.set(delivery.result, delivery.call);
  const fresh = delivery ? 1 : 0;
  for (const row of pairToolResults(
    result.toolCalls.slice(fresh),
    result.toolResults.slice(fresh),
    options
  ))
    if (row.result) calls.set(row.result, row.call);
  let changed = false;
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
    if (
      tool &&
      receipt?.mutating &&
      receipt.runId === taskId &&
      isFileMutationTool(tool.name) &&
      !stop
    ) {
      const targets = rejectedEditPaths(tool, row);
      if (targets.length) {
        for (const file of targets) pendingEdits.set(editKey(file, receipt.taskId), receipt.turn);
        continue;
      }
      if (pendingEdits.size && hasSuccessfulToolOutcome(row)) {
        for (const change of receipt.changes ?? []) {
          const key = editKey(change.path, receipt.taskId);
          const rejectedAt = pendingEdits.get(key);
          if (
            rejectedAt !== undefined &&
            receipt.turn > rejectedAt &&
            ((change.kind === 'update' && change.beforeVersion) || change.kind === 'create') &&
            (!receipt.target || receipt.target === change.path) &&
            (!receipt.version || receipt.version === change.afterVersion) &&
            change.afterVersion &&
            change.beforeVersion !== change.afterVersion
          )
            pendingEdits.delete(key);
        }
      }
    }
    if (row.outcome === 'denied' || row.receipt?.status === 'denied') stop = 'denied';
    else if (
      !stop &&
      (row.receipt?.status === 'unknown' || row.receipt?.mutationOutcome === 'unknown')
    )
      stop = 'unknown';
    else if (!stop && row.receipt?.status === 'timed_out') stop = 'blocked';
    else if (!stop && (row.outcome === 'blocked' || row.verification === 'blocked'))
      stop = 'blocked';
    else if (!stop && row.aborted) stop = row.aborted.by === 'user' ? 'cancelled' : 'blocked';
    else if (!stop && row.receipt?.status === 'cancelled') stop = 'cancelled';
    else if (!stop && row.receipt?.status === 'not_executed') stop = 'incomplete';
    if (stop && (!reason || reason === 'end_turn' || reason === 'stop'))
      reason = row.error?.code ?? row.receipt?.status ?? stop;
    if (
      !tool ||
      !executed(row.outcome) ||
      row.receipt?.status === 'replayed' ||
      row.receipt?.status === 'not_executed'
    )
      continue;
    const call = {
      ...tool,
      receipt: row.receipt,
      outcome: row.outcome,
      verification: row.verification,
      isError: !hasSuccessfulToolOutcome(row),
    };
    const onDevice = tool.name === 'device_exec' || tool.name === 'device_file_write';
    if (isMutation(call)) {
      changed = true;
      if (onDevice) {
        deviceWrites.add(row.receipt?.target);
        if (tool.name === 'device_file_write') {
          const path = tool.input.path;
          if (!row.receipt?.dispatched || row.receipt.status !== 'succeeded' || call.isError)
            failedWrites.add(path);
          else if (typeof path === 'string') failedWrites.delete(path);
        }
      } else localWrite = true;
    }
    if (onDevice) {
      if (!acceptance && row.receipt?.target)
        (remote ??= new VerificationEvidence()).observe(call, index);
    } else verification.observe(call, index);
  }
  if (!stop && pendingEdits.size) {
    stop = 'blocked';
    reason = ErrorCode.USER_INPUT_INVALID;
  }
  const suspended = result.suspendedTool;
  if (suspended) stop = 'blocked';
  if (signal?.aborted || ['aborted', 'cancelled', 'aborted_by_user'].includes(reason ?? ''))
    stop = 'cancelled';
  if (!stop && reason && reason !== 'end_turn' && reason !== 'stop')
    stop = reason === 'error' ? 'failed' : 'incomplete';
  if (!stop && calls.size !== result.toolCalls.length) {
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
  if (!acceptance && deviceWrites.size) {
    const results = remote?.results;
    if (
      !stop &&
      (!targetDeviceId ||
        failedWrites.size ||
        (localWrite && !verification.results.size) ||
        !results?.size)
    ) {
      stop = 'incomplete';
      reason = 'missing_evidence';
    }
    for (const [kind, { ordinal, passed }] of results ?? []) {
      const metric = verificationMetrics[kind];
      criteria.push({ metric, expected: '==true', scope: 'device' });
      const receipt = rows[ordinal]?.receipt;
      if (
        !targetDeviceId ||
        receipt?.target !== targetDeviceId ||
        receipt.toolName !== 'device_exec' ||
        receipt.exitCode == null
      )
        continue;
      evidence.push({
        taskId,
        taskRevision: revision,
        metric,
        evidenceId: receipt.receiptId,
        source: 'device_exec',
        observed: passed,
        result: passed ? 'pass' : 'fail',
        timestamp: ordinal,
        deviceId: targetDeviceId,
        deviceExecution: { deploymentId: null, exitCode: receipt.exitCode, timedOut: false },
      });
    }
  }
  for (const [kind, { ordinal, passed }] of verification.results) {
    const metric = verificationMetrics[kind];
    const row = rows[ordinal]!;
    if (!criteria.some((c) => c.metric === metric && c.scope !== 'device'))
      criteria.push({ metric, expected: '==true', scope: 'local' });
    evidence.push({
      taskId,
      taskRevision: revision,
      metric,
      evidenceId:
        row.receipt?.evidenceIds?.[0] ??
        row.receipt?.receiptId ??
        `${taskId}:${ordinal}:${row.toolUseId}`,
      source: 'tool',
      observed: passed,
      result: passed ? 'pass' : 'fail',
      timestamp: ordinal,
    });
  }
  if (!stop && acceptance?.collectEvidence) {
    const hostMetrics = new Set(criteria.filter((c) => c.hostOnly).map((c) => c.metric));
    const inputs =
      workspaceDir && hostMetrics.size
        ? await captureAcceptanceInputs(workspaceDir, signal, true)
        : undefined;
    const rows = await acceptance.collectEvidence({ taskId, revision, signal });
    const stable = !inputs || (!signal?.aborted && (await inputs()));
    for (const row of rows) {
      if (row.taskId !== taskId || (row.taskRevision ?? 0) !== revision) continue;
      if (Object.values(verificationMetrics).includes(row.metric) && !row.deviceExecution) continue;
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
  const status =
    stop ??
    (verification.failed
      ? 'failed'
      : !checks.length
        ? changed
          ? 'incomplete'
          : 'unverified'
        : verdict.verdict === 'pass'
          ? 'accepted'
          : verdict.verdict === 'partial'
            ? 'partial'
            : checks.some((c) => c.required && c.result === 'fail')
              ? 'failed'
              : 'incomplete');
  return conclude(
    taskId,
    revision,
    status,
    checks,
    {
      resumable: !!suspended,
      sessionKey,
      needsReplan: reason === 'intent_revised',
      ...(suspended ? { continuationId: suspended.continuationId } : {}),
    },
    stop
      ? reason
      : verification.failed
        ? 'verification_failed'
        : status === 'failed'
          ? 'criterion_failed'
          : status === 'incomplete' || status === 'partial'
            ? 'missing_evidence'
            : undefined
  );
}
