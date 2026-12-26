/**
 * Task contract (robotics closed loop P0-1/P0-2) — turns a natural-language
 * goal into a machine-checkable object, and defines what "done" means:
 * acceptance criteria evaluated against recorded evidence. An acceptance
 * criterion without matching evidence is NOT met — the agent cannot declare
 * success by assertion.
 */

import type { EvidenceRecord } from './evidence.js';
import { evaluateExpectation } from './evidence.js';

export type TaskContractStatus = 'draft' | 'active' | 'accepted' | 'failed' | 'abandoned';

export interface AcceptanceCriterion {
  /** Evidence metric this criterion checks (e.g. 'camera_fps'). */
  metric: string;
  /** Expectation expression evaluated against the evidence observation ('>=30'). */
  expected: string;
  /** Default true. Optional criteria may miss without failing acceptance. */
  required?: boolean;
  /** Require an SDK host measurement. A model-authored note cannot satisfy this check. */
  hostOnly?: true;
  /** Targeted tasks default to device measurements. Local criteria opt out explicitly. */
  scope?: 'device' | 'local';
  description?: string;
}

export interface TaskContract {
  taskId: string;
  /** Legacy contracts without this field belong to revision zero. */
  revision?: number;
  /** Original user goal, retained when a later input revises the effective goal. */
  originalGoal?: string;
  goal: string;
  constraints?: string[];
  targetDeviceId?: string;
  inputs?: string[];
  expectedBehavior?: string;
  acceptanceCriteria: AcceptanceCriterion[];
  /** How the agent intends to verify (steps, commands, probes). */
  verificationPlan?: string[];
  status: TaskContractStatus;
  createdAt: number;
  updatedAt: number;
}

export type CriterionCheckResult = 'pass' | 'fail' | 'no-evidence';

export interface CriterionVerdict {
  metric: string;
  expected: string;
  required: boolean;
  scope?: AcceptanceCriterion['scope'];
  hostOnly?: true;
  description?: string;
  evidenceId?: string;
  observed?: string | number | boolean;
  result: CriterionCheckResult;
  explanation?: string;
}

export interface AcceptanceVerdict {
  taskId: string;
  taskRevision?: number;
  verdict: 'pass' | 'fail' | 'partial';
  acceptedAt: number;
  criteriaResults: CriterionVerdict[];
  /** Required criteria that failed or lack evidence. */
  unmetRequired: number;
  evidenceConsidered: number;
}

/**
 * The row task status should show. Acceptance lines are appended in order, so
 * the last line is the latest verdict. A missing, string, or rewound
 * `acceptedAt` must not resurrect an earlier row.
 */
export function latestAcceptanceVerdict(
  verdicts: readonly AcceptanceVerdict[]
): AcceptanceVerdict | undefined {
  return verdicts.at(-1);
}

/**
 * Evaluate a task's acceptance criteria against its recorded evidence.
 * Latest evidence per metric wins — a repaired re-measurement supersedes the
 * earlier failure. When timestamps tie, the last supplied record wins.
 * Missing evidence for a required criterion is 'no-evidence' and blocks
 * acceptance: no evidence, no success.
 */
