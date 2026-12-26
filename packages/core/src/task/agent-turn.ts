/**
 * Agent turn adapter (Task OS M5) — the ONE way an engine turn talks to a
 * MossAgent. Duck-types streamChat/chat so REPL / headless / SDK / TUI drive
 * identical behavior per interface parity, including the stop reason.
 */
import { ErrorCode, MossError } from '@rdk-moss/foundation/errors.js';
import { noteTaskEdit } from './acceptance-authority.js';
import { isFileMutationTool } from '../tools/tool-classes.js';
import type { MossAgentEvent } from '../agent/moss-agent-types.js';
import type { HarnessAdapter } from '../agent/harness-adapter.js';
import type { VersionedSessionStore } from '../session/versioned-session-store.js';
import type { AcceptanceExecutor, AcceptanceLocation } from './acceptance-command.js';
import type { CommandExecutionPolicy } from '@rdk-moss/contracts/execution.js';

export interface AgentTurnGoal {
  userGoal: string;
  contractGoal?: string;
}
interface TaskChatOptions {
  abortSignal?: AbortSignal;
  taskFlow?: boolean;
  goalExecWait?: boolean;
  taskJudgeGoal?: AgentTurnGoal;
  harnessAdapter?: HarnessAdapter;
  taskId?: string;
  userInput?: false | { id: string; text: string; taskId: string };
}

type StreamChatFn = (
  sessionKey: string,
  prompt: string,
  options?: TaskChatOptions
) => AsyncIterable<MossAgentEvent>;

type ChatFn = (
  sessionKey: string,
  prompt: string,
  options?: TaskChatOptions
) => Promise<{
  response: string;
  stopReason?: string;
  suspendedTool?: unknown;
  conclusion?: { status: string };
}>;

export interface AgentTurnRunnerOptions {
  /** Only workspace owners such as the local CLI can inspect a different session. */
  workspaceSessions?: boolean;
  harnessAdapter?: HarnessAdapter;
  /** Live event tap for renderers (CLI run renderer, TUI bridge). */
  onEvent?: (event: MossAgentEvent) => void;
  abortSignal?: AbortSignal;
}

/**
 * Assistant text plus the stop reason from the `done` event or `chat` result.
 * The runner itself still returns the text string; this shape is for callers
 * that pass an object instead, and for the `stopReason` field on the runner.
 */
export interface AgentTurnResult {
  text: string;
  stopReason?: string;
}

/**
 * String-returning turn function, same as before the budget stop. The latest
 * stop reason is on `stopReason` so existing callers that read the text stay
 * compatible.
 */
export interface TaskTurnBinding {
  taskId: string;
  userGoal?: string;
  judgeGoal?: AgentTurnGoal;
}

function taskInputOptions(binding?: TaskTurnBinding): Partial<TaskChatOptions> {
  if (!binding) return {};
  return {
    taskId: binding.taskId,
    ...(binding.judgeGoal ? { taskJudgeGoal: binding.judgeGoal } : {}),
    userInput: binding.userGoal
      ? { id: `goal:${binding.taskId}`, text: binding.userGoal, taskId: binding.taskId }
      : false,
  };
}

export interface AgentTurnRunner<
  Result extends string | AgentTurnResult = string,
> extends CommandExecutionPolicy {
  (prompt: string, phase: string, binding?: TaskTurnBinding): Promise<Result>;
  stopReason?: string;
  captureAcceptanceGuard?(taskId: string): (() => void) | undefined;
  pendingUserInput?(): boolean;
  pendingTool?(): Promise<unknown>;
  recovery?(
    taskId: string,
    previous?: string
  ): { taskSession: string; pending: boolean } | undefined;
  acceptanceExecutor?: AcceptanceExecutor;
  acceptanceLocation?: AcceptanceLocation;
}

function stringRunner(
  run: (prompt: string, binding?: TaskTurnBinding) => Promise<AgentTurnResult>
): AgentTurnRunner {
  const runner: AgentTurnRunner = async (prompt, _phase, binding) => {
    const result = await run(prompt, binding);
    runner.stopReason = result.stopReason;
    return result.text;
  };
  return runner;
}

