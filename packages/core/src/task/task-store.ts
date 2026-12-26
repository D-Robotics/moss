import { taskStorageRoot } from '@rdk-moss/foundation/utils/task-storage.js';
/**
 * Task store (Task OS M2) — the single write path for task lifecycle state.
 * Contracts/evidence/verdicts keep flowing through the shared artifact IO
 * (core/task-runtime/artifacts.ts); lifecycle state is event-sourced into
 * .moss/task-events.jsonl and validated by the contract state machine, so a
 * phase can only move because a real event happened — never because the
 * model asserted it. Failures and repairs are first-class JSONL records.
 */
import fs from 'node:fs/promises';
import { AsyncLocalStorage } from 'node:async_hooks';
import { acquireTaskArtifactWriteLock } from '../session/session-write-lock.js';
import path from 'node:path';

import { MossError, ErrorCode } from '@rdk-moss/foundation/errors.js';
import { getRootLogger } from '@rdk-moss/foundation/logger.js';
import { isEffectiveUiZh, uiText } from '@rdk-moss/foundation/utils/ui-language.js';
import type { AcceptanceVerdict, TaskContract } from '@rdk-moss/contracts/task.js';
import { latestAcceptanceVerdict } from '@rdk-moss/contracts/task.js';
import {
  nextTaskPhase,
  taskStatusView,
  deriveTaskOutcome,
  latestTaskFailureDetail,
  isTerminalTaskPhase,
  ACCEPTANCE_COMMAND_NOTE_KIND,
} from '@rdk-moss/contracts/task-runtime.js';
import type {
  FailureRecord,
  RepairRecord,
  TaskEvent,
  TaskEventType,
  TaskPhase,
  TaskPlanStep,
  TaskStateSnapshot,
} from '@rdk-moss/contracts/task-runtime.js';
import { experienceEnabled, recordAcceptedExperience } from '../experience/experience-library.js';
import {
  appendJsonlFile,
  appendTaskRecord,
  listTaskEvidenceRecords,
  listTaskRecords,
  readJsonlFile as readJsonl,
  readTaskHistory,
} from '../task-runtime/artifacts.js';
import { ensureMossRuntimeGitignore } from '@rdk-moss/foundation/utils/workspace-paths.js';
import { ensureDirectoryDurably } from '../session/jsonl-session-store.js';
import { TaskExecutionSupersededError } from './task-execution-guard.js';

const log = getRootLogger().child('task-store');

const EVENTS_FILE = 'task-events.jsonl';
const FAILURES_FILE = 'task-failures.jsonl';
const REPAIRS_FILE = 'task-repairs.jsonl';
const EVENT_LOCK_WAIT_MS = 5_000;
interface TaskLockScope {
  key: string;
  active: boolean;
  parent?: TaskLockScope;
}
const taskLockScope = new AsyncLocalStorage<TaskLockScope>();
function ownsTaskLock(key: string): boolean {
  for (let scope = taskLockScope.getStore(); scope; scope = scope.parent) {
    if (scope.active && scope.key === key) return true;
  }
  return false;
}

/** In-process queue so two writers in one process take the file lock in order. */
const taskEventWriteChains = new Map<string, Promise<unknown>>();

