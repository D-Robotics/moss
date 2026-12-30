import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  MossAgent,
  VersionedSessionStore,
  acquireSessionWriteLock,
  createAgentTurnRunner,
  runTask,
  resumeTask,
  listTaskStateSnapshots,
  listTaskEvents,
  taskConclusion,
  applyTaskRevision,
  buildCapabilityPromptLayer,
  recordHostEvidence,
  hostEvidenceInputVersion,
  runAgentWorkflow,
  listWorkflowStates,
  type AgentWorkflowOptions,
  type WorkflowState,
  type MossAgentConfig,
  type MossAgentEvent,
  type ChatOptions,
  type TaskRunResult,
  type TaskEngineProgress,
  type SessionStore,
  type Tool,
  type ToolContinuation,
  type ApplyTaskRevisionInput,
  type TaskStateSnapshot,
  type TaskEvent,
  type TaskConclusion,
  type SessionMessage,
  type ChatResult,
} from '@rdk-moss/core';
import { readTaskState } from '@rdk-moss/core/task/task-store.js';
import { TASK_PAUSE, TASK_CANCEL } from '@rdk-moss/core/task/task-engine.js';
import { latestTaskFailureDetail } from '@rdk-moss/contracts/task-runtime.js';
import { withCommandPolicy } from '@rdk-moss/foundation/utils/run-process.js';
import type { EvidenceRecord } from '@rdk-moss/contracts/evidence.js';
import type { TaskContract } from '@rdk-moss/contracts/task.js';
import { ErrorCode, MossError } from '@rdk-moss/foundation/errors.js';
import { withTaskStorage } from '@rdk-moss/foundation/utils/task-storage.js';
import { registerBuiltinTools } from '@rdk-moss/tools/builtin.js';
import { readWorkspaceFile } from '@rdk-moss/tools/file-tools.js';

export const mossRuntimeCapabilities = Object.freeze({
  version: 1,
  toolReceipt: 1,
  taskConclusion: 1,
  filePreflight: 1,
  commandPolicy: 1,
  streamContinuation: 1,
  capabilityDiscovery: 1,
  agentWorkflow: 1,
  hostEvidence: 1,
  diagnosticChecks: 1,
  initialToolDecision: 1,
  subagentAssessment: 1,
  skillSearch: 1,
  projectCommands: 1,
  projectRunCommands: 1,
  projectTransfer: 1,
  projectTransferBatches: 1,
  remoteJobs: 1,
});

export interface MossRuntimeOptions extends Omit<MossAgentConfig, 'sessionStore'> {
  workspaceDir: string;
  /** A dedicated state root for one workspace and owner. Defaults to the workspace. */
  storageDir?: string;
  sessionKey: string;
  sessionStore?: SessionStore;
  tools?: readonly Tool[];
  /** Intersect the registered catalog before model access and child dispatch. */
  allowedTools?: readonly string[];
  maxRepairAttempts?: number;
  maxTaskTurns?: number;
}

export type MossRuntimeEvent =
  | MossAgentEvent
  | { type: 'workflow_event'; stepId: string; sessionKey: string; event: MossAgentEvent }
  | { type: 'task_progress'; progress: TaskEngineProgress }
  | { type: 'task_end'; result: TaskRunResult };
export interface MossRuntime {
  readonly agent: MossAgent;
  readFile(path: string, expectedVersion?: string): ReturnType<typeof readWorkspaceFile>;
  discoverCapabilities: MossAgent['discoverCapabilities'];
  subscribe(listener: (event: MossRuntimeEvent) => void): () => void;
  chat(message: string, options?: ChatOptions): Promise<ChatResult>;
  runTask(goal: string, options?: Parameters<typeof runTask>[2]): Promise<TaskRunResult>;
  resumeTask(taskId: string, options?: Parameters<typeof resumeTask>[2]): Promise<TaskRunResult>;
  runWorkflow(options: AgentWorkflowOptions): Promise<WorkflowState>;
  workflows(): WorkflowState[];
  pause(): boolean;
  cancel(): boolean;
  status(taskId: string): Promise<{
    snapshot: TaskStateSnapshot;
    conclusion: TaskConclusion;
    contract: TaskContract;
    events: TaskEvent[];
    evidence: EvidenceRecord[];
  } | null>;
  listTasks(): Promise<TaskStateSnapshot[]>;
  events(taskId: string): Promise<TaskEvent[]>;
  history(): Promise<SessionMessage[]>;
  revise(taskId: string, input: ApplyTaskRevisionInput): Promise<TaskStateSnapshot>;
  recordEvidence(record: EvidenceRecord & { taskId: string; taskRevision: number }): Promise<void>;
  inputVersion(signal?: AbortSignal): Promise<string | undefined>;
  pendingTool(): ReturnType<MossAgent['getPendingTool']>;
  pendingQuestion(): ReturnType<MossAgent['getPendingUserQuestion']>;
  resumeTool(continuation: ToolContinuation, options?: ChatOptions): Promise<ChatResult>;
  answer(
    answers: Parameters<MossAgent['answerUserQuestion']>[1],
    options?: ChatOptions
  ): Promise<ChatResult>;
  close(): Promise<void>;
}

