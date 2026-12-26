/**
 * Task engine (Task OS M3) — drives one task from natural-language goal to a
 * verified result. The engine owns every phase-moving lifecycle event; the
 * agent records evidence, failures and repairs. A VerdictProvider decides acceptance.
 */
import {
  isResumableTaskPhase,
  isTerminalTaskPhase,
  latestTaskFailureDetail,
  type TaskStateSnapshot,
} from '@rdk-moss/contracts/task-runtime.js';
import { ErrorCode, MossError } from '@rdk-moss/foundation/errors.js';
import type { CommandExecutionPolicy } from '@rdk-moss/contracts/execution.js';
import { withCommandPolicy } from '@rdk-moss/foundation/utils/run-process.js';
import {
  appendTaskEvent,
  buildTaskTimeline,
  createDraftTask,
  formatTaskTimeline,
  getTaskStateSnapshot,
  localizeTaskDetail,
  listTaskEvents,
  readTaskState,
  tryAppendTaskEvent,
} from './task-store.js';
import { injectExperienceIntoPrompt } from '../experience/experience-library.js';
import {
  acceptanceCommandFromEvents,
  acceptanceSource,
  setPersistedAcceptanceCommand,
  withTurnAuthority,
  type TurnChecks,
  assertSavedCommand,
} from './acceptance-authority.js';
import type { TaskVerdict, VerdictProvider } from './verdict.js';
import { withTaskExecutionGuard } from './task-execution-guard.js';
import type { AgentTurnResult, AgentTurnRunner } from './agent-turn.js';
import { UNSTABLE_INPUTS } from './acceptance-inputs.js';
import { taskConclusion, type TaskConclusion } from './conclusion.js';
import type { AcceptanceExecutor, AcceptanceLocation } from './acceptance-command.js';
import {
  acceptanceAlreadySatisfied,
  previousLocalTests,
  createTaskVerdictProvider,
  isCommittedTaskVerdict,
  settleTaskVerification,
} from './verdict.js';
import {
  inTaskExecutionControlScope,
  isTaskExecutionSupersededError,
  TaskExecutionSupersededError,
} from './task-execution-guard.js';

export interface TaskEngineDeps extends CommandExecutionPolicy {
  workspaceDir: string;
  /**
   * One agent turn. A string is the assistant text; `runTurn.stopReason` may
   * carry the agent stop reason (the string-returning runner does this).
   * An `AgentTurnResult` object may carry `stopReason` instead. A reason
   * that starts with `budget_` ends the run unless the task is already settled.
   */
  runTurn: AgentTurnRunner<string | AgentTurnResult>;
  /** Defaults to contract acceptance; a command provider overrides it. */
  verdictProvider?: VerdictProvider;
  /** Host-owned command execution. */
  acceptanceExecutor?: AcceptanceExecutor;
  acceptanceLocation?: AcceptanceLocation;
  /** Repair cycles before the task is declared failed (default 5). */
  maxRepairAttempts?: number;
  /** Safety bound on total agent turns (default 24). */
  maxTurns?: number;
  signal?: AbortSignal;
  /** Live progress for interfaces (TUI / REPL / headless). */
  onProgress?: (progress: TaskEngineProgress) => void;
}

export interface TaskEngineProgress {
  taskId: string;
  phase: string;
  turn: number;
  detail: string;
}

export interface TaskRunResult {
  conclusion?: TaskConclusion;
  /** State on entry; only the final snapshot and outcome attest completion. */
  resume?: {
    revision: number;
    localTests?: Awaited<ReturnType<typeof previousLocalTests>>;
    needsReplan: boolean;
    blocked?: NonNullable<TaskVerdict['blocked']>['kind'] | 'pending_write' | 'session_unavailable';
  };
  snapshot: TaskStateSnapshot;
  /** User-facing word for how the run ended. `aborted` is Esc — resumable, not a crash. */
  outcome: 'pass' | 'fail' | 'blocked' | 'aborted';
  verdictDetail?: string;
  /** Latest applied `task_failed` detail (never `aborted`) — the engine's why. */
  failureDetail?: string;
  /** Latest `blocked_on_user` reason — what the harness could not do. */
  blockedReason?: string;
  timeline: string;
  turns: number;
}

/**
 * Long tasks need more than a demo loop. Two repairs and eight turns ended
 * real failure-repair work while the diagnosis was still moving. Callers can
 * still pass a tighter budget.
 */
export const DEFAULT_MAX_REPAIR_ATTEMPTS = 5;
export const DEFAULT_MAX_TURNS = 24;

function planningPrompt(
  goal: string,
  taskId: string,
  acceptanceCommand?: string,
  capabilityLayer?: string
): string {
  return [
    '[task-phase:planning]',
    `Goal: ${goal}`,
    acceptanceCommand
      ? `The runtime checks "${acceptanceCommand}" for exit 0. Define criteria that mirror it.`
      : 'Define machine-checkable criteria with metrics and expected values.',
    ...(capabilityLayer ? [capabilityLayer] : []),
    `Use task_define then task_plan_update with task_id="${taskId}". Keep the plan short and scoped to the goal.`,
    'Implement the requested change in this turn. Do not pause for plan approval.',
    verificationInstruction(acceptanceCommand),
  ].join('\n');
}

