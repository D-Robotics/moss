import { randomUUID } from 'node:crypto';
import { defaultMaxTurnsForScope } from '@rdk-moss/core/subagent/subagent-defaults.js';
import {
  assessSubagentResult,
  planSubagentFanOut,
  validateSubagentWritePaths,
} from '@rdk-moss/core/subagent/subagent-orchestrator.js';
import { scheduleWorkflowSteps } from '@rdk-moss/core/workflow/workflow-runner.js';
import { errorMessage } from '@rdk-moss/foundation/errors.js';
import {
  listSubagentTranscripts,
  loadSubagentTranscript,
  saveSubagentTranscript,
} from '@rdk-moss/core/subagent/subagent-transcript.js';
import type { MossAsyncTaskSnapshot, MossAsyncTaskStartRequest } from '@rdk-moss/contracts';
import type {
  ProtectedPathChangeReport,
  SubagentRunProgress,
  Tool,
  ToolContext,
} from '@rdk-moss/core/tools/tool-types.js';

const CHILD_SCOPES = ['read-only', 'device-read', 'full', 'explore', 'plan', 'verify'] as const;
type ChildScope = (typeof CHILD_SCOPES)[number];

interface CreateSubagentInput {
  task: string;
  writePaths?: string[];
  /** Run this writable worker in an isolated git worktree (lease-patch merge). */
  worktree?: boolean;
  expert?: string;
  scope?: ChildScope;
  maxTurns?: number;
  timeoutMs?: number;
  background?: boolean;
  /** Override the sub-agent's model (e.g. a cheaper model for exploration, a
   *  stronger one for a critical decision). Omit to use the parent's model. */
  model?: string;
}

interface SubagentStatusInput {
  taskId: string;
  wait?: boolean;
}

interface SubagentStopInput {
  taskId: string;
}

type ChildResult = Awaited<ReturnType<NonNullable<ToolContext['spawnSubagent']>>>;

type Expert = ReturnType<NonNullable<ToolContext['resolveSubagentExpert']>>;

function isolatedChild(requested: boolean | undefined, result: ChildResult) {
  return Boolean(
    requested ||
    result.workspaceLeaseId ||
    result.workspacePath ||
    result.patchId ||
    result.patchRef ||
    result.patchDigest
  );
}

function childOrigin(
  result: ChildResult,
  worktree: boolean | undefined,
  expert: Expert,
  timeoutMs: number
) {
  return {
    worktree: isolatedChild(worktree, result),
    timeoutMs,
    ...(expert && {
      expert: expert.id,
      allowedTools: expert.allowedTools,
      deniedTools: expert.deniedTools,
    }),
  };
}

function childSucceeded(child: ChildResult, scope: ChildScope, signal?: AbortSignal) {
  if (signal?.aborted || child.error || !normalizeSubagentSuccess(child.success, child.summary))
    return false;
  return scope !== 'verify' || assessSubagentResult(child, { signal, requireCheck: true }).success;
}

const DEFAULT_SUBAGENT_TIMEOUT_MS = 600_000; // 10 min — enough for 30+ turns of work
const DEFAULT_FAN_OUT_MAX_TURNS = 30; // was 4; raised so agents can complete real tasks
const MIN_SUBAGENT_TIMEOUT_MS = 100;
const MAX_SUBAGENT_TIMEOUT_MS = 30 * 60_000; // 30 min hard cap
const TERMINAL_SUBAGENT_TASK_STATUSES = new Set(['completed', 'failed', 'cancelled', 'timed_out']);

function completionMetricLines(data: unknown): string[] {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return [];
  const record = data as Record<string, unknown>;
  return [
    typeof record.runId === 'string' ? `runId: ${record.runId}` : '',
    typeof record.turns === 'number' ? `turns: ${record.turns}` : '',
    typeof record.toolResults === 'number' ? `toolResults: ${record.toolResults}` : '',
  ].filter(Boolean);
}

function completionProtectedChanges(data: unknown): ProtectedPathChangeReport[] {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return [];
  const value = (data as Record<string, unknown>).protectedPathChanges;
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
    const record = item as Record<string, unknown>;
    if (typeof record.path !== 'string' || typeof record.kind !== 'string') return [];
    return [
      {
        path: record.path,
        kind: record.kind,
        ...(Array.isArray(record.keys) &&
        record.keys.every((key: unknown) => typeof key === 'string')
          ? { keys: record.keys as string[] }
          : {}),
        ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
        ...(typeof record.restoreOutcome === 'string'
          ? { restoreOutcome: record.restoreOutcome }
          : {}),
      },
    ];
  });
}

function workspaceLocationLines(snapshot: MossAsyncTaskSnapshot | undefined): string[] {
  const workspacePath = snapshot?.progress?.details?.workspacePath;
  return typeof workspacePath === 'string' && workspacePath ? [`worktree: ${workspacePath}`] : [];
}

function snapshotProgressLines(snapshot: MossAsyncTaskSnapshot | undefined): string[] {
  if (!snapshot?.progress) return [];
  const progress = snapshot.progress;
  const lines: string[] = [];

  if (progress.phase) {
    lines.push(`phase: ${progress.phase}`);
  }

  if (progress.currentTurn !== undefined) {
    lines.push(`turn: ${progress.currentTurn}${progress.maxTurns ? `/${progress.maxTurns}` : ''}`);
  }

  if (progress.toolCalls !== undefined) {
    lines.push(`toolCalls: ${progress.toolCalls}`);
  }

  if (progress.lastTool) {
    lines.push(`lastTool: ${progress.lastTool}`);
  }

  return lines.length > 0 ? lines : [];
}

/**
 * Task OS §14: sub-agents share the live task context (goal/plan/acceptance/
 * open failures) instead of working from an isolated prompt. No-op without a
 * live task.
 */
