import fs from 'node:fs';
import type { ToolApprovalRequest } from '@rdk-moss/core/agent/agent-hooks.js';
import { diffLinesForApproval } from '@rdk-moss/foundation/utils/approval-diff.js';
import path from 'node:path';
import { sanitizeSecrets } from '@rdk-moss/foundation/safety/secret-sanitizer.js';
import { uiText } from './cli-locale.js';

export interface ApprovalDetailContext {
  fileChanges?: ToolApprovalRequest['fileChanges'];
  workspaceDir?: string;
  device?: { host: string; user?: string; port?: number } | null;
}

const MAX_DETAIL_LINES = 18;
const MAX_LINE_CHARS = 200;

function cleanLine(line: string): string {
  const stripped = Array.from(sanitizeSecrets(line))
    .filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code === 9 || (code >= 32 && code !== 127);
    })
    .join('');
  return stripped.length > MAX_LINE_CHARS ? `${stripped.slice(0, MAX_LINE_CHARS - 1)}…` : stripped;
}

/**
 * Truncate lines to fit inline detail display (MAX_DETAIL_LINES).
 * Truncated content is replaced with an ellipsis line showing how many lines are hidden.
 */
function capLines(lines: string[], max = MAX_DETAIL_LINES): string[] {
  if (lines.length <= max) return lines;
  const hidden = lines.length - (max - 1);
  return [
    ...lines.slice(0, max - 1),
    uiText(
      `  … (+${hidden} more line${hidden === 1 ? '' : 's'} not shown for inline approval)`,
      `  …（另有 ${hidden} 行未在审批里显示）`
    ),
  ];
}

function editFileDetail(input: Record<string, unknown>): string[] | null {
  const oldString = typeof input.old_string === 'string' ? input.old_string : undefined;
  const newString = typeof input.new_string === 'string' ? input.new_string : undefined;
  if (oldString === undefined || newString === undefined) return null;
  const diff = diffLinesForApproval(oldString, newString);
  if (!diff) return null;
  if (diff.every((line) => line.startsWith('  …'))) return null;
  return diff;
}

/**
 * Generate approval detail lines for write_file tool.
 * Shows a diff if file exists and is not too large; otherwise shows summary.
 *
 * If existing file is too large (more than 400 lines), returns a summary instead of diff:
 *   "overwrite: path (N → M lines; diff not available for large files)"
 */
function writeFileDetail(
  input: Record<string, unknown>,
  ctx: ApprovalDetailContext
): string[] | null {
  const filePath = typeof input.path === 'string' ? input.path : undefined;
  const content = typeof input.content === 'string' ? input.content : undefined;
  if (!filePath || content === undefined) return null;

  let existing: string | null = null;
  if (ctx.workspaceDir) {
    try {
      const resolved = path.resolve(ctx.workspaceDir, filePath);
      // Validate path is within workspace
      if (
        resolved.startsWith(path.resolve(ctx.workspaceDir) + path.sep) ||
        resolved === path.resolve(ctx.workspaceDir)
      ) {
        if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
          existing = fs.readFileSync(resolved, 'utf8');
        }
      }
    } catch {
      existing = null;
    }
  }

  const newLines = content.split('\n');

  // File doesn't exist yet
  if (existing === null) {
    const count = newLines.length;
    return [
      uiText(
        `new file: ${filePath} (${count} line${count === 1 ? '' : 's'})`,
        `新文件：${filePath}（${count} 行）`
      ),
      ...newLines.map((line) => `+ ${line}`),
    ];
  }

  // File exists; try to generate diff
  const existingLines = existing.split('\n');
  const diff = diffLinesForApproval(existing, content);

  if (!diff) {
    // File too large for diff; show summary
    return [
      uiText(
        `overwrite: ${filePath} (${existingLines.length} → ${newLines.length} lines; diff not available for large files)`,
        `覆盖：${filePath}（${existingLines.length} → ${newLines.length} 行；文件过大，无法显示差异）`
      ),
    ];
  }

  // Show diff if there are changes; otherwise indicate no change
  if (diff.every((line) => line.startsWith('  …'))) {
    return [uiText(`no content change: ${filePath}`, `内容无变化：${filePath}`)];
  }

  return [uiText(`overwrite: ${filePath}`, `覆盖：${filePath}`), ...diff];
}

