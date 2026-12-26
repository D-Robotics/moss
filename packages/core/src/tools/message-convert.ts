import type { Message } from '@rdk-moss/contracts/messages.js';
import type {
  Message as PiMessage,
  TextContent as PiTextContent,
  ThinkingContent,
  ImageContent as PiImageContent,
  ToolCall as PiToolCall,
} from '@rdk-moss/ai/provider/pi-ai-types.js';
import { shouldRoundTripAssistantThinking } from '@rdk-moss/ai/provider/reasoning-policy.js';
import type { ToolContentBlock } from '@rdk-moss/contracts/messages.js';
import { pruneHistoricalImages } from '@rdk-moss/context/image-budget.js';
import type {
  ProcessExit,
  ProtectedPathChangeReport,
  ToolResult,
  ToolResultOutcome,
} from './tool-types.js';
import type { SuspendedToolCall } from './tool-suspension.js';
import type { ToolWaitTimeout } from './task-observation.js';

// Moved verbatim to provider/reasoning-policy.ts (T3.2); re-exported to keep
// this module's public surface stable for core consumers.
export { shouldRoundTripAssistantThinking };

export const MAX_STRUCTURED_SIZE = 12_000;

export function structuredContentTruncationNotice(size: number): string {
  return `[structured content truncated: ${size} chars exceeded ${MAX_STRUCTURED_SIZE} limit]`;
}