async function withTaskContext(
  { workspaceDir, taskId }: ToolContext,
  task: string
): Promise<string> {
  if (!workspaceDir || !taskId) return task;
  try {
    const { buildTaskContextBrief } = await import('@rdk-moss/core/task/task-store.js');
    const brief = await buildTaskContextBrief(workspaceDir, taskId);
    if (!brief) return task;
    if (!task) return brief;
    return `${brief}\n\n---\n\n${task}`;
  } catch {
    return task;
  }
}

function resolveSubagentTimeoutMs(timeoutMs: number | undefined): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
    return DEFAULT_SUBAGENT_TIMEOUT_MS;
  }
  return Math.min(
    MAX_SUBAGENT_TIMEOUT_MS,
    Math.max(MIN_SUBAGENT_TIMEOUT_MS, Math.floor(timeoutMs))
  );
}

/** Empty/whitespace summary is never a successful completion (parent must not trust it). */
export function isEmptySubagentSummary(summary: string | undefined | null): boolean {
  return !summary?.trim();
}

/**
 * Normalize child success for parent-facing results: an empty summary cannot
 * count as success even if the child loop returned success=true.
 */
export function normalizeSubagentSuccess(
  success: boolean,
  summary: string | undefined | null
): boolean {
  return success && !isEmptySubagentSummary(summary);
}

