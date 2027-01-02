import type { LLMMessage, LLMContentBlock } from '@rdk-moss/contracts/llm-messages.js';
export type { LLMMessage, LLMContentBlock } from '@rdk-moss/contracts/llm-messages.js';

export interface LLMToolDeclaration {
  name: string;
  description: string;
  input_schema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export interface LLMSystemPromptParts {
  stable: string;

  /** Optional volatile tail; omitted keeps the whole system prompt cached. */
  dynamic?: string;
}

export interface LLMStreamEvent {
  type:
    | 'message_start'
    | 'content_block_start'
    | 'content_block_delta'
    | 'content_block_stop'
    | 'message_delta'
    | 'message_stop';

  text?: string;

  deltaRole?: 'thinking' | 'visible';

  toolUse?: { id: string; name: string };

  partialJson?: string;

  stopReason?: 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence';
}

export interface LLMRequestOptions {
  model: string;
  systemPrompt: string;

  systemPromptParts?: LLMSystemPromptParts;
  messages: LLMMessage[];
  tools?: LLMToolDeclaration[];
  /** Request a tool call on this turn when the provider supports it. */
  toolChoice?: 'required';
  /** Internal bounded turn_decision request. Only a tool-choice compatibility fallback is allowed. */
  decisionRepair?: {
    check: () => void;
    /** Remaining shared monotonic repair window, sampled at HTTP dispatch. */
    remainingMs?: () => number;
    dispatch: (fallback: boolean) => void;
    /** A duplicate decision requires one complete JSON envelope for this input. */
    envelopeOnly?: boolean;
  };
  /** Constrain the response to one named JSON envelope instead of native tool syntax. */
  responseFormat?: { name: string; schema: LLMToolDeclaration['input_schema'] };
  maxTokens?: number;
  temperature?: number;
  abortSignal?: AbortSignal;

  reasoning?: string | null;

  extraBody?: Record<string, unknown>;
}

export interface LLMResponse {
  stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence';
  content: LLMContentBlock[];
  usage?: {
    /** Uncached input tokens. Cache reads/writes are reported separately. */
    inputTokens: number;
    outputTokens: number;
    /** Input tokens served from prompt cache; excluded from inputTokens. */
    cacheReadTokens?: number;
    /** Input tokens written to prompt cache; excluded from inputTokens. */
    cacheCreationTokens?: number;
  };

  incomplete?: {
    reason: string;
    /** Preserve a transport failure even when the provider already delivered text. */
    errorDetails?: import('@rdk-moss/foundation/errors.js').MossErrorOutcome;
  };

  model?: string;

  thinking?: string[];
}

export interface LLMProviderCapabilities {
  streaming?: boolean;
  structuredOutput?: boolean;
}

export interface LLMProvider {
  readonly id: string;
  readonly displayName: string;

  readonly capabilities?: LLMProviderCapabilities;
  readonly tracksDecisionRepairDispatch?: boolean;

  complete(options: LLMRequestOptions): Promise<LLMResponse>;

  stream(
    options: LLMRequestOptions,
    onEvent: (event: LLMStreamEvent) => void
  ): Promise<LLMResponse>;

  countTokens?(text: string): Promise<number>;
}
