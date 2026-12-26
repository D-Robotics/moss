import type {
  AcceptanceCriterion,
  TaskContract,
  TaskContractStatus,
} from '@rdk-moss/contracts/task.js';
import type { TaskPlanStep } from '@rdk-moss/contracts/task-runtime.js';
import { isTerminalTaskPhase, PLAN_STEP_STATUSES } from '@rdk-moss/contracts/task-runtime.js';
import type { Tool } from '@rdk-moss/core/tools/tool-types.js';
import { appendTaskRecord, listTaskRecords } from '@rdk-moss/core/task-runtime/artifacts.js';
import {
  appendTaskEvent,
  getTaskStateSnapshot,
  listFailures,
  recordFailure as persistFailure,
  recordRepair as persistRepair,
  tryAppendTaskEvent,
} from '@rdk-moss/core/task/task-store.js';
import { createTaskVerdictProvider, settleTaskVerification } from '@rdk-moss/core/task/verdict.js';
import {
  persistedAcceptanceCommand,
  turnAuthority,
} from '@rdk-moss/core/task/acceptance-authority.js';

/**
 * Task contract tools (robotics closed loop P0-1/P0-2, Task OS M4): define
 * the task as a machine-checkable object, gate completion on acceptance
 * evaluated against recorded evidence, and keep the unified task runtime's
 * lifecycle in sync — the agent never self-certifies.
 */

