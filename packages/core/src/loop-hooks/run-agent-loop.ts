/**
 * The turn engine bound to this product.
 *
 * `core/loop` is the engine and imports no tool executor, task context, skill
 * policy or process registry. This module is the binding: it builds the ports
 * from the built-in implementations and offers `runAgentLoop`, the entry every
 * host in this repository uses. A host that needs other implementations calls
 * `runTurnEngine` with its own `LoopPorts`.
 */
import type { EventStream } from '@rdk-moss/ai/provider/pi-ai-types.js';
import { executeOneToolCall } from '../tools/execute-tool-call.js';
import {
  getBackgroundProcessOutputTail,
  getBackgroundProcessSnapshot,
  subscribeBackgroundLifecycle,
} from '../tools/background-process-registry.js';
import { inAcceptanceScope } from '../task/acceptance-commit-scope.js';
import {
  assertTaskExecutionCurrent,
  isTaskExecutionSupersededError,
} from '../task/task-execution-guard.js';
import { SkillRun } from '../skills/skill-run-policy.js';
import type { AgentLoopParams, LoopPorts } from '../loop/agent-loop-types.js';
import type { MiniAgentEvent, MiniAgentResult } from '../loop/agent-events.js';
import {
  buildBackgroundCompletionSystemText as engineBackgroundCompletionText,
  drainBackgroundCompletionReminders as engineDrainReminders,
  ensureBackgroundCompletionTracker as engineEnsureTracker,
  hasPendingBackgroundCompletions as engineHasPending,
  markBackgroundIdReported,
} from '../loop/background-completion.js';
import type { BackgroundJobs } from '../loop/background-completion.js';
import { runTurnEngine } from '../loop/agent-loop.js';
import { withCommandPolicy } from '@rdk-moss/foundation/utils/run-process.js';

/** Background processes started by the built-in exec tools. */
export const builtinBackgroundJobs: BackgroundJobs = {
  subscribe: (listener) => subscribeBackgroundLifecycle(listener),
  outputTail: (id, maxLines) => getBackgroundProcessOutputTail(id, maxLines),
  snapshot: (id) => getBackgroundProcessSnapshot(id),
};

/** The ports bound to the built-in tools, task context, skills and processes. */
function createLoopPorts(skills: SkillRun): LoopPorts {
  return {
    async executeToolCall(call, deps) {
      // An earlier skill in this batch may have narrowed the initial offer.
      if (!skills.allows(call.name))
        return {
          kind: 'pre-blocked',
          text: `Tool ${call.name} is blocked by a skill for this run.`,
        };
      return executeOneToolCall(call, deps);
    },
    taskGuard: {
      assertCurrent: assertTaskExecutionCurrent,
      isSuperseded: isTaskExecutionSupersededError,
      inAcceptanceScope,
    },
    getSkillRunPolicy: () => skills.policy,
    backgroundJobs: builtinBackgroundJobs,
  };
}

/** Runs the turn engine with the built-in implementations. */
export function runAgentLoop(
  params: AgentLoopParams
): EventStream<MiniAgentEvent, MiniAgentResult> {
  return withCommandPolicy(params.toolCtx, () => runBoundLoop(params));
}
function runBoundLoop(params: AgentLoopParams) {
  // MossAgent filters its live registry (including late lookup). Direct
  // SDK loops and subagents own a fresh state and filter their offer here.
  const bound = SkillRun.from(params.toolCtx);
  if (bound) return runTurnEngine({ ...params, ports: createLoopPorts(bound) });
  const skills = new SkillRun();
  return runTurnEngine({
    ...params,
    toolCtx: skills.context(params.toolCtx),
    getToolsForRun: () =>
      (params.getToolsForRun?.() ?? params.toolsForRun).filter((tool) => skills.allows(tool.name)),
    ports: createLoopPorts(skills),
  });
}

// The SDK's zero-argument readers, bound to the built-in processes.
export const ensureBackgroundCompletionTracker = (): void =>
  engineEnsureTracker(builtinBackgroundJobs);
export const drainBackgroundCompletionReminders = (): string[] =>
  engineDrainReminders(builtinBackgroundJobs);
export const buildBackgroundCompletionSystemText = (): string | null =>
  engineBackgroundCompletionText(builtinBackgroundJobs);
export const hasPendingBackgroundCompletions = (): boolean =>
  engineHasPending(builtinBackgroundJobs);

/** Marks an id as already surfaced, so the next drain does not repeat it. */
export const markBackgroundCompletionReported = (id: string): void =>
  markBackgroundIdReported(builtinBackgroundJobs, id);
