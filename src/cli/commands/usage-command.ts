/** `/usage`: what this session cost, at the configured prices. */

import { isZhLocale as isZh } from '../cli-locale.js';
import { loadCliConfigFile } from '../config-file.js';
import {
  type UsageSlice,
  pricingOverridesFromConfig,
  configuredBaseUrl,
  quoteUsage,
  priceSourceLine,
  formatCostEstimate,
  unknownPriceMessage,
} from '../model-pricing.js';
import type { CommandContext, CommandSpec } from './command-types.js';

/** The priced lines of `slices`. `/usage` and `/session` print the same ones. */
export function pricedUsageLines(ctx: CommandContext, slices: UsageSlice[], zh: boolean): string[] {
  let overrides = {};
  try {
    overrides = pricingOverridesFromConfig(loadCliConfigFile().config.pricing);
  } catch {
    overrides = {};
  }
  const baseUrl = configuredBaseUrl(ctx.agent.config as { baseUrl?: string }, ctx.runtime);
  const quote = quoteUsage(slices, {
    overrides,
    env: process.env,
    ...(baseUrl ? { baseUrl } : {}),
    ...(ctx.agent.config.model ? { fallbackModel: ctx.agent.config.model } : {}),
  });
  if (quote.amount !== null && quote.currency) {
    const source = priceSourceLine(quote, zh);
    return [
      `  ${zh ? '费用' : 'cost'}        ${formatCostEstimate(quote.amount, quote.currency, zh)}`,
      ...(source ? [`  ${source}`] : []),
    ];
  }
  return [`  ${unknownPriceMessage(quote.unknownModel ?? ctx.agent.config.model, zh)}`];
}

export const usageCommand: CommandSpec = {
  name: '/usage',
  aliases: ['/cost', '/stats'],
  summary: 'show cumulative token usage for this session',
  run(ctx) {
    const zh = isZh(ctx.locale);
    const summary = ctx.getSessionUsage?.();
    if (!summary) {
      ctx.say(
        'system',
        zh
          ? '本会话还没有可统计的模型调用。发送一条消息后再运行 /usage。'
          : 'No model calls recorded in this session yet. Send a message, then run /usage.'
      );
      return;
    }
    if (summary.calls === 0) {
      ctx.say(
        'system',
        zh
          ? '本会话还没有可统计的模型调用。发送一条消息后再运行 /usage。'
          : 'No model calls recorded in this session yet. Send a message, then run /usage.'
      );
      return;
    }
    const promptTotal = summary.inputTokens + summary.cacheReadTokens + summary.cacheCreationTokens;
    const cacheHitPct =
      promptTotal > 0 ? Math.round((summary.cacheReadTokens / promptTotal) * 100) : 0;
    const lines = [
      zh ? '本会话累计用量' : 'Session usage',
      `  ${zh ? '模型调用' : 'model calls'}   ${summary.calls}`,
      `  ${zh ? '输入' : 'input'}        ${summary.inputTokens.toLocaleString()} tokens`,
      `  ${zh ? '输出' : 'output'}       ${summary.outputTokens.toLocaleString()} tokens`,
      `  ${zh ? '缓存读' : 'cache read'}  ${summary.cacheReadTokens.toLocaleString()} tokens`,
      `  ${zh ? '缓存写' : 'cache new'}  ${summary.cacheCreationTokens.toLocaleString()} tokens`,
      `  ${zh ? '提示词合计' : 'prompt total'} ${promptTotal.toLocaleString()} tokens (${zh ? '含缓存' : 'incl. cache'})`,
      `  ${zh ? '缓存命中率' : 'cache hit'}   ${cacheHitPct}% ${zh ? '（缓存读占提示词比例）' : '(cache read share of prompt tokens)'}`,
      ...(summary.ttftMsAvg !== undefined
        ? [`  ${zh ? '首 token' : 'ttft'}        ${summary.ttftMsAvg}ms ${zh ? '（平均）' : 'avg'}`]
        : []),
      ...(summary.tokensPerSecond !== undefined
        ? [`  ${zh ? '输出速率' : 'output'}      ~${summary.tokensPerSecond} tok/s`]
        : []),
      ...(summary.turnGapMsAvg !== undefined
        ? [
            `  ${zh ? '轮间隔' : 'turn gap'}    ${summary.turnGapMsAvg}ms ${zh ? '（平均，工具结束→下次调用）' : 'avg (last activity → next call)'}`,
          ]
        : []),
    ];
    if (summary.spanMs > 0) {
      lines.push(`  ${zh ? '时间跨度' : 'span'}       ${(summary.spanMs / 1000).toFixed(0)}s`);
    }
    const slices: UsageSlice[] =
      summary.slices && summary.slices.length > 0
        ? [...summary.slices]
        : [
            {
              ...(ctx.agent.config.model ? { model: ctx.agent.config.model } : {}),
              inputTokens: summary.inputTokens,
              outputTokens: summary.outputTokens,
              cacheReadTokens: summary.cacheReadTokens,
              cacheCreationTokens: summary.cacheCreationTokens,
            },
          ];
    lines.push(...pricedUsageLines(ctx, slices, zh));
    lines.push(
      zh
        ? '  提示：用量为会话内存累计，重启会话后从零开始。'
        : '  Note: usage accumulates in memory for this session; it resets when the session restarts.'
    );
    ctx.say('system', lines.join('\n'));
  },
};