export const createSubagentTool: Tool<CreateSubagentInput> = {
  name: 'create_subagent',
  description:
    'Start one sub-agent with a separate context. Defaults to read-only exploration. Use verify for checks or full for edits.',
  metadata: {
    leanDescription:
      'Start one sub-agent. Default explore. Edits require full. Not for parallel batches.',
    classification: { discovery: true },
    sideEffectClass: 'subagent',
    planMode: 'allow',
    requiresApproval: false,
    retainResult: true,
  },
  inputSchema: {
    type: 'object',
    properties: {
      task: {
        type: 'string',
        description: 'Task description for the sub-agent',
      },
      writePaths: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Optional workspace-relative coordination hints. Paths never grant write access.',
      },
      worktree: {
        type: 'boolean',
        description:
          'Run a writable worker in a separate git worktree and return a lease patch. Shell commands are not sandboxed.',
      },
      expert: {
        type: 'string',
        description: 'Optional host-registered expert id. Write tools still need approval.',
      },
      scope: {
        type: 'string',
        enum: [...CHILD_SCOPES],
        description: 'Defaults to explore unless a registered expert supplies the scope.',
      },
      maxTurns: {
        type: 'number',
        description: 'Maximum turns (default by scope: explore 20, plan 24, verify 30, full 64)',
      },
      timeoutMs: {
        type: 'number',
        minimum: MIN_SUBAGENT_TIMEOUT_MS,
        maximum: MAX_SUBAGENT_TIMEOUT_MS,
        description: 'Max runtime in ms (default 600000, max 1800000).',
      },
      background: {
        type: 'boolean',
        description: 'Return a task handle immediately instead of waiting.',
      },
      model: {
        type: 'string',
        description: 'Model override for this sub-agent. Omit to use the parent model.',
      },
    },
    required: ['task'],
  },

  async execute(input: CreateSubagentInput, ctx: ToolContext): Promise<string> {
    if (!ctx.spawnSubagent) {
      return 'Error: sub-agent spawning is not available in this context.';
    }
    if (
      ctx.maxSpawnDepth !== undefined &&
      ctx.currentSpawnDepth !== undefined &&
      ctx.currentSpawnDepth >= ctx.maxSpawnDepth
    ) {
      return `Error: maximum spawn depth (${ctx.maxSpawnDepth}) reached; cannot spawn nested sub-agents.`;
    }

    const expert = input.expert ? ctx.resolveSubagentExpert?.(input.expert) : undefined;
    if (input.expert && !expert) {
      return `Error: unknown or unavailable sub-agent expert: ${input.expert}`;
    }
    const selectedScope = expert?.scope ?? input.scope ?? 'explore';
    if (!CHILD_SCOPES.includes(selectedScope)) return 'Error: invalid sub-agent scope.';
    const selectedMaxTurns =
      expert?.maxTurns ?? input.maxTurns ?? defaultMaxTurnsForScope(selectedScope);
    const selectedTimeoutMs = resolveSubagentTimeoutMs(expert?.timeoutMs ?? input.timeoutMs);
    const selectedModel = expert?.model ?? input.model;
    const pathError = validateSubagentWritePaths(selectedScope, input.writePaths);
    if (pathError) return 'Error: ' + pathError;

    if (input.background) {
      if (!ctx.asyncTaskRegistry) {
        return 'Error: background sub-agent tasks are not available in this context.';
      }
      // Enrich BEFORE registry.start: awaiting inside the runner would delay
      // the spawn past an already-aborted signal (listener never fires).
      const backgroundTask = await withTaskContext(ctx, input.task);
      const taskId = `${ctx.runId ?? ctx.sessionKey}/sub-${randomUUID().slice(0, 8)}`;
      const scope = selectedScope;
      const maxTurns = selectedMaxTurns;
      const timeoutMs = selectedTimeoutMs;
      const updateProgress = (progress: SubagentRunProgress) => {
        ctx.asyncTaskRegistry?.update(taskId, {
          progress: {
            phase: progress.phase ?? progress.status,
            message: progress.status,
            ...(progress.turn !== undefined ? { currentTurn: progress.turn } : {}),
            ...(progress.maxTurns !== undefined ? { maxTurns: progress.maxTurns } : {}),
            ...(progress.toolResults !== undefined ? { toolCalls: progress.toolResults } : {}),
            ...(progress.lastTool ? { lastTool: progress.lastTool } : {}),
            ...(progress.error ? { lastError: progress.error } : {}),
            ...(progress.summaryPreview ? { summaryPreview: progress.summaryPreview } : {}),
            details: {
              runId: progress.runId,
              scope: progress.scope,
              elapsedMs: progress.elapsedMs,
              ...(progress.workspacePath ? { workspacePath: progress.workspacePath } : {}),
            },
          },
          ...(progress.error ? { error: progress.error } : {}),
        });
      };
      const handle = ctx.asyncTaskRegistry.start(
        {
          taskId,
          kind: 'subagent',
          label: input.task.slice(0, 80),
          parentRunId: ctx.runId,
          timeoutMs,
          payload: {
            task: input.task,
            ...(input.writePaths ? { writePaths: input.writePaths } : {}),
            scope,
            maxTurns,
            timeoutMs,
          },
        },
        async (_request: MossAsyncTaskStartRequest, signal: AbortSignal) => {
          const result = await ctx.spawnSubagent?.({
            task: backgroundTask,
            ...(input.writePaths ? { writePaths: input.writePaths } : {}),
            ...(input.worktree ? { worktree: true } : {}),
            scope,
            maxTurns,
            timeoutMs,
            abortSignal: signal,
            onProgress: updateProgress,
            ...(expert?.allowedTools ? { allowedTools: expert.allowedTools } : {}),
            ...(expert?.deniedTools?.length ? { deniedTools: expert.deniedTools } : {}),
            ...(expert ? { expertPrompt: expert.instructions } : {}),
            ...(selectedModel ? { model: selectedModel } : {}),
          });
          if (!result) {
            return {
              success: false,
              summary: 'Sub-agent spawning is no longer available.',
            };
          }
          const summary = result.summary || (result.success ? '(no output)' : 'Sub-agent failed.');
          // Keep the child's conversation addressable: subagent_resume replays it.
          saveSubagentTranscript({
            workspaceDir: ctx.workspaceDir,
            id: taskId,
            meta: {
              ...childOrigin(result, input.worktree, expert, timeoutMs),
              task: input.task,
              scope,
              ...(input.writePaths && { writePaths: input.writePaths }),
              ...(selectedModel ? { model: selectedModel } : {}),
              maxTurns,
            },
            messages: result.messages ?? [],
          });
          const ok = childSucceeded(result, scope, signal);
          return {
            success: ok,
            summary:
              ok || !isEmptySubagentSummary(result.summary)
                ? summary
                : `${summary}\n(empty output treated as failure — do not invent success)`,
            data: {
              runId: result.runId,
              sessionKey: result.sessionKey,
              ...(result.turns !== undefined ? { turns: result.turns } : {}),
              ...(result.toolResults !== undefined ? { toolResults: result.toolResults } : {}),
              ...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
              ...(result.error ? { error: result.error } : {}),
              ...(result.workspaceLeaseId ? { workspaceLeaseId: result.workspaceLeaseId } : {}),
              ...(result.workspacePath ? { workspacePath: result.workspacePath } : {}),
              ...(result.patchId ? { patchId: result.patchId } : {}),
              ...(result.patchRef ? { patchRef: result.patchRef } : {}),
              ...(result.patchDigest ? { patchDigest: result.patchDigest } : {}),
              ...(result.changedPaths ? { changedPaths: result.changedPaths } : {}),
              ...(result.protectedPathChanges?.length
                ? { protectedPathChanges: result.protectedPathChanges }
                : {}),
              ...(ok ? {} : { normalizedFailure: true }),
            },
          };
        },
        { parentSignal: ctx.abortSignal }
      );
      return [
        `[Sub-agent task ${handle.taskId}] STARTED`,
        '',
        'The sub-agent is running in the background. Its final summary will be available through the host async task registry.',
      ].join('\n');
    }

    const scope = selectedScope;
    const maxTurns = selectedMaxTurns;
    const result = await ctx.spawnSubagent({
      task: await withTaskContext(ctx, input.task),
      ...(input.writePaths ? { writePaths: input.writePaths } : {}),
      ...(input.worktree ? { worktree: true } : {}),
      scope,
      maxTurns,
      timeoutMs: selectedTimeoutMs,
      ...(ctx.abortSignal ? { abortSignal: ctx.abortSignal } : {}),
      ...(ctx.reportWorkspaceRecoveryPath
        ? {
            onProgress: (progress: SubagentRunProgress) => {
              if (progress.workspacePath) ctx.reportWorkspaceRecoveryPath?.(progress.workspacePath);
            },
          }
        : {}),
      ...(expert?.allowedTools ? { allowedTools: expert.allowedTools } : {}),
      ...(expert?.deniedTools?.length ? { deniedTools: expert.deniedTools } : {}),
      ...(expert ? { expertPrompt: expert.instructions } : {}),
      ...(selectedModel ? { model: selectedModel } : {}),
    });
    if (result.protectedPathChanges?.length) {
      ctx.reportProtectedPathChanges?.(result.protectedPathChanges);
    }
    // Same contract as the background path: the runId now resolves to a stored
    // conversation that subagent_resume can continue.
    saveSubagentTranscript({
      workspaceDir: ctx.workspaceDir,
      id: result.runId,
      meta: {
        ...childOrigin(result, input.worktree, expert, selectedTimeoutMs),
        task: input.task,
        scope,
        ...(input.writePaths && { writePaths: input.writePaths }),
        ...(selectedModel ? { model: selectedModel } : {}),
        maxTurns,
      },
      messages: result.messages ?? [],
    });
    const summary = result.summary || '(no output)';
    const ok = childSucceeded(result, scope, ctx.abortSignal);
    const status = ok ? 'SUCCESS' : 'FAILED';
    const emptyNote =
      !ok && isEmptySubagentSummary(result.summary)
        ? '\nNote: empty sub-agent output is treated as failure — do not invent a success summary.'
        : '';
    const metrics = [
      `scope: ${scope}`,
      // Full runId so the parent can hand it to subagent_resume (the head only
      // shows a prefix, and truncated ids do not resolve).
      `runId: ${result.runId}`,
      `turns: ${result.turns ?? 0}`,
      `toolCalls: ${result.toolResults ?? 0}`,
      `elapsed: ${result.durationMs ?? 0} ms`,
      ...(result.patchRef ? [`patch: ${result.patchRef}`] : []),
      ...(result.patchId ? [`patchId: ${result.patchId}`] : []),
      ...(result.patchDigest ? [`digest: ${result.patchDigest}`] : []),
      ...(result.workspaceLeaseId ? [`lease: ${result.workspaceLeaseId}`] : []),
    ].join(' | ');
    if (!ok) ctx.markResultError?.();
    const head = ok
      ? `[Sub-agent ${result.runId.slice(0, 8)}] ${status}`
      : `Error: [Sub-agent ${result.runId.slice(0, 8)}] ${status}`;
    return [head, `${metrics}`, '', summary + emptyNote].join('\n');
  },
};

