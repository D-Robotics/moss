import type { MossAsyncTaskRegistry } from '@rdk-moss/contracts';
import type { ToolContentBlock, ToolResultOutcome } from '@rdk-moss/contracts/messages.js';
import type { ContentBlock, Message } from '@rdk-moss/contracts/messages.js';
import type { TaskObservationPolicy, ToolWaitProgress } from './task-observation.js';
import type { AcceptanceExecutor, AcceptanceLocation } from '../task/acceptance-command.js';
import type {
  CommandExecutionPolicy,
  CommandExecutionResult,
} from '@rdk-moss/contracts/execution.js';
import type {
  DeviceApprovalPolicy,
  DeviceConnectionFactory,
  DeviceTargetResolver,
} from '@rdk-moss/contracts/device.js';
import type { McpBinaryContentSink, McpToolApprovalPolicy } from '@rdk-moss/contracts/mcp.js';

export type { ToolContentBlock, ToolResultOutcome } from '@rdk-moss/contracts/messages.js';

export interface SubagentRunProgress {
  runId: string;
  scope: string;
  task: string;
  status: 'started' | 'running' | 'completed' | 'failed';
  phase?: 'starting' | 'turn' | 'tool' | 'finalizing' | 'completed' | 'failed';
  turn?: number;
  maxTurns?: number;
  toolResults?: number;
  lastTool?: string;
  error?: string;
  summaryPreview?: string;
  elapsedMs?: number;
  /** Isolated workspace location, available once it has been created. */
  workspacePath?: string;
}

/** O152 F9b: one L3 post-run change (no file content). */
export interface ProtectedPathChangeReport {
  path: string;
  kind: string;
  keys?: string[];
  reason?: string;
  restoreOutcome?: string;
}

export type ProcessExit = Pick<CommandExecutionResult, 'exitCode' | 'timedOut'>;

export interface FileChangePreview {
  readonly path: string;
  readonly kind: 'create' | 'update' | 'delete' | 'move';
  readonly source?: string;
  readonly beforeVersion?: string;
  readonly afterVersion?: string;
  /** Display-only diff, sanitized for approval. Null when no text preview is available. */
  readonly diff: string | null;
}