function newId(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

async function appendJsonl(
  workspaceDir: string,
  name: string,
  record: unknown,
  signal?: AbortSignal
): Promise<void> {
  signal?.throwIfAborted();
  const write = async (): Promise<void> => {
    ensureMossRuntimeGitignore(taskStorageRoot(workspaceDir));
    // Acquiring the workspace writer lock already created the durable directory.
    await appendJsonlFile(path.join(taskStorageRoot(workspaceDir), '.moss', name), record, signal);
  };
  // Event callers already hold the non-reentrant workspace lock. Other task
  // records join it so a failed durability barrier can safely undo its append.
  if (name === EVENTS_FILE) await write();
  else await withTaskEventLock(workspaceDir, write);
}

// --- events -----------------------------------------------------------------

export async function listTaskEvents(workspaceDir: string, taskId?: string): Promise<TaskEvent[]> {
  const parsed = await readJsonl<TaskEvent>(
    path.join(taskStorageRoot(workspaceDir), '.moss', EVENTS_FILE)
  );
  return taskId ? parsed.filter((event) => event.taskId === taskId) : parsed;
}

/** eventIds already warned about. Later replays in this process only debug. */
const replayWarnedEventIds = new Set<string>();

/** Skip illegal transitions in old journals. New writes still reject them. */
export function replayTaskPhase(events: TaskEvent[]): TaskPhase {
  return foldTaskEvents(events).phase;
}

function foldTaskEvents(events: TaskEvent[], revision = 0) {
  let phase: TaskPhase = 'draft';
  let needsReplan = false;
  const applied: TaskEvent[] = [];
  for (const event of events) {
    const next = nextTaskPhase(phase, event.type, resumePhaseFromEvent(event), event.data);
    if (next === null) {
      reportSkippedReplayEvent(event, phase);
      continue;
    }
    phase = next;
    if (event.type === 'task_revised' || event.type === 'replanning_started') needsReplan = true;
    if (event.type === 'plan_ready' && (event.data?.taskRevision ?? 0) === revision)
      needsReplan = false;
    applied.push(event);
  }
  return { phase, applied, needsReplan };
}

function reportSkippedReplayEvent(event: TaskEvent, phase: TaskPhase): void {
  const eventId = event.eventId || `${event.taskId}:${event.timestamp}:${event.type}`;
  const data = {
    taskId: event.taskId,
    eventId: event.eventId,
    type: event.type,
    phase,
  };
  if (replayWarnedEventIds.has(eventId)) {
    log.debug('skipping illegal task event during replay', data);
    return;
  }
  replayWarnedEventIds.add(eventId);
  log.warn('skipping illegal task event during replay', data);
}

function resumePhaseFromEvent(event: TaskEvent): TaskPhase | undefined {
  const raw = event.data?.resumePhase;
  return typeof raw === 'string' ? (raw as TaskPhase) : undefined;
}

/**
 * Append a lifecycle event, validating the transition against the machine.
 * The stored event carries the machine-applied next phase, so readers can
 * trust `events.at(-1).phase` without re-folding. Invalid transitions throw
 * EXECUTION_STATE_INVALID — this is the guard that keeps the model honest.
 */
export async function appendTaskEvent(
  workspaceDir: string,
  taskId: string,
  type: TaskEventType,
  data?: Record<string, unknown>,
  signal?: AbortSignal
): Promise<TaskEvent> {
  signal?.throwIfAborted();
  return withTaskEventLock(workspaceDir, () =>
    appendTaskEventUnlocked(workspaceDir, taskId, type, data, signal)
  );
}

type LockedHistory = Awaited<ReturnType<typeof readTaskHistory>>;

/** Only reuse a history while holding the same workspace writer lock. */
export async function appendTaskEventUnlocked(
  workspaceDir: string,
  taskId: string,
  type: TaskEventType,
  data?: Record<string, unknown>,
  signal?: AbortSignal,
  history?: LockedHistory
): Promise<TaskEvent> {
  signal?.throwIfAborted();
  const { events, contract } = history ?? (await readTaskHistory(workspaceDir, taskId));
  signal?.throwIfAborted();
  const revision = contract?.revision ?? 0;
  if (
    type === 'task_revised' &&
    (data?.previousRevision !== revision ||
      data?.revision !== revision + 1 ||
      !data.contract ||
      typeof data.contract !== 'object' ||
      (data.contract as TaskContract).taskId !== taskId ||
      (data.contract as TaskContract).revision !== revision + 1)
  ) {
    throw new MossError({
      code: ErrorCode.USER_INPUT_INVALID,
      message: `task ${taskId}: invalid task revision event`,
    });
  }
  if (
    type !== 'task_revised' &&
    data?.taskRevision !== undefined &&
    data.taskRevision !== revision
  ) {
    throw new TaskExecutionSupersededError(`task ${taskId}: stale lifecycle revision`);
  }
  const current = events.length > 0 ? replayTaskPhase(events) : 'draft';
  const next = nextTaskPhase(
    current,
    type,
    typeof data?.resumePhase === 'string' ? (data.resumePhase as TaskPhase) : undefined,
    data
  );
  if (next === null) {
    throw new MossError({
      code: ErrorCode.EXECUTION_STATE_INVALID,
      message: `task ${taskId}: event ${type} is not valid from phase ${current}`,
      hint: 'Lifecycle phases only move through recorded events; check the transition table in contracts/task-runtime.ts.',
      context: { taskId, type, current },
    });
  }
  const event: TaskEvent = {
    eventId: newId('evt'),
    taskId,
    type,
    timestamp: Date.now(),
    phase: next,
    data: { ...data, taskRevision: type === 'task_revised' ? data?.revision : revision },
  };
  await appendJsonl(workspaceDir, EVENTS_FILE, event, signal);
  history?.events.push(event);
  if (experienceEnabled()) {
    await recordAcceptedExperience(workspaceDir, event).catch(() => {
      // Optional bookkeeping must not fail the task state machine.
    });
  }
  return event;
}

/**
 * Tool-facing tolerant variant: emits info/lifecycle events only when the
 * task exists and is in a live phase where the event is valid; returns null
 * otherwise (e.g. after acceptance, or for a task the runtime never saw).
 * The engine uses the strict appendTaskEvent; tools use this so a verdict on
 * a settled task is a no-op rather than an error.
 */
export async function tryAppendTaskEvent(
  workspaceDir: string,
  taskId: string,
  type: TaskEventType,
  data?: Record<string, unknown>,
  signal?: AbortSignal
): Promise<TaskEvent | null> {
  try {
    return await appendTaskEvent(workspaceDir, taskId, type, data, signal);
  } catch (err) {
    if (err instanceof TaskExecutionSupersededError) throw err;
    if (err instanceof MossError && err.code === ErrorCode.EXECUTION_STATE_INVALID) {
      return null;
    }
    throw err;
  }
}

/** Latest-updated task whose lifecycle phase is not terminal (or null). */
export async function findLatestLiveTaskSnapshot(
  workspaceDir: string
): Promise<TaskStateSnapshot | null> {
  const snapshots = await listTaskStateSnapshots(workspaceDir);
  const live = snapshots
    .filter((snapshot) => !isTerminalTaskPhase(snapshot.phase))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  return live[0] ?? null;
}

/** Tolerant lifecycle projection for tools and host verdicts. Native commits use a locked writer. */
export async function emitAcceptanceLifecycle(
  workspaceDir: string,
  taskId: string,
  passed: boolean,
  detail: string,
  source?: 'command' | 'contract',
  signal?: AbortSignal,
  taskRevision?: number
): Promise<void> {
  const events = await listTaskEvents(workspaceDir, taskId);
  if (!events.length) return;
  const phase = replayTaskPhase(events);
  if (isTerminalTaskPhase(phase)) return;
  signal?.throwIfAborted();
  return emitVerification(phase, { passed, detail, source }, (type, data) =>
    tryAppendTaskEvent(workspaceDir, taskId, type, { ...data, taskRevision }, signal)
  );
}

export async function emitVerification(
  phase: TaskPhase,
  { passed, detail, source }: { passed: boolean; detail: string; source?: 'command' | 'contract' },
  append: (type: TaskEventType, data?: Record<string, unknown>) => Promise<TaskEvent | null>
) {
  if (['ready', 'executing', 'diagnosing', 'repairing'].includes(phase))
    await append('verification_started');
  await append(passed ? 'acceptance_pass' : 'acceptance_fail', {
    detail: detail.slice(0, 400),
    ...(source ? { acceptanceSource: source } : {}),
  });
}

// --- failures & repairs -------------------------------------------------------

/**
 * Record a failure (new) or update one (pass failureId of an existing
 * record — latest version wins on read, mirroring contract semantics).
 */
export async function recordFailure(
  workspaceDir: string,
  failure: Omit<FailureRecord, 'failureId' | 'timestamp'> & { failureId?: string }
): Promise<FailureRecord> {
  const record: FailureRecord = {
    ...failure,
    failureId: failure.failureId ?? newId('fail'),
    timestamp: Date.now(),
  };
  await appendJsonl(workspaceDir, FAILURES_FILE, record);
  return record;
}

export async function listFailures(
  workspaceDir: string,
  taskId?: string
): Promise<FailureRecord[]> {
  const parsed = await readJsonl<FailureRecord>(
    path.join(taskStorageRoot(workspaceDir), '.moss', FAILURES_FILE)
  );
  const byId = new Map<string, FailureRecord>();
  for (const failure of parsed) {
    if (taskId && failure.taskId !== taskId) continue;
    byId.set(failure.failureId, failure); // latest version of a failure wins
  }
  return [...byId.values()];
}

export async function recordRepair(
  workspaceDir: string,
  repair: Omit<RepairRecord, 'repairId' | 'timestamp'>
): Promise<RepairRecord> {
  const record: RepairRecord = { ...repair, repairId: newId('rep'), timestamp: Date.now() };
  await appendJsonl(workspaceDir, REPAIRS_FILE, record);
  return record;
}

export async function listRepairs(workspaceDir: string, taskId?: string): Promise<RepairRecord[]> {
  const parsed = await readJsonl<RepairRecord>(
    path.join(taskStorageRoot(workspaceDir), '.moss', REPAIRS_FILE)
  );
  return taskId ? parsed.filter((repair) => repair.taskId === taskId) : parsed;
}

// --- task creation ------------------------------------------------------------

/**
 * Create a task in draft: a contract with empty criteria (the agent fills
 * them via task_define during planning) plus a task_created event. This is
 * the only way a task enters the unified runtime.
 */
export async function createDraftTask(
  workspaceDir: string,
  goal: string,
  options: {
    targetDeviceId?: string;
    constraints?: string[];
    acceptanceCommand?: string;
    acceptanceCriteria?: TaskContract['acceptanceCriteria'];
  } = {}
): Promise<TaskContract> {
  const now = Date.now();
  const contract: TaskContract = {
    taskId: newId('task'),
    goal,
    acceptanceCriteria: options.acceptanceCriteria ?? [],
    status: 'draft',
    createdAt: now,
    updatedAt: now,
    ...(options.targetDeviceId ? { targetDeviceId: options.targetDeviceId } : {}),
    ...(options.constraints?.length ? { constraints: options.constraints } : {}),
  };
  await appendTaskRecord(workspaceDir, contract);
  await appendTaskEvent(workspaceDir, contract.taskId, 'task_created', {
    goal,
    ...(options.acceptanceCommand ? { acceptanceCommand: options.acceptanceCommand } : {}),
  });
  return contract;
}

// --- snapshots ----------------------------------------------------------------

function planFromEvents(events: TaskEvent[], revision: number): TaskPlanStep[] {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i].type === 'task_revised' || events[i].type === 'replanning_started') return [];
    if ((events[i].data?.taskRevision ?? 0) !== revision) continue;
    const raw = events[i].data?.steps;
    if (Array.isArray(raw)) return raw as TaskPlanStep[];
  }
  return [];
}