interface FanOutTaskInput {
  task: string;
  writePaths?: string[];
  expert?: string;
  scope?: ChildScope;
  label?: string;
  /** Per-task model override (e.g. a cheap model for exploration, a strong
   *  model for a critical angle). Omit to use the parent's model. */
  model?: string;
  /** Run this writable task in an isolated git worktree (lease-patch merge). */
  worktree?: boolean;
}

interface FanOutSubagentsInput {
  tasks: FanOutTaskInput[];
  maxTurns?: number;
  timeoutMs?: number;
  /** v0.10 W3: append an independent reviewer per implementation task. */
  cross_review?: boolean;
}

const MAX_FAN_OUT_TASKS = 8; // was 6; user requested ≤8 sub-agents

/** A/B gate for worktree isolation: full-scope fan-out tasks default to
 *  isolated worktrees when set (per-task `worktree` overrides either way). */
const WORKTREE_ENV_DEFAULT = process.env.MOSS_WORKTREE_SUBAGENTS === '1';

export const fanOutSubagentsTool: Tool<FanOutSubagentsInput> = {
  name: 'fan_out_subagents',
  description:
    `Run 2-${MAX_FAN_OUT_TASKS} independent tasks concurrently. Each defaults to read-only exploration. ` +
    'Overlapping write paths run serially. Optional cross_review checks completed shared-workspace edits.',
  metadata: {
    leanDescription: `Run 2-${MAX_FAN_OUT_TASKS} independent tasks. Default explore. Edits require full and writePaths. Not for a single task.`,
    classification: { discovery: true },
    sideEffectClass: 'subagent',
    planMode: 'allow',
    requiresApproval: false,
    retainResult: true,
  },
  inputSchema: {
    type: 'object',
    properties: {
      tasks: {
        type: 'array',
        minItems: 2,
        maxItems: MAX_FAN_OUT_TASKS,
        description: `2-${MAX_FAN_OUT_TASKS} independent tasks to run concurrently.`,
        items: {
          type: 'object',
          properties: {
            task: { type: 'string', description: 'Task / system prompt for this sub-agent' },
            writePaths: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Required for concurrent full scope. Workspace-relative coordination hints never grant write access.',
            },
            expert: {
              type: 'string',
              description: 'Optional expert id. Write tools still need approval.',
            },
            scope: {
              type: 'string',
              enum: [...CHILD_SCOPES],
              description: 'Defaults to explore unless a registered expert supplies the scope.',
            },
            label: {
              type: 'string',
              description: 'Short angle label, e.g. "correctness" / "security"',
            },
            model: {
              type: 'string',
              description: 'Per-task model override. Omit to use the parent model.',
            },
            worktree: {
              type: 'boolean',
              description:
                'Isolated git worktree; changes return as a lease patch. Default on for full scope when MOSS_WORKTREE_SUBAGENTS=1.',
            },
          },
          required: ['task'],
        },
      },
      cross_review: {
        type: 'boolean',
        description:
          'Explicitly request independent checks of completed full-scope tasks in the shared workspace. Isolated worktrees require a separate handoff.',
      },
      maxTurns: {
        type: 'number',
        description: `Max turns per sub-agent (default ${DEFAULT_FAN_OUT_MAX_TURNS}).`,
      },
      timeoutMs: {
        type: 'number',
        minimum: MIN_SUBAGENT_TIMEOUT_MS,
        maximum: MAX_SUBAGENT_TIMEOUT_MS,
        description: 'Max runtime per sub-agent in ms (default 600000, max 1800000).',
      },
    },
    required: ['tasks'],
  },

  async execute(input: FanOutSubagentsInput, ctx: ToolContext): Promise<string> {
    if (!ctx.spawnSubagent) {
      return 'Error: sub-agent spawning is not available in this context.';
    }
    if (
      ctx.maxSpawnDepth !== undefined &&
      ctx.currentSpawnDepth !== undefined &&
      ctx.currentSpawnDepth >= ctx.maxSpawnDepth
    ) {
      return `Error: maximum spawn depth (${ctx.maxSpawnDepth}) reached; cannot spawn nested sub-agents.`;
    }

    const tasks = (Array.isArray(input.tasks) ? input.tasks : []).filter(
      (t) => t && typeof t.task === 'string' && t.task.trim()
    );
    if (tasks.length < 2) {
      return 'Error: fan_out_subagents needs at least 2 tasks; use create_subagent for a single task.';
    }
    if (tasks.length > MAX_FAN_OUT_TASKS)
      return `Error: fan_out_subagents accepts at most ${MAX_FAN_OUT_TASKS} tasks.`;

    const maxTurns = input.maxTurns ?? DEFAULT_FAN_OUT_MAX_TURNS;
    const timeoutMs = resolveSubagentTimeoutMs(input.timeoutMs);
    const experts = tasks.map((task) =>
      task.expert ? ctx.resolveSubagentExpert?.(task.expert) : undefined
    );
    const unknownExpertIndex = tasks.findIndex((task, index) => task.expert && !experts[index]);
    if (unknownExpertIndex >= 0) {
      return `Error: unknown or unavailable sub-agent expert: ${tasks[unknownExpertIndex].expert}`;
    }
    const resolvedScopes = tasks.map<ChildScope>(
      (task, index) => experts[index]?.scope ?? task.scope ?? 'explore'
    );
    if (resolvedScopes.some((scope) => !CHILD_SCOPES.includes(scope)))
      return 'Error: invalid sub-agent scope.';
    for (const [index, task] of tasks.entries()) {
      const error = validateSubagentWritePaths(resolvedScopes[index], task.writePaths, {
        parallel: true,
      });
      if (error) return `Error: task ${index + 1}: ${error}`;
    }

    const isolated = tasks.map((task, i) =>
      Boolean(task.worktree || (WORKTREE_ENV_DEFAULT && resolvedScopes[i] === 'full'))
    );
    const plan = planSubagentFanOut(
      tasks.map((task, i) => ({ ...task, scope: resolvedScopes[i], worktree: isolated[i] })),
      { deduplicate: false }
    );
    const effectiveTasks = [...tasks];
    const reviews = new Map<number, number>();
    if (input.cross_review === true) {
      for (const [index, task] of tasks.entries()) {
        if (resolvedScopes[index] !== 'full') continue;
        reviews.set(effectiveTasks.length, index);
        effectiveTasks.push({
          task: `Independently check this assignment against the workspace and report your observations.\n\n${task.task}`,
          scope: 'verify',
          writePaths: task.writePaths,
          label: `review:${task.label ?? index + 1}`,
        });
        resolvedScopes.push('verify');
      }
    }
    const labelFor = (i: number) => String(effectiveTasks[i].label ?? `task ${i + 1}`).slice(0, 40);
    // Shared task context once per batch (same live task for every fan-out).
    const fanOutBrief = await withTaskContext(ctx, '').catch(() => '');
    const settled: (
      | { value: ChildResult; success: boolean }
      | { reason: unknown; skipped?: true }
    )[] = [];
    await scheduleWorkflowSteps({
      steps: effectiveTasks.map((task, i) => ({
        task,
        i,
        id: String(i),
        dependsOn: reviews.has(i) ? [String(reviews.get(i))] : [],
      })),
      signal: ctx.abortSignal,
      concurrency: plan.concurrency,
      onBlocked({ i }, reason) {
        settled[i] = { reason, skipped: true };
      },
      async run({ task: t, i }) {
        try {
          const source = reviews.get(i);
          if (source !== undefined) {
            const implementation = settled[source];
            if (
              !implementation ||
              !('value' in implementation) ||
              isolatedChild(isolated[source], implementation.value)
            ) {
              settled[i] = {
                skipped: true,
                reason:
                  'Review skipped: no handoff from the isolated worktree. Review the original worktree or the merged patch.',
              };
              return false;
            }
          }
          const value = await ctx.spawnSubagent!({
            task: fanOutBrief ? `${fanOutBrief}\n\n---\n\n${t.task}` : t.task,
            ...(t.writePaths ? { writePaths: t.writePaths } : {}),
            ...(isolated[i] ? { worktree: true } : {}),
            scope: resolvedScopes[i],
            maxTurns: experts[i]?.maxTurns ?? maxTurns,
            timeoutMs: resolveSubagentTimeoutMs(experts[i]?.timeoutMs ?? timeoutMs),
            ...(experts[i]?.allowedTools ? { allowedTools: experts[i].allowedTools } : {}),
            ...(experts[i]?.deniedTools?.length ? { deniedTools: experts[i].deniedTools } : {}),
            ...(experts[i] ? { expertPrompt: experts[i].instructions } : {}),
            mode: 'fan-out',
            tasks: effectiveTasks.map((item, taskIndex) => ({
              task: item.task,
              scope: resolvedScopes[taskIndex],
              ...(item.writePaths ? { writePaths: item.writePaths } : {}),
            })),
            abortSignal: ctx.abortSignal,
            ...(ctx.reportWorkspaceRecoveryPath
              ? {
                  onProgress: (progress: SubagentRunProgress) => {
                    if (progress.workspacePath)
                      ctx.reportWorkspaceRecoveryPath?.(progress.workspacePath);
                  },
                }
              : {}),
            ...(experts[i]?.model || t.model ? { model: experts[i]?.model ?? t.model } : {}),
          });
          const success = childSucceeded(value, resolvedScopes[i], ctx.abortSignal);
          settled[i] = { value, success };
          return success;
        } catch (reason) {
          settled[i] = { reason };
          return false;
        }
      },
    });

    let ok = 0;
    let fail = 0;
    let skipped = 0;
    const sections: string[] = [];
    const handoffs: string[] = [];
    settled.forEach((s, i) => {
      const label = labelFor(i);
      const taskIdx = i + 1;
      const scope = resolvedScopes[i]!;
      const taskText = effectiveTasks[i]!.task.trim();
      if ('value' in s) {
        const { value: r, success: childOk } = s;
        if (r.protectedPathChanges?.length) {
          ctx.reportProtectedPathChanges?.(r.protectedPathChanges);
        }
        if (r.workspacePath || r.workspaceLeaseId || r.patchId) {
          handoffs.push(
            [
              `- ${JSON.stringify(label)}: ${childOk ? 'SUCCESS' : 'FAILED'}`,
              ...(r.workspacePath ? [`worktree=${JSON.stringify(r.workspacePath)}`] : []),
              ...(r.workspaceLeaseId ? [`lease=${JSON.stringify(r.workspaceLeaseId)}`] : []),
              ...(r.patchId ? [`patch=${JSON.stringify(r.patchId)}`] : []),
            ].join(' | ')
          );
        }
        if (childOk) ok++;
        else fail++;
        const id = String(r.runId ?? '').slice(0, 8);
        const summary = r.summary || '(no output)';
        const emptyNote =
          !childOk && isEmptySubagentSummary(r.summary)
            ? '\n(empty output treated as failure — do not invent success)'
            : '';
        const verdictNote =
          scope === 'verify' && !childOk ? '\nUNVERIFIED: no confirmed check result.' : '';
        // Each child keeps its own conversation so `subagent_resume` can
        // continue one angle without re-running the whole fan-out.
        const childModel = experts[i]?.model ?? effectiveTasks[i]!.model;
        if (r.runId && r.messages?.length) {
          saveSubagentTranscript({
            workspaceDir: ctx.workspaceDir,
            id: r.runId,
            meta: {
              ...childOrigin(
                r,
                isolated[i],
                experts[i],
                resolveSubagentTimeoutMs(experts[i]?.timeoutMs ?? timeoutMs)
              ),
              task: `${label}: ${taskText}`,
              scope,
              ...(effectiveTasks[i].writePaths && { writePaths: effectiveTasks[i].writePaths }),
              maxTurns: experts[i]?.maxTurns ?? maxTurns,
              ...(childModel ? { model: childModel } : {}),
            },
            messages: r.messages,
          });
        }
        const resumeLine = r.runId ? `\nrunId: ${r.runId}` : '';
        sections.push(
          `### [${label}] ${childOk ? 'SUCCESS' : 'FAILED'} (scope: ${scope})${id ? ` (sub-agent ${id})` : ''}\n${summary}${emptyNote}${verdictNote}${resumeLine}`
        );
      } else {
        if (s.skipped) skipped++;
        else fail++;
        sections.push(
          `### [${label}] ${s.skipped ? 'SKIPPED' : 'ERROR'} (scope: ${scope})\nTask ${taskIdx}: ${String(s.reason)}`
        );
      }
    });

    if (fail || skipped) ctx.markResultError?.();
    const mode = plan.conflicts.length
      ? 'scheduled serially for overlapping writePaths'
      : reviews.size || ctx.abortSignal?.aborted
        ? 'scheduled'
        : 'ran concurrently';
    const header = `${fail || skipped ? 'Error: ' : ''}[fan_out_subagents] ${effectiveTasks.length - skipped} sub-agents ${mode} — ${ok} ok, ${fail} failed${skipped ? ', ' + skipped + ' skipped' : ''}.`;

    return [
      header,
      handoffs.length ? ['## Worktree handoffs', ...handoffs].join('\n') : '',
      sections.join('\n\n'),
    ]
      .filter(Boolean)
      .join('\n');
  },
};