/** Stored text is authoritative; only legacy structured-only results need a fallback. */
export function modelToolResultText(
  content: string | undefined,
  structuredContent?: ToolContentBlock[],
  structuredContentTruncated?: number
): string {
  if (content !== undefined) {
    if (
      structuredContentTruncated !== undefined &&
      Number.isSafeInteger(structuredContentTruncated) &&
      structuredContentTruncated > MAX_STRUCTURED_SIZE
    ) {
      const notice = structuredContentTruncationNotice(structuredContentTruncated);
      return content ? `${content}\n${notice}` : notice;
    }
    return content;
  }
  return (structuredContent ?? [])
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

function createEmptyUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function pushThinkingIfNeeded(
  out: (PiTextContent | ThinkingContent | PiToolCall)[],
  msg: Message,
  includeThinking: boolean
): void {
  if (!includeThinking) return;
  const joined = msg.thinking?.filter(Boolean).join('\n\n').trim();
  if (!joined) return;
  out.push({
    type: 'thinking',
    thinking: joined,
    thinkingSignature: 'reasoning_content',
  });
}

export function convertMessagesToPi(
  messages: Message[],
  modelInfo: { api: string; provider: string; id: string; reasoning?: unknown }
): PiMessage[] {
  const result: PiMessage[] = [];
  const thinkingMode =
    modelInfo.reasoning !== undefined &&
    modelInfo.reasoning !== null &&
    modelInfo.reasoning !== false &&
    modelInfo.reasoning !== '';

  for (let index = 0; index < messages.length; index += 1) {
    const msg = messages[index];
    if (msg.role === 'user') {
      if (typeof msg.content === 'string') {
        result.push({
          role: 'user',
          content: msg.content,
          timestamp: msg.timestamp,
        });
        continue;
      }

      const userContent: (PiTextContent | PiImageContent)[] = [];
      const flushUserContent = (): void => {
        if (userContent.length === 0) return;
        result.push({
          role: 'user',
          content: [...userContent],
          timestamp: msg.timestamp,
        });
        userContent.length = 0;
      };

      for (const block of msg.content) {
        if (block.type === 'text' && block.text) {
          userContent.push({ type: 'text', text: block.text });
        } else if (block.type === 'image' && block.data && block.mimeType) {
          userContent.push({ type: 'image', data: block.data, mimeType: block.mimeType });
        } else if (block.type === 'tool_result') {
          flushUserContent();
          const textContent = modelToolResultText(
            block.content === undefined
              ? undefined
              : typeof block.content === 'string'
                ? block.content
                : '',
            block.structuredContent,
            block._structuredContentTruncated
          );
          result.push({
            role: 'toolResult',
            toolCallId: block.tool_use_id ?? '',
            toolName: block.name ?? '',
            content: [{ type: 'text', text: textContent }],
            isError: block.is_error ?? false,
            timestamp: msg.timestamp,
          });
          // Tool results are text-only in the provider type. An image a tool
          // observed (read_image) still has to reach the model, so it rides in
          // the user turn right after — the same shape as a pasted image.
          const attachedImages = (block.structuredContent ?? []).filter(
            (item): item is { type: 'image'; data: string; mimeType: string; alt?: string } =>
              item.type === 'image' && typeof item.data === 'string' && Boolean(item.mimeType)
          );
          if (attachedImages.length > 0) {
            result.push({
              role: 'user',
              content: attachedImages.map((image) => ({
                type: 'image' as const,
                data: image.data,
                mimeType: image.mimeType,
              })),
              timestamp: msg.timestamp,
            });
          }
        }
      }
      flushUserContent();
    } else {
      const includeThinking = shouldRoundTripAssistantThinking(messages, index, { thinkingMode });
      if (typeof msg.content === 'string') {
        const parts: (PiTextContent | ThinkingContent)[] = [];
        pushThinkingIfNeeded(parts, msg, includeThinking);
        parts.push({ type: 'text', text: msg.content });
        result.push({
          role: 'assistant',
          content: parts,
          api: modelInfo.api,
          provider: modelInfo.provider,
          model: modelInfo.id,
          usage: createEmptyUsage(),
          stopReason: 'stop',
          timestamp: msg.timestamp,
        });
        continue;
      }

      const piContent: (PiTextContent | ThinkingContent | PiToolCall)[] = [];
      pushThinkingIfNeeded(piContent, msg, includeThinking);
      for (const block of msg.content) {
        if (block.type === 'text' && block.text) {
          piContent.push({ type: 'text', text: block.text });
        } else if (block.type === 'tool_use') {
          piContent.push({
            type: 'toolCall',
            id: block.id ?? '',
            name: block.name ?? '',
            arguments: block.input ?? {},
          });
        }
      }

      result.push({
        role: 'assistant',
        content: piContent,
        api: modelInfo.api,
        provider: modelInfo.provider,
        model: modelInfo.id,
        usage: createEmptyUsage(),
        stopReason: 'stop',
        timestamp: msg.timestamp,
      });
    }
  }

  // B01: the newest images ride along, older ones become a short notice. This is
  // the single place tool-observed images enter provider messages, so the budget
  // is enforced once for loops, sub-agents and replay alike.
  return pruneHistoricalImages(result);
}

/** What one tool call produced, before it is shaped for the model. */
export type ExecuteToolCallOutcome =
  | {
      kind: 'completed';
      suspendedTool?: SuspendedToolCall;
      waitTimeout?: ToolWaitTimeout;
      text: string;
      isError: boolean;
      durationMs: number;
      outcome?: ToolResultOutcome;
      processExit?: ProcessExit;
      verification?: ToolResult['verification'];
      aborted?: { by: 'user' | 'timeout' };
      structuredContent?: ToolContentBlock[];
      error?: ToolResult['error'];
      /** O152 F9b: L3 post-run changes, independent of `text` truncation. */
      protectedPathChanges?: ProtectedPathChangeReport[];
    }
  | {
      kind: 'unknown-tool';
      text: string;
      error?: ToolResult['error'];
    }
  | {
      kind: 'pre-blocked';
      text: string;
      error?: ToolResult['error'];
    }
  | {
      kind: 'hook-blocked';
      text: string;
      error?: ToolResult['error'];
    }
  | {
      kind: 'denied';
      denial?: ToolResult['denial'];
      text: string;
      error?: ToolResult['error'];
    };

export function outcomeToResult(outcome: ExecuteToolCallOutcome): {
  text: string;
  isError: boolean;
  structuredContent?: ToolContentBlock[];
  error?: ToolResult['error'];
  protectedPathChanges?: ProtectedPathChangeReport[];
} {
  switch (outcome.kind) {
    case 'completed':
      return {
        text: outcome.text,
        isError: outcome.isError,
        ...(outcome.structuredContent ? { structuredContent: outcome.structuredContent } : {}),
        ...(outcome.error ? { error: outcome.error } : {}),
        ...(outcome.protectedPathChanges
          ? { protectedPathChanges: outcome.protectedPathChanges }
          : {}),
      };
    case 'unknown-tool':
    case 'pre-blocked':
    case 'hook-blocked':
    case 'denied':
      return {
        text: outcome.text,
        isError: true,
        ...(outcome.error ? { error: outcome.error } : {}),
      };
  }
}