function applyPatchDetail(input: Record<string, unknown>): string[] | null {
  const patch = typeof input.patch === 'string' ? input.patch : undefined;
  if (!patch) return null;
  const body = patch.split('\n').filter((line) => !/^\*\*\* (Begin|End) Patch/.test(line));
  return body.length ? body : null;
}

/**
 * Generate approval detail lines for device-related tools (e.g., ssh_command).
 * Shows target device and command in a compact format.
 */
function deviceDetail(input: Record<string, unknown>, ctx: ApprovalDetailContext): string[] {
  const target = ctx.device
    ? `${ctx.device.user || 'root'}@${ctx.device.host}:${ctx.device.port || 22}`
    : uiText('connected device', '已连接的设备');

  const parts: string[] = [target];

  const command = typeof input.command === 'string' ? input.command : undefined;
  if (command) {
    // Truncate very long commands to fit inline
    const displayCmd = command.length > 100 ? `${command.slice(0, 97)}…` : command;
    parts.push(uiText(`| command: ${displayCmd}`, `| 命令：${displayCmd}`));
  }

  const timeout = typeof input.timeout_ms === 'number' ? input.timeout_ms : undefined;
  if (timeout) {
    parts.push(
      uiText(
        `| timeout: ${Math.round(timeout / 1000)}s`,
        `| 超时：${Math.round(timeout / 1000)} 秒`
      )
    );
  }

  return [parts.join(' ')];
}

/**
 * Build formatted detail lines for tool approval display.
 *
 * Generates visual summary of what a tool will do based on side effect class and tool name.
 * Calls specialized detail generators (deviceDetail, diffLinesForApproval, etc.) which return:
 * - Null: no details available for this tool
 * - Empty array: tool matches but has no relevant inputs
 * - Lines: formatted strings ready for display
 *
 * All lines are:
 * - Sanitized (secrets removed)
 * - Truncated at MAX_LINE_CHARS characters with ellipsis
 * - Capped at MAX_DETAIL_LINES total (excess lines replaced with "… +N more lines" marker)
 *
 * @param toolName - Tool identifier (e.g., 'edit_file', 'apply_patch', 'ssh_command')
 * @param sideEffect - Side effect class (readonly, local_write, device_mutation, etc.)
 * @param input - Tool input parameters
 * @param ctx - Approval detail context (workspace path, connected device)
 * @returns Formatted lines ready for display in approval prompt
 */
export function buildApprovalDetailLines(
  toolName: string,
  sideEffect: string,
  input: Record<string, unknown>,
  ctx: ApprovalDetailContext = {}
): string[] {
  let lines: string[] | null = null;

  // Dispatch to tool-specific detail generator
  if (ctx.fileChanges?.length) {
    lines = ctx.fileChanges.flatMap((change) => [
      change.source ? change.source + ' → ' + change.path : change.kind + ' ' + change.path,
      ...(change.diff?.split('\n') ?? []),
    ]);
  } else if (sideEffect === 'device_mutation') {
    lines = deviceDetail(input, ctx);
  } else if (toolName === 'edit_file') {
    lines = editFileDetail(input);
  } else if (toolName === 'write_file') {
    lines = writeFileDetail(input, ctx);
  } else if (toolName === 'apply_patch') {
    lines = applyPatchDetail(input);
  } else if (toolName === 'exec') {
    // B192: a command that needs approval is shown in full (wrapped by the
    // dialog), not clipped to the 80-char subject. Long `&&` chains used to
    // read "… && dif…" with no way to see what would run.
    const command = typeof input.command === 'string' ? input.command : '';
    if (command.trim()) lines = command.split('\n').map((line) => `$ ${line}`);
  }

  if (!lines || lines.length === 0) return [];

  // Sanitize, truncate, and cap all detail lines
  return capLines(lines.map(cleanLine));
}
