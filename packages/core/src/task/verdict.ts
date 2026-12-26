/** Explicit acceptance commands outrank evidence-based contract verdicts. */
import { isDeepStrictEqual } from 'node:util';
import type { AcceptanceVerdict, TaskContract } from '@rdk-moss/contracts/task.js';
import type { EvidenceRecord } from '@rdk-moss/contracts/evidence.js';
import type { TaskStateSnapshot } from '@rdk-moss/contracts/task-runtime.js';
import { evaluateAcceptance, formatAcceptanceVerdict } from '@rdk-moss/contracts/task.js';
import {
  acceptanceSource,
  assertCurrentCommand,
  assertSavedCommand,
} from './acceptance-authority.js';
import { UNSTABLE_INPUTS, workspaceInputVersion } from './acceptance-inputs.js';
import { executeAcceptance } from './acceptance-command.js';
import type { AcceptanceExecutor, AcceptanceLocation } from './acceptance-command.js';
import { recordHarnessSuiteEvidence } from './suite-evidence.js';
import {
  type AcceptanceGuard,
  commitAcceptance,
  appendTaskRecord,
  appendTaskRecordUnlocked,
  listTaskEvidenceRecords,
  listTaskRecords,
} from '../task-runtime/artifacts.js';
import {
  noteCommittedAcceptance,
  inNativeAcceptanceSettlement,
  assertTaskAppendScopeOpen,
} from './acceptance-commit-scope.js';
import {
  appendTaskEvent,
  appendTaskEventUnlocked,
  emitAcceptanceLifecycle,
  getTaskStateSnapshot,
  readTaskHistorySnapshot,
  readTaskControl,
} from './task-store.js';
import {
  assertTaskExecutionCurrent,
  TaskExecutionSupersededError,
} from './task-execution-guard.js';

export type VerdictSource = 'command' | 'contract';

export interface TaskVerdict {
  taskId: string;
  taskRevision?: number;
  passed: boolean;
  source: VerdictSource;
  /** Human-readable verdict / failure evidence for the next agent turn. */
  detail: string;
  /**
   * The acceptance harness itself is unusable (command missing / timed out).
   * Repair turns cannot fix that, so the engine blocks the task and asks the
   * user instead of spending the repair budget on the same failure.
   */
  blocked?: {
    kind: 'acceptance_timeout' | 'acceptance_command_unavailable' | 'workspace_unconfirmed';
    detail: string;
  };
  /** Present when source is 'contract'. */
  verdict?: AcceptanceVerdict;
}

export interface VerdictProvider {
  readonly source: VerdictSource;
  evaluate(taskId: string, signal?: AbortSignal): Promise<TaskVerdict>;
}

// Only a successful durable append can attest acceptance, never a caller's
// source label. Identity is preserved through host wrappers returning verdicts.
const committedVerdicts = new WeakSet<TaskVerdict>();
export function isCommittedTaskVerdict(verdict: TaskVerdict): boolean {
  return committedVerdicts.has(verdict);
}

/** Command verdicts preserve the evidence tail separately from repair diagnostics. */
export interface CommandVerdictProviderOptions {
  timeoutMs?: number;
  workspaceDir?: string;
  acceptanceExecutor?: AcceptanceExecutor;
  location?: AcceptanceLocation;
}

export function createCommandVerdictProvider(
  command: string,
  options: CommandVerdictProviderOptions = {}
): VerdictProvider {
  return {
    source: 'command',
    async evaluate(taskId, signal) {
      return (await evaluateCommand(command, options, taskId, signal)).verdict;
    },
  };
}

type Control = Awaited<ReturnType<typeof readTaskControl>>;
function captureAuthority(state: Control | null, bound?: boolean, command?: string) {
  const task = state?.snapshot ? state.contract : undefined;
  if (state?.snapshot?.needsReplan)
    throw new TaskExecutionSupersededError(`task ${task?.taskId}: a current plan is required`);
  const saved = acceptanceSource(state?.events ?? []);
  if (bound) assertSavedCommand(saved.command, command);
  const check: AcceptanceGuard = (current, events) => {
    if (!isDeepStrictEqual(current, task))
      throw new TaskExecutionSupersededError('Acceptance revision changed during execution.');
    if (!isDeepStrictEqual(saved, acceptanceSource(events)))
      throw new TaskExecutionSupersededError(
        'Acceptance command or plan changed during execution.'
      );
  };
  return { task, check };
}

