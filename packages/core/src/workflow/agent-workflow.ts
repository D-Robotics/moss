import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { MossError, ErrorCode } from '@rdk-moss/foundation/errors.js';
import type { MossAgent } from '../agent/moss-agent.js';
import type { ChatResult, MossAgentEvent } from '../agent/moss-agent-types.js';
import type { Tool } from '../tools/tool-types.js';
import type { ToolFilter } from '../tools/tool-filter.js';
import type { ChatAcceptance } from '../task/conclusion.js';
import { buildSubagentPromptAddon } from '../subagent/spawn-profile.js';
import { selectSubagentTools } from '../subagent/subagent-runner.js';
import type { SubagentExpertDefinition } from '../subagent/expert-registry.js';
import {
  parseWorkflowPlan,
  type WorkflowPlan,
  type WorkflowStep,
  WORKFLOW_MAX_STEPS,
  WORKFLOW_MAX_CONCURRENCY,
} from './workflow-plan.js';
import {
  createWorkflowState,
  loadWorkflowState,
  runWorkflow,
  saveWorkflowState,
  stepPrompt,
  type WorkflowAttempt,
  type WorkflowState,
  type WorkflowStepState,
  type WorkflowStepResult,
} from './workflow-runner.js';

type WorkflowInput =
  | { goal: string; plan?: never; resumeRunId?: never }
  | { goal?: never; plan: WorkflowPlan; resumeRunId?: never }
  | { goal?: never; plan?: never; resumeRunId: string; retryRunning?: readonly string[] };

export type AgentWorkflowOptions = WorkflowInput & {
  scope?: 'read-only' | 'full';
  /** Trusted role for a named step. The host scope and tool filter remain authoritative. */
  experts?: ReadonlyMap<string, SubagentExpertDefinition>;
  toolFilter?: ToolFilter;
  maxRetries?: number;
  maxTurns?: number;
  maxSteps?: number;
  maxConcurrency?: number;
  signal?: AbortSignal;
  acceptance?: (step: WorkflowStep) => ChatAcceptance | undefined;
  onEvent?: (stepId: string, sessionKey: string, event: MossAgentEvent) => void;
  onStep?: (step: WorkflowStepState) => void;
};

function invalid(message: string): never {
  throw new MossError({ code: ErrorCode.USER_INPUT_INVALID, message });
}

function limit(value: number, minimum: number, maximum: number) {
  if (!Number.isInteger(value) || value < minimum || value > maximum)
    invalid(`Expected a budget of ${minimum}..${maximum}`);
  return value;
}

async function propose(agent: MossAgent, goal: string, maxSteps: number, signal?: AbortSignal) {
  let proposal: WorkflowPlan | undefined;
  const tool: Tool<WorkflowPlan> = {
    name: 'propose_workflow',
    description: `Submit a single step for a self-contained task, or up to ${maxSteps} dependent steps. Each step gets a separate session and must gather evidence. Use lowercase identifiers.`,
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        steps: {
          type: 'array',
          maxItems: maxSteps,
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              task: { type: 'string' },
              dependsOn: { type: 'array', items: { type: 'string' } },
            },
            required: ['id', 'task'],
          },
        },
      },
      required: ['name', 'steps'],
    },
    metadata: { sideEffectClass: 'runtime_state', noReplay: true },
    async execute(input) {
      if (proposal) invalid('Multiple workflow proposals');
      const parsed = parseWorkflowPlan(input);
      if (!parsed.plan) invalid(parsed.issues.map((i) => i.message).join(', '));
      proposal = parsed.plan;
      return 'Plan recorded.';
    },
  };
  const result = await agent.chat('planner-' + randomUUID(), goal, {
    extraContext:
      'Plan this goal by calling propose_workflow once. Independent steps can run concurrently. Use dependsOn for required prior results.',
    userInput: false,
    maxTurns: 1,
    maxToolCalls: 1,
    abortSignal: signal,
    ephemeralTools: [tool],
    toolFilter: (t) => t === tool,
  });
  if (
    !proposal ||
    result.toolResults.length !== 1 ||
    result.toolResults[0]?.receipt?.status !== 'succeeded'
  )
    invalid('Expected one successful propose_workflow call');
  return proposal;
}