function verificationInstruction(command?: string): string {
  return command
    ? 'Leave final verification to the runtime. Avoid duplicating the acceptance command or predicting its result.'
    : 'Collect fresh evidence on the same target. Use run_tests for tests_pass and record_evidence for other local measurements, then call task_acceptance.';
}

function executionPrompt(goal: string, taskId: string, command?: string): string {
  return [
    '[task-phase:executing]',
    `Goal: ${goal}`,
    `Continue implementing the plan for task_id="${taskId}".`,
    verificationInstruction(command),
  ].join('\n');
}

/** What a repair turn needs to know about repairs/failures already on record. */
interface RepairHistory {
  /** Repair actions already applied (oldest first), capped to keep prompts small. */
  repairs: string[];
  /** Symptoms of failures still unresolved, capped likewise. */
  openFailures: string[];
}

const REPAIR_HISTORY_MAX_ENTRIES = 3;
const REPAIR_HISTORY_MAX_CHARS = 200;

function repairHistoryFrom(snapshot: TaskStateSnapshot | null): RepairHistory {
  if (!snapshot) return { repairs: [], openFailures: [] };
  const clip = (text: string): string =>
    text.length > REPAIR_HISTORY_MAX_CHARS ? `${text.slice(0, REPAIR_HISTORY_MAX_CHARS)}…` : text;
  return {
    repairs: snapshot.repairs
      .slice(-REPAIR_HISTORY_MAX_ENTRIES)
      .map((repair) => clip(repair.action)),
    openFailures: snapshot.failures
      .filter((failure) => !failure.resolved)
      .slice(-REPAIR_HISTORY_MAX_ENTRIES)
      .map((failure) => clip(failure.symptom)),
  };
}

function repairPrompt(
  goal: string,
  verdictDetail: string,
  attempt: number,
  history: RepairHistory,
  command?: string
): string {
  const lines = [
    '[task-phase:repairing]',
    `Verification attempt ${attempt} FAILED. Diagnose and repair, then re-measure.`,
    '',
    'Verdict:',
    verdictDetail,
    '',
    `Goal: ${goal}`,
  ];
  // Reverify failed after at least one applied repair: the fixes below did
  // not clear the verdict, so repeating them burns a repair cycle for
  // nothing. This section is what turns a re-fail into a hypothesis change
  // instead of the same fix re-applied.
  if (history.repairs.length > 0) {
    lines.push('', 'Repairs already applied (verification STILL fails afterwards):');
    for (const repair of history.repairs) lines.push(`- ${repair}`);
    lines.push(
      'These did not clear the verdict. Do NOT repeat them. Form a different root-cause hypothesis, confirm it against a probe of the failing system, then apply a different minimal fix.'
    );
  }
  if (history.openFailures.length > 0) {
    lines.push('', 'Failures still unresolved on record:');
    for (const symptom of history.openFailures) lines.push(`- ${symptom}`);
  }
  lines.push(
    '',
    'Steps:',
    '1. Identify the root cause from the verdict and any logs/probes you need — state it as a hypothesis you can check before editing.',
    '2. record_failure with the symptom and your diagnosis (include task_id).',
    '3. Apply the minimal fix; record_repair with what you changed (include task_id).',
    verificationInstruction(command),
    'Do not work around or weaken the acceptance criteria. Do not claim success without recorded evidence.'
  );
  return lines.join('\n');
}

interface RunLoopState {
  resumeSession?: string;
  command?: string;
  taskId: string;
  userGoal?: string;
  turns: number;
  repairsUsed: number;
  lastVerdict?: TaskVerdict;
  checks?: TurnChecks;
}

/**
 * Run one agent turn. Order after the turn:
 * settled (accepted, failed, abandoned, blocked) is kept — `task_failed`
 * from there throws and the catch would report "run crashed";
 * Esc returns ok so the caller continues to the loop top, which records
 * aborted; a `budget_*` stop records the failure and does not open another turn.
 */
export const INTENT_REVISED_REASON =
  'The user changed the intent during the run. Start a new goal with the updated instructions and acceptance criteria.';