export function createAgentTurnRunner(
  agent: unknown,
  sessionKey: string,
  options: AgentTurnRunnerOptions = {}
): AgentTurnRunner {
  const duck = agent as {
    streamChat?: StreamChatFn;
    chat?: ChatFn;
    getPendingTool?(key: string): Promise<unknown>;
    captureTaskExecutionGuard?(sessionKey: string, taskId: string): (() => void) | undefined;
    getTaskIntent?(sessionKey: string): { pending: boolean } | undefined;
    config?: CommandExecutionPolicy & {
      sessionStore?: Partial<Pick<VersionedSessionStore, 'taskRecovery'>>;
      acceptanceExecutor?: AcceptanceExecutor;
      acceptanceLocation?: AcceptanceLocation;
    };
  };
  const bind = (runner: AgentTurnRunner): AgentTurnRunner => {
    runner.captureAcceptanceGuard = (taskId) =>
      duck.captureTaskExecutionGuard?.(sessionKey, taskId);
    runner.pendingUserInput = () => duck.getTaskIntent?.(sessionKey)?.pending === true;
    if (duck.getPendingTool) runner.pendingTool = () => duck.getPendingTool!(sessionKey);
    const store = duck.config?.sessionStore;
    if (store?.taskRecovery)
      runner.recovery = (taskId, previous) =>
        store.taskRecovery?.(sessionKey, taskId, previous, options.workspaceSessions);
    runner.acceptanceExecutor = duck.config?.acceptanceExecutor;
    runner.executionAdapter = duck.config?.executionAdapter;
    runner.requireExecutionAdapter = duck.config?.requireExecutionAdapter;
    runner.acceptanceLocation = duck.config?.acceptanceLocation;
    return runner;
  };
  if (typeof duck.streamChat !== 'function' && typeof duck.chat !== 'function')
    throw new Error('task engine agent must implement streamChat or chat');
  return bind(
    stringRunner(async (prompt, binding) => {
      const chatOptions = {
        ...taskInputOptions(binding),
        taskFlow: true,
        goalExecWait: true,
        ...(options.harnessAdapter ? { harnessAdapter: options.harnessAdapter } : {}),
        ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
      };
      let result: Awaited<ReturnType<ChatFn>> | undefined;
      if (typeof duck.streamChat === 'function') {
        let accText = '';
        let failure: MossError | undefined;
        for await (const event of duck.streamChat(sessionKey, prompt, chatOptions)) {
          if (
            binding &&
            event.type === 'tool_end' &&
            event.outcome === 'ok' &&
            !event.isError &&
            !event.aborted &&
            isFileMutationTool(event.toolName)
          )
            noteTaskEdit(binding.taskId);
          options.onEvent?.(event);
          if (event.type === 'text_delta') accText += event.delta;
          if (event.type === 'error')
            failure ??= new MossError(
              event.errorDetails ?? {
                code: ErrorCode.INTERNAL_INVARIANT_VIOLATED,
                message: event.error,
              }
            );
          if (event.type === 'done') result = event.result;
        }
        // Drain the stream so the host sees terminal events even after an error.
        if (failure) throw failure;
        if (!result)
          throw new MossError({
            code: ErrorCode.INTERNAL_INVARIANT_VIOLATED,
            message: 'agent stream ended without done or error event',
          });
        result = {
          ...result,
          response: result.response?.trim() || accText,
        };
      } else result = await duck.chat!(sessionKey, prompt, chatOptions);
      if (result.stopReason === 'error')
        throw new MossError({
          code: ErrorCode.INTERNAL_INVARIANT_VIOLATED,
          message: 'agent turn failed without error details',
        });
      const stopReason = result.suspendedTool
        ? 'suspended'
        : result.conclusion?.status === 'denied'
          ? 'denied'
          : result.stopReason;
      return { text: result.response, stopReason };
    })
  );
}
