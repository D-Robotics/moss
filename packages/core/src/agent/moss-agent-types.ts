import type { AgentTurnGoal } from '../task/agent-turn.js';
import type { RuntimeJudgeConfig } from './runtime-judge-types.js';
import type { LLMProvider, LLMStreamEvent } from '@rdk-moss/ai/llm/llm-provider.js';
import type { PromptLayersPort } from '@rdk-moss/contracts/prompt-layer.js';
import type { TurnDecision } from '@rdk-moss/contracts/task-intent.js';
import type { Message, ContentBlock } from '@rdk-moss/contracts/messages.js';
import type { SessionStore } from '../session/session.js';
import type {
  ProtectedPathChangeReport,
  Tool,
  ToolCall,
  ToolResult,
  ToolContentBlock,
} from '../tools/tool-types.js';
import type { ToolFilter } from '../tools/tool-filter.js';
import type { DeferredToolGroups } from '../tools/deferred-tool-offer.js';
import type { AcceptanceExecutor, AcceptanceLocation } from '../task/acceptance-command.js';
import type { CommandExecutionPolicy } from '@rdk-moss/contracts/execution.js';
import type {
  DeviceApprovalPolicy,
  DeviceConnectionFactory,
  DeviceTargetResolver,
} from '@rdk-moss/contracts/device.js';
import type { McpBinaryContentSink, McpToolApprovalPolicy } from '@rdk-moss/contracts/mcp.js';
import type { ContextPruningSettings } from '@rdk-moss/context/pruning.js';
import type { CompactionSettings } from '@rdk-moss/context/compaction.js';
import type { CompactHookRegistry } from '../loop/compact-hooks.js';
import type { AgentHooks } from './agent-hooks.js';
import type { HarnessAdapter, HarnessAdapterReceipt } from './harness-adapter.js';
import type { ThinkingLevel } from '@rdk-moss/ai/provider/pi-ai-types.js';
import type { AgentLoopExtensions } from '../loop/agent-loop-types.js';
import type {
  ApprovedPreflightAssignment,
  ApprovedPreflightProgress,
} from '../subagent/approved-preflight-subagents.js';

export interface ProviderConfig {
  llmProvider: LLMProvider;
  model?: string;
  maxTokens?: number;

  /** When true, `maxTokens` is a user pin and output-limit recovery will not raise it. */
  maxOutputTokensPinned?: boolean;

  /**
   * Per-model output ceilings (`agent.models.<id>.maxOutputTokens`).
   * A match replaces the built-in table and the global pin for that model.
   */
  modelMaxOutputTokens?: Readonly<Record<string, number>>;

  maxLLMRetries?: number;

  temperature?: number;

  topP?: number;

  reasoning?: ThinkingLevel | null;

  roundTripAssistantThinking?: boolean;

  api?: string;

  llmExtraBody?: Record<string, unknown>;
}

export interface ContextManagementConfig {
  contextTokens?: number;
  /**
   * Whether the configured model accepts image input (default true). When
   * false, `read_image` explains the limitation instead of attaching a block
   * the provider would drop or reject.
   */
  supportsImages?: boolean;
  pruningSettings?: Partial<ContextPruningSettings>;
  compactionSettings?: Partial<CompactionSettings>;

  /** Override environment-derived remote compaction; null keeps summarization local. */
  remoteCompactProvider?:
    | import('@rdk-moss/context/remote-compaction.js').RemoteCompactProvider
    | null;
}

export interface ToolExecutionConfig extends CommandExecutionPolicy {
  toolTimeoutMs?: number;
}

export interface PromptConfig {
  baseSystemPrompt?: string;

  /**
   * Rebuilds {@link baseSystemPrompt} for the model that will serve the next
   * turn. When this is set it overrides `baseSystemPrompt`: the constructor
   * and every `switchModel` replace that string with `identityFactory(model)`.
   * Omit it to keep the `baseSystemPrompt` you passed.
   */
  identityFactory?: (model: string) => string;

  domainPrompt?: (() => string) | false;

  extraPromptLayers?: string[];

  /**
   * Volatile prompt suffix (environment snapshot, MCP/skill index, context-window
   * line). Kept off the cached prefix so a mid-session MCP connect does not
   * rewrite the stable system block.
   */
  dynamicPromptLayers?: string[];