export function evaluateAcceptance(
  task: TaskContract,
  evidence: EvidenceRecord[]
): AcceptanceVerdict {
  const taskEvidence = evidence.filter(
    (record) => record.taskId === task.taskId && (record.taskRevision ?? 0) === (task.revision ?? 0)
  );
  const criteriaResults: CriterionVerdict[] = task.acceptanceCriteria.map((criterion) => {
    const required = criterion.required !== false;
    const base = {
      metric: criterion.metric,
      expected: criterion.expected,
      required,
      ...(criterion.scope ? { scope: criterion.scope } : {}),
      ...(criterion.hostOnly && { hostOnly: true as const }),
      ...(criterion.description ? { description: criterion.description } : {}),
    };
    const device =
      criterion.scope === 'device' || (task.targetDeviceId && criterion.scope !== 'local');
    let record: EvidenceRecord | undefined;
    for (const row of taskEvidence) {
      if (row.metric !== criterion.metric) continue;
      if (
        criterion.hostOnly &&
        (row.hostOrigin !== true || row.taskRevision !== (task.revision ?? 0))
      )
        continue;
      if (
        device &&
        (!task.targetDeviceId || row.deviceId !== task.targetDeviceId || !row.deviceExecution)
      )
        continue;
      if (criterion.scope === 'local' && row.deviceId) continue;
      if (!record || row.timestamp >= record.timestamp) record = row;
    }
    if (!record || (record.result === 'inconclusive' && record.observed === undefined))
      return {
        ...base,
        result: 'no-evidence' as const,
        ...(criterion.hostOnly
          ? { explanation: 'A current host measurement is required.' }
          : device
            ? { explanation: 'Run device_exec with task_id and metric on the target device.' }
            : {}),
      };
    if (
      record.deviceExecution &&
      (record.deviceExecution.exitCode !== 0 || record.deviceExecution.timedOut !== false)
    )
      return {
        ...base,
        result: 'fail' as const,
        evidenceId: record.evidenceId,
        explanation: 'device measurement command failed',
      };
    const evaluation = evaluateExpectation(criterion.expected, record.observed);
    const recordedEvaluation =
      record.automaticResult ??
      (record.expected?.trim()
        ? evaluateExpectation(record.expected, record.observed).result
        : undefined);
    const sameExpectation =
      record.expected?.trim() !== undefined && record.expected.trim() === criterion.expected.trim();
    const failedBeforeRedaction =
      evaluation.result === 'pass' &&
      sameExpectation &&
      (record.automaticResult === 'fail' ||
        (record.automaticResult === undefined && record.result === 'fail'));
    const conflicting =
      evaluation.result === 'pass' &&
      ((record.observationRedacted === true &&
        (!sameExpectation || record.automaticResult !== 'pass')) ||
        (record.explicitResult !== undefined &&
          record.automaticResult !== undefined &&
          record.explicitResult !== record.automaticResult) ||
        (record.result === 'inconclusive' &&
          (record.explicitResult !== undefined ||
            (record.automaticResult === undefined &&
              recordedEvaluation !== undefined &&
              recordedEvaluation !== 'inconclusive'))) ||
        (!record.expected?.trim() && record.result === 'fail'));
    const result: CriterionCheckResult = failedBeforeRedaction
      ? 'fail'
      : conflicting || evaluation.result === 'inconclusive'
        ? 'no-evidence'
        : evaluation.result;
    return {
      ...base,
      evidenceId: record.evidenceId,
      observed: record.observed,
      result,
      ...(failedBeforeRedaction
        ? { explanation: 'the recorded observation failed this expectation at measurement time' }
        : conflicting
          ? {
              explanation:
                'recorded evidence has an unresolved or conflicting verdict; re-measure it',
            }
          : evaluation.comparator !== 'none' || evaluation.explanation
            ? { explanation: evaluation.explanation }
            : {}),
    };
  });

  return summarizeCriteria(task, criteriaResults, taskEvidence.length);
}

export function summarizeCriteria(
  task: TaskContract,
  criteriaResults: CriterionVerdict[],
  evidenceConsidered: number
): AcceptanceVerdict {
  const unmetRequired = criteriaResults.filter((r) => r.required && r.result !== 'pass').length;
  const unmetOptional = criteriaResults.filter((r) => !r.required && r.result !== 'pass').length;

  const verdict: AcceptanceVerdict['verdict'] =
    criteriaResults.length === 0 || unmetRequired > 0
      ? 'fail'
      : unmetOptional > 0
        ? 'partial'
        : 'pass';

  return {
    taskId: task.taskId,
    taskRevision: task.revision ?? 0,
    verdict,
    acceptedAt: Date.now(),
    criteriaResults,
    unmetRequired,
    evidenceConsidered,
  };
}

export function formatAcceptanceVerdict(verdict: AcceptanceVerdict, task: TaskContract): string {
  const head =
    `Task acceptance (${verdict.taskId}): ${verdict.verdict.toUpperCase()}\n` +
    `goal: ${task.goal}`;
  const rows = verdict.criteriaResults.map((r) => {
    const flag = r.result === 'pass' ? 'PASS' : r.result === 'fail' ? 'FAIL' : 'NO EVIDENCE';
    const bits = [`  [${flag}] ${r.metric} — expected ${r.expected}`];
    if (r.observed !== undefined) bits.push(`observed ${r.observed}`);
    if (r.evidenceId) bits.push(`(${r.evidenceId})`);
    if (!r.required) bits.push('(optional)');
    if (r.explanation && r.result !== 'pass') bits.push(`— ${r.explanation}`);
    return bits.join(' ');
  });
  const tail = [
    verdict.criteriaResults.length === 0
      ? 'no acceptance criteria defined'
      : `criteria: ${verdict.criteriaResults.length - verdict.unmetRequired}/${verdict.criteriaResults.length} met (${verdict.unmetRequired} required unmet), evidence records considered: ${verdict.evidenceConsidered}`,
    verdict.criteriaResults.length === 0
      ? verdict.verdict === 'pass'
        ? 'FINAL: historical PASS had no acceptance criteria — define criteria and re-verify.'
        : 'FINAL: not accepted — define at least one acceptance criterion before verification.'
      : verdict.verdict === 'pass'
        ? 'FINAL: PASS — acceptance criteria met with recorded evidence.'
        : 'FINAL: not accepted — record evidence for the missing metrics (record_evidence with task_id), repair what failed, then re-run task_acceptance.',
  ].join('\n');
  return [head, ...rows, '', tail].join('\n');
}