/** One host session. The engine, tools, approvals and stores are the native ones. */
export function createMossRuntime(options: MossRuntimeOptions): MossRuntime {
  const {
    storageDir = options.workspaceDir,
    sessionKey,
    fileReadScope = {},
    tools,
    allowedTools,
    maxRepairAttempts,
    maxTaskTurns,
    ...config
  } = options;
  const workspaceDir = path.resolve(config.workspaceDir);
  const root = path.resolve(storageDir);
  const store = options.sessionStore
    ? undefined
    : new VersionedSessionStore(path.join(root, '.moss', 'runtime', 'sessions.sqlite'));
  const sessionStore = options.sessionStore ?? store!;
  const scoped = <T>(fn: () => T) =>
    withTaskStorage(workspaceDir, root, () => withCommandPolicy(config, fn));
  const agent = scoped(
    () =>
      new MossAgent({
        ...config,
        workspaceDir,
        fileReadScope,
        sessionStore,
        hooks: {
          ...config.hooks,
          onBeforeToolExec: async (request) => {
            const decide = config.hooks?.onBeforeToolExec;
            if (decide) {
              const decision = await decide(request);
              return decision.approved || decision.denialClass
                ? decision
                : { ...decision, denialClass: 'user' as const };
            }
            return request.tool.metadata?.sideEffectClass === 'readonly' ||
              request.tool.metadata?.sideEffectClass === 'runtime_state'
              ? { approved: true }
              : { approved: false, denialClass: 'headless', reason: 'Host approval required' };
          },
        },
      })
  );
  registerBuiltinTools(agent);
  for (const tool of tools ?? []) agent.tools.register(tool);
  if (allowedTools)
    for (const name of agent.tools.getNames())
      if (!allowedTools.includes(name)) agent.tools.remove(name);
  const listeners = new Set<(event: MossRuntimeEvent) => void>();
  const emit = (event: MossRuntimeEvent) => {
    for (const listener of listeners) listener(event);
  };
  let active: AbortController | undefined;
  let closed = false;
  const sessionFile = path.join(
    root,
    '.moss',
    'runtime',
    createHash('sha256').update(sessionKey).digest('hex') + '.run'
  );
  let drained: Promise<unknown> | undefined;
  async function execute<T>(action: (signal: AbortSignal) => Promise<T>, outer?: AbortSignal) {
    if (active || closed)
      throw new MossError({
        code: ErrorCode.EXECUTION_STATE_INVALID,
        message: closed ? 'Runtime is closed' : 'Session is already executing',
      });
    active = new AbortController();
    const signal = outer ? AbortSignal.any([outer, active.signal]) : active.signal;
    const run = scoped(async () => {
      try {
        const lease = await acquireSessionWriteLock({ sessionFile, timeoutMs: 100 });
        try {
          signal.throwIfAborted();
          return await action(signal);
        } finally {
          await lease.release();
        }
      } finally {
        active = undefined;
      }
    });
    drained = run;
    return run;
  }
  function chatOptions(opts: ChatOptions | undefined, signal: AbortSignal): ChatOptions {
    return {
      ...opts,
      abortSignal: signal,
      onEvent: (event) => {
        emit(event);
        opts?.onEvent?.(event);
      },
    };
  }
  function taskDeps(signal: AbortSignal) {
    return {
      workspaceDir,
      maxTurns: maxTaskTurns,
      maxRepairAttempts,
      signal,
      runTurn: createAgentTurnRunner(agent, sessionKey, { abortSignal: signal, onEvent: emit }),
      onProgress: (progress: TaskEngineProgress) => emit({ type: 'task_progress', progress }),
    };
  }
  async function settle(result: Promise<TaskRunResult>) {
    const done = await result;
    emit({ type: 'task_end', result: done });
    return done;
  }
  function interrupt(reason: symbol) {
    if (!active || active.signal.aborted) return false;
    active.abort(reason);
    return true;
  }
  return {
    agent,
    readFile: (file, version) =>
      scoped(() =>
        readWorkspaceFile(
          file,
          { workspaceDir, sessionKey, fileReadScope, fileWriteRoots: config.fileWriteRoots },
          version
        )
      ),
    discoverCapabilities: (goal, opts) => scoped(() => agent.discoverCapabilities(goal, opts)),
    subscribe(listener: (event: MossRuntimeEvent) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    chat: (message: string, opts?: ChatOptions) =>
      execute(
        (signal) => agent.chat(sessionKey, message, chatOptions(opts, signal)),
        opts?.abortSignal
      ),
    runTask: (goal: string, opts?: Parameters<typeof runTask>[2]) =>
      execute((signal) =>
        settle(
          runTask(taskDeps(signal), goal, {
            ...opts,
            capabilityLayer:
              opts?.capabilityLayer ??
              buildCapabilityPromptLayer(
                agent.discoverCapabilities(goal, { taskFlow: true }).match
              ),
          })
        )
      ),
    resumeTask: (taskId: string, opts?: Parameters<typeof resumeTask>[2]) =>
      execute((signal) => settle(resumeTask(taskDeps(signal), taskId, opts))),
    runWorkflow: (opts) =>
      execute(
        (signal) =>
          runAgentWorkflow(agent, {
            ...opts,
            signal,
            onEvent(stepId, childSession, event) {
              emit({ type: 'workflow_event', stepId, sessionKey: childSession, event });
              opts.onEvent?.(stepId, childSession, event);
            },
          }),
        opts.signal
      ),
    workflows: () =>
      scoped(() => listWorkflowStates(workspaceDir).filter((state) => state.agentPlan)),
    pause: () => interrupt(TASK_PAUSE),
    cancel: () => interrupt(TASK_CANCEL),
    status: (taskId: string) =>
      scoped(async () => {
        const record = await readTaskState(workspaceDir, taskId);
        return record
          ? {
              snapshot: record.snapshot,
              contract: record.contract,
              events: record.events,
              evidence: record.evidence,
              conclusion: taskConclusion(record.snapshot, latestTaskFailureDetail(record.events)),
            }
          : null;
      }),
    listTasks: () => scoped(() => listTaskStateSnapshots(workspaceDir)),
    events: (taskId: string) => scoped(() => listTaskEvents(workspaceDir, taskId)),
    history: () => scoped(() => agent.listSessionMessages(sessionKey)),
    revise: (taskId: string, input: ApplyTaskRevisionInput) =>
      scoped(() => applyTaskRevision(workspaceDir, taskId, input)),
    recordEvidence: (record: EvidenceRecord & { taskId: string; taskRevision: number }) =>
      scoped(() => recordHostEvidence(workspaceDir, record)),
    inputVersion: (signal) => scoped(() => hostEvidenceInputVersion(workspaceDir, signal)),
    pendingTool: () => scoped(() => agent.getPendingTool(sessionKey)),
    pendingQuestion: () => scoped(() => agent.getPendingUserQuestion(sessionKey)),
    resumeTool: (continuation: ToolContinuation, opts?: ChatOptions) =>
      execute(
        (signal) => agent.resumePendingTool(sessionKey, continuation, chatOptions(opts, signal)),
        opts?.abortSignal
      ),
    answer: (answers: Parameters<MossAgent['answerUserQuestion']>[1], opts?: ChatOptions) =>
      execute(
        (signal) => agent.answerUserQuestion(sessionKey, answers, chatOptions(opts, signal)),
        opts?.abortSignal
      ),
    async close() {
      closed = true;
      interrupt(TASK_PAUSE);
      await drained?.catch(() => {});
      await agent.close();
      store?.close();
      listeners.clear();
    },
  };
}
