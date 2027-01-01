/**
 * Compaction for sub-agent runs.
 *
 * A child loop used to get `prepareCompaction: async () => ({})`, so it never
 * compacted: a long child grew until the provider rejected the request, and the
 * run reported whatever error came back. Children now use the same summarizer
 * and keep policy as the parent, over their own in-memory transcript.
 *
 * The child has a `StreamFunction`, not an `LLMProvider`, so the summarize
 * adapter collects one streamed answer into text. The summary request is a
 * single user message with no tools, which is also how the stage recognizes it.
 */
import { compactHistoryIfNeeded, type SummarizeFn } from '@rdk-moss/context/compaction.js';
import type { AssistantMessage, Model, StreamFunction } from '@rdk-moss/ai/provider/pi-ai-types.js';
import type { Message } from '@rdk-moss/contracts/messages.js';

/** One-shot text answer from the same stream function the loop uses. */
export function summarizeFromStreamFn(
  streamFn: StreamFunction,
  modelDef: Model,
  ceiling = Infinity
): SummarizeFn {
  return async (request) => {
    const stream = streamFn(
      modelDef,
      {
        systemPrompt: request.system,
        messages: [{ role: 'user', content: request.userPrompt, timestamp: Date.now() }],
      },
      {
        maxTokens: Math.min(request.maxTokens ?? 4096, ceiling),
        ...(request.abortSignal ? { signal: request.abortSignal } : {}),
      }
    );
    const message: AssistantMessage = await stream.result();
    return message.content.map((part) => (part.type === 'text' ? part.text : '')).join('');
  };
}

export interface ChildCompactionParams {
  messages: Message[];
  summarize: SummarizeFn;
  contextWindowTokens: number;
  systemPrompt: string;
  forceCompaction?: boolean;
  includeThinking?: boolean;
  skipLlmCompaction?: boolean;
  abortSignal?: AbortSignal;
}

/**
 * The `prepareCompaction` payload the loop understands. `messages` is the
 * child's live transcript; the summary message replaces the compacted prefix
 * in the loop's write-back path.
 */
export async function compactChildHistory(params: ChildCompactionParams): Promise<{
  summary?: string;
  summaryMessage?: Message;
}> {
  const result = await compactHistoryIfNeeded({
    summarize: params.summarize,
    messages: params.messages,
    contextWindowTokens: params.contextWindowTokens,
    systemPrompt: params.systemPrompt,
    ...(params.forceCompaction ? { forceCompaction: true } : {}),
    ...(params.includeThinking ? { includeThinking: true } : {}),
    ...(params.skipLlmCompaction ? { skipLlmCompaction: true } : {}),
    ...(params.abortSignal ? { abortSignal: params.abortSignal } : {}),
  });
  return {
    ...(result.summary ? { summary: result.summary } : {}),
    ...(result.summaryMessage ? { summaryMessage: result.summaryMessage } : {}),
  };
}