export interface ToolContext extends CommandExecutionPolicy {
  /** Recheck before a nested host approval. A successful check grants no permission. */
  assertToolDispatchAllowed?: () => void;
  /** A host approval wrapper calls this once, synchronously before its first side effect. */
  beginToolDispatch?: () => void;
  /** The exact proposal approved by the host, rechecked by the file tool before writing. */
  approvedFileChanges?: readonly FileChangePreview[];
  /** Reviewed proposal only. Hosts still obtain consent before beginToolDispatch. */
  approvedEditSequence?: import('../agent/agent-hooks.js').EditSequence;
  /** Let the loop acknowledge inline process output with its containing tool result. */
  onInlineBackgroundResult?: (id: string) => void;
  /** For embedded hosts whose interactive approval gate runs inside a wrapped tool. */
  observeApproval?: (
    toolName: string,
    input: Record<string, unknown>,
    where: string
  ) => Promise<void>;
  /** A task relevance check for a host that independently established scope. */
  assessApproval?: (
    toolName: string,
    input: Record<string, unknown>,
    where: string
  ) => Promise<(() => boolean) | undefined>;
  reportVerification?: (
    target: string | undefined,
    status: 'passed' | 'failed' | 'blocked' | 'unknown'
  ) => void;
  workspaceDir: string;
  /**
   * B70: the run's effective prompt budget. Tool results are capped to a share
   * of it on very small windows, where the standard per-tool budget cannot fit
   * alongside the prompt and would be rejected by the provider.
   */
  contextWindowTokens?: number;
  /**
   * Whether the run's model accepts image input (default true). Tools that
   * attach image blocks (`read_image`) explain the limitation when false.
   */
  supportsImages?: boolean;
  /** Host-resolved configuration files to compare after shell execution. */
  protectedConfigPaths?: readonly string[];
  /**
   * D14: local `exec`/background exec run inside an OS sandbox (macOS
   * seatbelt, Linux bubblewrap) because the user opted in. A missing backend
   * refuses the command instead of running it unsandboxed.
   */
  osSandbox?: boolean;
  /**
   * O96: lets a string-returning tool mark its result as an error structurally
   * (e.g. exec timeout / signal kill) instead of relying on output text.
   */
  markResultError?: () => void;
  /**
   * O152 F9b: post-run protected-path detection (L3) reported as structured
   * data, so the run outcome / exit code never depends on the (truncatable)
   * output text carrying the marker.
   */
  reportProtectedPathChanges?: (changes: readonly ProtectedPathChangeReport[]) => void;
  /** Preserve a child workspace location in the tool result if this call is aborted. */
  reportWorkspaceRecoveryPath?: (workspacePath: string) => void;
  /** A dispatched write lacks a definitive receipt. Keep it pending for reconciliation. */
  reportUnknownMutation?: () => void;
  bootstrapDir?: string;
  runId?: string;
  /** Native task explicitly bound by the host for this turn. */
  taskId?: string;
  /** Host-owned acceptance command execution for task_acceptance. */
  acceptanceExecutor?: AcceptanceExecutor;
  acceptanceLocation?: AcceptanceLocation;
  /** Record observed execution facts, never raw output or credentials. */
  reportExecutionFacts?: (
    facts: import('@rdk-moss/contracts/messages.js').ToolExecutionFacts
  ) => void;
  /** Never infer an exit or refusal from command output. */
  reportProcessExit?: (exitCode: number | null, timedOut: boolean) => void;
  /** Host-answered device target; when set, the device tools use only it (null is final). */
  deviceTargetResolver?: DeviceTargetResolver;
  /** Host-built device connection for the resolved target; when set, the device tools never build an SSH one. */
  deviceConnectionFactory?: DeviceConnectionFactory;
  /** Host approval of gated (sensitive / destructive) device operations; when set, the device risk gate treats an approved operation as granted. */
  deviceApprovalPolicy?: DeviceApprovalPolicy;
  /** Host approval of one real MCP server tool call; when set, a call it does not answer exactly `true` for never reaches the server. */
  mcpToolApprovalPolicy?: McpToolApprovalPolicy;
  /**
   * Host persistence for MCP content the shared `ToolContentBlock` contract
   * cannot carry (an `audio` block, a non-image resource blob): asked once per
   * such block, returns the text the model reads in place of the bytes. A
   * missing sink keeps the legacy placeholder, so the CLI path is unchanged.
   */
  mcpBinaryContentSink?: McpBinaryContentSink;
  sessionKey: string;
  sessionId?: string;
  agentId?: string;
  abortSignal?: AbortSignal;
  /**
   * Set by runTask/resumeTask for the turns of that goal. Background exec
   * then waits until the command exits or timeout_ms. An explicit settle_ms
   * or wait:false on the tool call keeps the short settle.
   */
  goalExecWait?: boolean;
  /** Per-run numeric ceilings for tool inputs. Hosts can constrain expensive
   *  parameters without hiding the tool or trusting the model to self-limit. */
  toolInputLimits?: Record<string, Record<string, number>>;
  /** Per-run tool arguments enforced by the host after model generation. */
  toolInputOverrides?: Record<string, Record<string, string | number | boolean>>;
  /** Workspace-write confinement for shell commands: statically-extracted
   *  write targets of exec/exec_background must fall under one of these roots
   *  (same containment the file tools enforce). Undefined = unconstrained
   *  (full-access hosts / embedders take responsibility). */
  execWriteRoots?: string[];
  /** Extra directories (`--add-dir`) the file tools may read and write, in
   *  addition to `workspaceDir`. Undefined = workspace only. */
  fileWriteRoots?: string[];
  /** Share an opaque identity with readWorkspaceFile. Defaults to one scope per agent. */
  fileReadScope?: object;
  asyncTaskRegistry?: MossAsyncTaskRegistry;
  toolCallId?: string;
  /** Model turn owning this call. Provider call IDs may recur on later turns. */
  toolCallTurn?: number;
  /** Optional callback for live tool output — the TUI / headless renderer
   *  uses this to show incremental output from long-running commands (e.g.
   *  `npm install`, `pytest`) instead of buffering until the tool finishes. */
  onToolOutput?: (text: string) => void;
  /** Structured wait facts; never a text/protocol channel. */
  onToolWait?: (progress: ToolWaitProgress) => void;
  /** Runtime deadline that also bounds autonomous task observation. */
  taskObservationDeadlineAt?: number;
  /** Host-owned interactive question channel scoped to this agent instance. */
  askUserQuestion?: (question: string, abortSignal?: AbortSignal) => Promise<string>;
  /**
   * How `ask_user_question` reaches the user. `blocking` (default) awaits
   * `askUserQuestion`; `deferred` suspends the call through the tool-suspension
   * contract instead and the host answers it on the next run with
   * `MossAgent.answerUserQuestion` (a request/response host has no in-process
   * answer to await). A deferred run offers the tool even without an asker.
   */
  userQuestionMode?: 'blocking' | 'deferred';
  /**
   * Whether the user can see a question on this run. `ask_user_question`
   * applies it only to the process-wide fallback asker. Omitted means
   * `process.stdin.isTTY`. Tests inject the value.
   */
  stdinIsTTY?: boolean;
  /**
   * `deny` blocks task_define / record_evidence. Ordinary chat sets this so a
   * status question cannot open a task contract. `/goal` and `moss task` leave
   * it unset or `allow`.
   */
  taskContracts?: 'allow' | 'deny';
  spawnSubagent?: (params: {
    task: string;
    /** Parent-relative coordination hints; not an enforced write boundary. */
    writePaths?: readonly string[];
    /** Run this writable worker in an isolated git worktree (lease-patch merge). */
    worktree?: boolean;
    label?: string;
    cleanup?: 'keep' | 'delete';
    scope?: string;
    /** Host-only exact tool allowlist; model-facing schemas do not expose this field. */
    allowedTools?: readonly string[];
    /** Host-only denylist applied even when the allowlist is omitted. */
    deniedTools?: readonly string[];
    maxTurns?: number;
    timeoutMs?: number;
    /** Override the sub-agent's model (e.g. a cheaper model for exploration, a
     *  stronger one for a critical decision). The provider routes by model id. */
    model?: string;
    /** Override the sub-agent's system prompt for this run only (e.g. the
     *  plan-critic injects its critique prompt without touching parent state).
     *  When set, the child runs with this prompt instead of the parent's. */
    systemPromptOverride?: string;
    /** Host-trusted expert instructions appended to the inherited system prompt. */
    expertPrompt?: string;
    /** Prior sub-agent conversation replayed before `task` (subagent_resume). */
    priorMessages?: readonly Message[];
    mode?: 'single' | 'fan-out' | 'pipeline';
    tasks?: Array<{
      task: string;
      scope?: string;
      writePaths?: readonly string[];
      allowedTools?: readonly string[];
    }>;
    abortSignal?: AbortSignal;
    onProgress?: (progress: SubagentRunProgress) => void;
  }) => Promise<{
    runId: string;
    /** Full child conversation; persisted by subagent tools so resume can replay it. */
    messages?: readonly Message[];
    sessionKey: string;
    summary: string;
    success: boolean;
    protectedPathChanges?: readonly ProtectedPathChangeReport[];
    turns?: number;
    toolResults?: number;
    durationMs?: number;
    error?: string;
    workspaceLeaseId?: string;
    workspacePath?: string;
    patchId?: string;
    patchRef?: string;
    patchDigest?: string;
    changedPaths?: readonly string[];
  }>;
  mergeWorkspacePatch?: (
    leaseId: string,
    patchId: string
  ) => Promise<{ status: 'merged' | 'merge_conflict'; conflictingPaths: readonly string[] }>;
  /**
   * Host hook for a tool name missing from this call's list. MCP uses it to
   * wait out an in-flight connect (bounded by that server's connect timeout)
   * and return the tool once the catalog has it.
   */
  resolveMissingTool?: (name: string, signal?: AbortSignal) => Promise<Tool | undefined>;
  /**
   * Reveal a deferred tool group (for example `subagent`) so the next model
   * call includes those schemas. Returns the note to show the model.
   */
  revealDeferredTools?: (group: string, query?: string) => string;
  /** When set, replaces the generic "Unknown tool" line (failed MCP server). */
  describeMissingTool?: (name: string) => string | undefined;
  /** Resolve a model-requested expert id through the host-trusted per-agent registry. */
  resolveSubagentExpert?: (id: string) =>
    | {
        id: string;
        displayName: string;
        instructions: string;
        scope: 'read-only' | 'device-read' | 'full';
        /** File-defined agents may use scope `full`; approval still applies. */
        fileDefined?: boolean;
        allowedTools?: readonly string[];
        deniedTools?: readonly string[];
        model?: string;
        maxTurns?: number;
        timeoutMs?: number;
      }
    | undefined;
  maxSpawnDepth?: number;
  currentSpawnDepth?: number;
}

