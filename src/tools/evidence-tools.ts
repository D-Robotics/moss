import type {
  EvidenceRecord,
  EvidenceResult,
  EvidenceStoreSummary,
} from '@rdk-moss/contracts/evidence.js';
import { evaluateExpectation } from '@rdk-moss/contracts/evidence.js';
import type { Tool } from '@rdk-moss/core/tools/tool-types.js';
import {
  appendEvidenceRecord,
  listEvidenceRecords,
  listTaskRecords,
} from '@rdk-moss/core/task-runtime/artifacts.js';
import { tryAppendTaskEvent } from '@rdk-moss/core/task/task-store.js';

// Canonical artifact IO lives in core (shared task runtime); re-exported here
// to keep the SDK surface stable.
export {
  appendEvidenceRecord,
  listEvidenceRecords,
} from '@rdk-moss/core/task-runtime/artifacts.js';

function newEvidenceId(): string {
  return `ev_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * `task_acceptance` already defaults to the latest contract when task_id is
 * omitted. Evidence did not: a real PASS recorded without task_id counted in
 * the evidence store but was invisible to acceptance, which answered
 * "[NO EVIDENCE]" for the metric the model had just measured. Attribute the
 * same way, and only for a metric the latest contract actually asks about.
 */
async function implicitTaskId(workspaceDir: string, metric: string): Promise<string> {
  const tasks = await listTaskRecords(workspaceDir).catch(() => []);
  if (tasks.length === 0) return '';
  const latest = tasks.reduce((best, task) => (task.updatedAt >= best.updatedAt ? task : best));
  return latest.acceptanceCriteria.some((criterion) => criterion.metric === metric)
    ? latest.taskId
    : '';
}

/**
 * record_evidence (robotics closed loop P0-8): the structured sink for every
 * success/failure claim. "Agent said success" is not task success — a claim
 * reduces to evidence records with an evaluated expectation, persisted to
 * workspace .moss/evidence.jsonl for acceptance and later analysis.
 */

export function summarizeEvidence(records: EvidenceRecord[]): EvidenceStoreSummary {
  const summary: EvidenceStoreSummary = {
    total: records.length,
    passed: 0,
    failed: 0,
    inconclusive: 0,
  };
  for (const record of records) {
    if (record.result === 'pass') summary.passed++;
    else if (record.result === 'fail') summary.failed++;
    else summary.inconclusive++;
  }
  return summary;
}

function formatRecord(record: EvidenceRecord, explanation?: string): string {
  const verdict =
    record.result === 'pass' ? 'PASS' : record.result === 'fail' ? 'FAIL' : 'INCONCLUSIVE';
  const lines = [
    `evidence ${record.evidenceId}: ${verdict} — ${record.metric}` +
      (record.expected !== undefined ? ` (expected ${record.expected})` : '') +
      (record.observed !== undefined ? ` (observed ${record.observed})` : ''),
  ];
  if (explanation) lines.push(`  check: ${explanation}`);
  const origin = [
    record.source,
    record.deviceId ? `device=${record.deviceId}` : '',
    record.taskId ? `task=${record.taskId}` : '',
  ]
    .filter(Boolean)
    .join(' ');
  if (origin) lines.push(`  origin: ${origin}`);
  if (record.details) lines.push(`  details: ${record.details.slice(0, 400)}`);
  return lines.join('\n');
}

export const recordEvidenceTool: Tool = {
  name: 'record_evidence',
  description:
    'Record one evidence row for an open /goal or task contract (metric, expected, observed) in .moss/evidence.jsonl. Do not call this for ordinary chat.\n' +
    'Pass expected + observed to auto-evaluate (expected ">=30", observed 31.2). An explicit result is only for external verdicts such as human observation. A result that conflicts with expected/observed is stored as inconclusive, not rewritten. source names the check (run_tests, exec, device_exec, human).',
  metadata: {
    leanDescription:
      'Record one evidence row for an open task (metric, expected, observed). Not for prose claims.',
    sideEffectClass: 'runtime_state',
    planMode: 'allow',
  },
  inputSchema: {
    type: 'object',
    properties: {
      metric: {
        type: 'string',
        description: 'What was measured (e.g. camera_fps, process_alive:app)',
      },
      expected: {
        type: 'string',
        description:
          'Expectation expression: numeric >=30, <=5, >0, <100, ==4, !=1; string ==hi, !=bye; contains err, not-contains fail, exists, matches ^active$',
      },
      observed: {
        type: 'string',
        description:
          'The observed value (numbers as strings are compared numerically, e.g. "31.2")',
      },
      result: {
        type: 'string',
        description: 'Explicit verdict pass|fail|inconclusive (only when not auto-evaluating)',
        enum: ['pass', 'fail', 'inconclusive'],
      },
      source: {
        type: 'string',
        description: 'Where the observation came from (device_exec, run_tests, human…)',
      },
      device_id: { type: 'string', description: 'Device this evidence was measured on (optional)' },
      task_id: { type: 'string', description: 'Task this evidence belongs to (optional)' },
      details: { type: 'string', description: 'Raw output / extra context (optional)' },
    },
    required: ['metric', 'source'],
  },
  normalizeInput(input, _ctx) {
    if (input && typeof input === 'object' && input.observed === null) {
      const normalized = { ...input };
      delete normalized.observed;
      return normalized;
    }
    if (
      input &&
      typeof input === 'object' &&
      input.observed !== undefined &&
      typeof input.observed !== 'string'
    ) {
      return { ...input, observed: String(input.observed) };
    }
    return input;
  },
  async execute(input, ctx) {
    if (ctx.taskContracts === 'deny') {
      return 'Error: task contracts are only created for /goal or an explicit task. Answer the user directly — do not record evidence or retry this tool.';
    }
    const metric = String(input.metric ?? '').trim();
    const source = String(input.source ?? '').trim();
    if (!metric) return 'Error: record_evidence: metric is required.';
    if (!source) return 'Error: record_evidence: source is required.';

    const requestedTaskId = input.task_id ? String(input.task_id).trim() : '';
    let taskId = requestedTaskId;
    let unknownTask = false;
    let knownTaskIds: string[] = [];
    if (requestedTaskId) {
      const known = await listTaskRecords(ctx.workspaceDir).catch(() => []);
      knownTaskIds = known.map((task) => task.taskId);
      unknownTask = !knownTaskIds.includes(requestedTaskId);
    } else {
      taskId = await implicitTaskId(ctx.workspaceDir, metric);
    }

    const observed =
      input.observed === undefined || input.observed === null
        ? undefined
        : typeof input.observed === 'string' ||
            typeof input.observed === 'number' ||
            typeof input.observed === 'boolean'
          ? input.observed
          : String(input.observed);

    const explicitResult =
      input.result === 'pass' || input.result === 'fail' || input.result === 'inconclusive'
        ? (input.result as EvidenceResult)
        : undefined;

    let result: EvidenceResult;
    let automaticResult: EvidenceResult | undefined;
    let explanation: string | undefined;
    let comparator: EvidenceRecord['comparator'];
    const expected =
      input.expected === undefined || input.expected === null ? undefined : String(input.expected);

    if (expected !== undefined && expected.trim() !== '') {
      const evaluation = evaluateExpectation(expected, observed);
      automaticResult = evaluation.result;
      if (evaluation.comparator !== 'none') comparator = evaluation.comparator;
      if (explicitResult !== undefined && explicitResult !== evaluation.result) {
        // F24: a conflict between the caller's explicit verdict and the
        // auto-evaluation is never silently rewritten in either direction —
        // it surfaces as inconclusive with both sides named, so a false PASS
        // cannot be manufactured and an honest FAIL cannot be discarded.
        result = 'inconclusive';
        explanation =
          `explicit result "${explicitResult}" conflicts with auto-evaluation "${evaluation.result}" ` +
          `(${evaluation.explanation}) — recorded inconclusive; re-measure or correct expected/observed`;
      } else {
        result = evaluation.result;
        explanation = evaluation.explanation;
      }
    } else if (explicitResult) {
      result = explicitResult;
    } else if (observed !== undefined) {
      result = 'inconclusive';
      explanation = 'observed value without expectation — no verdict derivable';
    } else {
      return 'Error: record_evidence: give expected+observed (auto-evaluated) or an explicit result.';
    }

    const record: EvidenceRecord = {
      evidenceId: newEvidenceId(),
      source,
      metric,
      result,
      timestamp: Date.now(),
      ...(expected !== undefined ? { expected } : {}),
      ...(observed !== undefined ? { observed } : {}),
      ...(comparator ? { comparator } : {}),
      ...(explicitResult !== undefined ? { explicitResult } : {}),
      ...(automaticResult !== undefined ? { automaticResult } : {}),
      ...(input.device_id ? { deviceId: String(input.device_id) } : {}),
      ...(taskId ? { taskId } : {}),
      ...(input.details ? { details: String(input.details) } : {}),
    };
    try {
      await appendEvidenceRecord(ctx.workspaceDir, record);
    } catch (err) {
      return `Error: record_evidence: cannot persist to .moss/evidence.jsonl: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (record.taskId) {
      // Task OS M4: keep the unified runtime's timeline in sync (info event;
      // no-op when the task is settled or unknown to the runtime).
      await tryAppendTaskEvent(ctx.workspaceDir, record.taskId, 'evidence_recorded', {
        metric: record.metric,
        result: record.result,
      }).catch(() => undefined);
    }
    const summary = summarizeEvidence(await listEvidenceRecords(ctx.workspaceDir));
    const attribution =
      taskId && !requestedTaskId
        ? `\n  task: ${taskId} (latest contract; task_id omitted)`
        : unknownTask
          ? `\n  task: ${taskId} — no task contract has this id, so this row will not count toward task_acceptance` +
            (knownTaskIds.length
              ? ` (known ids: ${knownTaskIds.slice(-3).join(', ')}). Record it again with the right id.`
              : ' (no contract defined yet — call task_define first).')
          : '';
    return (
      formatRecord(record, explanation) +
      attribution +
      `\n  workspace evidence: ${summary.passed} pass / ${summary.failed} fail / ${summary.inconclusive} inconclusive of ${summary.total}`
    );
  },
};

export const evidenceTools: Tool[] = [recordEvidenceTool];