function newTaskId(): string {
  return `task_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

function parseCriteria(raw: unknown): AcceptanceCriterion[] | string {
  if (!Array.isArray(raw) || raw.length === 0) {
    return 'acceptance_criteria must be a non-empty array of {metric, expected, required?, description?}.';
  }
  const criteria: AcceptanceCriterion[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null)
      return 'each acceptance criterion must be an object.';
    const candidate = item as Record<string, unknown>;
    if (typeof candidate.metric !== 'string' || !candidate.metric.trim()) {
      return 'each acceptance criterion needs a non-empty metric.';
    }
    if (typeof candidate.expected !== 'string' || !candidate.expected.trim()) {
      return `criterion "${candidate.metric}" needs an expectation expression (e.g. ">=30").`;
    }
    const scope = candidate.scope;
    if (scope !== undefined && scope !== 'local' && scope !== 'device')
      return 'scope must be local or device.';
    criteria.push({
      ...(scope ? { scope } : {}),
      metric: candidate.metric.trim(),
      expected: candidate.expected.trim(),
      ...(candidate.required === false ? { required: false } : {}),
      ...(typeof candidate.description === 'string' && candidate.description.trim()
        ? { description: candidate.description.trim() }
        : {}),
    });
  }
  return criteria;
}

function stringList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items = raw.filter(
    (item): item is string => typeof item === 'string' && item.trim() !== ''
  );
  return items.length ? items : undefined;
}
export const taskDefine: Tool['execute'] = async (input, ctx) => {
  if (ctx.taskContracts === 'deny') {
    return 'Error: task contracts are only created for /goal or an explicit task. Answer the user directly — do not create a task or retry this tool.';
  }
  const goal = String(input.goal ?? '').trim();
  if (!goal) return 'Error: task_define: goal is required.';
  const criteria = parseCriteria(input.acceptance_criteria);
  if (typeof criteria === 'string') return `Error: task_define: ${criteria}`;

  const now = Date.now();
  let taskId: string;
  let status: TaskContractStatus = 'active';
  let createdAt = now;
  let existingTask: TaskContract | undefined;
  const requested = String(input.task_id ?? '').trim();
  if (ctx.taskId && requested && requested !== ctx.taskId)
    return 'Error: task_define: conflicting task_id.';
  if (ctx.taskId || requested) {
    taskId = ctx.taskId || requested;
    const existing = (await listTaskRecords(ctx.workspaceDir, Number.MAX_SAFE_INTEGER)).find(
      (t) => t.taskId === taskId
    );
    if (!existing)
      return `Error: task_define: task_id ${taskId} not found; omit it to create a new task.`;
    existingTask = existing;
    if (existing.status === 'accepted')
      return `Error: task_define: task ${taskId} is accepted; create a new task for new requirements.`;
    if (
      input.expected_revision !== undefined &&
      input.expected_revision !== (existing.revision ?? 0)
    )
      return `Error: task_define: task ${taskId} revision changed (current revision: ${existing.revision ?? 0}). Read the current task first.`;
    if ((existing.revision ?? 0) > 0 && goal !== existing.goal)
      return 'Error: task_define: the revised user goal is authoritative; use the current goal unchanged.';
    createdAt = existing.createdAt;
    if (existing.status === 'abandoned') {
      status = existing.status;
    }
  } else {
    taskId = newTaskId();
  }

  const targetDeviceId = String(input.target_device ?? existingTask?.targetDeviceId ?? '').trim();
  if (existingTask?.targetDeviceId && existingTask.targetDeviceId !== targetDeviceId)
    return 'Error: task_define: target changes require a task revision.';
  if (criteria.some((c) => c.scope === 'device') && !targetDeviceId)
    return 'Error: task_define: device checks require target_device.';
  const scope = (c: AcceptanceCriterion, target?: string) =>
    c.scope ?? (target ? 'device' : undefined);
  for (const old of existingTask?.acceptanceCriteria ?? []) {
    const retained = criteria.find(
      (c) =>
        c.metric === old.metric &&
        c.expected === old.expected &&
        scope(c, targetDeviceId) === scope(old, existingTask?.targetDeviceId) &&
        (old.required === false || c.required !== false)
    );
    if (!retained)
      return 'Error: task_define: replacing, removing or weakening acceptance checks requires a task revision.';
    if (old.hostOnly) retained.hostOnly = true;
  }
  const task: TaskContract = {
    ...existingTask,
    taskId,
    goal,
    acceptanceCriteria: criteria,
    status,
    createdAt,
    updatedAt: now,
    ...(stringList(input.constraints) ? { constraints: stringList(input.constraints) } : {}),
    ...(targetDeviceId ? { targetDeviceId } : {}),
    ...(stringList(input.verification_plan)
      ? { verificationPlan: stringList(input.verification_plan) }
      : {}),
    ...(input.expected_behavior ? { expectedBehavior: String(input.expected_behavior) } : {}),
  };
  await appendTaskRecord(ctx.workspaceDir, task);
  // Task OS: an agent-created task enters the unified state machine here —
  // without these events the whole robotics P0 path (task_define driven by
  // the agent, not the engine) would be invisible to the runtime/TUI.
  if (!existingTask) {
    await appendTaskEvent(ctx.workspaceDir, taskId, 'task_created', { goal: task.goal });
    await appendTaskEvent(ctx.workspaceDir, taskId, 'plan_ready', {
      detail: 'contract defined by agent',
    });
  }
  const rows = task.acceptanceCriteria.map(
    (c) =>
      `  - ${c.metric} ${c.expected}${c.required === false ? ' (optional)' : ''}${c.hostOnly ? ' (host measurement)' : ''}`
  );
  return (
    `Task contract ${task.taskId} (${task.status}):\n` +
    `revision: ${task.revision ?? 0}\ngoal: ${task.goal}\n` +
    (task.targetDeviceId
      ? `target device: ${task.targetDeviceId}; use device_exec with task_id and metric, printing the value on stdout.\n`
      : '') +
    `acceptance criteria (${task.acceptanceCriteria.length}):\n${rows.join('\n')}\n` +
    `Use record_evidence for local metrics with task_id="${task.taskId}", then gate completion with task_acceptance.`
  );
};
export const taskAcceptance: Tool['execute'] = async (input, ctx) => {
  const bound = ctx.taskId;
  const taskId = String(input.task_id ?? bound ?? '').trim();
  if (!taskId || (bound && bound !== taskId))
    return 'Error: task_acceptance: use the task_id of the current task.';
  const task = await getTaskStateSnapshot(ctx.workspaceDir, taskId);
  if (!task) return `Error: task_acceptance: no task contract with id ${taskId}.`;
  const active = await turnAuthority(ctx.workspaceDir, taskId);
  const signal =
    active?.signal && ctx.abortSignal
      ? AbortSignal.any([active.signal, ctx.abortSignal])
      : (active?.signal ?? ctx.abortSignal);
  signal?.throwIfAborted();
  const command = active ? undefined : await persistedAcceptanceCommand(ctx.workspaceDir, taskId);
  const provider =
    active?.provider ??
    createTaskVerdictProvider({
      workspaceDir: ctx.workspaceDir,
      bound: true,
      ...(command ? { command } : {}),
      ...(ctx.acceptanceExecutor ? { acceptanceExecutor: ctx.acceptanceExecutor } : {}),
      executionAdapter: ctx.executionAdapter,
      requireExecutionAdapter: ctx.requireExecutionAdapter,
      ...(ctx.acceptanceLocation ? { location: ctx.acceptanceLocation } : {}),
    });
  const result = await provider.evaluate(task.taskId, signal);
  await settleTaskVerification(ctx.workspaceDir, task, result, signal, active?.command ?? command);
  if (active && !result.passed && !result.blocked) active.checks.failure = result;
  if (result.blocked)
    return `Task acceptance (${taskId}): BLOCKED — ${result.blocked.kind}\n${result.blocked.detail}`;
  return result.source === 'command'
    ? `Task acceptance (${taskId}): ${result.passed ? 'PASS' : 'FAIL'}\n${result.detail}`
    : result.detail;
};

export const taskPlanUpdate: Tool['execute'] = async (input, ctx) => {
  const taskId = String(input.task_id ?? '').trim();
  if (ctx.taskId && taskId !== ctx.taskId) return 'Error: task_id conflicts with the bound task.';
  if (!taskId) return 'Error: task_plan_update: task_id is required.';
  if (!Array.isArray(input.steps) || input.steps.length === 0) {
    return 'Error: task_plan_update: steps must be a non-empty array.';
  }
  const snapshot = await getTaskStateSnapshot(ctx.workspaceDir, taskId);
  if (!snapshot) return `Error: task_plan_update: unknown task_id ${taskId}.`;
  const steps: TaskPlanStep[] = [];
  for (const raw of input.steps) {
    if (typeof raw !== 'object' || raw === null) {
      return 'Error: task_plan_update: each step must be an object.';
    }
    const candidate = raw as Record<string, unknown>;
    if (typeof candidate.step_id !== 'string' || !candidate.step_id.trim()) {
      return 'Error: task_plan_update: each step needs a step_id.';
    }
    if (typeof candidate.title !== 'string' || !candidate.title.trim()) {
      return `Error: task_plan_update: step ${candidate.step_id} needs a title.`;
    }
    const status =
      candidate.status === undefined
        ? 'pending'
        : PLAN_STEP_STATUSES.find((s) => s === candidate.status);
    if (!status) {
      return `Error: task_plan_update: step ${candidate.step_id} status invalid (use ${PLAN_STEP_STATUSES.join('|')}).`;
    }
    steps.push({
      stepId: candidate.step_id.trim(),
      title: candidate.title.trim(),
      status,
      ...(typeof candidate.detail === 'string' && candidate.detail.trim()
        ? { detail: candidate.detail.trim() }
        : {}),
    });
  }
  if (input.expected_revision !== undefined && input.expected_revision !== snapshot.revision)
    return `Error: task_plan_update: task ${taskId} revision changed (current revision: ${snapshot.revision}). Read the current task first.`;
  if (isTerminalTaskPhase(snapshot.phase)) {
    return `Error: task_plan_update: task ${taskId} is ${snapshot.phase}; plans are frozen on settled tasks.`;
  }
  const applied = await tryAppendTaskEvent(ctx.workspaceDir, taskId, 'plan_step_updated', {
    steps,
    taskRevision: snapshot.revision,
  });
  if (!applied) return 'Error: task_plan_update: plan was not applied.';
  const marks = steps.map(
    (s) =>
      `  [${
        s.status === 'done'
          ? 'x]'
          : s.status === 'in_progress'
            ? '>]'
            : s.status === 'failed'
              ? '!]'
              : ' ]'
      } ${s.title}`
  );
  return `Plan updated for ${taskId} (${steps.length} steps, revision: ${snapshot.revision}):\n${marks.join('\n')}`;
};
export const recordFailure: Tool['execute'] = async (input, ctx) => {
  const taskId = String(input.task_id ?? '').trim();
  if (ctx.taskId && taskId !== ctx.taskId) return 'Error: task_id conflicts with the bound task.';
  const symptom = String(input.symptom ?? '').trim();
  if (!taskId || !symptom) return 'Error: record_failure: task_id and symptom are required.';
  const known = await listTaskRecords(ctx.workspaceDir, Number.MAX_SAFE_INTEGER);
  if (!known.some((t) => t.taskId === taskId)) {
    return `Error: record_failure: unknown task_id ${taskId}.`;
  }
  const snapshot = await getTaskStateSnapshot(ctx.workspaceDir, taskId);
  const stage = (
    typeof input.stage === 'string' && input.stage.trim()
      ? input.stage.trim()
      : (snapshot?.phase ?? 'executing')
  ) as 'executing';
  // M12: idempotent per verification attempt — a repeated record_failure for
  // the same attempt updates the existing record instead of stacking clones.
  const existing = (await listFailures(ctx.workspaceDir, taskId)).find(
    (failure) => failure.attempt === (snapshot?.attempt ?? 1) && !failure.resolved
  );
  const failure = await persistFailure(ctx.workspaceDir, {
    taskId,
    stage,
    symptom,
    attempt: snapshot?.attempt ?? 1,
    resolved: input.resolved === true,
    ...(input.diagnosis ? { diagnosis: String(input.diagnosis) } : {}),
    ...(input.root_cause ? { rootCause: String(input.root_cause) } : {}),
    ...(Array.isArray(input.evidence_ids) ? { evidenceIds: input.evidence_ids.map(String) } : {}),
    ...(input.failure_id ? { failureId: String(input.failure_id) } : {}),
    ...(existing && !input.failure_id ? { failureId: existing.failureId } : {}),
  });
  await tryAppendTaskEvent(ctx.workspaceDir, taskId, 'diagnosis_recorded', {
    detail: symptom.slice(0, 200),
  });
  return `Failure ${failure.failureId} recorded for ${taskId} (stage ${stage}, attempt ${failure.attempt}).${
    input.root_cause ? ' Root cause captured.' : ''
  }Apply the fix, then record_repair.`;
};
export const recordRepair: Tool['execute'] = async (input, ctx) => {
  const taskId = String(input.task_id ?? '').trim();
  if (ctx.taskId && taskId !== ctx.taskId) return 'Error: task_id conflicts with the bound task.';
  const action = String(input.action ?? '').trim();
  if (!taskId || !action) return 'Error: record_repair: task_id and action are required.';
  const known = await listTaskRecords(ctx.workspaceDir, Number.MAX_SAFE_INTEGER);
  if (!known.some((t) => t.taskId === taskId)) {
    return `Error: record_repair: unknown task_id ${taskId}.`;
  }
  const repair = await persistRepair(ctx.workspaceDir, {
    taskId,
    action,
    ...(input.failure_id ? { failureId: String(input.failure_id) } : {}),
    ...(Array.isArray(input.changed_files)
      ? { changedFiles: input.changed_files.map(String) }
      : {}),
    ...(input.redeployed === true ? { redeployed: true } : {}),
  });
  // Repair moves the lifecycle (diagnosing→repairing; no-op elsewhere).
  await tryAppendTaskEvent(ctx.workspaceDir, taskId, 'repair_applied', {
    detail: action.slice(0, 200),
  });
  return `Repair ${repair.repairId} recorded for ${taskId}: ${action}. Re-measure and record fresh evidence, then re-run task_acceptance.`;
};
