import { isDeepStrictEqual } from 'node:util';
import { ErrorCode, MossError, safeProviderErrorIdentity } from '@rdk-moss/foundation/errors.js';
import type { LLMResponse, LLMStreamEvent, LLMContentBlock } from '../llm/llm-provider.js';
import { providerLogger } from './redacted-log.js';
import { classifyProviderError } from './error-classify.js';
import { noteProviderRejectsImageInput } from './image-capability.js';
import { isContextOverflowError } from './errors.js';
import { isOutputLimitStopReason, providerStopSignal } from './output-limit.js';
import {
  buildProviderRuntimeErrorMessage,
  extractAssistantBlockThinking,
  hasProviderRuntimeErrorSignal,
  isPiAssistantToolCallBlockType,
  normalizeToolCallArgumentsFromAssistantBlock,
  resolvePiStreamErrorPayload,
  type PiAiStreamEvent,
  type PiErrAssistantBlock,
} from './pi-ai-wire-format.js';

const log = providerLogger('provider:pi-ai');

function terminalStopReason(event: PiAiStreamEvent): LLMResponse['stopReason'] {
  // A success marker cannot override an interruption or cutoff in the message.
  const signals = [event.stopReason, event.reason, event.message?.stopReason].map(
    providerStopSignal
  );
  if (signals.includes('length')) return 'max_tokens';
  return signals.includes('tool_use') ? 'tool_use' : 'end_turn';
}

function mapPiUsage(evtUsage: PiAiStreamEvent['usage']): LLMResponse['usage'] {
  if (!evtUsage) return undefined;
  const raw = evtUsage as Record<string, unknown>;
  const num = (...keys: string[]): number | undefined => {
    for (const k of keys) {
      const v = raw[k];
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
    return undefined;
  };
  const cacheReadTokens = num('cacheRead', 'cacheReadTokens', 'cache_read_input_tokens');
  const cacheCreationTokens = num(
    'cacheWrite',
    'cacheCreationTokens',
    'cache_creation_input_tokens'
  );
  return {
    inputTokens: evtUsage.input ?? 0,
    outputTokens: evtUsage.output ?? 0,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheCreationTokens !== undefined ? { cacheCreationTokens } : {}),
  };
}

class PiAiProviderRuntimeError extends Error {
  readonly surface: import('./error-classify.js').ProviderErrorSurface;

  /** HTTP status the transport reported on the error event, when it did. */
  readonly status?: number;

  constructor(params: {
    message: string;
    surface: import('./error-classify.js').ProviderErrorSurface;
    status?: number;
  }) {
    super(params.message || params.surface.userMessage || 'Provider runtime error');
    this.name = 'PiAiProviderRuntimeError';
    this.surface = params.surface;
    if (params.status !== undefined) this.status = params.status;
  }
}