  /**
   * Tool names that appear after the run starts (MCP handshake). The loop
   * calls this instead of returning "Unknown tool" immediately.
   */
  resolveMissingTool?: (name: string, signal?: AbortSignal) => Promise<Tool | undefined>;
  /** Optional replacement for the generic unknown-tool message. */
  describeMissingTool?: (name: string) => string | undefined;

  includeRegisteredKnowledgePrompts?: boolean;

  /**
   * Controls the agent-behavior layer of the system prompt.
   * - `true` / `undefined` (default): inject the compact behavior contract
   *   (`buildAgentBehaviorPromptQuick`) — safety-critical lines only, since
   *   modern LLMs already have the baseline communication and problem-solving
   *   skills the long-form prose teaches.
   * - `'full'`: inject the full long-form behavior contract
   *   (`buildAgentBehaviorPrompt`) — for hosts that want the complete prose.
   * - `false`: inject no behavior layer.
   */
  includeAgentBehaviorPrompt?: boolean | 'full';

  /**
   * Controls the software-engineering domain layer of the system prompt.
   * - `true` / `undefined` (default): inject the compact domain contract
   *   (`buildSoftwareEngineeringPromptQuick`) — same rules, a fraction of the
   *   tokens; matches what the CLI already injects.
   * - `'full'`: inject the long-form domain prompt
   *   (`buildSoftwareEngineeringPrompt`) — for hosts that want the full prose.
   * - `false`: inject no domain layer.
   */
  includeDomainPrompt?: boolean | 'full';

  /**
   * `true` / `undefined`: compact language policy. `'full'`: the long form.
   * `false`: omit the layer.
   */
  includeLanguagePolicyPrompt?: boolean | 'full';
}

export interface PromptCacheConfig {
  enabled?: boolean;

  debug?: boolean;
}

/** One completion-gate hold (why an answer was not allowed to end the run). */
export interface CompletionGateBlock {
  /** 'acceptance' | 'verification' | 'review' | 'plan' | 'background' | 'host'. */
  gate: string;
  kind?: string;
  reason: string;
  turn?: number;
}

export interface UserIntentInput {
  source: 'prompt' | 'steering';
  text: string;
  activeRequest?: string;
  currentAction?: string;
}

export interface UserIntentDecision {
  intent: 'new_task' | 'task_correction' | 'question' | 'continue_task' | 'stop_task' | 'unclear';
  probability: number;
  editPolicy?: { choice: 'read_only' | 'allow_edits' | 'unchanged'; probability: number };
}