async function runStep(
  agent: MossAgent,
  step: WorkflowStep,
  state: WorkflowState,
  attemptId: string,
  options: AgentWorkflowOptions,
  turns: number,
  retries: number
): Promise<WorkflowStepResult> {
  const entry = state.steps.find((s) => s.id === step.id)!;
  const attempts = (entry.attempts ??= []);
  const expert = options.experts?.get(step.id);
  const scope = expert?.scope ?? options.scope ?? 'read-only';
  const readonly = scope !== 'full' || options.scope !== 'full';
  const profile = { scope, allowedTools: expert?.allowedTools, deniedTools: expert?.deniedTools };
  const prompt = stepPrompt(state.agentPlan!, step, state);
  const seen = new Set<string>();
  const base = [buildSubagentPromptAddon(readonly ? 'read-only' : 'full'), expert?.instructions]
    .filter(Boolean)
    .join('\n');
  let context = base;
  for (let index = 0; ; index++) {
    if (options.signal?.aborted) return { passed: false, output: '', error: 'cancelled' };
    const sessionKey = `workflow-${state.runId}-${step.id}-${attemptId}-${index}`;
    const attempt: WorkflowAttempt = { sessionKey, receipts: [] };
    attempts.push(attempt);
    entry.sessionKey = sessionKey;
    saveWorkflowState(state.workspaceDir, state);
    let result: ChatResult | undefined;
    const acceptance = options.acceptance?.(step);
    for await (const event of agent.streamChat(sessionKey, prompt, {
      abortSignal: expert?.timeoutMs
        ? AbortSignal.any([
            ...(options.signal ? [options.signal] : []),
            AbortSignal.timeout(expert.timeoutMs),
          ])
        : options.signal,
      userInput: false,
      taskFlow: false,
      maxTurns: Math.min(turns, step.maxTurns ?? turns, expert?.maxTurns ?? turns),
      extraContext: context,
      acceptance,
      toolFilter: (tool) =>
        tool.metadata?.sideEffectClass !== 'subagent' &&
        (!readonly || tool.metadata?.sideEffectClass === 'readonly') &&
        (!expert || selectSubagentTools([tool], profile, agent.spawnRegistry).length > 0) &&
        (options.toolFilter?.(tool) ?? true),
    })) {
      if (event.type === 'tool_end' && event.receipt) attempt.receipts.push(event.receipt);
      if (event.type === 'done') result = event.result;
      options.onEvent?.(step.id, sessionKey, event);
    }
    attempt.conclusion = result?.conclusion;
    const status = result?.conclusion?.status;
    const receipts = attempt.receipts;
    const output = result?.response ?? '';
    const changed = receipts.some((r) => r.mutating && r.dispatched);
    const unknown =
      !result ||
      status === 'unknown' ||
      receipts.length !== result.toolResults.length ||
      receipts.some(
        (r) =>
          r.status === 'unknown' ||
          r.mutationOutcome === 'unknown' ||
          (r.mutating && r.dispatched && (r.status === 'timed_out' || r.status === 'cancelled')) ||
          (r.backgroundId && r.exitCode == null)
      );
    const cancelled = options.signal?.aborted || status === 'cancelled';
    if (unknown || cancelled)
      return {
        sessionKey,
        output,
        passed: unknown || changed ? null : false,
        error: cancelled ? 'cancelled' : 'unknown',
      };
    const observed =
      receipts.length > 0 &&
      receipts.every((r) => r.status === 'succeeded' || r.status === 'replayed') &&
      receipts.some((r) => r.status === 'succeeded');
    if (status === 'accepted' || (!acceptance && status === 'unverified' && observed && !changed))
      return { sessionKey, output, passed: true };
    const failed = {
      sessionKey,
      output,
      passed: false,
      error: result?.conclusion?.reason ?? status ?? 'missing_evidence',
    };
    if (
      changed ||
      !readonly ||
      status === 'denied' ||
      status === 'blocked' ||
      receipts.some((r) => r.status === 'denied' || r.status === 'not_executed')
    )
      return failed;
    const fingerprint = JSON.stringify([
      status,
      receipts.map((r) => [r.toolName, r.status, r.target, r.version, r.exitCode, r.errorCode]),
    ]);
    if (seen.has(fingerprint)) return { ...failed, error: 'no_progress' };
    if (index >= retries) return failed;
    seen.add(fingerprint);
    context = base + '\nPrevious attempt: ' + fingerprint.slice(0, 2000);
  }
}

