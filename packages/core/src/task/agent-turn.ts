import { ErrorCode, MossError } from '@rdk-moss/foundation/errors.js';
import { noteTaskEdit } from './acceptance-authority.js';
import { hasSuccessfulToolOutcome } from './conclusion.js';
import { isFileMutationTool } from '../tools/tool-classes.js';
import type { ChatOptions, ChatResult, MossAgentEvent } from '../agent/moss-agent-types.js';
import type { MossAgent } from '../agent/moss-agent.js';
import type { VersionedSessionStore } from '../session/versioned-session-store.js';
import type { AcceptanceExecutor, AcceptanceLocation } from './acceptance-command.js';
import type { CommandExecutionPolicy } from '@rdk-moss/contracts/execution.js';

export interface AgentTurnGoal {
  userGoal: string;
  contractGoal?: string;
}

export interface AgentTurnRunnerOptions {
  /** Only workspace owners such as the local CLI can inspect a different session. */
  workspaceSessions?: boolean;
  harnessAdapter?: ChatOptions['harnessAdapter'];
  /** Live event tap for renderers (CLI run renderer, TUI bridge). */
  onEvent?: (event: MossAgentEvent) => void;
  abortSignal?: AbortSignal;
}

/** Object-returning runners can carry a stop reason alongside the response. */
export interface AgentTurnResult {
  text: string;
  stopReason?: string;
}

export interface TaskTurnBinding {
  taskId: string;
  userGoal?: string;
  judgeGoal?: AgentTurnGoal;
}

function taskInputOptions(binding?: TaskTurnBinding): ChatOptions {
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

export function createAgentTurnRunner(
  agent: unknown,
  sessionKey: string,
  options: AgentTurnRunnerOptions = {}
): AgentTurnRunner {
  // Hosts may implement just chat or streamChat. Use the same protocol for both.
  const host = agent as Partial<MossAgent>;
  if (typeof host.streamChat !== 'function' && typeof host.chat !== 'function')
    throw new Error('task engine agent must implement streamChat or chat');
  const runner: AgentTurnRunner = async (prompt, _phase, binding) => {
    const chatOptions = {
      ...taskInputOptions(binding),
      taskFlow: true,
      goalExecWait: true,
      ...(options.harnessAdapter ? { harnessAdapter: options.harnessAdapter } : {}),
      ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
    };
    let result: ChatResult | undefined;
    if (typeof host.streamChat === 'function') {
      let accText = '';
      let failure: MossError | undefined;
      for await (const event of host.streamChat(sessionKey, prompt, chatOptions)) {
        if (
          binding &&
          event.type === 'tool_end' &&
          event.outcome === 'ok' &&
          hasSuccessfulToolOutcome(event) &&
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
    } else result = await host.chat!(sessionKey, prompt, chatOptions);
    if (result.stopReason === 'error')
      throw new MossError({
        code: ErrorCode.INTERNAL_INVARIANT_VIOLATED,
        message: 'agent turn failed without error details',
      });
    runner.stopReason = result.suspendedTool
      ? 'suspended'
      : result.conclusion?.status === 'denied'
        ? 'denied'
        : result.stopReason;

    return result.response;
  };
  runner.captureAcceptanceGuard = (taskId) => host.captureTaskExecutionGuard?.(sessionKey, taskId);
  runner.pendingUserInput = () => host.getTaskIntent?.(sessionKey)?.pending === true;
  if (host.getPendingTool) runner.pendingTool = () => host.getPendingTool!(sessionKey);
  const store = host.config?.sessionStore as Partial<VersionedSessionStore> | undefined;
  if (store?.taskRecovery)
    runner.recovery = (taskId, previous) =>
      store.taskRecovery?.(sessionKey, taskId, previous, options.workspaceSessions);
  runner.acceptanceExecutor = host.config?.acceptanceExecutor;
  runner.executionAdapter = host.config?.executionAdapter;
  runner.requireExecutionAdapter = host.config?.requireExecutionAdapter;
  runner.acceptanceLocation = host.config?.acceptanceLocation;

  return runner;
}