export interface MossAgentConfig
  extends ProviderConfig, ContextManagementConfig, ToolExecutionConfig, PromptConfig {
  sessionStore: SessionStore;
  /** Replace the deferred tool map for this agent. Unlisted tools are offered directly. */
  deferredToolGroups?: DeferredToolGroups;
  /** Groups revealed before the first model call. Reveal remains sticky for this agent. */
  revealOnStart?: readonly string[];
  /** Automatic reveal on a /goal or /task command or an existing ledger. Explicit taskFlow still reveals. */
  revealTaskGroupOnIntent?: boolean;
  /** Host-owned acceptance command execution shared by tools and task runs. */
  acceptanceExecutor?: AcceptanceExecutor;
  acceptanceLocation?: AcceptanceLocation;
  /** Host-answered device target per device tool call; replaces the process-wide sources. */
  deviceTargetResolver?: DeviceTargetResolver;
  /** Host-built connection for the resolved device target; replaces the SSH connection built from env credentials. */
  deviceConnectionFactory?: DeviceConnectionFactory;
  /** Host's standing approval of gated (sensitive / destructive) device operations it already approved itself; read by the device risk gate. */
  deviceApprovalPolicy?: DeviceApprovalPolicy;
  /** Host approval of real MCP server tool calls; copied into every ToolContext the way the device ports are. */
  mcpToolApprovalPolicy?: McpToolApprovalPolicy;
  /**
   * How `ask_user_question` reaches the user; copied into every ToolContext.
   * `blocking` (default) uses the in-process asker and is what the CLI does.
   * `deferred` suspends the call and lets a request/response host answer it on
   * the next run (`MossAgent.answerUserQuestion`), keeping the tool offered.
   */
  userQuestionMode?: 'blocking' | 'deferred';
  /** Host persistence for MCP audio / non-image binary blocks; copied into every ToolContext. */
  mcpBinaryContentSink?: McpBinaryContentSink;
  runtimeJudge?: RuntimeJudgeConfig;
  /** Optional shadow observer for host-marked input and live steering. Its result is never used by the loop. */
  observeUserIntent?: (input: UserIntentInput, signal: AbortSignal) => Promise<void>;
  /** Opt-in decision port for steering that can invalidate tools from the current turn. */
  decideSteeringIntent?: (
    input: UserIntentInput,
    signal: AbortSignal
  ) => Promise<UserIntentDecision | undefined>;

  /** Require same-response task updates before acting on genuine user inputs. */
  taskIntent?: boolean;

  /**
   * Synchronously check a parsed decision before it commits. Throw a
   * model-facing repair message to reject the decision and its tool batch.
   */
  validateTaskIntentDecision?: (decision: Readonly<TurnDecision>) => void;

  /** Host provider id (`deepseek`, `openai-compatible`, …). Updated by `switchModel`. */
  provider?: string;

  /** Gateway base URL. Updated by `switchModel`. */
  baseUrl?: string;

  /** True while the bundled Moss gateway is the active endpoint. */
  usingBundledDefault?: boolean;

  workspaceDir?: string;

  /** Owner-scoped inbox directory; defaults to workspaceDir's runtime inbox. */
  sessionInboxDir?: string;

  /** Shell-write confinement roots for exec tools (v0.9 W1). Undefined = unconstrained. */
  execWriteRoots?: string[];
  /** Extra directories the file tools may touch (`--add-dir`), beyond the
   *  workspace. Shell confinement uses `execWriteRoots`, which the CLI extends
   *  with the same directories. */
  fileWriteRoots?: string[];
  /** Share an opaque identity with readWorkspaceFile. Defaults to one scope per agent. */
  fileReadScope?: object;
  /** D14: pass the opt-in OS sandbox flag to exec tools (see docs/design/os-sandbox.md). */
  osSandbox?: boolean;

  /** Unattended-run guardrails (v0.9 W3): token/tool-call/turn/wall-ms ceilings. */
  budget?: { maxTokens?: number; maxToolCalls?: number; maxTurns?: number; maxWallMs?: number };

  /** v0.10 W2: verification-gated best-of-n fix candidates (>=2 enables). */
  bestOfN?: number;

  /** Independent-review policy; `auto` makes the loop require a review after edits. */
  reviewMode?: 'off' | 'manual' | 'auto';

  /** L1 completion gate switch; `false` disables it (default true). */
  verificationGate?: boolean;

  /** v0.10 W4: reasoning budget policy. Default 'adaptive'. */
  reasoningBudget?: 'off' | 'adaptive' | 'high' | 'max';

  /** v0.12 model routing tiers (same gateway/key). */
  modelTiers?: { cheap?: string; balanced?: string; strong?: string };

  /** Explicit unlimited turns for host-managed runs; budgets and no-progress guards still apply. */
  maxAgentTurns?: number | 'unlimited';

  hooks?: AgentHooks;

  /** Inject a custom async task registry (for background subagents, etc.).
   * Defaults to an in-memory implementation. Hosts that want persistent or
   * UI-visible task tracking should inject their own. */
  asyncTaskRegistry?: import('@rdk-moss/contracts').MossAsyncTaskRegistry;

  /** Inject a per-model context-window resolver for sub-agent model overrides.
   * When a sub-agent is spawned with a `model` override, the runner needs the
   * overridden model's context window (for compaction/pruning inside the
   * sub-agent). Core can't do provider API probes (that's a CLI/host concern),
   * so the host injects this. If absent, the parent's contextTokens is used. */
  resolveModelContextTokens?: (model: string) => Promise<number | undefined>;

  /**
   * Host-owned query for "is this run in plan mode?". Core has no notion of the
   * CLI's interaction modes, so the host injects it. Plan-only tools such as
   * `exit_plan` are offered to the model only while this returns true; the
   * approval layer applies the read-only side independently. Unset means not
   * planning (SDK hosts that never plan).
   */
  planModeActive?: () => boolean;

  /**
   * Declared prompt layers (id/stability/origin). When set, the agent reads the
   * table every turn instead of the two legacy arrays; a `/mode` switch or a late
   * MCP handshake reaches runs that already exist. `extraPromptLayers` /
   * `dynamicPromptLayers` stay supported for SDK hosts.
   */
  promptLayers?: PromptLayersPort;

  /**
   * Host-supplied skill catalog. When set, core registers the `skill` tool and
   * (for hosts that do not own a `promptLayers` table) renders the budgeted L1
   * catalog into the dynamic prompt suffix. The port is read every turn.
   */
  skills?: import('@rdk-moss/contracts/skill.js').SkillCatalogPort;
  /** Consulted on each catalog render and load. Tool approval is still required. */
  skillFilter?: (skill: import('@rdk-moss/contracts/skill.js').SkillManifest) => boolean;

  /** Instance-local declarative experts available to sub-agent tools. @beta */
  subagentExperts?: readonly import('../subagent/expert-registry.js').SubagentExpertDefinition[];
  /**
   * JSON notices from file-agent loading for agents that were not registered
   * (malformed files, name clashes). `/agents` renders them. @beta
   */
  subagentExpertNotices?: readonly string[];
  /** Inject a plugin-populated, instance-local expert registry. @beta */
  subagentExpertRegistry?: import('../subagent/expert-registry.js').SubagentExpertRegistry;

  promptCache?: PromptCacheConfig;

  enableThinkingStream?: boolean;

  compactHooks?: CompactHookRegistry;

  /** Fired when a spawned sub-agent finishes (host wiring, e.g. CLI
   *  SubagentStop shell hooks). Failures are absorbed by the caller. */
  subagentStopHook?: (info: {
    sessionKey: string;
    goal: string;
    success: boolean;
    summary: string;
  }) => Promise<void>;

  /** Fired right before a spawned sub-agent starts. Failures are absorbed. */
  subagentStartHook?: (info: { sessionKey: string; goal: string }) => Promise<void>;

  completionGate?: AgentLoopExtensions['completionGate'];
  /**
   * B155: called once per gate hold, so the host can write a structured
   * `gates[]` entry into the run ledger instead of a free-text reason.
   */
  onCompletionGateBlocked?: (block: CompletionGateBlock) => void;
  onAgentLoopEvent?: AgentLoopExtensions['onAgentLoopEvent'];
  /**
   * Force buffering of assistant text until turn end (disables live
   * message_delta streaming). Prefer leaving this unset: structured-output
   * pending state already enables buffering automatically. Only set when a
   * host completionGate rewrites the final answer text itself.
   */
  bufferAssistantUntilComplete?: boolean;
}

