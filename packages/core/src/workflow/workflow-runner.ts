import { taskStoragePath } from '@rdk-moss/foundation/utils/task-storage.js';
/**
 * Deterministic workflow executor. The runner is injected: the CLI supplies one
 * that starts a fresh headless session per step, while probes supply a fake.
 * Persistence lives here so a resume, a crash, and a failed step all see the
 * same state file.
 */
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ErrorCode, MossError } from '@rdk-moss/foundation/errors.js';
import {
  parseWorkflowPlan,
  planWaves,
  type WorkflowPlan,
  type WorkflowStep,
} from './workflow-plan.js';
import type { RunRecordUsage } from '../run-ledger.js';
import { acquireSessionWriteLock } from '../session/session-write-lock.js';
import type { TaskConclusion } from '../task/conclusion.js';
import type { ToolExecutionReceipt } from '@rdk-moss/contracts/messages.js';

export interface WorkflowAttempt {
  sessionKey: string;
  receipts: ToolExecutionReceipt[];
  conclusion?: TaskConclusion;
}

export type WorkflowStepStatus = 'pending' | 'running' | 'passed' | 'failed' | 'blocked';

export interface WorkflowStepState {
  attempts?: WorkflowAttempt[];
  id: string;
  status: WorkflowStepStatus;
  attemptId?: string;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  exitCode?: number;
  sessionKey?: string;
  /** Last part of the child output; bounded so the state file stays small. */
  outputTail?: string;
  error?: string;
  /** B164: usage of the child session, aggregated into the workflow run record. */
  usage?: RunRecordUsage;
  /** B177: model the child ran on, when it reported one. */
  model?: string;
}

export interface WorkflowState {
  agentPlan?: WorkflowPlan;
  schema: 'moss_workflow.v1';
  runId: string;
  name: string;
  /** Absolute path of the plan file (resume does not need the user to repeat it). */
  planFile: string;
  /** Absent on historical runs, which can be inspected but cannot be resumed. */
  planDigest?: string;
  workspaceDir: string;
  createdAt: string;
  updatedAt: string;
  concurrency: number;
  steps: WorkflowStepState[];
}

export interface WorkflowStepResult {
  /** null means the outcome is unknown. Only an explicit retry may repeat it. */
  passed: boolean | null;
  output: string;
  exitCode?: number;
  sessionKey?: string;
  durationMs?: number;
  error?: string;
  usage?: RunRecordUsage;
  model?: string;
}

export type WorkflowStepRunner = (
  step: WorkflowStep,
  attemptId: string
) => Promise<WorkflowStepResult>;

const OUTPUT_TAIL_CHARS = 4_000;
// A missing snapshot must not turn an old pending run into a new one.
const unsavedRuns = new WeakSet<WorkflowState>();

export function workflowStateDir(workspaceDir: string): string {
  return taskStoragePath(workspaceDir, 'workflows');
}

const RUN_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

export function workflowStatePath(workspaceDir: string, runId: string): string {
  if (!RUN_ID.test(runId))
    throw new MossError({ code: ErrorCode.USER_INPUT_INVALID, message: 'Invalid workflow run id' });
  return path.join(workflowStateDir(workspaceDir), runId, 'state.json');
}

// Bind all normalized fields without copying task text into status/list output.
function planDigest(plan: WorkflowPlan): string {
  return createHash('sha256').update(JSON.stringify(plan)).digest('hex');
}

function normalizedPlan(plan: WorkflowPlan): WorkflowPlan {
  const parsed = parseWorkflowPlan(plan);
  if (parsed.plan) return parsed.plan;
  throw new MossError({ code: ErrorCode.USER_INPUT_INVALID, message: 'Invalid workflow plan' });
}

function passedStepIds(state: WorkflowState): Set<string> {
  return new Set(state.steps.filter((step) => step?.status === 'passed').map((step) => step.id));
}

export function workflowMatchesPlan(state: WorkflowState, plan: WorkflowPlan): boolean {
  if (
    state.schema !== 'moss_workflow.v1' ||
    state.planDigest !== planDigest(plan) ||
    state.name !== plan.name ||
    state.concurrency !== plan.concurrency ||
    !Array.isArray(state.steps) ||
    state.steps.length !== plan.steps.length
  )
    return false;
  const passed = passedStepIds(state);
  return plan.steps.every((step, i) => {
    const entry = state.steps[i];
    if (entry?.id !== step.id) return false;
    if (entry.status !== 'passed')
      return ['pending', 'failed', 'blocked', 'running'].includes(entry.status);
    return (
      Boolean(entry.finishedAt) &&
      (entry.exitCode ?? 0) === 0 &&
      step.dependsOn.every((id) => passed.has(id))
    );
  });
}