/** Uses the same persisted DAG, dispatch lock, and wave boundaries as the CLI. */
export async function runAgentWorkflow(
  agent: MossAgent,
  options: AgentWorkflowOptions
): Promise<WorkflowState> {
  const workspaceDir = path.resolve(agent.config.workspaceDir ?? process.cwd());
  const steps = limit(options.maxSteps ?? WORKFLOW_MAX_STEPS, 1, WORKFLOW_MAX_STEPS);
  const concurrency = limit(
    options.maxConcurrency ?? WORKFLOW_MAX_CONCURRENCY,
    1,
    WORKFLOW_MAX_CONCURRENCY
  );
  const retries = limit(options.maxRetries ?? 1, 0, 3);
  const turns = limit(options.maxTurns ?? 12, 1, 200);
  if (options.signal?.aborted)
    throw new MossError({
      code: ErrorCode.USER_ABORTED,
      message: 'Workflow cancelled before scheduling.',
    });
  if ([options.goal, options.plan, options.resumeRunId].filter(Boolean).length !== 1)
    invalid('Supply a goal, plan or resumeRunId');
  const prior = options.resumeRunId
    ? loadWorkflowState(workspaceDir, options.resumeRunId, true)
    : undefined;
  if (options.resumeRunId && (!prior?.agentPlan || prior.workspaceDir !== workspaceDir))
    invalid('Agent workflow not found in this workspace');
  const raw =
    prior?.agentPlan ??
    options.plan ??
    (await propose(agent, options.goal!, steps, options.signal));
  const parsed = parseWorkflowPlan(raw);
  if (!parsed.plan) invalid(parsed.issues.map((i) => i.message).join(', '));
  const plan = parsed.plan;
  if (plan.steps.length > steps) invalid('Workflow exceeded maxSteps');
  for (const expert of options.experts?.values() ?? []) {
    if (expert.model && expert.model !== agent.config.model)
      invalid('Workflow steps use the host agent model');
    if (expert.maxTurns !== undefined) limit(expert.maxTurns, 1, 200);
    if (expert.timeoutMs !== undefined) limit(expert.timeoutMs, 1, 2_147_483_647);
  }
  const refusal = new AbortController();
  const signal = options.signal
    ? AbortSignal.any([options.signal, refusal.signal])
    : refusal.signal;
  const runtime = {
    ...options,
    signal,
    onEvent: (id: string, key: string, event: MossAgentEvent) => {
      if (event.type === 'tool_end' && event.receipt?.denial?.denialClass === 'user')
        refusal.abort();
      options.onEvent?.(id, key, event);
    },
  };
  const state =
    prior ?? createWorkflowState({ runId: 'wf-' + randomUUID(), workspaceDir, plan, planFile: '' });
  if (!prior) state.agentPlan = plan;
  return runWorkflow({
    workspaceDir,
    plan,
    state,
    signal,
    onStep: options.onStep,
    maxConcurrency: options.scope === 'full' ? 1 : concurrency,
    retryRunning: 'retryRunning' in options ? options.retryRunning : undefined,
    runner: (step, id) => runStep(agent, step, state, id, runtime, turns, retries),
  });
}