export type CapabilityExpansion =
  | { kind: 'tool_group'; name: string; tools: readonly string[] }
  | { kind: 'skill'; name: string; mode: 'inline' | 'background' | 'fork' };

export interface CapabilityDiscoveryOptions {
  taskFlow?: boolean;
  userQuestions?: boolean;
  deviceConfigured?: boolean;
  contextWindowTokens?: number;
  ephemeralTools?: Tool[];
  toolFilter?: ToolFilter;
}
export interface CapabilityDiscovery {
  offeredTools: string[];
  deferredGroups: Record<string, string[]>;
  skills: string[];
  match: import('../task/capability.js').TaskCapabilityMatch;
}

export interface ChatOptions {
  /** Same public events whether the caller consumes the stream or awaits a result. */
  onEvent?: (event: MossAgentEvent) => void;
  onCapabilityExpansion?: (event: CapabilityExpansion) => void;
  /** Optional run-local acceptance. This alone never creates a task ledger. */
  acceptance?: import('../task/conclusion.js').ChatAcceptance;
  /** Opt in to provisional text events that a host can retract. Canonical text is still guarded. */
  streamVersionedDrafts?: boolean;
  /** Trusted raw user input; false marks autonomous engine prompts. */
  userInput?: { id: string; text?: string; taskId?: string } | false;
  /** Host-owned native Task Runtime binding, including autonomous turns. */
  taskId?: string;
  /** Host-selected, versioned instructions; validated and fixed at run admission. */
  harnessAdapter?: HarnessAdapter;

  platform?: string;
  abortSignal?: AbortSignal;
  /** Original user text for the optional intent observer. Leave unset for generated prompts. */
  userIntentText?: string;
  /** User goal and optional current contract goal provided by the task engine. */
  taskJudgeGoal?: AgentTurnGoal;

  toolAbortSignalFor?: (toolCallId: string) => AbortSignal | undefined;
  onStream?: (event: LLMStreamEvent) => void;

  ephemeralTools?: Tool[];
  /** Limit the tools visible and executable for this run. */
  toolFilter?: ToolFilter;

  /**
   * Host-owned device availability for this run. Unset retains CLI device
   * discovery; false hides device tools even when a process target exists.
   * This only controls offering: tool filters, approval and the host's
   * authenticated device binding still govern execution.
   */
  deviceConfigured?: boolean;

  extraContext?: string;