export const subagentStatusTool: Tool<SubagentStatusInput> = {
  name: 'subagent_status',
  description: [
    'Check or wait for a background sub-agent task started by create_subagent with background=true.',
    'Use wait=false for a non-blocking status snapshot, or wait=true when you need the final completion summary.',
  ].join(' '),
  metadata: {
    leanDescription:
      'Snapshot or wait for a create_subagent background task. Not for stopping one (subagent_stop).',
    classification: { discovery: true },
    sideEffectClass: 'readonly',
    planMode: 'allow',
    retainResult: true,
  },
  inputSchema: {
    type: 'object',
    properties: {
      taskId: {
        type: 'string',
        description: 'Task id returned by create_subagent background mode',
      },
      wait: {
        type: 'boolean',
        description: 'When true, wait until the background task reaches a terminal state',
      },
    },
    required: ['taskId'],
  },

  async execute(input: SubagentStatusInput, ctx: ToolContext): Promise<string> {
    if (!ctx.asyncTaskRegistry) {
      return 'Error: background sub-agent tasks are not available in this context.';
    }

    const taskId = String(input.taskId ?? '').trim();
    if (!taskId) return 'Error: taskId is required.';

    const snapshot = ctx.asyncTaskRegistry.status(taskId);
    if (!snapshot) return `Error: background sub-agent task not found: ${taskId}`;

    const completion = input.wait
      ? await ctx.asyncTaskRegistry.wait(taskId)
      : ctx.asyncTaskRegistry.readCompletion(taskId);

    if (completion) {
      const protectedChanges =
        snapshot.kind === 'subagent' ? completionProtectedChanges(completion.data) : [];
      if (protectedChanges.length) ctx.reportProtectedPathChanges?.(protectedChanges);
      const summary = completion.summary || completion.error || '(no output)';
      const ok =
        !completion.error && normalizeSubagentSuccess(completion.success, completion.summary);
      const status = ok ? 'SUCCESS' : 'FAILED';
      const emptyNote =
        !ok && isEmptySubagentSummary(completion.summary)
          ? '\n(empty output treated as failure — do not invent success)'
          : '';
      if (!ok) ctx.markResultError?.();
      const head = ok
        ? `[Sub-agent task ${taskId}] ${status}`
        : `Error: [Sub-agent task ${taskId}] ${status}`;
      return [
        head,
        `status: ${ok ? completion.status : 'failed'}`,
        `durationMs: ${completion.durationMs}`,
        ...completionMetricLines(completion.data),
        ...workspaceLocationLines(ctx.asyncTaskRegistry.status(taskId)),
        '',
        summary + emptyNote,
      ].join('\n');
    }

    return [
      `[Sub-agent task ${taskId}] ${snapshot.status.toUpperCase()}`,
      `kind: ${snapshot.kind}`,
      ...(snapshot.label ? [`label: ${snapshot.label}`] : []),
      ...(snapshot.startedAt ? [`startedAt: ${snapshot.startedAt}`] : []),
      ...snapshotProgressLines(snapshot),
      ...workspaceLocationLines(snapshot),
      `updatedAt: ${snapshot.updatedAt}`,
    ].join('\n');
  },
};

