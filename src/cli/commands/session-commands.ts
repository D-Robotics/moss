/** Commands over the session and its transcript: checklist, status, runs, export, stop, resume. */

import { stopAllBackgroundProcesses } from '@rdk-moss/core/tools/background-process-registry.js';
import { errorMessage } from '@rdk-moss/foundation/errors.js';

import { isZhLocale as isZh } from '../cli-locale.js';
import { resolveExportOutPath } from '../export-path.js';
import { renderCliStatus } from '../onboarding.js';
import type { CommandSpec } from './command-types.js';
import { pricedUsageLines } from './usage-command.js';

const CHECKLIST_GLYPH: Record<string, string> = {
  pending: '○',
  in_progress: '◐',
  completed: '✓',
};

export const todosCommand: CommandSpec = {
  name: '/todos',
  summary: 'list the checklist the model is tracking (todo_write)',
  run(ctx) {
    const zh = isZh(ctx.locale);
    const todos = ctx.getTodos?.() ?? [];
    if (todos.length === 0) {
      ctx.say(
        'system',
        zh
          ? '还没有清单——模型调用 todo_write 后会显示在这里。'
          : 'No checklist yet — one appears here after the model calls todo_write.'
      );
      return;
    }
    const done = todos.filter((todo) => todo.status === 'completed').length;
    const lines = [
      zh ? `清单 ${done}/${todos.length} 已完成` : `Checklist ${done}/${todos.length} done`,
      ...todos.map(
        (todo, index) =>
          `  ${index + 1}. ${CHECKLIST_GLYPH[todo.status] ?? '○'} ${todo.content}${
            todo.status === 'in_progress' ? (zh ? '（进行中）' : ' (in progress)') : ''
          }`
      ),
    ];
    ctx.say('system', lines.join('\n'));
  },
};

export const statusCommand: CommandSpec = {
  name: '/status',
  summary: 'view model, workspace, and tool state',
  run(ctx, args) {
    ctx.say(
      'system',
      renderCliStatus(ctx.agent, ctx.runtime, { verbose: args.includes('--verbose') })
    );
  },
};

export const runsCommand: CommandSpec = {
  name: '/runs',
  summary:
    'unified run ledger: list | show | export | prune (what ran, how it ended, what is next)',
  async run(ctx, args) {
    const { runRunsCommand } = await import('../runs-command.js');
    const tokens = args.trim() ? args.trim().split(/\s+/) : [];
    const out: string[] = [];
    const err: string[] = [];
    const code = await runRunsCommand(tokens, {
      workspace: ctx.workspace,
      ...(tokens.includes('--json') ? { outputJson: true } : {}),
      output: (stream, text) => {
        (stream === 'stderr' ? err : out).push(text.trimEnd());
      },
    });
    const stdout = out.join('\n').trim();
    const stderr = err.join('\n').trim();
    if (stdout) ctx.say('system', stdout);
    if (stderr) ctx.say('error', stderr);
    if (code !== 0 && !stderr) ctx.say('error', `moss runs exited ${code}`);
  },
};

export const exportCommand: CommandSpec = {
  name: '/export',
  summary: 'export this session to markdown (/export [path])',
  async run(ctx, args) {
    const { countExportableSessionMessages, renderSessionMarkdown } =
      await import('../command-dispatcher.js');
    const { writeFile } = await import('node:fs/promises');
    const pathArg = args.trim() || '';
    try {
      const messages = await ctx.agent.config.sessionStore.loadMessages(ctx.sessionKey);
      if (messages.length === 0) {
        ctx.say('error', 'Nothing to export yet — the session has no messages.');
        return;
      }
      const markdown = renderSessionMarkdown(ctx.sessionKey, messages);
      if (pathArg === '-') {
        process.stdout.write(markdown + '\n');
        return;
      }
      const target = pathArg || `moss-session-${ctx.sessionKey}.md`;
      // B210: like `moss sessions export --out`, `/export <path>` stays inside
      // the workspace instead of writing wherever the path points.
      const resolved = resolveExportOutPath(ctx.workspace, target);
      if ('error' in resolved) {
        ctx.say('error', resolved.error);
        return;
      }
      await writeFile(resolved.absolute, markdown + '\n', 'utf8');
      ctx.say(
        'system',
        `Exported ${countExportableSessionMessages(messages)} message(s) to ${target}. (Use /export - to print, or /export <path> to choose a file.)`
      );
    } catch (err) {
      ctx.say('error', `Could not export session: ${errorMessage(err)}`);
    }
  },
};

export const stopCommand: CommandSpec = {
  name: '/stop',
  aliases: ['/abort'],
  summary: 'stop background processes; Esc or Ctrl+C interrupts the current run',
  run(ctx) {
    const zh = isZh(ctx.locale);
    const requested = stopAllBackgroundProcesses(ctx.sessionKey);
    if (requested.length === 0) {
      ctx.say(
        'system',
        zh
          ? '没有正在运行的后台进程。Esc（或 Ctrl+C）中断当前回复。'
          : 'No background processes running. Esc (or Ctrl+C) interrupts the current run.'
      );
      return;
    }
    ctx.say(
      'system',
      zh
        ? `已请求停止 ${requested.length} 个后台进程：${requested.join(', ')}。当前回复不受影响；Esc 才会中断它。`
        : `Requested a stop for ${requested.length} background process(es): ${requested.join(', ')}. The current run is still going; Esc interrupts it.`
    );
  },
};

export const sessionCommand: CommandSpec = {
  name: '/session',
  summary: 'show this session: id, message count, context use, token usage and cost',
  async run(ctx) {
    const zh = isZh(ctx.locale);
    const config = ctx.agent.config as { model?: string };
    const pad = (label: string): string => `${label}${' '.repeat(Math.max(1, 11 - label.length))}`;
    const lines = [
      zh ? '当前会话' : 'Session',
      `  ${pad(zh ? 'ID' : 'id')}${ctx.sessionKey}`,
      `  ${pad(zh ? '工作区' : 'workspace')}${ctx.workspace}`,
    ];
    if (config.model) lines.push(`  ${pad(zh ? '模型' : 'model')}${config.model}`);
    lines.push(
      `  ${pad(zh ? '消息' : 'messages')}${await ctx.agent.countSessionMessages(ctx.sessionKey)}`
    );
    const context = ctx.getContextUsage?.();
    if (context && context.total > 0) {
      lines.push(
        `  ${pad(zh ? '上下文' : 'context')}${Math.round((context.used / context.total) * 100)}% ${context.used.toLocaleString()} / ${context.total.toLocaleString()} tokens`
      );
    }
    const summary = ctx.getSessionUsage?.();
    if (summary && summary.calls > 0) {
      lines.push(
        `  ${pad(zh ? '模型调用' : 'model calls')}${summary.calls}`,
        `  ${pad(zh ? '输入' : 'input')}${summary.inputTokens.toLocaleString()} tokens`,
        `  ${pad(zh ? '输出' : 'output')}${summary.outputTokens.toLocaleString()} tokens`,
        ...pricedUsageLines(
          ctx,
          summary.slices && summary.slices.length > 0
            ? [...summary.slices]
            : [
                {
                  ...(config.model ? { model: config.model } : {}),
                  inputTokens: summary.inputTokens,
                  outputTokens: summary.outputTokens,
                  cacheReadTokens: summary.cacheReadTokens,
                  cacheCreationTokens: summary.cacheCreationTokens,
                },
              ],
          zh
        )
      );
    } else {
      lines.push(zh ? '  尚无模型调用。' : '  no model calls yet.');
    }
    ctx.say('system', lines.join('\n'));
  },
};