export function processEvent(
  event: PiAiStreamEvent,
  content: LLMContentBlock[],
  repairToolCallUrl: (url: string) => string,
  thinkingChunks?: string[]
): {
  stopReason?: LLMResponse['stopReason'];
  invalidToolCall?: boolean;
  usage?: NonNullable<LLMResponse['usage']>;
  /** Gateway-reported model id from the done/result event, when present. */
  model?: string;
} {
  function appendCompleteCall(block: PiErrAssistantBlock): boolean {
    const { id, name } = block;
    const input = normalizeToolCallArgumentsFromAssistantBlock(block, repairToolCallUrl);
    if (!id || !name || !input) return false;
    const call: LLMContentBlock = { type: 'tool_use', id, name, input };
    const prior = content.find((b) => b.type === 'tool_use' && b.id === id);
    if (prior) return isDeepStrictEqual(prior, call);
    // A driver may reuse and mutate nested arguments before the terminal event.
    content.push(structuredClone(call));
    return true;
  }
  const t = event.type;

  if (t === 'text' || t === 'text_delta') {
    const delta = event.delta ?? event.text ?? '';
    if (!delta) return {};
    const last = content[content.length - 1];
    if (last && last.type === 'text') {
      (last as { text: string }).text += delta;
    } else {
      content.push({ type: 'text', text: delta });
    }
  } else if (t === 'thinking' || t === 'thinking_delta') {
    const delta = event.delta ?? event.thinking ?? '';
    if (delta && thinkingChunks) {
      thinkingChunks.push(delta);
    }
  } else if (t === 'toolCall' || t === 'toolcall_end') {
    if (!event.toolCall || !appendCompleteCall(event.toolCall)) return { invalidToolCall: true };
  } else if (t === 'result' || t === 'done') {
    const mapped = terminalStopReason(event);
    const msg = event.message;

    let invalidToolCall = false;
    if (Array.isArray(msg?.content)) {
      // A final array replaces the preview and must confirm every streamed call.
      const streamed = content.splice(0);
      const finalThinking: string[] = [];
      for (const block of msg.content) {
        const thinking = extractAssistantBlockThinking(block);
        if (thinking) finalThinking.push(thinking);
        if (block.type === 'text' && typeof block.text === 'string')
          content.push({ type: 'text', text: block.text });
        if (isPiAssistantToolCallBlockType(block.type) && !appendCompleteCall(block))
          invalidToolCall = true;
      }
      if (finalThinking.length) thinkingChunks?.splice(0, thinkingChunks.length, ...finalThinking);
      for (const block of streamed) {
        if (block.type === 'tool_use' && !content.some((final) => isDeepStrictEqual(final, block)))
          invalidToolCall = true;
      }
    }

    const hasToolUse = content.some((b) => b.type === 'tool_use');
    const stopReasonOut: LLMResponse['stopReason'] =
      mapped === 'max_tokens' ? 'max_tokens' : hasToolUse ? 'tool_use' : mapped;
    const reported = event.responseModel?.trim();

    return {
      stopReason: stopReasonOut,
      invalidToolCall,
      usage: mapPiUsage(event.usage ?? msg?.usage),
      ...(reported ? { model: reported } : {}),
    };
  } else if (t === 'error') {
    const errPayload = resolvePiStreamErrorPayload(event);
    const reason = event.reason ?? 'unknown';
    log.warn('stream error event', {
      reason,
      stopReason: errPayload?.stopReason,
    });
    const overflowProbe = [errPayload?.code, errPayload?.errorMessage].filter(Boolean).join(' ');
    if (overflowProbe && isContextOverflowError(overflowProbe)) {
      throw new MossError({
        code: ErrorCode.PROVIDER_CONTEXT_OVERFLOW,
        message: String(errPayload?.errorMessage || errPayload?.code || 'context_length_exceeded'),
        ...safeProviderErrorIdentity(errPayload),
      });
    }
    const runtimeErrorSignal = hasProviderRuntimeErrorSignal(errPayload);
    if (runtimeErrorSignal) {
      const rawErrorMessage = buildProviderRuntimeErrorMessage(errPayload);
      const surface = classifyProviderError({
        errorMessage: rawErrorMessage,
        status: typeof errPayload?.status === 'number' ? errPayload.status : undefined,
        code: typeof errPayload?.code === 'string' ? errPayload.code : undefined,
        abortReason:
          typeof errPayload?.abortReason === 'string'
            ? (errPayload.abortReason as 'user' | 'server' | 'timeout')
            : undefined,
      });
      if (surface.category === 'images_not_supported') noteProviderRejectsImageInput();
      throw new PiAiProviderRuntimeError({
        message: rawErrorMessage,
        surface,
        ...(typeof errPayload?.status === 'number' ? { status: errPayload.status } : {}),
      });
    }
    // Only an explicit cutoff is resumable. A transport error cannot
    // authorize tool calls buffered before the stream failed.
    if (!isOutputLimitStopReason(errPayload?.stopReason ?? event.stopReason ?? event.reason)) {
      throw new MossError({
        code: ErrorCode.PROVIDER_UPSTREAM_ERROR,
        message: 'Provider reported a stream error before completion',
      });
    }
    const blocks = errPayload?.content ?? [];
    if (!content.some((b) => b.type === 'text')) {
      for (const block of blocks) {
        if (block.type === 'text' && block.text) content.push({ type: 'text', text: block.text });
        const thinking = extractAssistantBlockThinking(block);
        if (thinking) thinkingChunks?.push(thinking);
      }
    }
    return {
      stopReason: 'max_tokens',
      usage: mapPiUsage(errPayload?.usage),
      invalidToolCall: blocks.some((b) => isPiAssistantToolCallBlockType(b.type)),
    };
  }
  return {};
}

export function convertStreamEvent(event: PiAiStreamEvent): LLMStreamEvent | null {
  const t = event.type;
  if (t === 'text' || t === 'text_delta') {
    const delta = event.delta ?? event.text;
    return delta ? { type: 'content_block_delta', text: delta, deltaRole: 'visible' } : null;
  }
  if (t === 'thinking' || t === 'thinking_delta') {
    const delta = event.delta ?? event.thinking;
    return delta ? { type: 'content_block_delta', text: delta, deltaRole: 'thinking' } : null;
  }
  if (t === 'toolcall_start' || t === 'toolCall' || t === 'toolcall_end') {
    return event.toolCall
      ? {
          type: 'content_block_start',
          toolUse: { id: event.toolCall.id, name: event.toolCall.name },
        }
      : null;
  }
  if (t === 'result' || t === 'done') {
    return { type: 'message_delta', stopReason: terminalStopReason(event) };
  }
  return null;
}