export function createWorkflowState(options: {
  runId: string;
  plan: WorkflowPlan;
  planFile: string;
  workspaceDir: string;
}): WorkflowState {
  const now = new Date().toISOString();
  const plan = normalizedPlan(options.plan);
  const state: WorkflowState = {
    schema: 'moss_workflow.v1',
    runId: options.runId,
    name: plan.name,
    planFile: options.planFile,
    planDigest: planDigest(plan),
    workspaceDir: options.workspaceDir,
    createdAt: now,
    updatedAt: now,
    concurrency: plan.concurrency,
    steps: plan.steps.map((step) => ({ id: step.id, status: 'pending' as const })),
  };
  unsavedRuns.add(state);
  return state;
}

export function saveWorkflowState(workspaceDir: string, state: WorkflowState): void {
  state.updatedAt = new Date().toISOString();
  const file = workflowStatePath(workspaceDir, state.runId);
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp, file);
    unsavedRuns.delete(state);
  } catch (cause) {
    fs.rmSync(tmp, { force: true });
    throw new MossError({
      code: ErrorCode.EXECUTION_STATE_INVALID,
      message: `Cannot save workflow state ${state.runId}`,
      cause,
    });
  }
}

export function loadWorkflowState(
  workspaceDir: string,
  runId: string,
  strict = false
): WorkflowState | undefined {
  const file = workflowStatePath(workspaceDir, runId);
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8')) as WorkflowState;
    if (
      state.runId !== runId ||
      !Number.isFinite(Date.parse(state.createdAt)) ||
      typeof state.planFile !== 'string' ||
      !Array.isArray(state.steps)
    )
      throw new TypeError('Invalid workflow state');
    return state;
  } catch (cause) {
    // "resume latest" must never silently fall back to a different run.
    if (
      strict &&
      (fs.existsSync(file) ||
        (runId.startsWith('wf-') &&
          fs.statSync(path.dirname(file), { throwIfNoEntry: false })?.isDirectory()))
    )
      throw new MossError({
        code: ErrorCode.EXECUTION_STATE_INVALID,
        cause,
        message: `Cannot read workflow state ${runId}. Specify a valid run ID or start a new workflow run.`,
      });
    return undefined;
  }
}

export function listWorkflowStates(workspaceDir: string, strict = false): WorkflowState[] {
  const dir = workflowStateDir(workspaceDir);
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => RUN_ID.test(name))
    .map((name) => loadWorkflowState(workspaceDir, name, strict))
    .filter((state): state is WorkflowState => state !== undefined)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

function tail(text: string): string {
  return text.length <= OUTPUT_TAIL_CHARS ? text : `…${text.slice(-OUTPUT_TAIL_CHARS)}`;
}

export interface RunWorkflowOptions {
  signal?: AbortSignal;
  maxConcurrency?: number;
  onStep?: (step: WorkflowStepState) => void;
  plan: WorkflowPlan;
  state: WorkflowState;
  /** Caller has checked that these interrupted steps can safely run again. */
  retryRunning?: readonly string[];
  workspaceDir: string;
  runner: WorkflowStepRunner;
  /** CLI ledger writes belong to the same exclusive run as the steps. */
  onStart?: () => Promise<void>;
  onFinish?: (state: WorkflowState) => Promise<void>;
  /** Progress line for the CLI (stderr so `--json` stdout stays clean). */
  onProgress?: (line: string) => void;
}

export function workflowRetryIssue(state: WorkflowState, retryRunning: readonly string[] = []) {
  const ids = state.steps.filter((step) => step.status === 'running').map((step) => step.id);
  const approved = new Set(retryRunning);
  if (ids.length === retryRunning.length && ids.every((id) => approved.has(id))) return;
  if (state.agentPlan)
    return `After checking that interrupted steps are safe to repeat, set retryRunning to ${JSON.stringify(ids)}.`;
  if (!ids.length) return 'No running steps. Remove --retry-running and inspect the saved run.';
  return `Check that the original run stopped and these steps are safe to repeat: ${ids.join(', ')}. Only then run moss workflow resume ${state.runId} --retry-running=${ids.join(',')}`;
}

/**
 * Execute (or resume) a plan. Steps already `passed` in the state are skipped
 * but still satisfy dependencies. A failed step marks its dependents `blocked`;
 * independent steps in the same or later waves still run.
 */
