/** Summary function the context compaction layer calls through a provider port. */
export type SummarizeFn = (params: {
  system: string;
  userPrompt: string;
  maxTokens: number;
  abortSignal?: AbortSignal;
}) => Promise<string>;
