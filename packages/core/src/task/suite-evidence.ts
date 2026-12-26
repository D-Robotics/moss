/**
 * A test, build, or typecheck run is evidence only for the metric it
 * measured: tests_pass, build_ok, or typecheck_ok, by exact name. Other
 * acceptance items still need record_evidence.
 *
 * Only an explicitly bound task can receive evidence from a suite run.
 */
import type { EvidenceRecord } from '@rdk-moss/contracts/evidence.js';
import { appendEvidenceRecordWithSignal } from '../task-runtime/artifacts.js';
import { isTaskExecutionSupersededError } from './task-execution-guard.js';

function evidenceId(metric: string): string {
  return `ev_${Date.now().toString(36)}_${metric}_${Math.random().toString(36).slice(2, 6)}`;
}

export async function recordHarnessSuiteEvidence(input: {
  workspaceDir: string;
  taskId?: string;
  taskRevision?: number;
  /** `verify_fix` stays accepted so evidence files written before the merge still parse. */
  source: 'run_tests' | 'verify_fix' | 'acceptance_command';
  /** null supersedes a prior observation when this run could not confirm a result. */
  testsPassed?: boolean | null;
  buildPassed?: boolean;
  typecheckPassed?: boolean;
  output?: string;
  signal?: AbortSignal;
}): Promise<number> {
  try {
    input.signal?.throwIfAborted();
    const { taskId } = input;
    if (!taskId) return 0;
    const rows: Array<{ metric: string; passed: boolean | null }> = [];
    if (input.testsPassed !== undefined) {
      rows.push({ metric: 'tests_pass', passed: input.testsPassed });
    }
    if (input.buildPassed !== undefined) {
      rows.push({ metric: 'build_ok', passed: input.buildPassed });
    }
    if (input.typecheckPassed !== undefined) {
      rows.push({ metric: 'typecheck_ok', passed: input.typecheckPassed });
    }
    if (rows.length === 0) return 0;
    const output = (input.output ?? '').slice(0, 500);
    const base = Date.now();
    for (const [index, row] of rows.entries()) {
      const record: EvidenceRecord = {
        evidenceId: evidenceId(row.metric),
        taskId,
        ...(input.taskRevision !== undefined ? { taskRevision: input.taskRevision } : {}),
        source: input.source,
        metric: row.metric,
        expected: '==true',
        ...(row.passed === null ? {} : { observed: row.passed }),
        result: row.passed === null ? 'inconclusive' : row.passed ? 'pass' : 'fail',
        timestamp: base + index,
        ...(output ? { details: output } : {}),
      };
      await appendEvidenceRecordWithSignal(input.workspaceDir, record, input.signal);
    }
    return rows.length;
  } catch (error) {
    if (isTaskExecutionSupersededError(error)) throw error;
    input.signal?.throwIfAborted();
    return 0;
  }
}
