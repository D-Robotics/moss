/** Explicit acceptance commands outrank evidence-based contract verdicts. */
import type { AcceptanceVerdict, TaskContract } from '@rdk-moss/contracts/task.js';
import type { EvidenceRecord } from '@rdk-moss/contracts/evidence.js';
import type { TaskStateSnapshot } from '@rdk-moss/contracts/task-runtime.js';
import { evaluateAcceptance, formatAcceptanceVerdict } from '@rdk-moss/contracts/task.js';
import { assertCurrentCommand, persistedAcceptanceCommand } from './acceptance-authority.js';
import { UNSTABLE_INPUTS, workspaceInputVersion } from './acceptance-inputs.js';
import { runAcceptanceCommandInWorkspace } from './acceptance-command.js';
import type { AcceptanceExecutor, AcceptanceLocation } from './acceptance-command.js';
import { recordHarnessSuiteEvidence } from './suite-evidence.js';
import {
  appendAcceptanceVerdict,
  appendTaskRecord,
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
  emitAcceptanceLifecycle,
  getTaskStateSnapshot,
  readTaskState,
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

/**
 * Exit-code acceptance: pass = exit 0, fail detail = combined output tail.
 * Used as-is by the engine's VERIFYING phase.
 */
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
  return commandVerdictProvider(command, options, options.workspaceDir);
}