export type ToolSideEffectClass =
  | 'readonly'
  | 'local_write'
  | 'device_mutation'
  | 'credential'
  | 'external_message'
  | 'memory_write'
  | 'runtime_state'
  | 'subagent';

export type ToolPlanMode = 'allow' | 'audit' | 'requires_user_confirmation';

export interface ToolClassification {
  /** Not counted against a host's single-tool limit (reads, edits). */
  singleCallExempt?: boolean;
  /** A discovery/observation probe. */
  discovery?: boolean;
  /** Reads a workspace file, using path or file_path, with optional offset/limit. */
  fileRead?: boolean;
  /** Surgical edit whose per-path failures take the configured limit. */
  surgicalEdit?: boolean;
  /** Shell tool whose non-zero exit is a verification result, not a tool failure. */
  verifyShell?: boolean;
  /** File mutation that can lock a path after a partial-read refusal. */
  fileMutation?: boolean;
  /** Carries a shell command string for same-command failure tracking. */
  shellCommand?: boolean;
  /** Display-only shell-output family; does not change loop-guard policy. */
  execLike?: boolean;
}

export interface ToolMetadata {
  /** This tool runs workspace commands. Check the host's adapter policy before approval. */
  usesCommandExecution?: boolean;
  /** Required host declarations which only govern admission. Never list execution parameters. */
  approvalOnlyParameters?: readonly string[];
  /** May yield without a result; such calls always execute serially. */
  canSuspend?: boolean;
  permissionBoundary?: string;
  sideEffectClass?: ToolSideEffectClass;
  /**
   * O122/O128: never answer this tool from the loop's identical-call replay
   * cache. For read_file, execute() records the read scope the edit gate
   * checks; a replayed result skips that, so a full re-read never counted.
   */
  noReplay?: boolean;
  /**
   * Host opt-in for bounded fresh observations of changing resources. Only
   * applies to readonly tools with noReplay; it does not bypass approval,
   * failure limits or per-run observation budgets.
   */
  freshObservation?: boolean;
  /** Host opt-in; honored only for readonly queries of an existing task ID. */
  taskObservation?: TaskObservationPolicy;
  planMode?: ToolPlanMode;