export const subagentStopTool: Tool<SubagentStopInput> = {
  name: 'subagent_stop',
  description: [
    'Stop a background sub-agent task started by create_subagent with background=true.',
    'Use when a long-running sub-agent is no longer useful or should yield control back to the parent task.',
  ].join(' '),
  metadata: {
    leanDescription:
      'Stop a create_subagent background task. Not for a finished task (subagent_status).',
    classification: { discovery: true },
    sideEffectClass: 'subagent',
    planMode: 'allow',
    retainResult: true,
  },
  inputSchema: {
    type: 'object',
    properties: {
      taskId: {
        type: 'string',
        description: 'Task id returned by create_subagent background mode',
      },
    },
    required: ['taskId'],
  },

  async execute(input: SubagentStopInput, ctx: ToolContext): Promise<string> {
    if (!ctx.asyncTaskRegistry) {
      return 'Error: background sub-agent tasks are not available in this context.';
    }

    const taskId = String(input.taskId ?? '').trim();
    if (!taskId) return 'Error: taskId is required.';

    const snapshot = ctx.asyncTaskRegistry.status(taskId);
    if (!snapshot) return `Error: background sub-agent task not found: ${taskId}`;

    if (TERMINAL_SUBAGENT_TASK_STATUSES.has(snapshot.status)) {
      const completion = ctx.asyncTaskRegistry.readCompletion(taskId);
      return [
        `[Sub-agent task ${taskId}] ALREADY ${snapshot.status.toUpperCase()}`,
        `status: ${snapshot.status}`,
        ...workspaceLocationLines(snapshot),
        ...(completion ? ['', completion.summary || completion.error || '(no output)'] : []),
      ].join('\n');
    }

    ctx.asyncTaskRegistry.stop(taskId, 'user_cancelled');
    const completion = ctx.asyncTaskRegistry.readCompletion(taskId);
    if (completion) {
      return [
        `[Sub-agent task ${taskId}] STOPPED`,
        `status: ${completion.status}`,
        ...workspaceLocationLines(ctx.asyncTaskRegistry.status(taskId)),
        '',
        completion.summary || completion.error || 'Task cancelled.',
      ].join('\n');
    }

    return [`[Sub-agent task ${taskId}] STOP REQUESTED`, `previousStatus: ${snapshot.status}`].join(
      '\n'
    );
  },
};

