import type { EvidenceRecord } from '@rdk-moss/contracts/evidence.js';
import { appendEvidenceRecordWithSignal, type AcceptanceGuard } from '../task-runtime/artifacts.js';
import { isTaskExecutionSupersededError } from './task-execution-guard.js';

function evidenceId(metric: string): string {
  return `ev_${Date.now().toString(36)}_${metric}_${Math.random().toString(36).slice(2, 6)}`;
}

export async function recordHarnessSuiteEvidence(input: {
  workspaceDir: string;
  taskId?: string;
  taskRevision?: number;
  testInputVersion?: string;
  /** `verify_fix` stays accepted so evidence files written before the merge still parse. */
  source: 'run_tests' | 'verify_fix' | 'acceptance_command';
  /** null supersedes a prior observation when this run could not confirm a result. */
  testsPassed?: boolean | null;
  buildPassed?: boolean;
  typecheckPassed?: boolean;
  output?: string;
  signal?: AbortSignal;
  check?: AcceptanceGuard;
  onRecorded?: (evidenceId: string) => void;
}): Promise<number> {
  try {
    input.signal?.throwIfAborted();
    const { taskId } = input;
    if (!taskId) return 0;
    const rows = {
      tests_pass: input.testsPassed,
      build_ok: input.buildPassed,
      typecheck_ok: input.typecheckPassed,
    };
    let count = 0;
    const output = (input.output ?? '').slice(0, 500);
    const base = Date.now();
    for (const [metric, passed] of Object.entries(rows)) {
      if (passed === undefined) continue;
      const record: EvidenceRecord = {
        evidenceId: evidenceId(metric),
        taskId,
        ...(input.taskRevision !== undefined ? { taskRevision: input.taskRevision } : {}),
        source: input.source,
        metric,
        ...(metric === 'tests_pass' && input.testInputVersion
          ? { testInputVersion: input.testInputVersion }
          : {}),
        expected: '==true',
        ...(passed === null ? {} : { observed: passed }),
        result: passed === null ? 'inconclusive' : passed ? 'pass' : 'fail',
        timestamp: base + count++,
        ...(output ? { details: output } : {}),
      };
      await appendEvidenceRecordWithSignal(input.workspaceDir, record, input.signal, input.check);
      input.onRecorded?.(record.evidenceId);
    }
    return count;
  } catch (error) {
    if (isTaskExecutionSupersededError(error)) throw error;
    input.signal?.throwIfAborted();
    return 0;
  }
}
