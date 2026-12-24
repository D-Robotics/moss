/** `/context`: what is in the window and what it costs. */

import { randomUUID } from 'node:crypto';

import { estimateTokensForText } from '@rdk-moss/context/tokens.js';
import { hiddenToolNames } from '@rdk-moss/core/agent/session-tool-offer.js';
import {
  shouldLeanToolDescriptions,
  buildProviderToolDeclarations,
} from '@rdk-moss/core/loop/agent-loop-context-prep.js';
import { errorMessage } from '@rdk-moss/foundation/errors.js';

import { isZhLocale as isZh } from '../cli-locale.js';
import { reportedModelMatchesConfigured } from '../model-resolution.js';
import type { ContextUsageSnapshot } from '../usage-display.js';
import type { CommandSpec } from './command-types.js';

export const contextCommand: CommandSpec = {
  name: '/context',
  summary: 'show usage, list context sources, or correct a source',
  async run(ctx, args) {
    const zh = isZh();
    try {
      if (args.trim() === 'unsettled') {
        const rows = ctx.agent.listUnsettledContextInvocations(ctx.sessionKey);
        if (!rows)
          throw new Error('Set MOSS_CONTEXT_ENGINE=versioned to inspect dispatched operations');
        ctx.say(
          'system',
          rows.map(({ id, tool }) => `${id}  ${tool}`).join('\n') || 'No unresolved mutations.'
        );
        return;
      }
      if (/^reconcile(?:\s|$)/.test(args.trim())) {
        const match = /^reconcile\s+(\S+)\s+([\s\S]+)$/.exec(args.trim());
        if (!match) throw new Error('Usage: /context reconcile <invocation-id> <observed outcome>');
        if (!ctx.agent.reconcileContextInvocation(ctx.sessionKey, match[1]!, match[2]!))
          throw new Error('No unsettled mutation matches that invocation ID');
        ctx.say('system', zh ? '已记录该操作的核对结果。' : 'Invocation outcome recorded.');
        return;
      }
      if (args.trim() === 'claims') {
        const claims = ctx.agent.listContextClaims(ctx.sessionKey);
        if (!claims) throw new Error('Set MOSS_CONTEXT_ENGINE=versioned to inspect context claims');
        ctx.say(
          'system',
          claims
            .slice(-30)
            .map(
              ({ id, status, text, sourceIds }) =>
                `${id}  ${status}  ${text}  [${sourceIds.join(', ')}]`
            )
            .join('\n') || 'No context claims yet.'
        );
        return;
      }
      if (args.trim() === 'sources') {
        const sources = await ctx.agent.listContextSources(ctx.sessionKey);
        if (!sources) throw new Error('Set MOSS_CONTEXT_ENGINE=versioned to inspect context sources');
        ctx.say(
          'system',
          sources
            .slice(-30)
            .map(
              ({ id, origin, message }) =>
                `${id}  ${origin}  ${(typeof message.content === 'string' ? message.content : JSON.stringify(message.content)).replace(/\s+/g, ' ').slice(0, 120)}`
            )
            .join('\n') || 'No context sources yet.'
        );
        return;
      }
      if (/^correct(?:\s|$)/.test(args.trim())) {
        const match = /^correct\s+(\S+)\s+([\s\S]+)$/.exec(args.trim());
        if (!match) throw new Error('Usage: /context correct <source-id> <correction>');
        const result = await ctx.agent.correctContext(ctx.sessionKey, {
          id: randomUUID(),
          targetId: match[1]!,
          text: match[2]!,
        });
        ctx.say(
          'system',
          zh
            ? `纠错已保存（上下文版本 ${result.revision}）。下一轮会重新构建上下文。`
            : `Correction saved (context revision ${result.revision}). The next turn will rebuild its context.`
        );
        return;
      }
      const msgs = await ctx.agent.config.sessionStore.loadMessages(ctx.sessionKey);
      const tokens = msgs.reduce((n, m) => {
        const content = (m as { content?: unknown }).content;
        const text = typeof content === 'string' ? content : content ? JSON.stringify(content) : '';
        return n + estimateTokensForText(text);
      }, 0);
      const windowTokens = ctx.agent.config.contextTokens ?? 200_000;
      const reported = ctx.getContextUsage?.();
      const usage: ContextUsageSnapshot = reported ?? {
        used: tokens,
        total: windowTokens,
        source: 'estimated',
      };
      const pct = Math.min(100, Math.round((usage.used / usage.total) * 100));
      const usagePrefix = usage.source === 'estimated' ? '~' : '';
      const fmt = (n: number) => n.toLocaleString();
      // The fill bar (A11.81): the share of the window is a shape, not just a
      // number — one glance answers "how much headroom is left".
      const barWidth = 24;
      const filled = Math.min(
        barWidth,
        pct > 0 ? Math.max(1, Math.round((pct / 100) * barWidth)) : 0
      );
      const bar = `${'█'.repeat(filled)}${'░'.repeat(barWidth - filled)}`;
      // Per-category breakdown with the numbers moss can compute honestly:
      // the system prompt (built and estimated right here), saved messages,
      // the free remainder, and the compaction reserve (A11.82's buffer).
      let systemPromptTokens: number | undefined;
      try {
        systemPromptTokens = estimateTokensForText(ctx.agent.buildSystemPrompt({}) as string);
      } catch {
        systemPromptTokens = undefined;
      }
      const reserveTokens = ctx.agent.config.compactionSettings?.reserveTokens ?? 20_000;
      const freeTokens = Math.max(0, usage.total - usage.used);
      // B227/B283: an unprobed window is the 1M default, not a measured
      // size; say so here too (the status row shows `ctx ~N%`).
      const windowSource = (ctx.agent.config as { contextTokensSource?: string })
        .contextTokensSource;
      // `1,000k` reads worse than `1M`; keep the note human.
      const windowLabel =
        usage.total >= 1_000_000
          ? `${Number((usage.total / 1_000_000).toFixed(1))}M`
          : `${Math.round(usage.total / 1000).toLocaleString()}k`;
      const windowNote =
        windowSource === 'unprobed'
          ? [
              zh
                ? `  window     未探测，按默认 ${windowLabel} 假设（真实窗口可能更小；/model 可探测精确值）`
                : `  window     unprobed — assuming ${windowLabel} default (may be smaller; /model probes the real value)`,
            ]
          : [];
      const detailLines =
        usage.source === 'provider'
          ? [
              `  source     provider-reported (latest model call)`,
              `  input      ${(usage.inputTokens ?? 0).toLocaleString()}`,
              `  cache read ${(usage.cacheReadTokens ?? 0).toLocaleString()}`,
              `  cache new  ${(usage.cacheCreationTokens ?? 0).toLocaleString()}`,
            ]
          : ['  source     local estimate from saved message content'];
      const compactions = ctx.getCompactionHistory?.() ?? [];
      const compactionLines: string[] = [];
      if (compactions.length > 0) {
        compactionLines.push(
          `  compactions ${compactions.length} this session (last ${Math.min(5, compactions.length)}):`
        );
        for (const c of compactions.slice(-5)) {
          const before = c.tokensBefore;
          const after = c.tokensAfter;
          const ratio =
            before !== undefined && after !== undefined && before > 0
              ? ` → ${after.toLocaleString()} (${Math.round((after / before) * 100)}%)`
              : '';
          compactionLines.push(
            `    ${new Date(c.ts).toLocaleTimeString()}  ${before !== undefined ? before.toLocaleString() : '?'} tokens${ratio} · dropped ${c.droppedMessages}` +
              (c.keptToolNames !== undefined ? ` · kept ${c.keptToolNames} tool(s)` : '')
          );
        }
      }
      // What the tools cost: every turn pays for these declarations, and the
      // lean/full decision (flag or small window) changes the number, so report
      // the same choice the loop will make instead of a fixed estimate.
      const offeredTools = ctx.agent.offeredTools?.() ?? [];
      const leanSurface = shouldLeanToolDescriptions({ contextWindowTokens: windowTokens });
      const toolDeclarations = buildProviderToolDeclarations(offeredTools, {
        contextWindowTokens: windowTokens,
      });
      const toolTokens = toolDeclarations.reduce(
        (n, declaration) =>
          n +
          estimateTokensForText(declaration.description) +
          estimateTokensForText(JSON.stringify(declaration.parameters)),
        0
      );

      const hiddenTools = hiddenToolNames();
      const hiddenLine =
        hiddenTools.size > 0
          ? [`  experiment hidden  ${[...hiddenTools].join(', ')} (MOSS_HIDE_TOOLS)`]
          : [];
      const configuredModel = ctx.agent.config.model ?? '';
      const reportedModel = ctx.agent.reportedModel();
      const modelLine =
        reportedModel &&
        configuredModel &&
        !reportedModelMatchesConfigured(configuredModel, reportedModel)
          ? `configured ${configuredModel}, gateway reported ${reportedModel}`
          : configuredModel;
      ctx.say(
        'system',
        [
          'Context window',
          `  ${bar} ${pct}%`,
          `  usage      ${usagePrefix}${fmt(usage.used)} / ${fmt(usage.total)} tokens`,
          '  by category',
          ...(systemPromptTokens !== undefined
            ? [`    system prompt  ~${fmt(systemPromptTokens)}`]
            : []),
          `    messages       ~${fmt(tokens)} (${msgs.length} saved)`,
          `    free           ${fmt(freeTokens)}`,
          `    compact keep   ${fmt(reserveTokens)} (auto-compact reserve)`,
          ...detailLines,
          ...windowNote,
          ...compactionLines,
          `  tools      ~${fmt(toolTokens)} tokens (${toolDeclarations.length} declared, ${
            leanSurface ? 'lean' : 'full'
          } descriptions)`,
          ...hiddenLine,
          `  model      ${modelLine}`,
        ].join('\n')
      );
    } catch (err) {
      ctx.say('error', `Could not read context: ${errorMessage(err)}`);
    }
  },
};