function commandVerdictProvider(
  command: string,
  options: CommandVerdictProviderOptions,
  workspaceDir?: string
): VerdictProvider {
  return {
    source: 'command',
    async evaluate(taskId, signal) {
      const snapshot = workspaceDir ? await getTaskStateSnapshot(workspaceDir, taskId) : null;
      const revision = snapshot?.revision ?? 0;
      if (snapshot?.needsReplan)
        throw new TaskExecutionSupersededError(`task ${taskId}: a current plan is required`);
      // A resume may replace the oracle without changing the task revision.
      // A one-off verify may deliberately use a different command, so compare
      // the stored authority with itself across the actual execution.
      const authority = workspaceDir
        ? await persistedAcceptanceCommand(workspaceDir, taskId)
        : undefined;
      const result = await runAcceptanceCommandInWorkspace(
        {
          command,
          ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
          ...(options.location ? { location: options.location } : {}),
        },
        signal,
        workspaceDir,
        options.acceptanceExecutor
      );
      signal?.throwIfAborted();
      assertTaskExecutionCurrent();
      if (workspaceDir) {
        await assertCurrentRevision(workspaceDir, taskId, revision);
        if (authority !== (await persistedAcceptanceCommand(workspaceDir, taskId)))
          throw new TaskExecutionSupersededError('Acceptance command changed during execution.');
      }
      if (result.failureKind === 'workspace_unconfirmed')
        return {
          taskId,
          taskRevision: revision,
          passed: false,
          source: 'command',
          detail: UNSTABLE_INPUTS,
          blocked: { kind: 'workspace_unconfirmed', detail: UNSTABLE_INPUTS },
        };
      if (workspaceDir) assertTaskAppendScopeOpen(workspaceDir, true);
      if (workspaceDir && (result.passed || result.failureKind === 'exit_nonzero')) {
        await recordHarnessSuiteEvidence({
          workspaceDir,
          taskId,
          taskRevision: revision,
          source: 'acceptance_command',
          testsPassed: result.passed,
          output: result.tail,
          signal,
        });
      }
      signal?.throwIfAborted();
      if (workspaceDir) assertTaskAppendScopeOpen(workspaceDir, true);
      const detail = result.passed
        ? `acceptance command exited 0${result.tail ? `\n${result.tail}` : ''}`
        : `acceptance command failed (exit ${result.exitCode}${result.timedOut ? ', timed out' : ''})\n${result.tail}`;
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
        taskId,
        taskRevision: revision,
        passed: result.passed,
        source: 'command',
        detail,
        ...(blocked ? { blocked } : {}),
      };
    },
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
  const evidence = await listTaskEvidenceRecords(root, task.taskId, true);
  signal?.throwIfAborted();
  if (checksLocalTests(task)) {
    const revision = task.revision ?? 0;
    const tests = evidence.filter(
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
  return evaluateAcceptance(task, evidence);
}

export async function acceptanceAlreadySatisfied(
  workspaceDir: string,
  taskId: string,
  signal?: AbortSignal
): Promise<boolean> {
  signal?.throwIfAborted();
  const state = await readTaskState(workspaceDir, taskId);
  signal?.throwIfAborted();
  if (!state || state.snapshot.needsReplan || !state.contract.acceptanceCriteria.length)
    return false;
  return (await currentVerdict(workspaceDir, state.contract, signal)).verdict === 'pass';
}

export async function evaluateContractAcceptance(
  workspaceDir: string,
  taskId: string,
  signal?: AbortSignal
): Promise<{ verdict: AcceptanceVerdict; task: TaskContract } | null> {
  return evaluateContractWithAuthority(workspaceDir, taskId, signal, false);
}

async function evaluateContractWithAuthority(
  workspaceDir: string,
  taskId: string,
  signal: AbortSignal | undefined,
  commandPassed: boolean,
  recordAuthority?: (commitStarted: boolean) => Promise<void>,
  expectedRevision?: number
): Promise<{ verdict: AcceptanceVerdict; task: TaskContract } | null> {
  signal?.throwIfAborted();
  const state = await readTaskState(workspaceDir, taskId);
  signal?.throwIfAborted();
  if (!state) return null;
  const task = state.contract;
  if (expectedRevision !== undefined && (task.revision ?? 0) !== expectedRevision)
    throw new TaskExecutionSupersededError(`task ${task.taskId}: acceptance revision changed`);
  if (state.snapshot.needsReplan)
    throw new TaskExecutionSupersededError(`task ${task.taskId}: a current plan is required`);

  const verdict = await currentVerdict(workspaceDir, task, signal);
  signal?.throwIfAborted();
  // The last abort check is at append dispatch. Once the PASS commit starts,
  // finish its ledger despite later cancellation. Failed IO never attests PASS.
  const contractAudit = !commandPassed || task.acceptanceCriteria.length > 0;
  if (contractAudit) await appendAcceptanceVerdict(workspaceDir, verdict, signal);
  await recordAuthority?.(contractAudit);

  if ((verdict.verdict === 'pass' || commandPassed) && task.status !== 'accepted') {
    await appendTaskRecord(workspaceDir, { ...task, status: 'accepted', updatedAt: Date.now() });
  } else if (verdict.verdict === 'fail' && task.status === 'active') {
    await appendTaskRecord(
      workspaceDir,
      { ...task, status: 'failed', updatedAt: Date.now() },
      signal
    );
  }
  return { verdict, task };
}

async function settleAcceptedContract(
  workspaceDir: string,
  result: { verdict: AcceptanceVerdict; task: TaskContract },
  source: VerdictSource,
  detail: string
): Promise<void> {
  try {
    const before = await getTaskStateSnapshot(workspaceDir, result.task.taskId);
    // A planning turn can already implement and measure the goal. Complete the
    // existing legal phase path before publishing its acceptance barrier.
    if (before && ['draft', 'understanding', 'planning'].includes(before.phase)) {
      await appendTaskEvent(workspaceDir, result.task.taskId, 'plan_ready');
      await appendTaskEvent(workspaceDir, result.task.taskId, 'execution_started');
    } else if (before && ['failed', 'abandoned', 'blocked'].includes(before.phase)) {
      await appendTaskEvent(workspaceDir, result.task.taskId, 'task_resumed', {
        reason: 'acceptance re-evaluation',
      });
    }
    await emitAcceptanceLifecycle(
      workspaceDir,
      result.task.taskId,
      true,
      detail,
      source,
      undefined,
      result.task.revision ?? 0
    );
    const after = await getTaskStateSnapshot(workspaceDir, result.task.taskId);
    if (after && after.phase !== 'accepted') {
      throw new Error(`task ${result.task.taskId} cannot accept from ${after.phase}`);
    }
  } catch (error) {
    // These are separate durable appends, not a transaction. Retain the audit
    // trail, but compensate only this incomplete settlement; a prior completed
    // lifecycle acceptance must never be undone.
    const current = await getTaskStateSnapshot(workspaceDir, result.task.taskId).catch(() => null);
    if (current?.phase !== 'accepted') {
      await appendTaskRecord(workspaceDir, {
        ...result.task,
        status: result.task.status === 'accepted' ? 'active' : result.task.status,
        updatedAt: Date.now(),
      }).catch(() => {});
    }
    throw error;
  }
}

export function createContractVerdictProvider(workspaceDir: string): VerdictProvider {
  return {
    source: 'contract',
    async evaluate(taskId, signal) {
      return inNativeAcceptanceSettlement(
        workspaceDir,
        async () => {
          signal?.throwIfAborted();
          // Guard: a draft contract with no criteria would trivially "pass"
          // (nothing to fail). No criteria = no defined done = not accepted.
          const tasks = await listTaskRecords(workspaceDir, Number.MAX_SAFE_INTEGER);
          signal?.throwIfAborted();
          const task = tasks.find((candidate) => candidate.taskId === taskId);
          if (task && task.acceptanceCriteria.length === 0) {
            return {
              taskId,
              passed: false,
              source: 'contract',
              detail:
                'task has no acceptance criteria — define them with task_define (metric + expectation) before verification; a goal without a checkable definition of done cannot be accepted',
            };
          }
          const result = await evaluateContractAcceptance(workspaceDir, taskId, signal);
          if (!result) {
            return {
              taskId,
              passed: false,
              source: 'contract',
              detail: 'no task contract found — define one with task_define first',
            };
          }
          const evaluated: TaskVerdict = {
            taskId,
            taskRevision: result.task.revision ?? 0,
            passed: result.verdict.verdict === 'pass',
            source: 'contract',
            detail: formatAcceptanceVerdict(result.verdict, result.task),
            verdict: result.verdict,
          };
          if (evaluated.passed) {
            await settleAcceptedContract(workspaceDir, result, 'contract', evaluated.detail);
            committedVerdicts.add(evaluated);
            noteCommittedAcceptance(workspaceDir, evaluated);
          } else signal?.throwIfAborted();
          return evaluated;
        },
        taskId
      );
    },
  };
}

async function recordCommandVerdictRow(
  workspaceDir: string,
  taskId: string,
  passed: boolean,
  detail: string,
  signal?: AbortSignal,
  taskRevision = 0
): Promise<void> {
  await appendAcceptanceVerdict(
    workspaceDir,
    {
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
    },
    signal
  );
}

/**
 * Command verdicts are authoritative when configured; the contract provider
 * covers tasks whose "done" is criteria-based. This is the single provider
 * the engine consults — command acceptance and robotics tasks share it.
 */
export function createTaskVerdictProvider(options: {
  workspaceDir: string;
  command?: string;
  acceptanceExecutor?: AcceptanceExecutor;
  location?: AcceptanceLocation;
}): VerdictProvider {
  const contract = createContractVerdictProvider(options.workspaceDir);
  if (!options.command) return contract;
  const command = commandVerdictProvider(
    options.command,
    {
      ...(options.acceptanceExecutor ? { acceptanceExecutor: options.acceptanceExecutor } : {}),
      ...(options.location ? { location: options.location } : {}),
    },
    options.workspaceDir
  );
  return {
    source: 'command',
    async evaluate(taskId, signal) {
      return inNativeAcceptanceSettlement(
        options.workspaceDir,
        async () => {
          const commandVerdict = await command.evaluate(taskId, signal);
          signal?.throwIfAborted();
          if (commandVerdict.blocked) return commandVerdict;
          if (commandVerdict.passed) {
            // Command passed — still record the contract evaluation for the trail.
            const recorded = await evaluateContractWithAuthority(
              options.workspaceDir,
              taskId,
              signal,
              true,
              (commitStarted) =>
                recordCommandVerdictRow(
                  options.workspaceDir,
                  taskId,
                  true,
                  commandVerdict.detail,
                  commitStarted ? undefined : signal,
                  commandVerdict.taskRevision ?? 0
                ),
              commandVerdict.taskRevision ?? 0
            );
            if (recorded) {
              await settleAcceptedContract(
                options.workspaceDir,
                recorded,
                'command',
                commandVerdict.detail
              );
              committedVerdicts.add(commandVerdict);
              noteCommittedAcceptance(options.workspaceDir, commandVerdict);
            } else {
              // Keep the command audit even when no contract exists. This row
              // alone cannot attest a native contract/lifecycle settlement.
              signal?.throwIfAborted();
              await recordCommandVerdictRow(
                options.workspaceDir,
                taskId,
                true,
                commandVerdict.detail,
                signal,
                commandVerdict.taskRevision ?? 0
              );
            }
            return commandVerdict;
          }
          await recordCommandVerdictRow(
            options.workspaceDir,
            taskId,
            false,
            commandVerdict.detail,
            signal,
            commandVerdict.taskRevision ?? 0
          );
          return commandVerdict;
        },
        taskId
      );
    },
  };
}

async function assertCurrentRevision(
  workspaceDir: string,
  taskId: string,
  expectedRevision: number
): Promise<void> {
  const current = (await listTaskRecords(workspaceDir, Number.MAX_SAFE_INTEGER)).find(
    (task) => task.taskId === taskId
  );
  if ((current?.revision ?? 0) !== expectedRevision)
    throw new TaskExecutionSupersededError(`task ${taskId}: acceptance revision changed`);
}