async function runAgentTurn(
  deps: TaskEngineDeps,
  state: RunLoopState,
  prompt: string,
  phase: string,
  userGoal?: string
): Promise<'ok' | 'budget' | 'hold' | 'blocked'> {
  if (state.resumeSession) {
    await appendTaskEvent(deps.workspaceDir, state.taskId, 'note', {
      kind: 'resume_session',
      taskSession: state.resumeSession,
    });
    state.resumeSession = undefined;
  }
  const judgeGoal = state.userGoal
    ? { userGoal: state.userGoal, ...(userGoal ? { contractGoal: userGoal } : {}) }
    : undefined;
  state.checks = {};
  const turn = await withTurnAuthority(
    {
      workspaceDir: deps.workspaceDir,
      taskId: state.taskId,
      provider: taskProvider(deps, state.command),
      checks: state.checks,
      command: state.command,
      signal: deps.signal,
    },
    () => deps.runTurn(prompt, phase, { taskId: state.taskId, userGoal, judgeGoal })
  );
  const reason = typeof turn === 'string' ? deps.runTurn.stopReason : turn.stopReason;
  const stopReason = typeof reason === 'string' ? reason : undefined;
  if (stopReason === 'denied' || stopReason === 'suspended') {
    const snapshot = await getTaskStateSnapshot(deps.workspaceDir, state.taskId);
    if (snapshot && !phaseIsSettled(snapshot.phase))
      await appendTaskEvent(deps.workspaceDir, state.taskId, 'blocked_on_user', {
        kind: stopReason,
        reason:
          stopReason === 'denied' ? 'Tool authorization denied.' : 'Waiting for a tool result.',
        taskRevision: snapshot.revision,
      });
    return 'blocked';
  }
  if (stopReason === 'task_intent_hold' || stopReason === 'task_intent_unresolved') {
    await pauseForNewInput(deps, state.taskId);
    return 'hold';
  }
  // Normal turns are reconciled by their caller; only a budget stop needs
  // this extra snapshot before deciding whether to append a failure.
  const revised = stopReason === 'intent_revised';
  if (!revised && !stopReason?.startsWith('budget_')) return 'ok';
  const snapshot = await getTaskStateSnapshot(deps.workspaceDir, state.taskId);
  if (phaseIsSettled(snapshot?.phase) || deps.signal?.aborted) return 'ok';
  if (revised) {
    await appendTaskEvent(deps.workspaceDir, state.taskId, 'blocked_on_user', {
      reason: INTENT_REVISED_REASON,
    });
    return 'blocked';
  }
  await appendTaskEvent(deps.workspaceDir, state.taskId, 'task_failed', {
    detail: `run budget exceeded (${stopReason})`,
  });
  return 'budget';
}

async function pauseForNewInput(deps: TaskEngineDeps, taskId: string): Promise<void> {
  await inTaskExecutionControlScope(async () => {
    const snapshot = await getTaskStateSnapshot(deps.workspaceDir, taskId);
    if (!snapshot || phaseIsSettled(snapshot.phase)) return;
    await tryAppendTaskEvent(deps.workspaceDir, taskId, 'blocked_on_user', {
      reason: 'Task paused while the latest user input is resolved.',
      taskRevision: snapshot.revision,
    });
  });
}

/** A planning turn can commit acceptance itself. Only a live task needs preflight. */
async function advanceAfterPlanning(deps: TaskEngineDeps, taskId: string): Promise<boolean> {
  let snapshot = await getTaskStateSnapshot(deps.workspaceDir, taskId);
  if (snapshot && ['draft', 'understanding', 'planning'].includes(snapshot.phase)) {
    await appendTaskEvent(deps.workspaceDir, taskId, 'plan_ready', {
      taskRevision: snapshot.revision,
    });
    snapshot = await getTaskStateSnapshot(deps.workspaceDir, taskId);
  }
  if (!snapshot || phaseIsSettled(snapshot.phase)) return false;
  if (snapshot.phase === 'ready') {
    await appendTaskEvent(deps.workspaceDir, taskId, 'execution_started', {
      taskRevision: snapshot.revision,
    });
  }
  return true;
}

/**
 * One acceptance evaluation: the only place a verdict becomes ledger state.
 * Shared by the post-execution path and the resume verify-first path (B116), so
 * PASS / FAIL / blocked / abort semantics cannot drift apart.
 */
type VerificationResult =
  | { kind: 'accepted' }
  | { kind: 'blocked' }
  | { kind: 'aborted' }
  | { kind: 'failed'; verdict: TaskVerdict };

async function runVerification(
  deps: TaskEngineDeps,
  state: RunLoopState,
  current: NonNullable<Awaited<ReturnType<typeof readTaskState>>>
): Promise<VerificationResult> {
  // Only reuse the loop read when no host callback can intervene.
  if (!deps.runTurn.captureAcceptanceGuard) return evaluateTaskVerification(deps, state, current);
  const guard = deps.runTurn.captureAcceptanceGuard(state.taskId);
  return guard
    ? withTaskExecutionGuard(guard, () => evaluateTaskVerification(deps, state))
    : evaluateTaskVerification(deps, state);
}

async function evaluateTaskVerification(
  deps: TaskEngineDeps,
  state: RunLoopState,
  current?: NonNullable<Awaited<ReturnType<typeof readTaskState>>>
): Promise<VerificationResult> {
  const { workspaceDir } = deps;
  const record = current ?? (await readTaskState(workspaceDir, state.taskId));
  if (!record) throw new TaskExecutionSupersededError('Task disappeared during verification.');
  const before = record.snapshot;
  const expectedRevision = before.revision;
  const saved = acceptanceSource(record.events);
  assertSavedCommand(saved.command, state.command);
  const failed = state.checks?.failure;
  if (
    failed &&
    (failed.taskRevision ?? expectedRevision) === expectedRevision &&
    !(await evidenceReady(deps, state, failed))
  ) {
    state.lastVerdict = failed;
    return { kind: 'failed', verdict: failed };
  }
  // A task_acceptance tool call may already have started verification.
  const started = await tryAppendTaskEvent(workspaceDir, state.taskId, 'verification_started', {
    taskRevision: expectedRevision,
  });
  deps.onProgress?.({
    taskId: state.taskId,
    phase: 'verifying',
    turn: state.turns,
    detail: 'evaluating acceptance',
  });
  const expected = started?.eventId ?? saved.eventId;
  if (
    deps.verdictProvider &&
    deps.onProgress &&
    acceptanceSource(await listTaskEvents(workspaceDir, state.taskId)).eventId !== expected
  )
    throw new TaskExecutionSupersededError('Verification was superseded before dispatch.');
  const provider = taskProvider(deps, state.command, expected);
  const verdict = await provider.evaluate(state.taskId, deps.signal);
  if (
    !isCommittedTaskVerdict(verdict) &&
    (await getTaskStateSnapshot(workspaceDir, state.taskId))?.revision !== expectedRevision
  )
    throw new TaskExecutionSupersededError('Task changed during verification.');
  // Cancellation while a provider awaits evidence outranks its eventual PASS.
  if (deps.signal?.aborted && !isCommittedTaskVerdict(verdict)) return { kind: 'aborted' };
  state.lastVerdict = verdict;

  await settleTaskVerification(workspaceDir, before, verdict, deps.signal, state.command);
  deps.onProgress?.({
    taskId: state.taskId,
    phase: verdict.blocked ? 'blocked' : verdict.passed ? 'accepted' : 'diagnosing',
    turn: state.turns,
    detail:
      verdict.blocked?.kind ??
      (verdict.passed ? 'acceptance passed' : 'verification failed — diagnosing'),
  });
  if (verdict.blocked) return { kind: 'blocked' };
  if (verdict.passed) return { kind: 'accepted' };
  return { kind: 'failed', verdict };
}

