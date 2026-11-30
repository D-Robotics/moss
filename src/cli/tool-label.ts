/** How a tool call is named on a line: the tool, and the one argument that says which. */
import os from 'node:os';
import path from 'node:path';
import { describeToolCall } from '@rdk-moss/core/task-runtime/runtime.js';
import { clip } from './ui-text.js';

const PATH_TOOLS = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'multi_edit',
  'apply_patch',
  'read_pdf',
  'read_image',
  'device_file_read',
  'device_file_write',
]);

export function compactExecCommand(command: string): string {
  let text = command.trim().replace(/\s+/g, ' ');
  const cdPrefix = /^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*(?:&&|;)\s*/;
  while (cdPrefix.test(text)) text = text.replace(cdPrefix, '');
  return text;
}

function isPathTool(toolName: string): boolean {
  return PATH_TOOLS.has(toolName);
}

function compactToolPath(value: string): string {
  const text = value.replace(/\s+/g, ' ').trim();
  // B285: transcript labels are display text, not OS paths — `Read(src\a.ts)`
  // reads as a typo next to the `/` every doc and keyboard shortcut uses.
  const display = (candidate: string): string => candidate.replace(/\\/g, '/');
  if (!path.isAbsolute(text)) return display(text);
  try {
    const relative = path.relative(process.cwd(), text);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative))
      return display(relative);
  } catch {
    /* a deleted cwd is not a reason to fail a label */
  }
  const home = os.homedir();
  if (home && text.startsWith(`${home}${path.sep}`)) return display(`~${text.slice(home.length)}`);
  return display(text);
}

export function toolLabel(toolName: string, input: Record<string, unknown> = {}): string {
  const display = toolName
    .replace(/_(file|command)$/, '')
    .split('_')
    .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : part))
    .join(' ');
  const command = typeof input.command === 'string' ? input.command : undefined;
  const shown =
    command && toolName.startsWith('exec')
      ? compactExecCommand(command)
      : pick(input, ['file_path', 'path', 'command', 'pattern', 'query', 'goal', 'url', 'metric']);
  if (shown) {
    const compact = command
      ? shown.replace(/\s+/g, ' ').trim()
      : isPathTool(toolName)
        ? compactToolPath(shown)
        : shown.replace(/\s+/g, ' ').trim();
    return `${display}(${clip(compact, 70)})`;
  }
  const summary = describeToolCall(toolName, input).trim();
  // "running" / "reading" with no object says nothing (`Exec(running )`), so a
  // bare label is more honest than empty parens.
  const trivial =
    !summary ||
    summary.toLowerCase() === toolName.replace(/_/g, ' ').toLowerCase() ||
    /^(running|reading|writing|editing|listing|deploying)\s*$/.test(summary);
  return trivial ? display : `${display}(${clip(summary, 70)})`;
}

function pick(input: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = input[key];
    if (typeof value === 'string' && value.trim()) return value;
  }
  return undefined;
}