function blockedFromEvents(events: TaskEvent[]) {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (event.type === 'unblocked') return undefined;
    if (event.type === 'blocked_on_user') {
      const reason = event.data?.reason;
      return {
        blockedReason: typeof reason === 'string' ? reason : 'user decision required',
        ...(typeof event.data?.kind === 'string' ? { blockedKind: event.data.kind } : {}),
      };
    }
  }
  return undefined;
}

export async function listAcceptanceVerdicts(
  workspaceDir: string,
  taskId?: string
): Promise<AcceptanceVerdict[]> {
  const parsed = await readJsonl<AcceptanceVerdict>(
    path.join(taskStorageRoot(workspaceDir), '.moss', 'acceptance.jsonl')
  );
  return taskId ? parsed.filter((verdict) => verdict.taskId === taskId) : parsed;
}

export async function getTaskStateSnapshot(
  workspaceDir: string,
  taskId: string
): Promise<TaskStateSnapshot | null> {
  return (await readTaskState(workspaceDir, taskId))?.snapshot ?? null;
}

export async function readTaskState(workspaceDir: string, taskId: string) {
  const state = await readTaskHistorySnapshot(workspaceDir, taskId);
  return state.snapshot ? state : null;
}

/** Read lifecycle and revision together. Evidence is checked separately at verdict time. */
export async function readTaskControl(workspaceDir: string, taskId: string) {
  return withTaskArtifactReadLock(workspaceDir, { snapshot: null, events: [] }, async () => {
    // An interrupted append needs the full committed-prefix checks, even for a phase read.
    const files = await fs.readdir(path.join(taskStorageRoot(workspaceDir), '.moss'));
    if (files.some((file) => file.toLowerCase().endsWith('.jsonl.pending')))
      return readTaskHistorySnapshot(workspaceDir, taskId);
    const { events, contract } = await readTaskHistory(workspaceDir, taskId);
    if (!contract) return { snapshot: null, events };
    const revision = contract.revision ?? 0;
    const { phase, needsReplan } = foldTaskEvents(events, revision);
    return { contract, events, snapshot: { revision, phase, needsReplan } };
  });
}