  requiresApproval?: boolean;
  ui?: {
    surface?: 'timeline' | 'block' | 'silent';
  };

  timeoutMs?: number;

  transientRetry?: boolean;

  /**
   * Keep this tool's results in full when older results are folded.
   * Errors, unfinished checklists, user answers, and subagent conclusions
   * are not recoverable from a head/tail stub.
   */
  retainResult?: boolean;

  /**
   * The tool needs a user-question asker. Hidden when the run has none
   * (headless `-p`). Kept when the agent, a process asker on a TTY, or
   * `hooks.enrichToolContext` supplies one. The name is not the signal.
   */
  requiresUserQuestion?: boolean;

  /**
   * Output budget in estimated tokens before the middle is elided. Declared
   * here instead of in a name-keyed table (`tool-output-truncate.ts`), so a
   * tool cannot silently fall back to the generic default when a name changes
   * or a table entry is missed. Installed by `builtinTools` at module init;
   * unset means the generic default.
   */
  maxResultTokens?: number;

  /**
   * How to recover the elided middle of an oversized result ("page it with
   * offset/limit", "narrow the command"). Shown inside the elision notice so
   * the model does not re-read the whole thing (Task OS M12 finding #2).
   */
  truncationHint?: string;

  /**
   * Tool classification for loop-guard/thrash policy. Declared on the tool so a
   * new tool cannot silently inherit the generic bucket; see `tool-classes.ts`.
   */
  classification?: ToolClassification;

