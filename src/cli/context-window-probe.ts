import type { MossAgent } from '@rdk-moss/core';
import { deriveMaxOutputTokens } from './agent-runtime.js';
import { resolveContextTokensForModel } from './model-catalog.js';
import type { ResolvedCliConfig } from './config-types.js';
import type { StartupTiming } from './startup-timing.js';

export function contextWindowSection(tokens: number): string {
  return `Context window: ${tokens} tokens`;
}

/** How long the startup probe may take before the run keeps what it has. */
export const STARTUP_CONTEXT_PROBE_TIMEOUT_MS = 1_500;

/**
 * Ask the provider for the context window at startup, when there is something
 * to refine: the window is still the `unprobed` assumption, or a dated catalog
 * value. A live answer replaces it in the resolved configuration and in the
 * agent, and re-derives the output cap unless the user pinned it. Best effort:
 * a provider without a usable `/models` leaves the window as it was.
 */
export async function probeContextWindowAtStartup(params: {
  resolvedConfig: ResolvedCliConfig;
  agent: Pick<MossAgent, 'config'>;
  startupTiming: StartupTiming;
}): Promise<void> {
  const { resolvedConfig, agent, startupTiming } = params;
  if (
    !['unprobed', 'catalog'].includes(resolvedConfig.contextTokensSource) ||
    !resolvedConfig.baseUrl
  ) {
    return;
  }
  try {
    const probed = await resolveContextTokensForModel({
      model: resolvedConfig.model,
      baseUrl: resolvedConfig.baseUrl,
      ...(resolvedConfig.apiKey ? { apiKey: resolvedConfig.apiKey } : {}),
      ...(resolvedConfig.provider ? { provider: String(resolvedConfig.provider) } : {}),
      timeoutMs: STARTUP_CONTEXT_PROBE_TIMEOUT_MS,
    });
    if (probed.source === 'provider-api') {
      agent.config.contextTokens = probed.contextTokens;
      resolvedConfig.contextTokens = probed.contextTokens;
      (resolvedConfig as { contextTokensSource: string }).contextTokensSource = 'provider-api';
      // Re-derive maxTokens from the freshly-probed window, unless the user pinned
      // agent.maxOutputTokens explicitly.
      if (resolvedConfig.maxOutputTokens === undefined) {
        const derived = deriveMaxOutputTokens(probed.contextTokens, resolvedConfig.model);
        if (derived) agent.config.maxTokens = derived;
      }
    }
  } catch {
    // Best-effort: keep the window the run already has; doctor surfaces the source.
  } finally {
    startupTiming.mark('probe');
  }
}