/** Command preflight also needs the saved oracle when there is no contract yet. */
export async function readTaskHistorySnapshot(workspaceDir: string, taskId: string) {
  return withTaskArtifactReadLock(workspaceDir, { snapshot: null, events: [] }, async () => {
    const { events, contract } = await readTaskHistory(workspaceDir, taskId);
    if (!contract) return { snapshot: null, events };

    const reads = [
      listFailures(workspaceDir, taskId),
      listRepairs(workspaceDir, taskId),
      listTaskEvidenceRecords(workspaceDir, taskId),
      listAcceptanceVerdicts(workspaceDir, taskId),
    ] as const;
    const [failures, repairs, evidence, verdicts] = await Promise.all(reads).catch(
      async (error) => {
        // Keep ownership until every sibling read has stopped using this snapshot.
        await Promise.allSettled(reads);
        throw error;
      }
    );

    const revision = contract.revision ?? 0;
    const { phase, applied, needsReplan } = foldTaskEvents(events, revision);
    const aborted = phase === 'failed' && latestTaskFailureDetail(applied) === 'aborted';
    const outcome = aborted ? 'aborted' : deriveTaskOutcome(phase);
    const lastVerdict = latestAcceptanceVerdict(
      verdicts.filter((verdict) => (verdict.taskRevision ?? 0) === revision)
    );
    let attempt = 0;
    let updatedAt = Math.max(contract.updatedAt, 0);
    let taskSession: string | undefined;
    let acceptedDetail: string | undefined;
    for (const { type, timestamp, data } of applied) {
      if (type === 'acceptance_pass')
        acceptedDetail = typeof data?.detail === 'string' ? data.detail : undefined;
      if (
        typeof data?.taskSession === 'string' &&
        (type === 'planning_started' ||
          type === 'task_resumed' ||
          ((type === 'note' || type === 'blocked_on_user') && data.kind === 'resume_session'))
      )
        taskSession = data.taskSession;
      updatedAt = Math.max(updatedAt, timestamp);
      if (type === 'verification_started') attempt++;
    }

    const snapshot: TaskStateSnapshot = {
      taskId,
      revision,
      needsReplan,
      goal: contract.goal,
      phase,
      statusView: taskStatusView(phase),
      ...(outcome ? { outcome } : {}),
      ...(contract.targetDeviceId ? { targetDeviceId: contract.targetDeviceId } : {}),
      contractStatus: contract.status,
      plan: planFromEvents(applied, revision),
      acceptanceCriteria: contract.acceptanceCriteria,
      ...(contract.verificationPlan ? { verificationPlan: contract.verificationPlan } : {}),
      attempt,
      failures,
      repairs,
      evidenceCount: evidence.filter((record) => (record.taskRevision ?? 0) === revision).length,
      // A blocked check has no verdict. Previous evaluations remain in the audit log.
      ...(phase !== 'blocked' && lastVerdict ? { lastVerdict } : {}),
      ...(phase === 'blocked' ? blockedFromEvents(applied) : {}),
      createdAt: contract.createdAt,
      updatedAt,
    };
    return { snapshot, contract, events, evidence, taskSession, acceptedDetail };
  });
}

