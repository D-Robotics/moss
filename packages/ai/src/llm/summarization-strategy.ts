/**
 * One adapter from an `LLMProvider` to the compaction `SummarizeFn`.
 *
 * The two `SummarizationStrategy` factories that used to live here had no
 * caller in the repo. They were still reachable from the SDK through
 * `src/index.ts`, so they advertised a strategy layer that nothing implemented:
 * `compactHistoryIfNeeded` is called directly by the loop and by `/compact`,
 * and the provider-server path was never wired. Removing them is a breaking
 * SDK change, noted in the commit that did it.
 */
import type { SummarizeFn } from '@rdk-moss/contracts/compaction.js';
import type { LLMProvider } from './llm-provider.js';

export function createSummarizeFnFromLlmProvider(params: {
  provider: Pick<LLMProvider, 'complete'>;
  model: string;
}): SummarizeFn {
  return async (request) => {
    const response = await params.provider.complete({
      model: params.model,
      systemPrompt: request.system,
      messages: [{ role: 'user', content: request.userPrompt }],
      maxTokens: request.maxTokens,
      abortSignal: request.abortSignal,
    });
    return response.content
      .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
      .map((block) => block.text)
      .join('');
  };
}