interface SubagentResumeInput {
  /** Background taskId, foreground runId, `latest`, or omitted for the newest. */
  taskId?: string;
  prompt: string;
  maxTurns?: number;
  timeoutMs?: number;
  /** Wait for a still-running background task to finish, then resume it. */
  waitForRunning?: boolean;
  transcriptOnly?: boolean;
}

/**
 * B11: continue a finished sub-agent with its stored conversation.
 *
 * Claude Code lets the parent address a sub-agent by id and keep going in the
 * same context; Moss could only re-run the task from scratch. The transcript is
 * written when the child finishes (`saveSubagentTranscript`), so this tool
 * replays exactly what the child saw and appends the follow-up as the next user
 * message. It runs synchronously and returns the child's answer — a background
 * task must finish first (`subagent_status` with `wait: true`).
 */
export const subagentResumeTool: Tool<SubagentResumeInput> = {
  name: 'subagent_resume',
  description: [
    'Continue a finished sub-agent (from create_subagent or fan_out_subagents) with its stored conversation, then ask a follow-up.',
    'Pass the taskId returned by background mode or the runId printed in the sub-agent result; omit it (or pass "latest") to continue the most recently stored sub-agent, including one from an earlier session because transcripts live on disk.',
    'The child keeps what it already read and did; the new prompt is appended as the next user message.',
    'Blocks until the follow-up finishes and returns its answer.',
    "A background task that is still running is waited for first (bounded by that task's own timeout) unless waitForRunning is false.",
    'Not for starting unrelated work (create_subagent) or for a child whose transcript was never stored.',
  ].join(' '),
  metadata: {
    leanDescription:
      'Continue a finished sub-agent from its stored conversation. Not for unrelated new work.',
    classification: { discovery: true },
    sideEffectClass: 'subagent',
    planMode: 'allow',
    requiresApproval: false,
    retainResult: true,
  },
  inputSchema: {
    type: 'object',
    properties: {
      taskId: {
        type: 'string',
        description:
          'Task id from create_subagent background mode, or the runId from its result. Omit or pass "latest" for the newest stored sub-agent.',
      },
      prompt: {
        type: 'string',
        description: 'Follow-up instruction for the same sub-agent',
      },
      maxTurns: {
        type: 'number',
        description: 'Max turns for the follow-up (default: the original run’s maxTurns)',
      },
      timeoutMs: {
        type: 'number',
        minimum: MIN_SUBAGENT_TIMEOUT_MS,
        maximum: MAX_SUBAGENT_TIMEOUT_MS,
        description: 'Max runtime for the follow-up in ms',
      },
      transcriptOnly: {
        type: 'boolean',
        description:
          'Continue from the transcript alone with all tools disabled. No workspace access or new verification.',
      },
      waitForRunning: {
        type: 'boolean',
        description:
          'When the id is a still-running background task, wait for it to finish before resuming (default true).',
      },
    },
    required: ['prompt'],
  },

  async execute(input: SubagentResumeInput, ctx: ToolContext): Promise<string> {
    if (!ctx.spawnSubagent) {
      return 'Error: sub-agent spawning is not available in this context.';
    }
    if (
      ctx.maxSpawnDepth !== undefined &&
      ctx.currentSpawnDepth !== undefined &&
      ctx.currentSpawnDepth >= ctx.maxSpawnDepth
    ) {
      return `Error: maximum spawn depth (${ctx.maxSpawnDepth}) reached; cannot resume a nested sub-agent.`;
    }
    const requested = String(input.taskId ?? '').trim();
    const prompt = String(input.prompt ?? '').trim();
    if (!prompt) return 'Error: prompt is required.';

    // Transcripts live on disk, so a fresh process can resume without the
    // in-process task registry: an explicit id, `latest`, or the newest one.
    let stored =
      requested && requested !== 'latest'
        ? loadSubagentTranscript(ctx.workspaceDir, requested)
        : null;
    if (!stored && requested && requested !== 'latest' && ctx.asyncTaskRegistry) {
      // A background task keeps its id from the moment it starts but only saves
      // a transcript when it finishes; resuming mid-flight used to say "no
      // stored conversation" while the run was alive and about to store one.
      const snapshot = ctx.asyncTaskRegistry.status(requested);
      if (snapshot && !TERMINAL_SUBAGENT_TASK_STATUSES.has(snapshot.status)) {
        if (input.waitForRunning === false) {
          return [
            `Error: sub-agent ${requested} is still ${snapshot.status.toUpperCase()}.`,
            'Call subagent_resume again with waitForRunning: true (the default) to wait for it, or use subagent_status with wait: true first.',
          ].join('\n');
        }
        try {
          await ctx.asyncTaskRegistry.wait(requested);
        } catch (error) {
          return `Error: waiting for sub-agent ${requested} failed: ${errorMessage(error)}`;
        }
        stored = loadSubagentTranscript(ctx.workspaceDir, requested);
        if (!stored) {
          return [
            `Error: sub-agent ${requested} finished but stored no conversation.`,
            'Its transcript is written when the background run completes; check subagent_status for its summary.',
          ].join('\n');
        }
      }
    }
    if (!stored && requested && requested !== 'latest' && ctx.asyncTaskRegistry) {
      const finished = ctx.asyncTaskRegistry.status(requested);
      if (finished && TERMINAL_SUBAGENT_TASK_STATUSES.has(finished.status)) {
        return [
          `Error: sub-agent ${requested} finished (${finished.status}) but stored no conversation.`,
          'Its transcript is written when the background run completes; check subagent_status for its summary.',
        ].join('\n');
      }
    }
    if (!stored) {
      const available = listSubagentTranscripts(ctx.workspaceDir);
      if (requested === 'latest' || requested === '') {
        if (available.length > 0) {
          stored = loadSubagentTranscript(ctx.workspaceDir, available[0]?.id ?? '');
        }
      } else {
        const known = available
          .slice(0, 6)
          .map((meta) => `${meta.id} (scope ${meta.scope})`)
          .join(', ');
        return [
          `Error: no stored conversation for sub-agent ${requested}.`,
          'Pass the taskId from create_subagent background mode or the runId printed in the result.',
          known
            ? `Stored conversations in this workspace: ${known}. Pass "latest" for the newest.`
            : 'No sub-agent transcript is stored in this workspace yet.',
        ].join('\n');
      }
    }
    if (!stored) {
      return [
        'Error: no stored sub-agent conversation in this workspace.',
        'Run create_subagent first; only sub-agents that finished keep a transcript (a still-running background task must finish first: subagent_status with wait: true).',
      ].join('\n');
    }

    const { meta } = stored;
    const transcriptOnly = input.transcriptOnly === true;
    const scope = transcriptOnly ? 'read-only' : (meta.scope as ChildScope);
    if (!CHILD_SCOPES.includes(scope)) return 'Error: invalid stored sub-agent scope.';
    if (!transcriptOnly && meta.worktree) {
      return 'Error: the original worktree cannot be reattached. Use transcriptOnly:true for a tool-free handoff, or continue explicitly in the original worktree.';
    }
    const expert =
      meta.expert && !transcriptOnly ? ctx.resolveSubagentExpert?.(meta.expert) : undefined;
    if (
      !transcriptOnly &&
      meta.expert !== undefined &&
      (!expert || expert.id !== meta.expert || expert.scope !== scope)
    ) {
      return 'Error: the original expert is unavailable or has changed scope. Use transcriptOnly:true for a tool-free handoff.';
    }
    const writePaths = transcriptOnly ? undefined : meta.writePaths;
    const pathError = validateSubagentWritePaths(scope, writePaths);
    if (pathError) return 'Error: ' + pathError;
    // Persisted restrictions can narrow the current registry grant, never expand it.
    const allowedTools = transcriptOnly
      ? []
      : (meta.allowedTools?.filter(
          (tool) => !expert?.allowedTools || expert.allowedTools.includes(tool)
        ) ?? expert?.allowedTools);
    const deniedTools = [...new Set([...(meta.deniedTools ?? []), ...(expert?.deniedTools ?? [])])];
    const maxTurns = Math.min(
      input.maxTurns ?? meta.maxTurns ?? defaultMaxTurnsForScope(scope),
      expert?.maxTurns ?? Infinity,
      expert ? (meta.maxTurns ?? Infinity) : Infinity
    );
    const timeoutMs = Math.min(
      resolveSubagentTimeoutMs(input.timeoutMs ?? meta.timeoutMs),
      expert?.timeoutMs ?? Infinity,
      expert ? (meta.timeoutMs ?? Infinity) : Infinity
    );
    const model = expert?.model ?? meta.model;
    const result = await ctx.spawnSubagent({
      task: prompt,
      priorMessages: stored.messages,
      scope,
      ...(writePaths && { writePaths }),
      ...(allowedTools && { allowedTools }),
      ...(deniedTools.length && { deniedTools }),
      ...(expert && { expertPrompt: expert.instructions }),
      maxTurns,
      timeoutMs,
      ...(model && { model }),
      ...(ctx.abortSignal ? { abortSignal: ctx.abortSignal } : {}),
    });

    if (result.protectedPathChanges?.length)
      ctx.reportProtectedPathChanges?.(result.protectedPathChanges);
    saveSubagentTranscript({
      workspaceDir: ctx.workspaceDir,
      id: result.runId,
      meta: {
        task: `${stored.meta.task}\n\n[resume] ${prompt}`,
        scope,
        ...childOrigin(result, meta.worktree, expert, timeoutMs),
        allowedTools,
        deniedTools,
        ...(writePaths && { writePaths }),
        ...(model && { model }),
        maxTurns,
      },
      messages: result.messages ?? [],
    });

    const ok = childSucceeded(result, scope, ctx.abortSignal);
    if (!ok) ctx.markResultError?.();
    const head = ok
      ? `[Sub-agent ${result.runId.slice(0, 8)}] RESUMED`
      : `Error: [Sub-agent ${result.runId.slice(0, 8)}] RESUME FAILED`;
    return [
      head,
      `replayed: ${stored.messages.length} message(s) from ${stored.meta.id} | scope: ${scope} | turns: ${result.turns ?? 0} | toolCalls: ${result.toolResults ?? 0}`,
      '',
      result.summary || '(no output)',
    ].join('\n');
  },
};