export async function listTaskStateSnapshots(workspaceDir: string): Promise<TaskStateSnapshot[]> {
  const tasks = await listTaskRecords(workspaceDir, Number.MAX_SAFE_INTEGER);
  const snapshots = await Promise.all(
    tasks.map((task) => getTaskStateSnapshot(workspaceDir, task.taskId))
  );
  return snapshots.filter((snapshot): snapshot is TaskStateSnapshot => snapshot !== null);
}

/**
 * Compact live-task brief prepended to sub-agent prompts (§14: expert agents
 * share the task context instead of working from an isolated prompt). Empty
 * when no live task exists — sub-agents keep their bare task text.
 */
export async function buildTaskContextBrief(workspaceDir: string, taskId: string): Promise<string> {
  if (!taskId) return '';
  const snapshot = await getTaskStateSnapshot(workspaceDir, taskId);
  if (!snapshot || isTaskSettled(snapshot)) return '';
  const lines = ['[Task context you are part of]', `goal: ${snapshot.goal}`];
  if (snapshot.revision > 0) lines.push(`task revision: ${snapshot.revision}`);
  if (snapshot.needsReplan) lines.push('Previous plan invalidated by user input; form a new plan.');
  if (snapshot.targetDeviceId) lines.push(`device: ${snapshot.targetDeviceId}`);
  lines.push(`phase: ${snapshot.phase} · verification attempt ${snapshot.attempt}`);
  if (snapshot.plan.length > 0) {
    lines.push(
      `plan: ${snapshot.plan
        .map(
          (step) =>
            `${step.status === 'done' ? 'x' : step.status === 'in_progress' ? '>' : ' '}${step.title}`
        )
        .join(' | ')
        .slice(0, 400)}`
    );
  }
  if (snapshot.acceptanceCriteria.length > 0) {
    lines.push(
      `acceptance: ${snapshot.acceptanceCriteria
        .map((c) => `${c.metric} ${c.expected}`)
        .join('; ')
        .slice(0, 300)}`
    );
  }
  const open = snapshot.failures.filter((failure) => !failure.resolved);
  if (open.length > 0) {
    lines.push(
      `open failures: ${open
        .map((f) => f.symptom.slice(0, 80))
        .join(' ; ')
        .slice(0, 300)}`
    );
  }
  lines.push(`task_id: ${snapshot.taskId} — link any record_evidence to it.`);
  return lines.join('\n');
}

