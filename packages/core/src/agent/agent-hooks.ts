import type {
  Tool,
  ToolContext,
  ToolCall,
  ToolResult,
  FileChangePreview,
} from '../tools/tool-types.js';
import type { LLMStreamEvent, LLMResponse } from '@rdk-moss/ai/llm/llm-provider.js';

/** One immutable proposal in this run. Only the original object returned to the
 * approval hook can bind a decision. It is never a durable permission. */
export interface EditSequence {
  readonly runId: string;
  readonly sessionKey: string;
  readonly turn: number;
  readonly taskId?: string;
  readonly taskRevision?: number;
  readonly fileChanges: readonly FileChangePreview[];
  readonly items: readonly {
    readonly toolCallId: string;
    readonly input: Readonly<Record<string, unknown>>;
    readonly fileChanges: readonly FileChangePreview[];
  }[];
}

export interface ToolApprovalRequest {
  /** Optional, side-effect-free preview of adjacent, independent same-file edits. */
  prepareEditSequence?: () => Promise<EditSequence | undefined>;
  /** Recheck policy for this exact item before returning the same sequence. */
  approvedEditSequence?: EditSequence;
  fileChanges?: readonly FileChangePreview[];
  /** Resolve a replacement input before approving a PreToolUse rewrite. */
  prepareFileChanges?: (
    replacement: Record<string, unknown>
  ) => Promise<readonly FileChangePreview[]>;
  tool: Tool;
  /** The host's run binding, independent of model-supplied arguments. */
  taskId?: string;
  input: Record<string, unknown>;
  sessionKey: string;
  runId: string;
  toolCallId: string;
  /** Observe the final post-hook input for an ordinary prompt. The host handles approval. */
  observeApproval?: (input: Record<string, unknown>, where: string) => Promise<void>;
  abortSignal: AbortSignal;
}

export interface ToolBatchPreparation {
  calls: ReadonlyArray<Readonly<ToolCall> & { readonly tool: Tool }>;
  context: Readonly<ToolContext>;
  abortSignal: AbortSignal;
  assertCurrent(): void;
}

export type ToolApprovalDecision = { editSequence?: EditSequence } & (
  | { approved: true; updatedInput?: Record<string, unknown> }
  | {
      approved: false;
      reason: string;
      /** Which denial this is; selects the model-facing next-action guidance. */
      denialClass?: import('@rdk-moss/contracts/tool-denial.js').DenialClass;
      /** Optional host diagnostic from the policy that denied this call. */
      denialKind?: import('@rdk-moss/contracts/tool-denial.js').DenialKind;
    }
);

export interface InputGuardrailRequest {
  sessionKey: string;
  runId: string;
  userMessage: string;
  platform?: string;
}

export type InputGuardrailDecision =
  | { approved: true; userMessage?: string }
  | { approved: false; reason: string };

export interface OutputGuardrailRequest {
  sessionKey: string;
  runId: string;
  turn: number;
  response: string;
  stopReason?: string;
  platform?: string;
}

export type OutputGuardrailDecision =
  | { approved: true; response?: string }
  | { approved: false; reason: string; response?: string };

export interface AgentHooks {
  onInputGuardrail?(request: InputGuardrailRequest): Promise<InputGuardrailDecision>;

  onOutputGuardrail?(request: OutputGuardrailRequest): Promise<OutputGuardrailDecision>;

  /** Prepare host resources after task intent commits, before resolving final tools and approvals. */
  prepareToolBatch?(request: ToolBatchPreparation): Promise<ToolContext | void>;

  onBeforeToolExec?(request: ToolApprovalRequest): Promise<ToolApprovalDecision>;

  onToolResult?(call: ToolCall, result: ToolResult): void;

  onLLMRequestStart?(opts: { model: string; messageCount: number; toolCount: number }): void;

  onLLMResponseEnd?(response: LLMResponse): void;

  onStream?(event: LLMStreamEvent): void;

  onCompaction?(opts: { messagesBefore: number; messagesAfter: number }): void;

  onError?(error: unknown, context: { attempt: number; sessionKey: string }): Promise<boolean>;

  onTurnComplete?(opts: { turn: number; maxTurns: number | null; toolCallCount: number }): void;

  enrichToolContext?(baseCtx: ToolContext, sessionKey: string): ToolContext;
}