async function verifyRepairLoop(
  deps: TaskEngineDeps,
  state: RunLoopState,
  maxRepairAttempts: number,
  maxTurnsOverride?: number,
  verifyFirst = false
): Promise<void> {
  const { workspaceDir } = deps;
  const maxTurns = maxTurnsOverride ?? deps.maxTurns ?? DEFAULT_MAX_TURNS;
  let pendingVerifyFirst = verifyFirst;

  while (true) {
    // A committed verdict wins over cancellation arriving in the same turn.
    const record = await readTaskState(workspaceDir, state.taskId);
    if (!record || phaseIsSettled(record.snapshot.phase)) return;
    const current = record.snapshot;
    if (deps.signal?.aborted) {
      await failAborted(workspaceDir, state.taskId, deps.signal);
      return;
    }
    if (current.needsReplan) {
      if (state.turns + 1 > maxTurns) {
        await appendTaskEvent(workspaceDir, state.taskId, 'blocked_on_user', {
          reason: 'The revised task needs planning but the turn budget is exhausted.',
        });
        return;
      }
      state.turns += 1;
      const replanned = await runAgentTurn(
        deps,
        state,
        planningPrompt(current.goal, state.taskId, state.command),
        'planning'
      );
      if (replanned !== 'ok') return;
      if (!(await advanceAfterPlanning(deps, state.taskId))) return;
      pendingVerifyFirst = await readyToVerify(deps, state);
      continue;
    }

    if (!pendingVerifyFirst) {
      // Check before counting: results include only turns actually executed.
      if (state.turns + 1 > maxTurns) {
        await appendTaskEvent(workspaceDir, state.taskId, 'task_failed', {
          detail: `turn budget exhausted (${maxTurns} turns)`,
        });
        return;
      }
      state.turns += 1;
      deps.onProgress?.({
        taskId: state.taskId,
        phase: 'executing',
        turn: state.turns,
        detail: localizeTaskDetail('agent execution turn'),
      });
      const executed = await runAgentTurn(
        deps,
        state,
        executionPrompt(current.goal, state.taskId, state.command),
        'executing',
        current.goal
      );
      if (executed !== 'ok') return;
      // Reconcile task_acceptance, cancellation and revisions at the loop top.
      pendingVerifyFirst = true;
      continue;
    }

    const verified = await runVerification(deps, state, record);
    if (verified.kind === 'aborted') continue;
    if (verified.kind !== 'failed') return;
    const verdict = verified.verdict;

    if (state.repairsUsed >= maxRepairAttempts) {
      // In-turn checks add their own verification_started events. Use the
      // ledger count so the failure summary agrees with task list.
      const settled = await getTaskStateSnapshot(workspaceDir, state.taskId);
      const attempts = Math.max(settled?.attempt ?? 0, state.repairsUsed + 1);
      await appendTaskEvent(workspaceDir, state.taskId, 'task_failed', {
        detail: `verification failed after ${attempts} attempt${attempts === 1 ? '' : 's'} (repair budget exhausted)`,
      });
      return;
    }
    state.repairsUsed += 1;
    // Same pre-check as the execution branch: the repair turn is only counted
    // once the budget actually allows it (B126).
    if (state.turns + 1 > maxTurns) {
      await appendTaskEvent(workspaceDir, state.taskId, 'task_failed', {
        detail: `turn budget exhausted (${maxTurns} turns)`,
      });
      return;
    }
    state.turns += 1;
    deps.onProgress?.({
      taskId: state.taskId,
      phase: 'repairing',
      turn: state.turns,
      detail: 'diagnosis + repair turn',
    });
    // Fresh snapshot for the repair turn: repairs/failures the agent recorded
    // during the execution turn above must be visible as history.
    const historySnapshot = await getTaskStateSnapshot(workspaceDir, state.taskId);
    const repaired = await runAgentTurn(
      deps,
      state,
      repairPrompt(
        current?.goal ?? '',
        verdict.detail,
        state.repairsUsed,
        repairHistoryFrom(historySnapshot),
        state.command
      ),
      'repairing',
      current?.goal
    );
    if (repaired !== 'ok') return;
    // A tool can settle the task during repair. Reconcile cancellation at the loop top.
    const afterRepair = await getTaskStateSnapshot(workspaceDir, state.taskId);
    if (phaseIsSettled(afterRepair?.phase) || deps.signal?.aborted) continue;
    await appendTaskEvent(workspaceDir, state.taskId, 'repair_applied', {
      detail: `repair attempt ${state.repairsUsed}`,
    });
    pendingVerifyFirst = await readyToVerify(deps, state, verdict);
  }
}

