import type { EvidenceRecord } from '@rdk-moss/contracts/evidence.js';
import {
  evaluateAcceptance,
  type AcceptanceCriterion,
  type CriterionVerdict,
} from '@rdk-moss/contracts/task.js';
import { isResumableTaskPhase, type TaskStateSnapshot } from '@rdk-moss/contracts/task-runtime.js';
import type { ChatResult } from '../agent/moss-agent-types.js';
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
  test: 'tests_pass',
  build: 'build_ok',
  typecheck: 'typecheck_ok',
  lint: 'lint_ok',
  format: 'format_ok',
  check: 'check_ok',
});

type ToolResult = ChatResult['toolResults'][number];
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
  C extends { id?: unknown; name?: unknown },
  R extends {
    toolUseId?: unknown;
    tool_use_id?: unknown;
    receipt?: ToolResult['receipt'];
  },
>(calls: readonly C[] = [], results: readonly R[] = [], scope?: Scope) {
  const byId = new Map<string, R | undefined>();
  for (const result of results) {
    const id = result.toolUseId ?? result.tool_use_id;
    if (typeof id === 'string' && id.trim()) byId.set(id, byId.has(id) ? undefined : result);
  }
  const seen = new Set<unknown>();
  for (const { id } of calls) {
    if (typeof id === 'string' && seen.has(id)) byId.delete(id);
    seen.add(id);
  }
  return calls.map((call) => {
    const id = typeof call.id === 'string' ? call.id : '';
    const name = String(call.name ?? '').trim();
    const result = byId.get(id);
    const receipt = result?.receipt;
    const matches = receipt
      ? receipt.toolCallId === id &&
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

/** Use the same verification reducer as the completion gate. No transcript text or ledger IO. */
export async function evaluateChatConclusion(
  result: ChatResult,
  options: {
    runId: string;
    sessionKey: string;
    workspaceDir?: string;
    acceptance?: ChatAcceptance;
    signal?: AbortSignal;
  }
): Promise<TaskConclusion> {
  const { runId: taskId, sessionKey, workspaceDir, acceptance, signal } = options;
  const revision = acceptance?.revision ?? 0;
  const verification = new VerificationEvidence(workspaceDir);
  const calls = new Map<ToolResult, ChatResult['toolCalls'][number]>();
  for (const row of pairToolResults(result.toolCalls, result.toolResults, options))
    if (row.result) calls.set(row.result, row.call);
  let changed = false;
  let stop: TaskConclusion['status'] | undefined;
  let reason = result.stopReason;
  for (const [index, row] of result.toolResults.entries()) {
    const tool = calls.get(row);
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
    changed ||= isMutation(call);
    // An arbitrary remote command cannot establish a local result or a
    // particular device identity. Device evidence goes through the contract.
    if (tool.name !== 'device_exec') verification.observe(call, index);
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
  for (const [kind, { ordinal, passed }] of verification.results) {
    const metric = verificationMetrics[kind];
    const row = result.toolResults[ordinal]!;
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
      targetDeviceId: acceptance?.targetDeviceId,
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
