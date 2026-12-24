import type { ContentBlock, Message } from '@rdk-moss/contracts/messages.js';

export const CHARS_PER_TOKEN_ESTIMATE = 4;

export type TokenEstimateOptions = {
  includeThinking?: boolean;
};

function isCJK(code: number): boolean {
  return (
    (code >= 0x3000 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xff00 && code <= 0xffef)
  );
}

export function estimateTokensForText(text: string): number {
  if (!text) return 0;
  // Most source files contain no wide characters. Let the engine scan for
  // candidates before paying the per-code-unit classification cost.
  if (!/[\u3000-\uffef]/.test(text)) return Math.ceil(text.length / CHARS_PER_TOKEN_ESTIMATE);
  let cjkChars = 0;
  let otherChars = 0;
  for (let i = 0; i < text.length; i++) {
    if (isCJK(text.charCodeAt(i))) {
      cjkChars++;
    } else {
      otherChars++;
    }
  }
  return Math.ceil(cjkChars / 1.5) + Math.ceil(otherChars / 4);
}

function estimateBlockChars(block: ContentBlock): number {
  if (block.type === 'text') {
    return block.text?.length ?? 0;
  }
  if (block.type === 'tool_use') {
    const base = block.name?.length ?? 0;
    try {
      const input = block.input ? JSON.stringify(block.input) : '';
      return base + input.length + 16;
    } catch {
      return base + 128;
    }
  }
  if (block.type === 'tool_result') {
    return block.content?.length ?? 0;
  }
  if (block.type === 'image') {
    return block.filename?.length ?? 0;
  }
  return 0;
}

function estimateBlockTokens(block: ContentBlock, chars: number): number {
  if (block.type === 'text') {
    return estimateTokensForText(block.text ?? '');
  }
  if (block.type === 'tool_result') {
    return estimateTokensForText(block.content ?? '');
  }
  if (block.type === 'image') {
    return 1024;
  }

  return Math.max(1, Math.ceil(chars / CHARS_PER_TOKEN_ESTIMATE));
}

function joinedAssistantThinking(message: Message, options?: TokenEstimateOptions): string {
  if (!options?.includeThinking || message.role !== 'assistant') return '';
  if (!Array.isArray(message.thinking) || message.thinking.length === 0) return '';
  return message.thinking
    .filter((chunk) => typeof chunk === 'string' && chunk.length > 0)
    .join('\n\n')
    .trim();
}

export function estimateMessageChars(message: Message, options?: TokenEstimateOptions): number {
  const thinkingChars = joinedAssistantThinking(message, options).length;
  if (typeof message.content === 'string') {
    return message.content.length + thinkingChars;
  }
  let total = 0;
  for (const block of message.content) {
    total += estimateBlockChars(block);
  }
  return total + thinkingChars;
}

export function estimateMessagesChars(messages: Message[], options?: TokenEstimateOptions): number {
  return messages.reduce((sum, msg) => sum + estimateMessageChars(msg, options), 0);
}

function measureMessage(message: Message, options?: TokenEstimateOptions) {
  const thinking = joinedAssistantThinking(message, options);
  let chars = thinking.length;
  let tokens = estimateTokensForText(thinking);
  if (typeof message.content === 'string') {
    chars += message.content.length;
    tokens += estimateTokensForText(message.content);
  } else {
    for (const block of message.content) {
      const size = estimateBlockChars(block);
      chars += size;
      tokens += estimateBlockTokens(block, size);
    }
  }
  return { chars, tokens: Math.max(1, tokens) };
}

export function estimateMessageTokens(message: Message, options?: TokenEstimateOptions): number {
  return measureMessage(message, options).tokens;
}

export function estimateMessagesTokens(
  messages: Message[],
  options?: TokenEstimateOptions
): number {
  return messages.reduce((sum, msg) => sum + estimateMessageTokens(msg, options), 0);
}

export function resolveContextCharsPerTokenUnit(): number {
  const raw = process.env.MOSS_CONTEXT_CHARS_PER_TOKEN_UNIT?.trim();
  if (!raw || !String(raw).trim()) return CHARS_PER_TOKEN_ESTIMATE;
  const n = Number.parseFloat(String(raw).trim());
  if (!Number.isFinite(n)) return CHARS_PER_TOKEN_ESTIMATE;
  return Math.min(8, Math.max(1, n));
}

export function estimatePromptUnitsForContextWindow(params: {
  messages: Message[];
  systemPrompt: string;
  charsPerTokenUnit: number;
  effectiveContextWindowTokens?: number;
  includeThinking?: boolean;
  /** Serialized tool schemas ride EVERY wire request; leaving them out of
   *  the budget underestimates the prompt by their full size (measured
   *  ~7k tokens for the builtin set — 35% of a 20k window, the 2-3x
   *  compaction-budget underestimate observed in the bench). */
  toolsChars?: number;
}): number {
  const toolsChars = params.toolsChars ?? 0;
  const unit = Math.max(1, params.charsPerTokenUnit);
  let estTokens = estimateTokensForText(params.systemPrompt) + Math.ceil(toolsChars / unit);
  let rawChars = (params.systemPrompt?.length ?? 0) + toolsChars;
  for (const message of params.messages) {
    const { tokens, chars } = measureMessage(message, params);
    estTokens += tokens;
    rawChars += chars;
  }
  const fromChars = rawChars / unit;
  let score = Math.max(estTokens, fromChars);
  const cap = params.effectiveContextWindowTokens;

  if (unit <= 1.5 && cap !== undefined && cap > 0 && rawChars / cap >= 0.85) {
    score = Math.max(score, rawChars);
  }
  return score;
}