function phaseIsSettled(phase: TaskStateSnapshot['phase'] | undefined): boolean {
  return phase === 'blocked' || (phase !== undefined && isTerminalTaskPhase(phase));
}

function outcomeFromSnapshot(
  snapshot: TaskStateSnapshot,
  events: Awaited<ReturnType<typeof listTaskEvents>>
): TaskRunResult['outcome'] {
  if (snapshot.phase === 'accepted') return 'pass';
  if (snapshot.phase === 'blocked') return 'blocked';
  if (latestTaskFailureDetail(events) === 'aborted') return 'aborted';
  return 'fail';
}

/** Explicit host control is distinct from a raw abort (e.g. Esc). */
export const TASK_PAUSE = Symbol('pause');
export const TASK_CANCEL = Symbol('cancel');
async function failAborted(
  workspaceDir: string,
  taskId: string,
  signal?: AbortSignal
): Promise<void> {
  const current = await getTaskStateSnapshot(workspaceDir, taskId);
  if (!current || phaseIsSettled(current.phase)) return;
  if (signal?.reason === TASK_PAUSE) {
    await appendTaskEvent(workspaceDir, taskId, 'blocked_on_user', {
      kind: 'paused',
      reason: 'Paused by host.',
      taskRevision: current.revision,
    });
    return;
  }
  if (signal?.reason === TASK_CANCEL) {
    await appendTaskEvent(workspaceDir, taskId, 'task_abandoned', {
      reason: 'Cancelled by host.',
      taskRevision: current.revision,
    });
    return;
  }
  await appendTaskEvent(workspaceDir, taskId, 'task_failed', { detail: 'aborted' });
}

function isUserAbort(err: unknown): boolean {
  if (err instanceof MossError && err.code === ErrorCode.USER_ABORTED) return true;
  return err instanceof Error && err.name === 'AbortError';
}

function isTaskEventLockTimeout(err: unknown): boolean {
  return err instanceof MossError && err.code === ErrorCode.EXECUTION_LEASE_HELD;
}

async function buildRunResult(
  workspaceDir: string,
  taskId: string,
  state: Pick<RunLoopState, 'turns' | 'lastVerdict'>
): Promise<TaskRunResult> {
  const record = await readTaskState(workspaceDir, taskId);
  if (!record) throw new Error(`task ${taskId} disappeared from the store`);
  const { snapshot, events } = record;
  const outcome = outcomeFromSnapshot(snapshot, events);
  // A tool can commit PASS inside a repair turn, after the engine's last failed check.
  const verdictDetail =
    outcome === 'pass' && !state.lastVerdict?.passed
      ? record.acceptedDetail
      : state.lastVerdict?.detail;
  const failureDetail = outcome === 'fail' ? latestTaskFailureDetail(events) : undefined;
  const { blockedReason } = snapshot;
  return {
    snapshot,
    outcome,
    conclusion: taskConclusion(snapshot, failureDetail),
    ...(verdictDetail ? { verdictDetail } : {}),
    ...(failureDetail && failureDetail !== 'aborted' ? { failureDetail } : {}),
    ...(blockedReason ? { blockedReason } : {}),
    timeline: formatTaskTimeline(buildTaskTimeline(events)),
    turns: state.turns,
  };
}

async function readyToVerify(deps: TaskEngineDeps, state: RunLoopState, retry?: TaskVerdict) {
  if (state.checks?.failure || (state.command && state.checks?.edited)) return true;
  return evidenceReady(deps, state, retry);
}

// New evidence can reverse a contract failure. It cannot retry a command or a host check.
async function evidenceReady(deps: TaskEngineDeps, state: RunLoopState, retry?: TaskVerdict) {
  if (retry && (retry.source === 'command' || deps.verdictProvider)) return false;
  return acceptanceAlreadySatisfied(deps.workspaceDir, state.taskId, deps.signal);
}

function taskProvider(
  deps: TaskEngineDeps,
  command?: string,
  expectedEventId?: string
): VerdictProvider {
  return (
    deps.verdictProvider ??
    createTaskVerdictProvider({
      workspaceDir: deps.workspaceDir,
      bound: true,
      command,
      expectedEventId,
      acceptanceExecutor: deps.acceptanceExecutor ?? deps.runTurn.acceptanceExecutor,
      location: deps.acceptanceLocation ?? deps.runTurn.acceptanceLocation,
    })
  );
}

/**
 * Run a task end to end. The engine never trusts the agent's prose: PASS can
 * only come from the verdict provider, and every phase move is a validated
 * lifecycle event. Returns the final snapshot, outcome and timeline.
 */
