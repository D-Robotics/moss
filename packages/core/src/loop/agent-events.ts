import { EventStream } from '@rdk-moss/ai/provider/pi-ai-types.js';
import type { Message } from '@rdk-moss/contracts/messages.js';
import type { HarnessAdapterReceipt } from '../agent/harness-adapter.js';
import type {
  ContextBudgetActionKind,
  ContextBudgetActionReason,
} from './context-budget-planner.js';
import type { LlmErrorCategory } from '@rdk-moss/ai/provider/llm-error-classifier.js';
import type {
  ProtectedPathChangeReport,
  ToolContentBlock,
  ToolResult,
  ToolResultOutcome,
} from '../tools/tool-types.js';
import type { MossErrorOutcome } from '@rdk-moss/foundation/errors.js';

export const MINI_AGENT_EVENT_VERSION = 1 as const;

type MiniAgentEventPayload =
  | { type: 'agent_end'; runId: string; messages: Message[] }
  | {
      type: 'agent_error';
      runId: string;
      error: string;
      errorDetails?: MossErrorOutcome;

      surface?: import('@rdk-moss/ai/provider/error-classify.js').ProviderErrorSurface;
    }
  | { type: 'turn_start'; turn: number; harnessAdapter?: HarnessAdapterReceipt }
  | { type: 'turn_end'; turn: number; stopReason?: string; totalToolCalls?: number }
  | { type: 'message_start'; message: Message }
  | { type: 'message_delta'; delta: string }
  | { type: 'message_draft_delta'; delta: string }
  | { type: 'message_draft_end'; accepted: boolean }
  | { type: 'message_end'; message: Message; text: string; stopReason?: string }
  | { type: 'thinking_delta'; delta: string }
  | { type: 'tool_execution_start'; toolCallId: string; toolName: string; args: unknown }
  | {
      type: 'tool_execution_end';
      toolCallId: string;
      toolName: string;
      result: string;
      isError: boolean;
      content?: string;
      args?: unknown;
      outcome?: ToolResultOutcome;
      receipt?: ToolResult['receipt'];
      execution?: ToolResult['execution'];
      denial?: ToolResult['denial'];
      verification?: ToolResult['verification'];
      durationMs?: number;
      aborted?: { by: 'user' | 'timeout' };
      structuredContent?: ToolContentBlock[];
      error?: ToolResult['error'];
      /** O152 F9b: structured L3 post-run result (not parsed from text). */
      protectedPathChanges?: ProtectedPathChangeReport[];
    }
  | {
      type: 'tool_execution_progress';
      toolCallId: string;
      toolName: string;
      elapsed_sec: number;
      chunk?: string;
      toolWait?: import('../tools/task-observation.js').ToolWaitProgress;
    }
  | { type: 'tool_skipped'; toolCallId: string; toolName: string }
  | { type: 'tool_approval_request'; toolCallId: string; toolName: string; args: unknown }
  | {
      type: 'tool_approval_resolved';
      toolCallId: string;
      toolName: string;
      decision: 'allow-once' | 'allow-always' | 'deny';
    }
  | {
      type: 'compaction';
      summaryChars: number;
      droppedMessages: number;
      checkpointOutline?: string[];
      tokensBefore?: number;
      tokensAfter?: number;
      keptToolNames?: number;
      /** The LLM summary timed out and a deterministic local one replaced it. */
      degraded?: boolean;
    }
  | { type: 'context_overflow_compact'; error: string; recoveryLevel?: number }
  | { type: 'retry'; attempt: number; delay: number; error: string; category?: LlmErrorCategory }
  | {
      type: 'turn_transition';
      turn: number;
      reason: string;
      decisionRepair?: {
        outcome: 'repair_timeout';
        rejection: import('../session/task-decision-rejection.js').TaskDecisionRejectionCode;
        windowMs: number;
        /** Validator-owned schema path only, never the model's value. */
        field?: string;
      };
    }
  | {
      type: 'llm_usage';
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      cacheCreationTokens?: number;
      ttftMs?: number;
      generationMs?: number;
      turnGapMs?: number;
      /** Routed or configured id. Pricing keys off this name. */
      model?: string;
      /** Gateway-reported id for display and session records. Not a price key. */
      servedModel?: string;
    }
  | {
      type: 'output_continuation';
      attempt: number;
      maxAttempts: number;
      /** True when the automatic recovery budget is used up and the turn is ending. */
      exhausted?: boolean;
    }
  | {
      type: 'context_action';
      reason: ContextBudgetActionReason;
      actions: ContextActionSummary[];
      savedChars: number;
      savedTokens: number;
    }
  | { type: 'run_metrics'; metrics: RunMetrics };

export type MiniAgentEvent = MiniAgentEventPayload & {
  version?: typeof MINI_AGENT_EVENT_VERSION;
};

/**
 * Aggregate effect of one context-budget action emitted by a mini-agent run.
 *
 * @public
 */
export interface ContextActionSummary {
  kind: ContextBudgetActionKind;
  reason: ContextBudgetActionReason;
  count: number;
  savedChars: number;
  savedTokens: number;
}

export interface RunMetrics {
  runId: string;
  sessionKey: string;
  totalTurns: number;
  totalToolCalls: number;
  toolCallsByName: Record<string, number>;
  toolErrors: number;
  microcompactSavedChars: number;
  overflowRecoveries: number;
  totalDurationMs: number;
  firstTokenMs: number | null;
  /** B75: wall time from run start to the moment the first provider request was
   *  issued. `firstTokenMs - promptReadyMs` is the provider round-trip, so a slow
   *  first token can be attributed instead of guessed. */
  promptReadyMs?: number | null;
  firstTokenProviderMs?: number | null;
  contextCompactions: number;
  systemPromptChars: number;
  systemPromptHashShort: string;
  effectiveContextTokens: number;
  llmCompactionFailureStreak: number;
  systemPromptLayerCount: number;
  /** Short hashes of host-declared prompt layers, keyed by layer id. */
  systemPromptLayerHashes?: Record<string, string>;
  promptCacheEnabled?: boolean;
  promptCacheDebug?: boolean;
  promptCacheStableChars?: number;
  promptCacheDynamicChars?: number;
  promptCacheEligible?: boolean;
  promptCacheEligibilityReason?: string;
  promptCacheMinStableChars?: number;
  promptCacheMaxDynamicCharsRatio?: number;
  promptPrefixChecks?: number;
  promptPrefixChanges?: number;
  promptToolOrderChecks?: number;
  promptToolOrderChanges?: number;

  interTurnSilenceMs?: number[];
  llmConnectionReused?: boolean;
  prepNextTurnParallelMs?: number;
}

export interface MiniAgentResult {
  suspendedTool?: import('../tools/tool-suspension.js').SuspendedToolCall;
  taskWaitTimeout?: import('../tools/task-observation.js').ToolWaitTimeout;
  finalText: string;
  turns: number;
  totalToolCalls: number;
  messages: Message[];
}

export function createMiniAgentStream(): EventStream<MiniAgentEvent, MiniAgentResult> {
  const stream = new EventStream<MiniAgentEvent, MiniAgentResult>(
    () => false,
    () => ({ finalText: '', turns: 0, totalToolCalls: 0, messages: [] })
  );
  const push = stream.push.bind(stream) as (event: MiniAgentEvent) => void;

  (stream as unknown as { push: (event: MiniAgentEvent) => void }).push = (event) => {
    push({ ...event, version: event.version ?? MINI_AGENT_EVENT_VERSION });
  };
  return stream;
}