async function evaluateCommand(
  command: string,
  options: CommandVerdictProviderOptions & { bound?: boolean },
  taskId: string,
  signal?: AbortSignal
): Promise<ReturnType<typeof captureAuthority> & { verdict: TaskVerdict }> {
  const { workspaceDir } = options;
  // A one-off verify may differ from the saved oracle. Compare the stored
  // revision and command together, across (never locked during) execution.
  const before = workspaceDir ? await readTaskHistorySnapshot(workspaceDir, taskId) : null;
  const authority = captureAuthority(before, options.bound, command);
  const result = await executeAcceptance(
    {
      command,
      ...(workspaceDir !== undefined ? { workspaceDir } : {}),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.location ? { location: options.location } : {}),
    },
    signal,
    options.acceptanceExecutor,
    'repair'
  );
  signal?.throwIfAborted();
  assertTaskExecutionCurrent();
  if (workspaceDir) {
    const after = await readTaskControl(workspaceDir, taskId);
    if (after.snapshot?.needsReplan)
      throw new TaskExecutionSupersededError(`task ${taskId}: a current plan is required`);
    authority.check(after.snapshot ? after.contract : undefined, after.events);
  }
  const base = { taskId, taskRevision: authority.task?.revision ?? 0, source: 'command' as const };
  if (result.failureKind === 'workspace_unconfirmed')
    return {
      ...authority,
      verdict: {
        ...base,
        passed: false,
        detail: UNSTABLE_INPUTS,
        blocked: { kind: 'workspace_unconfirmed', detail: UNSTABLE_INPUTS },
      },
    };
  if (workspaceDir) assertTaskAppendScopeOpen(workspaceDir, true);
  if (workspaceDir && (result.passed || result.failureKind === 'exit_nonzero')) {
    await recordHarnessSuiteEvidence({
      workspaceDir,
      ...base,
      source: 'acceptance_command',
      testsPassed: result.passed,
      output: result.tail,
      check: authority.check,
      signal,
    });
  }
  signal?.throwIfAborted();
  if (workspaceDir) assertTaskAppendScopeOpen(workspaceDir, true);
  const output = options.acceptanceExecutor ? result.tail : (result.repairDetail ?? result.tail);
  const detail = result.passed
    ? `acceptance command exited 0${result.tail ? `\n${result.tail}` : ''}`
    : `acceptance command failed (exit ${result.exitCode}${result.timedOut ? ', timed out' : ''})\n${output}`;
  const blocked =
    result.failureKind === 'timeout'
      ? {
          kind: 'acceptance_timeout' as const,
          detail: `acceptance command timed out — the harness cannot decide; fix the command or raise its budget, then resume with \`moss task resume ${taskId} --accept "<command>"\`\n${detail}`,
        }
      : result.failureKind === 'command_unavailable'
        ? {
            kind: 'acceptance_command_unavailable' as const,
            detail: `acceptance command is unavailable (exit ${result.exitCode}) — nothing the agent writes can fix a missing command; install it, or correct the oracle with \`moss task resume ${taskId} --accept "<command>"\`\n${detail}`,
          }
        : undefined;
  return {
    ...authority,
    verdict: { ...base, passed: result.passed, detail, ...(blocked ? { blocked } : {}) },
  };
}

/** Settle one evaluation. Native PASS already crossed the durable acceptance barrier.
 * Only a deliberate recheck of an already accepted task needs to reopen it. */
export async function settleTaskVerification(
  workspace: string,
  before: TaskStateSnapshot,
  verdict: TaskVerdict,
  signal?: AbortSignal,
  expectedCommand?: string
): Promise<void> {
  const { taskId, revision: taskRevision, phase } = before;
  if (verdict.taskId !== taskId || (verdict.taskRevision ?? taskRevision) !== taskRevision)
    throw new TaskExecutionSupersededError('Verdict belongs to a different task or revision.');
  if (isCommittedTaskVerdict(verdict)) {
    if (phase !== 'accepted') return;
    signal = undefined;
  } else await assertCurrentCommand(workspace, taskId, expectedCommand);
  signal?.throwIfAborted();
  const data = { taskRevision, reason: '/task verify' };
  if (phase === 'accepted')
    await appendTaskEvent(workspace, taskId, 'verification_started', data, signal);
  else if (phase === 'failed' || phase === 'abandoned')
    await appendTaskEvent(workspace, taskId, 'task_resumed', data, signal);
  else if (['draft', 'understanding', 'planning', 'blocked'].includes(phase))
    await appendTaskEvent(workspace, taskId, 'execution_started', data, signal);
  if (verdict.blocked) {
    await appendTaskEvent(
      workspace,
      taskId,
      'blocked_on_user',
      { taskRevision, reason: verdict.blocked.detail.slice(0, 400) },
      signal
    );
  } else {
    await emitAcceptanceLifecycle(
      workspace,
      taskId,
      verdict.passed,
      verdict.detail,
      verdict.source,
      signal,
      taskRevision
    );
  }
  if (verdict.passed && !verdict.blocked && !isCommittedTaskVerdict(verdict)) {
    const settled = await getTaskStateSnapshot(workspace, taskId);
    if (settled?.phase !== 'accepted' || settled.revision !== taskRevision)
      throw new TaskExecutionSupersededError('Acceptance was not committed.');
    // End this tool batch only. A host may reuse its verdict object.
    noteCommittedAcceptance(workspace, verdict);
  }
  if (phase === 'accepted' && !verdict.passed) {
    const contract = (await listTaskRecords(workspace, Number.MAX_SAFE_INTEGER)).find(
      (row) => row.taskId === taskId
    );
    if (contract?.status === 'accepted' && (contract.revision ?? 0) === taskRevision)
      await appendTaskRecord(workspace, { ...contract, status: 'active', updatedAt: Date.now() });
    if (!verdict.blocked)
      await appendTaskEvent(workspace, taskId, 'note', {
        taskRevision,
        kind: 'regression',
        detail: 'previously PASS, now FAIL',
      });
  }
}