export async function runTask(
  deps: TaskEngineDeps,
  goal: string,
  options: {
    acceptanceCommand?: string;
    acceptanceCriteria?: TaskStateSnapshot['acceptanceCriteria'];
    targetDeviceId?: string;
    constraints?: string[];
    /** Capability-discovery layer injected into the planning turn (M7). */
    capabilityLayer?: string;
  } = {}
): Promise<TaskRunResult> {
  return withCommandPolicy(taskExecutionPolicy(deps), () => startTask(deps, goal, options));
}

function taskExecutionPolicy(deps: TaskEngineDeps): CommandExecutionPolicy {
  return {
    executionAdapter: deps.executionAdapter ?? deps.runTurn.executionAdapter,
    requireExecutionAdapter: deps.requireExecutionAdapter || deps.runTurn.requireExecutionAdapter,
  };
}

async function startTask(
  deps: TaskEngineDeps,
  goal: string,
  options: NonNullable<Parameters<typeof runTask>[2]>
) {
  const maxRepairAttempts = deps.maxRepairAttempts ?? DEFAULT_MAX_REPAIR_ATTEMPTS;

  const contract = await createDraftTask(deps.workspaceDir, goal, {
    acceptanceCriteria: options.acceptanceCriteria,
    ...(options.targetDeviceId ? { targetDeviceId: options.targetDeviceId } : {}),
    ...(options.constraints?.length ? { constraints: options.constraints } : {}),
    ...(options.acceptanceCommand ? { acceptanceCommand: options.acceptanceCommand } : {}),
  });
  const taskId = contract.taskId;
  const state: RunLoopState = {
    taskId,
    command: options.acceptanceCommand,
    turns: 0,
    repairsUsed: 0,
    userGoal: goal,
  };

  await appendTaskEvent(deps.workspaceDir, taskId, 'task_understood');
  const taskSession = deps.runTurn.recovery?.(taskId)?.taskSession;
  await appendTaskEvent(
    deps.workspaceDir,
    taskId,
    'planning_started',
    taskSession ? { taskSession } : undefined
  );
  deps.onProgress?.({
    taskId,
    phase: 'planning',
    turn: 0,
    detail: 'understanding goal, defining contract + plan',
  });
  state.turns += 1;
  return runWithRecovery(deps, state, async () => {
    const prompt = [
      planningPrompt(goal, taskId, options.acceptanceCommand, options.capabilityLayer),
      ...(contract.acceptanceCriteria.length
        ? [`Existing criteria: ${JSON.stringify(contract.acceptanceCriteria)}`]
        : []),
    ].join('\n');
    const planning = await runAgentTurn(
      deps,
      state,
      await injectExperienceIntoPrompt(prompt, goal, deps.workspaceDir),
      'planning',
      goal
    );
    if (planning !== 'ok') return;
    deps.signal?.throwIfAborted();
    if (!(await advanceAfterPlanning(deps, taskId))) return;
    deps.signal?.throwIfAborted();
    const verifyFirst = await readyToVerify(deps, state);
    await verifyRepairLoop(deps, state, maxRepairAttempts, undefined, verifyFirst);
  });
}

async function runWithRecovery(
  deps: TaskEngineDeps,
  state: RunLoopState,
  run: () => Promise<void>
) {
  const { workspaceDir } = deps;
  const { taskId } = state;
  try {
    await run();
  } catch (err) {
    if (isTaskExecutionSupersededError(err)) await pauseForNewInput(deps, taskId);
    else if (isUserAbort(err) || deps.signal?.aborted)
      await failAborted(workspaceDir, taskId, deps.signal);
    else {
      // Preserve the original lock or IO error and leave a crashed task resumable.
      if (!isTaskEventLockTimeout(err)) {
        await tryAppendTaskEvent(workspaceDir, taskId, 'task_failed', {
          detail: `run crashed: ${err instanceof Error ? err.message : String(err)}`.slice(0, 200),
        }).catch(() => {});
      }
      throw err;
    }
  }
  return buildRunResult(workspaceDir, taskId, state);
}

/**
 * Resume a task and run the same verify→repair cycle from current state (no
 * new planning turns). Failed, abandoned, and blocked tasks re-enter through
 * `task_resumed`. A lock timeout cannot write that event, so a task left in
 * executing (or any other live phase) is resumed in place.
 */
export async function resumeTask(
  deps: TaskEngineDeps,
  taskId: string,
  options: {
    acceptanceCommand?: string;
    maxRepairAttempts?: number;
    maxTurns?: number;
    replan?: boolean;
  } = {}
): Promise<TaskRunResult> {
  return withCommandPolicy(taskExecutionPolicy(deps), () => continueTask(deps, taskId, options));
}