  /**
   * Short description used instead of `description` when lean tool surface mode
   * is on (`MOSS_LEAN_TOOLS=1`): small-context models pay for every declaration
   * on every turn, so the long-form guidance stays for the default surface while
   * the model still sees what the tool is for, when NOT to use it, and the one
   * safety rule that matters.
   */
  leanDescription?: string;

  /** One-line tool contribution to the system prompt when the tool is offered. */
  promptSnippet?: string;
  /** Tool-owned guidelines appended when the tool is offered. */
  promptGuidelines?: readonly string[];

  /**
   * Registered (SDK hosts and old transcripts still resolve the name) but not
   * offered to the model. Used when one newer tool subsumes several old ones and
   * the old names must keep working.
   */
  hiddenFromModel?: boolean;

  /** Offer this tool only while plan mode is active. */
  planOnly?: boolean;
}

export interface Tool<TInput = any> {
  name: string;
  description: string;
  /** Only for trusted wrappers that await consent inside execute and then call beginToolDispatch. */
  dispatchBoundary?: 'host';
  metadata?: ToolMetadata;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };

  /**
   * Trusted tool policy for the durable mutation fence only. Return true
   * only for proven reads of the final validated input, never on a model claim
   * alone. Does not change approval, scheduling, retry or tool visibility.
   */
  isReadOnlyInvocation?: (input: Readonly<TInput>) => boolean;

  /** Set only when the implementation confines all writes to one side.
   * Omit for mixed or arbitrary commands. Never derived from model input. */
  mutationScope?: 'local' | 'device';

  /** Validate file conditions without writing. A string rejects the request before prompting. */
  prepareFileChanges?: (
    input: TInput,
    ctx: ToolContext
  ) => Promise<readonly FileChangePreview[] | string>;
  /** Native edit implementation only. Simulate the original ordered calls without writing. */
  previewEdits?: (
    inputs: readonly Readonly<Record<string, unknown>>[],
    ctx: ToolContext
  ) => Promise<{ combined: FileChangePreview; steps: FileChangePreview[] } | undefined>;
  normalizeInput?: (input: TInput, ctx?: Pick<ToolContext, 'sessionKey' | 'sessionId'>) => TInput;
  execute: (input: TInput, ctx: ToolContext) => Promise<string>;
  executeStructured?: (input: TInput, ctx: ToolContext) => Promise<StructuredToolResult>;
}

export function canHostInjectToolWithEmptyInput(tool: Tool): boolean {
  const req = tool.inputSchema?.required;
  return !req || req.length === 0;
}

export interface ToolCall {
  id: string;
  /** Model call IDs may be reused in a later turn of the same run. */
  turn?: number;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResult {
  toolUseId: string;
  content: string;
  isError?: boolean;

  outcome?: ToolResultOutcome;
  receipt?: ContentBlock['receipt'];
  /** Provenance when a process ran or a pre-tool hook refused it. */
  execution?: ProcessExit | 'hook-blocked';
  /** Host-only classification of an approval refusal. */
  denial?: import('@rdk-moss/contracts/tool-denial.js').ToolDenial;
  verification?: ContentBlock['verification'];

  durationMs?: number;

  aborted?: { by: 'user' | 'timeout' };
  structuredContent?: ToolContentBlock[];

  /** Structured failure metadata retained for host policy, retry, and diagnostics. */
  error?: {
    code: string;
    message: string;
    hint?: string;
    recoverable?: boolean;
    cause?: unknown;
    context?: Record<string, unknown>;
  };
}

export interface StructuredToolResult {
  /** The write may have taken effect even though the transport failed. */
  mutationOutcome?: 'unknown';
  verification?: ToolResult['verification'];
  content: ToolContentBlock[];
  isError?: boolean;
}