function checksLocalTests(task: TaskContract) {
  return task.acceptanceCriteria.some(
    (c) => c.metric === 'tests_pass' && (c.scope === 'local' || !task.targetDeviceId)
  );
}

/** Explain the previous measurement only. Acceptance always checks fresh evidence. */
export async function previousLocalTests(
  root: string,
  task: TaskContract,
  evidence: EvidenceRecord[],
  signal?: AbortSignal
) {
  if (!checksLocalTests(task)) return;
  let latest: EvidenceRecord | undefined;
  for (const row of evidence) {
    if (
      row.metric !== 'tests_pass' ||
      row.deviceId ||
      (row.taskRevision ?? 0) !== (task.revision ?? 0)
    )
      continue;
    if (!latest || row.timestamp >= latest.timestamp) latest = row;
  }
  if (!latest) return 'missing' as const;
  if (latest.source !== 'run_tests' || !latest.testInputVersion || latest.result === 'inconclusive')
    return 'unconfirmed' as const;
  const version = await workspaceInputVersion(root, signal);
  if (!version) return 'unconfirmed' as const;
  return version === latest.testInputVersion ? ('current' as const) : ('inputs_changed' as const);
}

async function currentVerdict(root: string, task: TaskContract, signal?: AbortSignal) {
  let evidence: EvidenceRecord[] = [];
  const observations = await listTaskEvidenceRecords(root, task.taskId, true, (rows) => {
    evidence = rows;
  });
  signal?.throwIfAborted();
  const input = observations.map((row) => (row.metric === 'tests_pass' ? { ...row } : row));
  if (checksLocalTests(task)) {
    const revision = task.revision ?? 0;
    const tests = input.filter(
      (row) => row.metric === 'tests_pass' && (row.taskRevision ?? 0) === revision
    );
    const version = tests.some((row) => row.testInputVersion)
      ? await workspaceInputVersion(root, signal)
      : undefined;
    // Retain the latest row, even when stale, so older successes cannot resurface.
    for (const row of tests) {
      if (row.deviceExecution && task.targetDeviceId) continue;
      if (row.source === 'run_tests' && version && row.testInputVersion === version) continue;
      row.result = 'inconclusive';
      delete row.observed;
    }
  }
  return { verdict: evaluateAcceptance(task, input), evidence };
}

export async function acceptanceAlreadySatisfied(
  workspaceDir: string,
  taskId: string,
  signal?: AbortSignal
): Promise<boolean> {
  signal?.throwIfAborted();
  const state = await readTaskControl(workspaceDir, taskId);
  signal?.throwIfAborted();
  if (!state.snapshot || state.snapshot.needsReplan || !state.contract.acceptanceCriteria.length)
    return false;
  return (await currentVerdict(workspaceDir, state.contract, signal)).verdict.verdict === 'pass';
}

export async function evaluateContractAcceptance(
  workspaceDir: string,
  taskId: string,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const { task, check } = captureAuthority(await readTaskControl(workspaceDir, taskId));
  if (!task) return null;
  const { verdict, evidence } = await currentVerdict(workspaceDir, task, signal);
  await commitAcceptance(workspaceDir, [verdict], { task, check, evidence, signal });
  return { task, verdict };
}

type NativeCheck = ReturnType<typeof captureAuthority> & { verdict?: TaskVerdict };