async function continueTask(
  deps: TaskEngineDeps,
  taskId: string,
  options: NonNullable<Parameters<typeof resumeTask>[2]>
): Promise<TaskRunResult> {
  const initial = await readTaskState(deps.workspaceDir, taskId);
  if (!initial) throw new Error(`task ${taskId} not found`);
  const { snapshot, taskSession: previous } = initial;
  if (snapshot.phase === 'blocked' && snapshot.blockedReason === INTENT_REVISED_REASON) {
    return buildRunResult(deps.workspaceDir, taskId, { turns: 0 });
  }
  if (snapshot.phase === 'accepted') throw new Error(`task ${taskId} is already accepted`);
  if (!isResumableTaskPhase(snapshot.phase)) {
    throw new Error(`task ${taskId} is ${snapshot.phase}; nothing to resume`);
  }
  const recovery = deps.runTurn.recovery?.(taskId, previous);
  const pending = recovery?.pending;
  const resume: NonNullable<TaskRunResult['resume']> = {
    revision: snapshot.revision,
    needsReplan: snapshot.needsReplan || !!options.replan,
  };
  const owner = recovery && { taskSession: recovery.taskSession };
  // A caller without the original session must never modify the live owner's
  // ledger. Only this attempt is blocked, the persisted snapshot is unchanged.
  if (previous !== undefined && !recovery) {
    const reason = 'The original session cannot be checked for unfinished writes.';
    return {
      snapshot,
      outcome: 'blocked',
      blockedReason: reason,
      conclusion: { ...taskConclusion(snapshot), status: 'blocked', reason },
      turns: 0,
      timeline: formatTaskTimeline(buildTaskTimeline(initial.events)),
      resume: { ...resume, blocked: 'session_unavailable' },
    };
  }
  if (await deps.runTurn.pendingTool?.())
    throw new MossError({
      code: ErrorCode.EXECUTION_STATE_INVALID,
      message: 'Resolve the pending tool or question before resuming the task.',
    });
  if (phaseIsSettled(snapshot.phase)) {
    await appendTaskEvent(deps.workspaceDir, taskId, 'task_resumed', {
      detail: 'resumed by user',
      ...owner,
    });
  }
  if (pending) {
    await appendTaskEvent(deps.workspaceDir, taskId, 'blocked_on_user', {
      ...(owner ? { kind: 'resume_session', ...owner } : {}),
      reason: 'Previous writes must be reconciled in the original session before resuming.',
      taskRevision: snapshot.revision,
    });
    return {
      ...(await buildRunResult(deps.workspaceDir, taskId, { turns: 0 })),
      resume: { ...resume, blocked: 'pending_write' },
    };
  }
  if (options.replan && !snapshot.needsReplan) {
    await appendTaskEvent(deps.workspaceDir, taskId, 'replanning_started', {
      taskRevision: snapshot.revision,
    });
  }
  // A resume may correct the oracle (B98): the blocked reason told the user to
  // fix the command, so `--accept` must actually be able to replace it. The
  // correction is a note event after task_resumed (notes are illegal from a
  // terminal phase), keeping the original command auditable.
  const override = options.acceptanceCommand?.trim();
  if (override) await setPersistedAcceptanceCommand(deps.workspaceDir, taskId, override);
  const events = await listTaskEvents(deps.workspaceDir, taskId);
  const command = override || acceptanceCommandFromEvents(events);
  const creation = events.find((event) => event.type === 'task_created');
  const originalGoal = creation?.data?.goal;
  const state: RunLoopState = {
    taskId,
    command,
    resumeSession:
      !phaseIsSettled(snapshot.phase) && previous !== owner?.taskSession
        ? owner?.taskSession
        : undefined,
    turns: 0,
    repairsUsed: 0,
    userGoal: typeof originalGoal === 'string' ? originalGoal : snapshot.goal,
  };
  const result = await runWithRecovery(deps, state, async () => {
    resume.localTests = await previousLocalTests(
      deps.workspaceDir,
      initial.contract,
      initial.evidence,
      deps.signal
    );
    await verifyRepairLoop(
      deps,
      state,
      options.maxRepairAttempts ?? deps.maxRepairAttempts ?? DEFAULT_MAX_REPAIR_ATTEMPTS,
      options.maxTurns,
      !options.replan && !snapshot.needsReplan && !deps.runTurn.pendingUserInput?.()
    );
  });
  if (state.lastVerdict?.blocked) resume.blocked = state.lastVerdict.blocked.kind;
  return { ...result, resume };
}

