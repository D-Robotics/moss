/** Commands that report what this install is: capabilities, doctor, changelog, debug. */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isZhLocale as isZh } from '../cli-locale.js';
import { resolveConfigDir } from '../config-env.js';
import { probeDoctorModelPing } from '../doctor-model-ping.js';
import { renderCliSessionDoctor } from '../onboarding.js';
import { findMossPackageRoot } from '../update-command.js';
import type { CommandSpec } from './command-types.js';

export const capabilitiesCommand: CommandSpec = {
  name: '/capabilities',
  summary: 'one screen for tools/skills/commands/agents/hooks/MCP/devices (read-only)',
  async run(ctx, args) {
    const { runCapabilitiesCommand } = await import('../capabilities-command.js');
    const tokens = args.trim() ? args.trim().split(/\s+/) : [];
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCapabilitiesCommand(tokens, {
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
    if (code !== 0 && !stderr) ctx.say('error', `moss capabilities exited ${code}`);
  },
};

export const doctorCommand: CommandSpec = {
  name: '/doctor',
  summary: 'health-check model, egress, and config in this session',
  async run(ctx) {
    const report = renderCliSessionDoctor(ctx.agent, ctx.runtime);
    const llm = ctx.agent.config.llmProvider;
    const secrets: string[] = [];
    const configuredKey = ctx.runtime?.config?.apiKey;
    if (typeof configuredKey === 'string' && configuredKey) secrets.push(configuredKey);
    const ping = await probeDoctorModelPing({
      model: ctx.agent.config.model ?? '',
      ...(llm && typeof llm.complete === 'function' ? { provider: llm } : {}),
      secrets,
    });
    ctx.say('system', `${report}\n${ping}`);
  },
};

/** The top of a changelog: `## Unreleased` when it is there, then the newest release. */
export function changelogExcerpt(text: string, maxLines = 24): string {
  const out: string[] = [];
  let left = maxLines;
  for (const part of text.split(/^## /m).slice(1, 3)) {
    const [title, ...body] = part.split('\n');
    const lines = body.filter((line) => line.trim() !== '');
    const shown = lines.slice(0, Math.max(0, left));
    out.push(`## ${(title ?? '').trim()}`, ...shown);
    left -= shown.length;
    if (shown.length < lines.length) {
      out.push(`  … ${lines.length - shown.length} more line(s) in CHANGELOG.md`);
    }
    if (left <= 0) break;
  }
  return out.join('\n');
}

export const changelogCommand: CommandSpec = {
  name: '/changelog',
  summary: 'show what changed in this version',
  run(ctx) {
    const zh = isZh(ctx.locale);
    const file = path.join(findMossPackageRoot(fileURLToPath(import.meta.url)), 'CHANGELOG.md');
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      text = '';
    }
    if (text.trim() === '') {
      ctx.say(
        'system',
        zh
          ? '这个安装里没有 CHANGELOG.md。更新记录见 https://github.com/D-Robotics/moss/blob/main/CHANGELOG.md'
          : 'This install has no CHANGELOG.md. The history is at https://github.com/D-Robotics/moss/blob/main/CHANGELOG.md'
      );
      return;
    }
    ctx.say('system', changelogExcerpt(text));
  },
};

export const debugCommand: CommandSpec = {
  name: '/debug',
  summary: 'write the session messages and the screen lines to a log file',
  async run(ctx) {
    const zh = isZh(ctx.locale);
    const config = ctx.agent.config as { model?: string; provider?: string };
    const rows = ctx.getRenderedRows?.() ?? [];
    const messages = ctx.agent.projectedConversation(ctx.sessionKey);
    const dir = path.join(resolveConfigDir(), 'debug');
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(dir, `moss-debug-${stamp}.log`);
    fs.writeFileSync(
      file,
      `${[
        'moss debug log',
        `time      ${new Date().toISOString()}`,
        `session   ${ctx.sessionKey}`,
        `workspace ${ctx.workspace}`,
        `model     ${config.model ?? ''}`,
        `provider  ${config.provider ?? ''}`,
        '',
        `== session messages (${messages.length}) ==`,
        JSON.stringify(messages, null, 2),
        '',
        `== screen lines (${rows.length}) ==`,
        ...rows,
      ].join('\n')}\n`,
      { mode: 0o600 }
    );
    ctx.say(
      'system',
      zh
        ? `已写入 ${file}（${messages.length} 条消息，${rows.length} 行屏幕内容）。分享前请先检查，里面可能有提示词、工具输出和文件内容。`
        : `wrote ${file} (${messages.length} messages, ${rows.length} screen lines). Review it before sharing: it can hold prompts, tool output and file contents.`
    );
  },
};