async function evaluateNative(
  workspace: string,
  taskId: string,
  request: NativeCheck,
  signal?: AbortSignal
): Promise<TaskVerdict> {
  signal?.throwIfAborted();
  const { task, check, verdict: command } = request;
  if (command?.blocked) return command;
  if (command && (!command.passed || !task)) {
    await commitAcceptance(workspace, [commandRow(command)], { check, signal });
    return command;
  }
  if (!task || (!command && !task.acceptanceCriteria.length)) {
    return {
      taskId,
      source: 'contract',
      passed: false,
      detail: task
        ? 'task has no acceptance criteria — define them with task_define (metric + expectation) before verification; a goal without a checkable definition of done cannot be accepted'
        : 'no task contract found — define one with task_define first',
    };
  }
  const measured = task.acceptanceCriteria.length
    ? await currentVerdict(workspace, task, signal)
    : undefined;
  const verdict = measured?.verdict;
  const evaluated: TaskVerdict = command ?? {
    taskId,
    taskRevision: task.revision ?? 0,
    source: 'contract',
    passed: verdict!.verdict === 'pass',
    detail: formatAcceptanceVerdict(verdict!, task),
    verdict,
  };
  const rows: [AcceptanceVerdict, ...AcceptanceVerdict[]] = [
    command ? commandRow(command) : verdict!,
  ];
  if (command && verdict) rows.unshift(verdict);
  await commitAcceptance(workspace, rows, {
    task,
    check,
    evidence: measured?.evidence,
    signal,
    publish: () => settleAcceptedContract(workspace, task, evaluated),
  });
  if (evaluated.passed) {
    committedVerdicts.add(evaluated);
    noteCommittedAcceptance(workspace, evaluated);
  } else signal?.throwIfAborted();
  return evaluated;
}

async function settleAcceptedContract(
  workspaceDir: string,
  task: TaskContract,
  result: TaskVerdict
): Promise<void> {
  const { taskId, revision: taskRevision = 0 } = task;
  const currentPhase = async () => {
    const { snapshot } = await readTaskControl(workspaceDir, taskId);
    if (snapshot?.revision !== taskRevision)
      throw new TaskExecutionSupersededError('Acceptance was not committed.');
    return snapshot.phase;
  };
  try {
    const before = await currentPhase();
    // A planning turn can already implement and measure the goal. Complete the
    // existing legal phase path before publishing its acceptance barrier.
    if (['draft', 'understanding', 'planning'].includes(before)) {
      await appendTaskEventUnlocked(workspaceDir, taskId, 'plan_ready', { taskRevision });
      await appendTaskEventUnlocked(workspaceDir, taskId, 'execution_started', { taskRevision });
    } else if (['failed', 'abandoned', 'blocked'].includes(before)) {
      await appendTaskEventUnlocked(workspaceDir, taskId, 'task_resumed', {
        taskRevision,
        reason: 'acceptance re-evaluation',
      });
    }
    await emitAcceptanceLifecycle(
      workspaceDir,
      taskId,
      true,
      result.detail,
      result.source,
      undefined,
      taskRevision,
      appendTaskEventUnlocked
    );
    if ((await currentPhase()) !== 'accepted')
      throw new TaskExecutionSupersededError('Acceptance was not committed.');
  } catch (error) {
    // Only compensate a known incomplete settlement on this same revision.
    const current = await currentPhase().catch(() => null);
    if (current && current !== 'accepted') {
      await appendTaskRecordUnlocked(workspaceDir, {
        ...task,
        status: task.status === 'accepted' ? 'active' : task.status,
        updatedAt: Date.now(),
      }).catch(() => {});
    }
    throw error;
  }
}

export function createContractVerdictProvider(workspaceDir: string): VerdictProvider {
  return createTaskVerdictProvider({ workspaceDir });
}

function commandRow({ taskId, passed, detail, taskRevision = 0 }: TaskVerdict): AcceptanceVerdict {
  return {
    taskId,
    taskRevision,
    verdict: passed ? 'pass' : 'fail',
    acceptedAt: Date.now(),
    criteriaResults: [
      {
        metric: 'acceptance_command',
        expected: 'exit 0',
        required: true,
        result: passed ? 'pass' : 'fail',
        explanation: detail.slice(0, 300),
      },
    ],
    unmetRequired: passed ? 0 : 1,
    evidenceConsidered: 0,
  };
}

/**
 * Command verdicts are authoritative when configured; the contract provider
 * covers tasks whose "done" is criteria-based. This is the single provider
 * the engine consults — command acceptance and robotics tasks share it.
 */
export function createTaskVerdictProvider(options: {
  workspaceDir: string;
  command?: string;
  bound?: boolean;
  acceptanceExecutor?: AcceptanceExecutor;
  location?: AcceptanceLocation;
}): VerdictProvider {
  const { command, workspaceDir } = options;
  return {
    source: command ? 'command' : 'contract',
    async evaluate(taskId, signal) {
      return inNativeAcceptanceSettlement(
        workspaceDir,
        async () => {
          signal?.throwIfAborted();
          const request = command
            ? await evaluateCommand(command, options, taskId, signal)
            : captureAuthority(await readTaskControl(workspaceDir, taskId), options.bound);
          return evaluateNative(workspaceDir, taskId, request, signal);
        },
        taskId
      );
    },
  };
}
