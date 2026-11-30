/** `/mode` and `/plan`: how much the agent does before it asks. */

import {
  getCliInteractionMode,
  formatCliInteractionModeLabel,
  parseCliInteractionMode,
  setCliInteractionMode,
} from '../approval.js';
import { isZhLocale as isZh } from '../cli-locale.js';
import { workspaceWriteLimit } from '../workspace-write-copy.js';
import type { CommandSpec } from './command-types.js';

export const modeCommand: CommandSpec = {
  name: '/mode',
  summary: 'show or set interaction mode: manual | accept-edits | plan | full',
  run(ctx, args) {
    const zh = isZh(ctx.locale);
    const token = args.trim();
    if (!token || token === 'status' || token === 'show') {
      const mode = getCliInteractionMode();
      const label = formatCliInteractionModeLabel(mode, zh);
      ctx.say(
        'system',
        zh
          ? [
              `当前交互模式：${label}`,
              '  /mode manual        正常编码（逐次审批写操作与设备变更）',
              '  /mode accept-edits  自动通过本文件夹内的文件编辑；终端命令仍需确认（-p 下会被拦下）',
              '  /mode plan          只读规划（不执行写操作）',
              '  /mode full          完全访问：跳过询问，仅 deny 规则与硬拦截生效（默认）',
              '  快捷键：Shift+Tab（TUI）在四种模式间循环',
              `  ${workspaceWriteLimit(true)}`,
            ].join('\n')
          : [
              `Interaction mode: ${label}`,
              '  /mode manual        normal coding (approve mutations one by one)',
              '  /mode accept-edits  auto-approve file edits in this folder; shell commands still ask (blocked in -p)',
              '  /mode plan          read-only planning (block mutations)',
              '  /mode full          skip prompts — only deny rules and hard blocks apply (default)',
              '  Shortcut: Shift+Tab (TUI) cycles manual / accept-edits / plan / full',
              `  ${workspaceWriteLimit(false)}`,
            ].join('\n')
      );
      return;
    }
    const next = parseCliInteractionMode(token);
    if (!next) {
      ctx.say(
        'error',
        zh
          ? '用法：/mode [manual|accept-edits|plan|full]（default 为 manual 别名）'
          : 'Usage: /mode [manual|accept-edits|plan|full] (default is a manual alias)'
      );
      return;
    }
    setCliInteractionMode(next);
    ctx.setInteractionMode?.(next);
    const label = formatCliInteractionModeLabel(next, zh);
    ctx.say(
      'system',
      zh
        ? next === 'plan'
          ? `已切换到${label}：只读探索与规划；写文件/副作用命令会被拦截。规划完成后用 /mode manual 退出（TUI 里也可用 Shift+Tab）。`
          : next === 'acceptEdits'
            ? `已切换到${label}：工作区内文件工具编辑自动通过。${workspaceWriteLimit(true)} shell 变更仍会确认。`
            : next === 'full'
              ? `已切换到${label}：跳过询问，deny 规则与危险命令拦截仍生效。`
              : `已切换到${label}：正常编码，写操作与设备变更逐次确认。`
        : next === 'plan'
          ? `Switched to ${label}: explore and plan read-only; file/side-effect tools are blocked. Leave with /mode manual (or Shift+Tab in the TUI) when ready to implement.`
          : next === 'acceptEdits'
            ? `Switched to ${label}: workspace file-tool edits auto-approve. ${workspaceWriteLimit(false)} Shell mutations still prompt.`
            : next === 'full'
              ? `Switched to ${label}: prompts are skipped; deny rules and dangerous-command blocks still apply.`
              : `Switched to ${label}: normal coding; mutations and device changes confirm one by one.`
    );
  },
};

export const planCommand: CommandSpec = {
  name: '/plan',
  summary: 'enter plan mode; /plan <description> starts planning immediately',
  run(ctx, args) {
    const zh = isZh(ctx.locale);
    setCliInteractionMode('plan');
    ctx.setInteractionMode?.('plan');
    ctx.say(
      'system',
      zh
        ? '已进入 plan 模式：只读规划。退出：/mode manual（TUI 里也可用 Shift+Tab），或 /permissions。'
        : 'Plan mode: read-only planning. Leave with /mode manual (or Shift+Tab in the TUI), or /permissions.'
    );
    const description = args.trim();
    if (!description) return;
    if (ctx.submitPrompt) ctx.submitPrompt(description);
    else ctx.prefillInput(description);
  },
};