export async function runWorkflow(options: RunWorkflowOptions): Promise<WorkflowState> {
  const { state, workspaceDir } = options;
  const plan = normalizedPlan(options.plan);
  if (!workflowMatchesPlan(state, plan))
    throw new MossError({
      code: ErrorCode.EXECUTION_STATE_INVALID,
      message: 'Workflow plan does not match the saved run. Start a new workflow run.',
    });
  const issue = workflowRetryIssue(state, options.retryRunning);
  if (issue) throw new MossError({ code: ErrorCode.EXECUTION_STATE_INVALID, message: issue });
  const file = workflowStatePath(workspaceDir, state.runId);
  const expected = JSON.stringify(state);
  const fresh = unsavedRuns.has(state);
  const lock = await acquireSessionWriteLock({ sessionFile: path.dirname(file), timeoutMs: 1000 });
  try {
    const current = loadWorkflowState(workspaceDir, state.runId, true);
    if (
      JSON.stringify(current) !== (fresh ? undefined : expected) ||
      JSON.stringify(state) !== expected
    )
      throw new MossError({
        code: ErrorCode.EXECUTION_STATE_INVALID,
        message: 'Workflow changed before dispatch. Check the current run before retrying.',
      });
    if (fresh) saveWorkflowState(workspaceDir, state);
    await options.onStart?.();
    await executeWaves(options, plan);
    await options.onFinish?.(state);
    return state;
  } finally {
    await lock.release();
  }
}

type DependencyStep = Pick<WorkflowStep, 'id' | 'dependsOn'>;

export interface WorkflowScheduleOptions<T extends DependencyStep> {
  steps: readonly T[];
  concurrency: number;
  signal?: AbortSignal;
  failFast?: boolean;
  /** Return true only after the child has settled and passed its checks. */
  run: (step: T) => Promise<boolean>;
  onBlocked?: (
    step: T,
    reason: 'cancelled' | 'fail_fast' | 'dependency',
    dependencies: string[]
  ) => void;
}

/** Schedule host-owned workers without requiring a second session or storage backend.
 * A thrown observer error stops new dispatch, but siblings must release their leases. */
export async function scheduleWorkflowSteps<T extends DependencyStep>(
  options: WorkflowScheduleOptions<T>
) {
  return schedule(options, new Set());
}

async function schedule<T extends DependencyStep>(
  options: WorkflowScheduleOptions<T>,
  passed: Set<string>
) {
  const { steps, concurrency, signal, onBlocked } = options;
  const waves = planWaves({ steps }, passed);
  if (
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1 ||
    new Set(steps.map((s) => s.id)).size !== steps.length ||
    waves.flat().length + passed.size !== steps.length
  )
    throw new MossError({
      code: ErrorCode.USER_INPUT_INVALID,
      message: 'Invalid dependency graph or concurrency',
    });
  const failed = new Set<string>();
  let failedAt: string | undefined;
  let count = 0;
  for (const wave of waves) {
    let ran = false;
    let interrupted = false;
    const queue = wave.values();
    const worker = async () => {
      try {
        while (!interrupted) {
          const item = queue.next();
          if (item.done) return;
          const step = item.value;
          const deps = step.dependsOn.filter((id) => failed.has(id));
          const reason = signal?.aborted
            ? 'cancelled'
            : failedAt !== undefined
              ? 'fail_fast'
              : deps.length
                ? 'dependency'
                : undefined;
          if (reason) {
            failed.add(step.id);
            onBlocked?.(step, reason, deps);
            continue;
          }
          ran = true;
          if ((await options.run(step)) !== true) {
            failed.add(step.id);
            if (options.failFast) failedAt ??= step.id;
          }
        }
      } catch (error) {
        interrupted = true;
        throw error;
      }
    };
    const settled = await Promise.allSettled(
      Array.from({ length: Math.min(wave.length, concurrency) }, worker)
    );
    const failure = settled.find((row) => row.status === 'rejected');
    if (failure) throw failure.reason;
    if (ran) count++;
  }
  return { waves: count, failedAt, cancelled: signal?.aborted === true, incomplete: failed.size };
}