  /**
   * When true, omit `config.extraPromptLayers` from this run's system prompt
   * (project AGENTS/CLAUDE.md, runtime capability notes, etc.). Used for pure
   * chat / latency-sensitive turns that do not need workspace rules.
   */
  omitExtraPromptLayers?: boolean;

  attachments?: Array<
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mimeType: string; filename?: string }
  >;

  temperature?: number;

  topP?: number;

  /** Override configured reasoning for this run. Use `off` for simple,
   * latency-sensitive tasks such as formatting one bounded search result. */
  reasoning?: ThinkingLevel | null;

  /** Numeric per-tool input ceilings enforced by tool implementations. */
  toolInputLimits?: Record<string, Record<string, number>>;

  /** Per-tool arguments enforced for this run after model generation. */
  toolInputOverrides?: Record<string, Record<string, string | number | boolean>>;

  /**
   * Host-approved, deterministic expert research that must run before the lead
   * agent starts. Core accepts only read-only/device-read scopes and injects
   * the bounded outputs as untrusted evidence, never as executable instructions.
   */
  approvedPreflightSubagents?: ApprovedPreflightAssignment[];
  onApprovedPreflightProgress?: (event: ApprovedPreflightProgress) => void;

  /** Overrides the agent turn policy. Unlimited does not disable explicit RunBudget limits. */
  maxTurns?: number | 'unlimited';

  maxToolCalls?: number;

  /** Override the provider output-token ceiling for this run. */
  maxOutputTokens?: number;

  runId?: string;

  /**
   * When false, task_define and record_evidence refuse. Ordinary chat passes
   * false. `/goal` and `moss task` pass true.
   */
  taskFlow?: boolean;

  /**
   * runTask/resumeTask set this so exec_background waits out the command.
   * Ordinary chat leaves it unset even if a task file is still live on disk.
   */
  goalExecWait?: boolean;
}

export interface ChatResult {
  capabilityExpansions?: readonly CapabilityExpansion[];
  conclusion?: import('../task/conclusion.js').TaskConclusion;
  suspendedTool?: import('../tools/tool-suspension.js').SuspendedToolCall;
  harnessAdapter?: HarnessAdapterReceipt;

  response: string;
  toolCalls: ToolCall[];
  toolResults: ToolResult[];
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheCreationTokens?: number;
  };

  thinking?: string[];

  compactions?: number;

  stopReason?: string;
}

export type MossAgentEvent =
  | { type: 'text_delta'; delta: string }
  | { type: 'text_draft_delta'; delta: string }
  | { type: 'text_draft_end'; accepted: boolean }
  | { type: 'thinking_delta'; delta: string }
  | { type: 'tool_start'; toolName: string; toolCallId: string; input: Record<string, unknown> }
  | {
      type: 'tool_progress';
      toolWait?: import('../tools/task-observation.js').ToolWaitProgress;
      toolName: string;
      toolCallId: string;
      elapsedSec: number;
      /** Redacted incremental tool output; absent on heartbeat-only progress. */
      chunk?: string;
    }
  | {
      type: 'tool_end';
      toolName: string;
      toolCallId: string;
      result: string;
      /** Canonical tool output after the existing per-tool limit and egress redaction. */
      content?: string;
      isError: boolean;
      outcome?: ToolResult['outcome'];
      receipt?: ToolResult['receipt'];
      execution?: ToolResult['execution'];
      denial?: ToolResult['denial'];
      verification?: ToolResult['verification'];
      durationMs?: number;
      aborted?: { by: 'user' | 'timeout' };
      structuredContent?: ToolContentBlock[];
      error?: ToolResult['error'];
      /** O152 F9b: structured L3 post-run result; drives exit 9 regardless of output size. */
      protectedPathChanges?: ProtectedPathChangeReport[];
    }
  | { type: 'turn_start'; turn: number; harnessAdapter?: HarnessAdapterReceipt }
  | { type: 'turn_end'; turn: number; stopReason: string; totalToolCalls?: number }
  | {
      type: 'output_continuation';
      attempt: number;
      maxAttempts: number;
      exhausted?: boolean;
    }
  | { type: 'retry'; attempt: number; error: string }
  | {
      type: 'error';
      error: string;
      retriable: boolean;
      errorDetails?: import('@rdk-moss/foundation/errors.js').MossErrorOutcome;

      errorSurface?: import('@rdk-moss/ai/provider/error-classify.js').ProviderErrorSurface;
    }
  | {
      type: 'compaction';
      summaryChars: number;
      droppedMessages: number;
      checkpointOutline?: string[];
      /** Context size before/after compaction (O2 metrics), when measurable. */
      tokensBefore?: number;
      tokensAfter?: number;
      /** Distinct tool names retained in the post-compaction context (summary
       * quality signal: did we keep the work-in-flight tool surface?). */
      keptToolNames?: number;
      /** The LLM summary timed out and a deterministic local one replaced it. */
      degraded?: boolean;
    }
  | { type: 'microcompact'; compressedCount: number; savedChars: number; savedTokens: number }
  | {
      type: 'llm_usage';
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      cacheCreationTokens?: number;

      contextTokens?: number;
      ttftMs?: number;
      generationMs?: number;
      turnGapMs?: number;
      /** Routed or configured id. Pricing keys off this name. */
      model?: string;
      /** Gateway-reported id for display and session records. Not a price key. */
      servedModel?: string;
    }
  | {
      type: 'cache_metrics';
      promptCacheEnabled: boolean;
      promptCacheDebug: boolean;
      stableChars: number;
      dynamicChars: number;
      eligible: boolean;
      eligibilityReason: string;
      minStableChars: number;
      maxDynamicCharsRatio: number;
      prefixChecks: number;
      prefixChanges: number;
      toolOrderChecks: number;
      toolOrderChanges: number;
      /** SHA-256 prefix of the system prompt actually sent on the last model call. */
      systemPromptHashShort?: string;
      /** Declared prompt layers (agent base + host table) at this turn. */
      systemPromptLayerCount?: number;
      /** Per-layer short hashes: which layer changed, not just that the prompt did. */
      systemPromptLayerHashes?: Record<string, string>;

      cacheReadTokens: number;
      cacheCreationTokens: number;

      /** B75: run-relative time the first provider request went out. */
      promptReadyMs?: number | null;
      /** B75: first token minus prompt assembly = provider round-trip. */
      firstTokenProviderMs?: number | null;
    }
  | { type: 'done'; result: ChatResult };