/** The reason and next step come from the final ledger state. */
function runNextStepLines(result: TaskRunResult, zh: boolean): string[] {
  const { snapshot, outcome, failureDetail, blockedReason } = result;
  const id = snapshot.taskId;
  const firstLine = (text: string, max = 200): string => {
    const line = text.split('\n').find((candidate) => candidate.trim()) ?? '';
    return line.trim().slice(0, max);
  };
  if (outcome === 'blocked') {
    if (result.resume?.blocked === 'session_unavailable')
      return [
        zh
          ? '无法检查原会话的写入状态。请在原会话中恢复。'
          : 'Cannot check previous writes. Resume from the original session.',
      ];
    if (result.resume?.blocked === 'pending_write')
      return [
        zh
          ? '写入结果未确认。请在原会话运行 /context unsettled，核对实际结果后用 /context reconcile 登记。'
          : 'Write outcome unknown. In the original session run /context unsettled, check the effect, then use /context reconcile.',
      ];
    if (blockedReason === UNSTABLE_INPUTS) {
      return [
        zh ? '验收期间工作区输入有变化或无法确认，请在工作区稳定后续验。' : UNSTABLE_INPUTS,
        zh ? `下一步：moss task resume ${id}` : `next: moss task resume ${id}`,
      ];
    }
    if (blockedReason === INTENT_REVISED_REASON) {
      return [zh ? '目标意图已更新。请以更正后的要求和验收条件启动新目标。' : blockedReason];
    }
    const reason = blockedReason ? firstLine(blockedReason) : '';
    if (result.resume?.needsReplan && !result.resume.blocked)
      return [reason, zh ? `下一步：moss task resume ${id}` : `next: moss task resume ${id}`];
    return [
      ...(reason ? [zh ? `阻塞：${reason}` : `blocked: ${reason}`] : []),
      zh
        ? `下一步：moss task resume ${id} --accept "<修正后的验收命令>"`
        : `next: moss task resume ${id} --accept "<corrected command>"`,
    ];
  }
  if (outcome === 'aborted') {
    // Esc is resumable, not a failure: the interactive hint is `/goal resume`,
    // headless callers need the CLI twin.
    return [zh ? `下一步：moss task resume ${id}` : `next: moss task resume ${id}`];
  }
  if (outcome === 'fail') {
    const detail = failureDetail ? firstLine(failureDetail) : '';
    const turnBudget = /turn budget exhausted \((\d+) turns\)/.exec(detail);
    const repairBudget = /repair budget exhausted/.test(detail);
    const resume = turnBudget
      ? `moss task resume ${id} --max-turns ${String(Number(turnBudget[1]) * 2)}`
      : repairBudget
        ? `moss task resume ${id} --max-repairs ${String(Math.max(snapshot.attempt, 1))}`
        : `moss task resume ${id}`;
    // The engine writes canonical English details; the reader may be Chinese.
    const display = zh && detail ? localizeTaskDetail(detail, true) : detail;
    return [
      ...(display ? [zh ? `失败：${display}` : `failed: ${display}`] : []),
      zh ? `下一步：${resume}` : `next: ${resume}`,
    ];
  }
  return [];
}

export const TASK_WORD_ZH: Readonly<Record<string, string>> = {
  draft: '草稿',
  understanding: '理解中',
  planning: '计划中',
  ready: '就绪',
  executing: '执行中',
  verifying: '验证中',
  diagnosing: '诊断中',
  repairing: '修复中',
  reverifying: '复验中',
  accepted: '已验收',
  failed: '失败',
  blocked: '阻塞',
  abandoned: '已放弃',
  idle: '空闲',
  completed: '已完成',
  aborted: '已中止',
  fail: '失败',
  pass: '通过',
};

export function summarizeTaskRun(result: TaskRunResult, locale?: string): string {
  const zh = typeof locale === 'string' && /^zh/i.test(locale);
  const { snapshot, outcome, verdictDetail, timeline, turns } = result;
  const phase = outcome === 'aborted' ? outcome : snapshot.phase;
  const phaseLabel = zh ? (TASK_WORD_ZH[phase] ?? phase) : phase;
  const outcomeWord = zh ? TASK_WORD_ZH[outcome] : outcome.toUpperCase();
  const lines = zh
    ? [
        `任务 ${snapshot.taskId} — ${outcomeWord}`,
        `目标：${snapshot.goal}`,
        `阶段：${phaseLabel} · 尝试：${snapshot.attempt} · 修复：${snapshot.repairs.length} · 失败：${snapshot.failures.length} · 轮次：${turns}`,
      ]
    : [
        `Task ${snapshot.taskId} — ${outcome.toUpperCase()}`,
        `goal: ${snapshot.goal}`,
        `phase: ${phaseLabel} · attempts: ${snapshot.attempt} · repairs: ${snapshot.repairs.length} · failures: ${snapshot.failures.length} · turns: ${turns}`,
      ];
  // A non-pass summary is the only thing a non-interactive caller sees: name the
  // reason the engine recorded and the exact command that continues this task
  // (Cursor/Claude print a next step, not just a status word). The aborted line
  // stays for the interactive hint; the resume command serves headless callers.
  const nextStep = runNextStepLines(result, zh);
  if (result.resume) {
    const { revision, localTests, needsReplan, blocked } = result.resume;
    lines.push(zh ? `恢复任务修订 ${revision}` : `Resumed revision ${revision}`);
    if (needsReplan) lines.push(zh ? '原计划已失效。' : 'Previous plan invalidated.');
    if (localTests) {
      const labels = {
        current: zh ? '输入仍匹配' : 'inputs current',
        inputs_changed: zh ? '输入已改变，旧结果已过期' : 'inputs changed, previous result expired',
        missing: zh ? '缺少本次修订的记录' : 'no evidence for this revision',
        unconfirmed: zh ? '无法确认原检查结果' : 'previous result unconfirmed',
      };
      lines.push((zh ? '恢复前的本地测试：' : 'Previous local tests — ') + labels[localTests]);
    }
    if (zh && blocked === 'acceptance_timeout') lines.push('验收命令超时。');
    if (zh && blocked === 'acceptance_command_unavailable') lines.push('验收命令不可用。');
  }
  if (outcome === 'aborted') lines.push('/goal resume', ...nextStep);
  else lines.push(...nextStep);
  if (verdictDetail) {
    lines.push(
      '',
      zh ? '最终裁决：' : 'Final verdict:',
      zh ? localizeTaskDetail(verdictDetail, true) : verdictDetail
    );
  }
  const tail = timeline.split('\n').slice(-6).join('\n');
  if (tail) lines.push('', zh ? '时间线（末尾）：' : 'Timeline (tail):', tail);
  return lines.join('\n');
}