// --- timeline -----------------------------------------------------------------

const eventLabels: Record<TaskEventType, [string, string]> = {
  task_created: ['Task created', '任务已创建'],
  task_understood: ['Goal understood', '已理解目标'],
  planning_started: ['Planning', '计划中'],
  replanning_started: ['Replanning', '重新规划'],
  task_revised: ['Task revised — old plan invalidated', '任务已修订 — 旧计划已失效'],
  plan_ready: ['Plan ready', '计划就绪'],
  execution_started: ['Execution started', '开始执行'],
  plan_step_updated: ['Plan updated', '计划已更新'],
  evidence_recorded: ['Evidence recorded', '已记录证据'],
  deployment_recorded: ['Deployment recorded', '已记录部署'],
  verification_started: ['Verification started', '开始验证'],
  verification_failed: ['Verification failed', '验证失败'],
  acceptance_pass: ['Acceptance passed', '验收通过'],
  acceptance_fail: ['Acceptance failed', '验收失败'],
  diagnosis_recorded: ['Diagnosis', '诊断'],
  repair_applied: ['Repair applied', '已修复'],
  blocked_on_user: ['Blocked — needs user', '阻塞 — 需要用户'],
  unblocked: ['Unblocked', '已解除阻塞'],
  task_failed: ['Task failed', '任务失败'],
  task_abandoned: ['Abandoned', '已放弃'],
  task_resumed: ['Resumed', '已恢复'],
  note: ['Note', '备注'],
};
function timelineLabel(type: TaskEventType): string {
  const pair = eventLabels[type];
  return Array.isArray(pair) ? uiText(...pair) : type;
}