export type InternalContentBlock = Pick<
  ContentBlock,
  | 'type'
  | 'continuation'
  | 'text'
  | 'data'
  | 'mimeType'
  | 'filename'
  | 'id'
  | 'name'
  | 'input'
  | 'tool_use_id'
  | 'content'
  | 'is_error'
  | '_synthetic'
  | 'structuredContent'
  | '_structuredContentTruncated'
>;

export type InternalMessage = {
  role: 'user' | 'assistant';
  content: string | InternalContentBlock[];
  timestamp: number;
  thinking?: string[];
};

export function toSessionMessages(msgs: InternalMessage[]): Message[] {
  return msgs.map((m) => ({
    role: m.role,
    content: typeof m.content === 'string' ? m.content : m.content.map((b) => ({ ...b })),
    timestamp: m.timestamp,
    ...(m.thinking ? { thinking: m.thinking } : {}),
  }));
}

export function fromSessionMessages(msgs: Message[]): InternalMessage[] {
  return msgs.map((m) => ({
    role: m.role,
    content:
      typeof m.content === 'string'
        ? m.content
        : m.content.map((b) => ({
            type: b.type,
            ...(b.continuation ? { continuation: b.continuation } : {}),
            ...(b.text !== undefined ? { text: b.text } : {}),
            ...(b.data !== undefined ? { data: b.data } : {}),
            ...(b.mimeType !== undefined ? { mimeType: b.mimeType } : {}),
            ...(b.filename !== undefined ? { filename: b.filename } : {}),
            ...(b.id !== undefined ? { id: b.id } : {}),
            ...(b.name !== undefined ? { name: b.name } : {}),
            ...(b.input !== undefined ? { input: b.input } : {}),
            ...(b.tool_use_id !== undefined ? { tool_use_id: b.tool_use_id } : {}),
            ...(b.content !== undefined ? { content: b.content } : {}),
            ...(b.is_error !== undefined ? { is_error: b.is_error } : {}),
            ...(b._synthetic !== undefined ? { _synthetic: b._synthetic } : {}),
            ...(b.structuredContent !== undefined
              ? { structuredContent: b.structuredContent }
              : {}),
            ...(b._structuredContentTruncated !== undefined
              ? { _structuredContentTruncated: b._structuredContentTruncated }
              : {}),
          })),
    timestamp: m.timestamp,
    ...(m.thinking ? { thinking: m.thinking } : {}),
  }));
}