async function executeWaves(options: RunWorkflowOptions, plan: WorkflowPlan): Promise<void> {
  const { state, workspaceDir, runner, onProgress } = options;
  const indices = new Map(state.steps.map(({ id }, i) => [id, i]));
  const result = await schedule(
    {
      steps: plan.steps,
      concurrency: Math.min(state.concurrency, options.maxConcurrency ?? state.concurrency),
      signal: options.signal,
      onBlocked(step, reason, deps) {
        const index = indices.get(step.id)!;
        const previous = state.steps[index]!;
        if (previous.status === 'running') return;
        const entry: WorkflowStepState = {
          ...(previous.attempts ? { attempts: previous.attempts } : {}),
          id: step.id,
          status: 'blocked',
          error:
            reason === 'dependency'
              ? 'blocked by incomplete step(s): ' + deps.join(', ')
              : 'cancelled',
        };
        state.steps[index] = entry;
        options.onStep?.(structuredClone(entry));
        onProgress?.(`  ${step.id}: blocked (${entry.error})`);
      },
      async run(step) {
        const previous = state.steps[indices.get(step.id)!]!;
        const attemptId = randomUUID();
        const entry: WorkflowStepState = {
          ...(previous.attempts ? { attempts: previous.attempts } : {}),
          id: step.id,
          status: 'running',
          startedAt: new Date().toISOString(),
          attemptId,
        };
        state.steps[indices.get(step.id)!] = entry;
        saveWorkflowState(workspaceDir, state);
        options.onStep?.(structuredClone(entry));
        onProgress?.(`  ${step.id}: running`);
        const startedMs = Date.now();
        let result: WorkflowStepResult;
        try {
          result = await runner(step, attemptId);
        } catch (err) {
          result = {
            passed: null,
            output: '',
            error: err instanceof Error ? err.message : String(err),
          };
        }
        if (result.passed !== null) entry.finishedAt = new Date().toISOString();
        entry.durationMs = result.durationMs ?? Date.now() - startedMs;
        entry.exitCode = result.exitCode;
        entry.outputTail = tail(result.output);
        entry.sessionKey = result.sessionKey ?? entry.sessionKey;
        entry.usage = result.usage;
        entry.model = result.model;
        if (result.passed && (result.exitCode ?? 0) === 0) entry.status = 'passed';
        else {
          entry.status = result.passed === null ? 'running' : 'failed';
          entry.error = result.error ?? 'step failed';
        }
        saveWorkflowState(workspaceDir, state);
        options.onStep?.(structuredClone(entry));
        const status = entry.status === 'running' ? 'interrupted' : entry.status;
        onProgress?.(`  ${step.id}: ${status}`);
        return entry.status === 'passed';
      },
    },
    passedStepIds(state)
  );
  if (result.incomplete) saveWorkflowState(workspaceDir, state);
}

export function workflowExitCode(state: WorkflowState, plan: WorkflowPlan): number {
  return workflowMatchesPlan(state, normalizedPlan(plan)) &&
    state.steps.every((entry) => entry.status === 'passed')
    ? 0
    : 1;
}

export function summarizeWorkflow(state: WorkflowState): string {
  const counts = new Map<WorkflowStepStatus, number>();
  for (const entry of state.steps) {
    counts.set(entry.status, (counts.get(entry.status) ?? 0) + 1);
  }
  const parts = [...counts.entries()].map(([status, count]) => `${String(count)} ${status}`);
  return `${state.name} (${state.runId}): ${parts.join(', ')}`;
}

export function describeWorkflowStep(step: WorkflowStep): string {
  const deps = step.dependsOn.length > 0 ? ` after ${step.dependsOn.join(',')}` : '';
  const write = step.writePaths.length > 0 ? ` write ${step.writePaths.join(',')}` : '';
  return `${step.id}${deps}${write}`;
}

export function stepPrompt(plan: WorkflowPlan, step: WorkflowStep, state: WorkflowState): string {
  const lines = [
    `You are running one step of the workflow "${plan.name}" (step "${step.id}").`,
    'Complete only this step; other steps run in their own sessions.',
    '',
    `Task: ${step.task}`,
  ];
  if (step.writePaths.length > 0) {
    lines.push(
      '',
      `Write scope for this step: ${step.writePaths.join(', ')}. Do not modify files outside it unless the task cannot be done otherwise, and say so if you must.`
    );
  }
  if (step.dependsOn.length > 0) {
    lines.push('', 'Earlier steps that passed (their tails may contain useful context):');
    for (const dep of step.dependsOn.slice(0, 3)) {
      const entry = state.steps.find((candidate) => candidate.id === dep);
      if (!entry?.outputTail) continue;
      lines.push(`--- ${dep} ---`, entry.outputTail.slice(-1_500));
    }
  }
  lines.push('', 'Finish with a short report: what changed, what you checked, what remains.');
  return lines.join('\n');
}