export interface TaskTimelineEntry {
  at: number;
  label: string;
  detail?: string;
  phase: TaskPhase;
}

const TASK_DETAIL_ZH: Readonly<Record<string, string>> = {
  'evaluating acceptance': '正在评估验收',
  'acceptance command exited 0': '验收命令退出码为 0',
  'criteria met with evidence': '标准已满足且有证据',
  'acceptance passed': '验收通过',
  'verification failed — diagnosing': '验证失败，正在诊断',
  'diagnosis + repair turn': '诊断并修复',
  'goal verify command exited 0': '目标验证命令退出码为 0',
  'no task contract found — define one with task_define first':
    '没有任务契约。请先用 task_define 定义。',
  'agent execution turn': '模型执行回合',
  'understanding goal, defining contract + plan': '正在理解目标，定义契约和计划',
  'resumed by user': '用户已恢复',
  aborted: '已中止',
};

/** User-facing timeline/progress text. Stored event details stay English. */
export function localizeTaskDetail(detail: string, zh: boolean = isEffectiveUiZh()): string {
  if (!zh) return detail;
  const exact = TASK_DETAIL_ZH[detail];
  if (exact) return exact;
  const failed = /^verification failed after (\d+) attempts? \(repair budget exhausted\)$/.exec(
    detail
  );
  if (failed) return `验证失败，已尝试 ${failed[1]} 次（修复次数已用尽）`;
  const turns = /^turn budget exhausted \((\d+) turns\)$/.exec(detail);
  if (turns) return `轮次已用尽（${turns[1]} 轮）`;
  const repair = /^repair attempt (\d+)$/.exec(detail);
  if (repair) return `第 ${repair[1]} 次修复`;
  // The verdict keeps the command's output tail after the first line; only
  // the first line is chrome. Exit may be a number, null, or undefined.
  const acceptance = /^acceptance command failed \(exit ([^,)]*)(, timed out)?\)(\n[\s\S]*)?$/.exec(
    detail
  );
  if (acceptance) {
    return `验收命令失败（退出码 ${acceptance[1]}${acceptance[2] ? '，已超时' : ''}）${acceptance[3] ?? ''}`;
  }
  const goalVerify = /^goal verify command failed \(exit ([^)]*)\): ([\s\S]*)$/.exec(detail);
  if (goalVerify) return `目标验证命令失败（退出码 ${goalVerify[1]}）：${goalVerify[2]}`;
  const budget = /^run budget exceeded \(([^)]*)\)$/.exec(detail);
  if (budget) return `运行预算已用尽（${budget[1]}）`;
  const crashed = /^run crashed: ([\s\S]+)$/.exec(detail);
  if (crashed) return `运行崩溃：${crashed[1]}`;
  if (detail.startsWith('task has no acceptance criteria')) {
    return '任务没有验收标准。请先用 task_define 写明指标和期望，再做验证。没有可检查的完成定义就不能验收。';
  }
  return detail;
}

export function buildTaskTimeline(events: TaskEvent[]): TaskTimelineEntry[] {
  return foldTaskEvents(events).applied.map((event) => {
    const aborted = event.type === 'task_failed' && event.data?.detail === 'aborted';
    const oracleNote =
      event.type === 'note' &&
      event.data?.kind === ACCEPTANCE_COMMAND_NOTE_KIND &&
      typeof event.data.acceptanceCommand === 'string'
        ? event.data.acceptanceCommand
        : undefined;
    const label =
      typeof oracleNote === 'string'
        ? uiText('Acceptance command updated', '验收命令已更新')
        : aborted
          ? uiText('Task aborted', '任务已中止')
          : timelineLabel(event.type);
    const raw = aborted
      ? undefined
      : typeof oracleNote === 'string'
        ? oracleNote
        : typeof event.data?.detail === 'string'
          ? event.data.detail
          : typeof event.data?.reason === 'string'
            ? event.data.reason
            : typeof event.data?.goal === 'string'
              ? event.data.goal
              : undefined;
    const detail = raw === undefined ? undefined : localizeTaskDetail(raw);
    return { at: event.timestamp, label, ...(detail ? { detail } : {}), phase: event.phase };
  });
}

