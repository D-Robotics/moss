import { isZhLocale as isZh } from '../cli-locale.js';
import type { CommandSpec, CommandContext } from './command-types.js';
import { contextCommand } from './context-command.js';
import {
  changelogCommand,
  debugCommand,
  capabilitiesCommand,
  doctorCommand,
} from './diagnostic-commands.js';
import { initCommand } from './init-command.js';
import { modeCommand, planCommand } from './interaction-mode-commands.js';
import { trustCommand, untrustCommand, permissionsCommand } from './permission-commands.js';
import { thinkingCommand, languageCommand, styleCommand } from './preference-commands.js';
import { reviewCommand } from './review-command.js';
import {
  sessionCommand,
  todosCommand,
  statusCommand,
  runsCommand,
  stopCommand,
  exportCommand,
} from './session-commands.js';
import { agentsCommand, skillsCommand, mcpCommand } from './tool-source-commands.js';
import { usageCommand } from './usage-command.js';

const COMMANDS: readonly CommandSpec[] = [
  thinkingCommand,
  sessionCommand,
  changelogCommand,
  debugCommand,
  todosCommand,
  statusCommand,
  runsCommand,
  capabilitiesCommand,
  doctorCommand,
  languageCommand,
  trustCommand,
  untrustCommand,
  agentsCommand,
  reviewCommand,
  permissionsCommand,
  modeCommand,
  planCommand,
  initCommand,
  stopCommand,
  contextCommand,
  skillsCommand,
  mcpCommand,
  usageCommand,
  styleCommand,
  exportCommand,
];

export interface RegistryMatch {
  spec: CommandSpec;
  args: string;
}

export function findRegistryCommand(
  input: string,
  customCommands: readonly CommandSpec[] = []
): RegistryMatch | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith('/')) return null;
  const head = trimmed.split(/\s+/, 1)[0];
  const spec =
    COMMANDS.find(
      (command) => command.name === head || command.aliases?.includes(head as `/${string}`)
    ) ?? customCommands.find((command) => command.name === head);
  if (!spec) return null;
  const args = trimmed.slice(head.length).trim();
  if (spec.requiresArgs && args.length === 0) return null;
  return { spec, args };
}

export async function runRegistryCommand(
  input: string,
  ctx: CommandContext,
  customCommands: readonly CommandSpec[] = []
): Promise<boolean> {
  const match = findRegistryCommand(input, customCommands);
  if (!match) return false;
  await match.spec.run(ctx, match.args);
  return true;
}

export function unknownSlashCommandLines(
  input: string,
  options: { suggestion?: string | null; suggestions?: readonly string[]; locale?: string } = {}
): string[] {
  const zh = isZh(options.locale);
  const head = input.trim().split(/\s+/, 1)[0] ?? input.trim();
  const suggestions = (options.suggestions ?? (options.suggestion ? [options.suggestion] : []))
    .map((item) => item.trim())
    .filter((item) => item.length > 0)
    .slice(0, 3);
  const lines = [zh ? `未知命令：${head}` : `unknown command "${head}"`];
  if (suggestions.length > 0) {
    lines.push(
      zh ? `是想输入 ${suggestions.join('、')} 吗？` : `Did you mean ${suggestions.join(', ')}?`
    );
  }
  lines.push(zh ? '输入 /help 查看全部命令。' : 'Type /help for available commands.');
  lines.push(
    zh
      ? '提示：以 / 开头的输入是 CLI 命令，不会发给模型。想让模型处理这句话，去掉行首的 / 重新发送。'
      : 'Note: "/" input is a CLI command and never reaches the model. To let the model handle it, resend without the leading "/".'
  );
  return lines;
}