export function formatTaskTimeline(entries: TaskTimelineEntry[]): string {
  return entries
    .map((entry) => {
      const time = new Date(entry.at).toLocaleTimeString('en-GB', {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
      return `${time} ${entry.label}${entry.detail ? ` — ${entry.detail}` : ''}`;
    })
    .join('\n');
}

/** Terminal-phase helper for interfaces deciding whether a task is done. */
export function isTaskSettled(snapshot: TaskStateSnapshot): boolean {
  return isTerminalTaskPhase(snapshot.phase);
}

/**
 * One queue per real directory. A symlink or (on Windows) a different case
 * must not take a second queue and then delete the holder's lock as stale.
 */
const resolving = new Map<string, Promise<string>>();
/** Share only the in-flight lookup. Two realpath callbacks can complete in reverse order. */
function taskEventQueueKey(workspaceDir: string): Promise<string> {
  workspaceDir = taskStorageRoot(workspaceDir);
  const pending = resolving.get(workspaceDir);
  if (pending) return pending;
  const lookup = fs
    .realpath(workspaceDir)
    .catch(() => path.resolve(workspaceDir))
    .then((dir) => (process.platform === 'win32' ? dir.toLowerCase() : dir))
    .finally(() => resolving.delete(workspaceDir));
  resolving.set(workspaceDir, lookup);
  return lookup;
}

async function enqueueTaskEventWrite<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = taskEventWriteChains.get(key) ?? Promise.resolve();
  const run = previous.then(fn);
  const release = () => {
    if (taskEventWriteChains.get(key) === tail) taskEventWriteChains.delete(key);
  };
  const tail = run.then(release, release);
  taskEventWriteChains.set(key, tail);
  return run;
}

/** One reliable workspace mutex; nested reads may reuse their caller's lock. */
export async function withTaskEventLock<T>(workspaceDir: string, fn: () => Promise<T>): Promise<T> {
  const key = await taskEventQueueKey(workspaceDir);
  return withTaskEventLockForKey(workspaceDir, key, fn);
}

async function withTaskEventLockForKey<T>(
  workspaceDir: string,
  key: string,
  fn: () => Promise<T>
): Promise<T> {
  if (ownsTaskLock(key)) throw new Error('task artifact write lock is not re-entrant');
  return enqueueTaskEventWrite(key, async () => {
    const lockPath = path.join(taskStorageRoot(workspaceDir), '.moss', EVENTS_FILE);
    await ensureDirectoryDurably(path.dirname(lockPath));
    let lock;
    try {
      lock = await acquireTaskArtifactWriteLock(lockPath, EVENT_LOCK_WAIT_MS);
    } catch (error) {
      const cause = (error as Error).cause;
      if (cause instanceof Error && cause.message === 'lock acquisition timed out') {
        throw new MossError({
          code: ErrorCode.EXECUTION_LEASE_HELD,
          message: 'timed out waiting for the task event lock (task-events.jsonl.lock)',
          context: { lockPath },
        });
      }
      if (cause && ['EPERM', 'EACCES'].includes((cause as NodeJS.ErrnoException).code ?? ''))
        throw cause;
      throw error;
    }
    const scope: TaskLockScope = { key, active: true, parent: taskLockScope.getStore() };
    try {
      return await taskLockScope.run(scope, fn);
    } finally {
      scope.active = false;
      await lock.release();
    }
  });
}

/** Read under the writer's mutex, preventing replay of a rolled-back cached tail. */
export async function withTaskArtifactReadLock<T>(
  workspaceDir: string,
  empty: NoInfer<T>,
  fn: () => Promise<T>
): Promise<T> {
  const key = await taskEventQueueKey(workspaceDir);
  if (ownsTaskLock(key)) return fn();
  // A missing .moss is an empty snapshot. Reading existing data still requires the lock.
  try {
    await fs.stat(path.join(taskStorageRoot(workspaceDir), '.moss'));
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return empty;
    throw cause;
  }
  return withTaskEventLockForKey(workspaceDir, key, fn);
}
