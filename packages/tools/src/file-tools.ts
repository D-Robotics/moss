import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  fileMutation,
  stageTextFile,
  stageMove,
  previewChange,
  type FileMutation,
} from './file-mutation.js';
import { FULL_FILE_HEADER } from '@rdk-moss/contracts/file-read-observation.js';
import type { Tool, ToolContext, FileChangePreview } from '@rdk-moss/core/tools/tool-types.js';
import { ErrorCode, wrapAsMoss } from '@rdk-moss/foundation/errors.js';
import { atomicWriteBytes } from '@rdk-moss/foundation/utils/atomic-write.js';
import {
  decodeTextBytes,
  encodeTextBytes,
  hasUtf16Bom,
  type TextEncoding,
} from '@rdk-moss/foundation/utils/text-encoding.js';
import {
  fileState,
  fileVersion,
  type WorkspaceFileContext,
  findSimilarFileName,
  safePath,
  toolError,
  withLineNumbers,
  FILE_UNCHANGED_STUB,
  FILE_UNCHANGED_TRUNCATED_STUB,
} from './tool-helpers.js';
import { wouldTruncateToolOutput } from '@rdk-moss/context/tool-output-truncate.js';
import {
  presentToolOutput,
  redactedPlaceholderEditError,
  redactedPlaceholderWriteError,
} from '@rdk-moss/foundation/safety/tool-output-redact.js';
import { isMossCredentialPath, resolveReadPath } from '@rdk-moss/foundation/safety/read-scope.js';
import { editEntryPath } from '@rdk-moss/foundation/safety/sandbox-paths.js';
import { normalizeEditBatch } from '@rdk-moss/core/tools/tool-pipeline.js';

/**
 * Lines of a text file where a trailing newline ends the last line instead of
 * starting an empty one. `split('\n')` said a three-line file had four, so a
 * plain read showed a phantom empty line and `offset 4` returned it as if it
 * existed (`wc -l` says 3).
 */
function contentLines(content: string): string[] {
  const lines = content.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/** Strip read_file-style line-number prefixes the model often pastes back. */
export function stripLineNumberPrefixes(s: string): string {
  return s.replace(/^[ \t]*\d{1,6}\t/gm, '');
}

export function stripTrailingWhitespacePerLine(s: string): string {
  return s.split('\n').map(stripEnd).join('\n');
}

const stripEnd = (line: string) => line.replace(/[ \t]+$/g, '');

export function normalizeEditQuotes(s: string): string {
  return s.replace(/[\u2018\u2019\u201A\u201B]/g, "'").replace(/[\u201C\u201D\u201E\u201F]/g, '"');
}

/**
 * Compact unified-style preview for edit_file / multi_edit results so the
 * transcript always shows what changed (CC/Codex visibility), independent of
 * whether the UI expands tool inputRaw.
 * @internal exported for tests
 */
export function formatCompactEditPreview(
  oldString: string,
  newString: string,
  maxLines = 12
): string {
  const before = String(oldString ?? '');
  const after = String(newString ?? '');
  if (before === after && !before.includes('\n')) return '';
  const lines: string[] = ['--- change preview ---'];
  const half = Math.max(1, Math.ceil(maxLines / 2));
  for (const [sign, label, text] of [
    ['-', 'removed', before],
    ['+', 'added', after],
  ] as const) {
    const parts = text.split('\n');
    for (const line of parts.slice(0, half)) lines.push(`${sign} ${line}`);
    if (parts.length > half) lines.push(`${sign} … (${parts.length - half} more ${label} lines)`);
  }
  return lines.join('\n');
}

function matchingLines(
  content: string,
  needle: string[],
  multiple: boolean,
  normalize: (line: string) => string
) {
  const lines = content.split('\n');
  const offsets = [0];
  for (const line of lines) offsets.push(offsets.at(-1)! + line.length + 1);
  const matches = [];
  for (let i = 0; i <= lines.length - needle.length; i++) {
    if (needle.every((line, j) => normalize(lines[i + j]!) === line)) {
      matches.push({ start: offsets[i]!, end: offsets[i + needle.length]! - 1 });
      if (!multiple && matches.length === 2) break;
    }
  }
  return matches;
}

/**
 * Find multi-line windows whose trailing-whitespace-stripped form equals the
 * stripped needle. Returns character offsets into the original content.
 */
export function findTrailingWsMatches(
  content: string,
  needle: string,
  allowMultiple: boolean
): Array<{ start: number; end: number }> {
  return matchingLines(content, needle.split('\n').map(stripEnd), allowMultiple, stripEnd);
}

/**
 * Indentation-tolerant match: a unique window of consecutive lines whose
 * leading/trailing whitespace is stripped on both sides. Models routinely send
 * `old_string` that differs only in indentation (nested blocks copied from a
 * different depth); exact/quote/trailing-ws modes all miss that and the turn is
 * wasted. Only a UNIQUE window counts, so this can never edit the wrong site.
 * Returns ranges over the ORIGINAL content plus the indentation of the matched
 * first line, which the caller reapplies to `new_string`.
 */
export function findIndentMatches(
  content: string,
  needle: string,
  allowMultiple: boolean
): Array<{ start: number; end: number; indent: string }> {
  const lines = needle.split('\n').map((line) => line.trim());
  if (!lines.at(-1)) lines.pop();
  if (!lines.some(Boolean)) return [];
  return matchingLines(content, lines, allowMultiple, (line) => line.trim()).map(
    ({ start, end }) => ({
      start,
      end,
      indent: /^[ \t]*/.exec(content.slice(start))?.[0] ?? '',
    })
  );
}

/**
 * Reapply the matched block's first-line indentation to a replacement block.
 * The matched span already consumed the original indentation (it starts at the
 * beginning of the line), so EVERY line of the replacement needs it back.
 */
export function reindentReplacement(newStr: string, indent: string): string {
  if (!indent) return newStr;
  return newStr
    .split('\n')
    .map((line) => (line.trim() === '' ? line : indent + line))
    .join('\n');
}

/** Score lines for closest-match hints when old_string is missing. */
export function findClosestLineHints(content: string, needle: string, maxHints = 3): string[] {
  const probe = stripLineNumberPrefixes(needle)
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length >= 4);
  if (!probe) return [];
  const lines = content.split('\n');
  const scored: Array<{ score: number; line: number; text: string }> = [];
  const probeLower = probe.toLowerCase();
  for (let i = 0; i < lines.length; i++) {
    const textLine = lines[i] ?? '';
    const trimmed = textLine.trim();
    if (!trimmed) continue;
    let score = 0;
    if (trimmed === probe) score = 100;
    else if (trimmed.includes(probe) || probe.includes(trimmed)) score = 80;
    else if (trimmed.toLowerCase().includes(probeLower)) score = 60;
    else {
      const tokens = probeLower.split(/[^a-z0-9_$]+/i).filter((t) => t.length >= 4);
      const hit = tokens.filter((t) => trimmed.toLowerCase().includes(t)).length;
      if (hit === 0) continue;
      score = Math.min(50, hit * 15);
    }
    if (score > 0 && trimmed.length >= 4)
      scored.push({ score, line: i + 1, text: textLine.slice(0, 160) });
  }
  scored.sort((a, b) => b.score - a.score || a.line - b.line);
  const out: string[] = [];
  const seen = new Set<number>();
  for (const s of scored) {
    if (seen.has(s.line)) continue;
    seen.add(s.line);
    out.push(`  L${s.line}: ${s.text}`);
    if (out.length >= maxHints) break;
  }
  return out;
}

/** Largest file `read_file` loads. Above this a turn risks dying on memory. */
const READ_MAX_FILE_BYTES = 50 * 1024 * 1024;

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Offset of the first NUL byte in the first 8 KB, or null for text. Git and
 * ripgrep use the same heuristic; a tool that promises text must not hand the
 * model bytes it decoded as garbage.
 */
function binaryOffset(buf: Buffer): number | null {
  const limit = Math.min(buf.length, 8192);
  for (let i = 0; i < limit; i += 1) {
    if (buf[i] === 0) return i;
  }
  return null;
}

function readRangeKey(input: { offset?: unknown; limit?: unknown }): string {
  const hasRange = input.offset !== undefined || input.limit !== undefined;
  if (!hasRange) return 'full';
  const start = Math.max(1, Math.floor(Number(input.offset) || 1));
  const limit = input.limit !== undefined ? Math.max(0, Math.floor(Number(input.limit))) : 'end';
  return `${start}:${limit}`;
}

/** Complete, fresh workspace text. Pin a write receipt's version to verify readback. */
export async function readWorkspaceFile(
  displayPath: string,
  ctx: WorkspaceFileContext,
  expectedVersion?: string,
  maxBytes = READ_MAX_FILE_BYTES
) {
  try {
    const filePath = await safePath(displayPath, ctx.workspaceDir, ctx.fileWriteRoots);
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0)
      throw new Error('Expected a nonnegative byte limit.');
    const limit = Math.min(maxBytes, READ_MAX_FILE_BYTES);
    const handle = await fs.open(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    let raw: Buffer;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > limit)
        throw new Error(`Expected a regular text file up to ${formatBytes(limit)}.`);
      // Read at most one byte beyond the measured size. A concurrent append
      // must not bypass the host limit or turn a partial read into permission.
      const buffer = Buffer.allocUnsafe(stat.size + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset !== stat.size) throw new Error('Workspace file changed during read.');
      raw = buffer.subarray(0, offset);
    } finally {
      await handle.close();
    }
    const version = fileVersion(raw);
    if (expectedVersion !== undefined && version !== expectedVersion)
      throw new Error('Workspace file version changed.');
    const { text: content, encoding } = decodeTextBytes(raw);
    if (content.includes('\0') || !encodeTextBytes(content, encoding).equals(raw))
      throw new Error('Expected losslessly decodable workspace text.');
    if (
      isMossCredentialPath(filePath) ||
      presentToolOutput({
        toolName: 'read_file',
        input: { path: filePath },
        text: content,
        workspaceDir: ctx.workspaceDir,
      }) !== content
    )
      throw new Error('Cannot provide a complete read of a protected or redacted file.');
    const state = fileState(ctx);
    await state.recordFileState(filePath, 'full', false, version);
    state.markFullReadTruncation(filePath, 'full', false);
    // The host saw the body. The model has not seen it yet.
    state.markReadContextDropped(filePath);
    return { path: displayPath, content, encoding, version };
  } catch (err) {
    throw wrapAsMoss(err, ErrorCode.TOOL_EXECUTION_FAILED);
  }
}

export const readFileTool: Tool = {
  name: 'read_file',
  description:
    'Read a workspace file. Page large files with offset (1-based line) and limit. ' +
    'Full reads start with [full file]. Only paged and truncated reads include line numbers and tabs. Keep these prefixes out of edits. ' +
    'An unchanged re-read returns a short stub. Paths outside the workspace are still read; secret-like values are removed. ' +
    'Not for directories (list_directory), images or screenshots (read_image), or finding unknown matches across files (search_code).',
  metadata: {
    leanDescription: 'Read source. Offset/limit adds line numbers. Not for directories.',
    classification: { singleCallExempt: true, discovery: true },
    maxResultTokens: 10_000,
    truncationHint: 'the dropped region is not in context — re-read only it with offset/limit',
    sideEffectClass: 'readonly',
    planMode: 'allow',
    // O122: execute() must run so a full re-read registers (its own unchanged stub saves tokens).
    noReplay: true,
    freshObservation: true,
  },
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to workspace root' },
      offset: {
        type: 'number',
        description: '1-based line number to start reading from (default: start of file)',
      },
      limit: {
        type: 'number',
        description: 'Maximum number of lines to read from `offset` (default: to end of file)',
      },
    },
    required: ['path'],
  },
  async execute(input, ctx) {
    try {
      const filePath = resolveReadPath(String(input.path ?? ''), ctx.workspaceDir);
      const rangeKey = readRangeKey(input);
      // Claude Code FileRead parity: skip re-dumping an unchanged window — but
      // only when the earlier body actually survived the output budget.
      const state = fileState(ctx);
      const reuse = await state.readReuseState(filePath, rangeKey);
      const report = ctx.reportExecutionFacts;
      if (reuse !== 'miss') {
        report?.({ target: String(input.path), version: state.recordedVersion(filePath) });
        return reuse === 'fresh' ? FILE_UNCHANGED_STUB : FILE_UNCHANGED_TRUNCATED_STUB;
      }
      const stat = await fs.stat(filePath);
      if (stat.isDirectory()) {
        const shown = String(input.path ?? '').trim() || 'the workspace root';
        return (
          `Error: ${shown} is a directory, not a file. ` +
          'Use list_directory to see what is in it.'
        );
      }
      if (stat.size > READ_MAX_FILE_BYTES) {
        // Loading a huge log whole is how a turn dies of memory instead of
        // answering. Text paging still loads the file, so point at a reader.
        return (
          `Error: ${String(input.path ?? '')} is ${formatBytes(stat.size)} — larger than ` +
          `read_file loads (${formatBytes(READ_MAX_FILE_BYTES)}). ` +
          'Use exec with head/tail/sed -n to read a slice, or search_code to find the region.'
        );
      }
      const raw = await fs.readFile(filePath);
      const binaryAt = hasUtf16Bom(raw) ? null : binaryOffset(raw);
      if (binaryAt !== null) {
        // Serving NUL-laden bytes as text showed a PNG as one line of "PNG":
        // the model reads that as the file's content.
        return (
          `Error: ${String(input.path ?? '')} is binary (NUL byte at offset ${String(binaryAt)}). ` +
          'read_file returns text — use exec (file, xxd -l 256) or device_file_read to inspect it.'
        );
      }
      const { text: content } = decodeTextBytes(raw);
      const hasRange = rangeKey !== 'full';
      const lines = hasRange ? contentLines(content) : undefined;
      const start = Math.max(1, Math.floor(Number(input.offset) || 1));
      if (lines && start > lines.length) {
        return (
          `Error: offset ${start} is past the end of ${String(input.path ?? '')} ` +
          `(${lines.length} line(s)). Use offset 1–${lines.length}.`
        );
      }
      const result = (() => {
        if (lines) {
          const count =
            input.limit !== undefined
              ? Math.max(1, Math.floor(Number(input.limit)) || 1)
              : lines.length;
          const slice = lines.slice(start - 1, start - 1 + count);
          const end = Math.min(lines.length, start - 1 + count);
          let body = slice.join('\n');
          let note = '';
          if (body.length > 100_000) {
            const shown = String(input.path ?? '');
            // `offset`/`limit` count lines, so they cannot narrow one line.
            note = body.slice(0, 100_000).includes('\n')
              ? `\n\n[... truncated range, total ${body.length} chars]`
              : `\n\n[... truncated inside a single ${body.length}-char line — offset/limit cannot split a line; read a slice with exec: cut -c 1-2000 ${JSON.stringify(shown)}]`;
            body = body.slice(0, 100_000);
          }
          return `[lines ${start}-${end} of ${lines.length}]\n${withLineNumbers(body, start)}${note}`;
        }
        if (content.length > 100_000) {
          const shown = String(input.path ?? '');
          const note = content.slice(0, 100_000).includes('\n')
            ? `\n\n[... truncated, total ${content.length} chars — pass offset/limit to page through the rest]`
            : `\n\n[... truncated inside a single ${content.length}-char line — offset/limit cannot split a line; read a slice with exec: cut -c 1-2000 ${JSON.stringify(shown)}]`;
          return withLineNumbers(content.slice(0, 100_000)) + note;
        }
        // Keep source copyable and distinguish content from tool errors and unchanged stubs.
        return FULL_FILE_HEADER + content;
      })();
      // Record against the raw body size; credential paths are redacted below
      // so an unchanged re-read still short-circuits on disk state.
      const truncated =
        (!hasRange && content.length > 100_000) ||
        wouldTruncateToolOutput('read_file', result, ctx.contextWindowTokens);
      const version = fileVersion(raw);
      await state.recordFileState(filePath, rangeKey, truncated, version);
      state.markFullReadTruncation(filePath, rangeKey, truncated);
      report?.({ target: String(input.path), version });
      // O105: defense in depth — even a direct execute (no agent post-hook)
      // must not return Moss credential plaintext. Same path as presentToolOutput.
      if (isMossCredentialPath(filePath)) {
        return presentToolOutput({
          toolName: 'read_file',
          input: { path: String(input.path ?? '') },
          text: result,
          workspaceDir: ctx.workspaceDir,
        });
      }
      return result;
    } catch (err) {
      if (
        (err as NodeJS.ErrnoException).code === 'ENOENT' ||
        /ENOENT|no such file/i.test(String(err))
      ) {
        const display = String(input.path ?? '');
        const similar = await findSimilarFileName(display, ctx.workspaceDir);
        const hint = similar ? ` Did you mean \`${similar}\`?` : '';
        return `Error: file not found: ${display}.${hint}`;
      }
      throw toolError('Error reading file', err);
    }
  },
};

const relatedFiles = 'Prefer one apply_patch for related files.';

export const writeFileTool: Tool = {
  name: 'write_file',
  description:
    'Create or overwrite one complete workspace file, creating parent directories. Read an existing target first. Not for a local replacement (edit_file). ' +
    relatedFiles,
  metadata: {
    leanDescription: 'Write one whole file. Read before overwriting. ' + relatedFiles,
    promptGuidelines: [
      'After a successful file write or edit, do not re-read merely to confirm the write. Run the changed behavior.',
    ],
    classification: { singleCallExempt: true, fileMutation: true },
    maxResultTokens: 10_000,
    sideEffectClass: 'local_write',
    planMode: 'requires_user_confirmation',
  },
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to workspace root' },
      content: { type: 'string', description: 'Content to write' },
    },
    required: ['path', 'content'],
  },
  ...fileMutation(async (input, ctx) => {
    try {
      const displayPath = String(input.path ?? '');
      if (!displayPath.trim()) {
        return 'Error: write_file needs a path. Nothing was written.';
      }
      const filePath = await safePath(displayPath, ctx.workspaceDir, ctx.fileWriteRoots);
      const stale = await fileState(ctx).staleWriteError(filePath, displayPath);
      if (stale) return `Error: ${stale}`;

      // Existing files: require prior read so full rewrites cannot bypass
      // surgical-edit thrash guards (Claude Code FileWrite parity).
      let existed = false;
      let isDirectory = false;
      try {
        isDirectory = (await fs.stat(filePath)).isDirectory();
        existed = true;
      } catch {
        existed = false;
      }
      // A directory exists, so it fell through the prior-read gate — whose
      // advice (read it, then retry) can never succeed: read_file refuses a
      // directory. Say what the path is instead of sending the model on that
      // loop.
      if (isDirectory) {
        return (
          `Error: ${displayPath} is a directory, not a file. Nothing was written. ` +
          'Pass a file path inside it (e.g. a file name after the slash).'
        );
      }
      if (existed) {
        const unread = await fileState(ctx).requirePriorReadError(filePath, displayPath, {
          toolName: 'write_file',
          workspaceDir: ctx.workspaceDir,
        });
        if (unread) {
          return (
            `Error: ${unread} ` +
            'For surgical changes prefer edit_file/multi_edit; use write_file only for intentional full rewrites after reading.'
          );
        }
      }
      if (existed) {
        const truncated = fileState(ctx).truncatedOverwriteError(filePath, displayPath);
        if (truncated) return `Error: ${truncated}`;
      }

      const contentStrEarly = String(input.content ?? '');
      let originalBody: string | null = null;
      // Keep the file's own encoding: rewriting a UTF-16 config as UTF-8 is a
      // silent format change even when the text is identical.
      let encoding: TextEncoding = 'utf8';
      if (existed) {
        const decoded = decodeTextBytes(await fs.readFile(filePath));
        originalBody = decoded.text;
        encoding = decoded.encoding;
      }
      const redactedWrite = redactedPlaceholderWriteError(originalBody, contentStrEarly);
      if (redactedWrite) return `Error: ${redactedWrite}`;

      // A parent path is a file (`f.txt/x`): the sandbox walk lstat fails here
      // with a raw ENOTDIR. The outer catch names the caller's path instead.
      return {
        files: [stageTextFile(displayPath, originalBody, contentStrEarly, encoding)],
        commit: async () => {
          await fs.mkdir(path.dirname(filePath), { recursive: true });
          await fs.writeFile(filePath, encodeTextBytes(contentStrEarly, encoding), {
            flag: existed ? 'w' : 'wx',
          });
          const contentLines = contentStrEarly.split('\n');
          const previewLines = contentLines.slice(0, 12).map((l) => `+ ${l}`);
          if (contentLines.length > 12) {
            previewLines.push(`+ … (${contentLines.length - 12} more lines)`);
          }
          const preview =
            contentStrEarly.length > 0 ? `\n--- write preview ---\n${previewLines.join('\n')}` : '';
          return `Successfully wrote ${contentStrEarly.length} chars to ${displayPath}.${preview}`;
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOTDIR') {
        return (
          `Error: cannot create ${String(input.path ?? '')} — a parent path is a file, not a directory. ` +
          'Nothing was written.'
        );
      }
      throw toolError('Error writing file', err);
    }
  }),
};

export type PreciseEditMatchMode = 'exact' | 'quotes' | 'trailing-ws' | 'indent';

export interface PreciseEditRequest {
  oldString: string;
  newString: string;
  replaceAll?: boolean;
}

export interface PreciseEditSuccess {
  ok: true;
  content: string;
  occurrences: number;
  matchMode: PreciseEditMatchMode;
}

export interface PreciseEditFailure {
  ok: false;
  error: string;
  /**
   * Why the match failed. `ambiguous` means the text exists at several sites
   * and nothing was written — the caller keeps prior-read credit because the
   * file is unchanged. `not-found` means the content no longer matches.
   */
  reason?: 'invalid' | 'not-found' | 'ambiguous';
}

/**
 * Core surgical-edit matcher shared by edit_file and multi_edit.
 * Handles quote normalization and
 * trailing-whitespace-tolerant multi-line windows.
 */
export function applyPreciseEditToContent(
  content: string,
  request: PreciseEditRequest
): PreciseEditSuccess | PreciseEditFailure {
  const oldStr = String(request.oldString ?? '');
  let newStr = String(request.newString ?? '');
  if (oldStr === '') {
    return {
      ok: false,
      reason: 'invalid',
      error: 'old_string is empty. Use write_file to create a new file or replace an entire file.',
    };
  }
  if (oldStr === newStr) {
    return {
      ok: false,
      reason: 'invalid',
      error: 'old_string and new_string are identical — nothing to change.',
    };
  }

  // A numeric column followed by a tab can be real data. Strip gutters
  // for diagnostic hints only, never from the match or replacement.
  let matchMode: PreciseEditMatchMode = 'exact';

  const collectSubstringRanges = (
    haystack: string,
    needle: string
  ): Array<{ start: number; end: number }> => {
    const out: Array<{ start: number; end: number }> = [];
    let pos = 0;
    for (;;) {
      const idx = haystack.indexOf(needle, pos);
      if (idx === -1) break;
      out.push({ start: idx, end: idx + needle.length });
      pos = idx + needle.length;
      // One hit is not enough to know the match is unique. Stop at two so the
      // not-unique error fires instead of silently editing the first match.
      if (!request.replaceAll && out.length >= 2) break;
    }
    return out;
  };

  function findRanges(text: string, needle: string) {
    const exact = collectSubstringRanges(text, needle);
    if (exact.length) return exact;
    const normalized = normalizeEditQuotes(text);
    const quoted = normalizeEditQuotes(needle);
    if (normalized !== text || quoted !== needle) {
      const matches = collectSubstringRanges(normalized, quoted);
      if (matches.length) {
        matchMode = 'quotes';
        return matches;
      }
    }
    const matches = findTrailingWsMatches(text, needle, Boolean(request.replaceAll));
    if (matches.length) matchMode = 'trailing-ws';
    return matches;
  }
  let ranges = findRanges(content, oldStr);

  // Match an LF view only after all three modes miss the original bytes.
  if (!ranges.length && (content.includes('\r\n') || oldStr.includes('\r\n'))) {
    const view = projectCrLf(content);
    ranges = findRanges(view.lf, oldStr.replace(/\r\n/g, '\n')).map(({ start, end }) =>
      originalRange(view.starts, content.length, start, end)
    );
  }

  // Indentation-tolerant fallback: the text exists but at a different depth.
  let indentPrefix = '';
  if (ranges.length === 0) {
    const indentMatches = findIndentMatches(content, oldStr, Boolean(request.replaceAll));
    if (indentMatches.length > 0) {
      ranges = indentMatches.map(({ start, end }) => ({ start, end }));
      matchMode = 'indent';
      indentPrefix = indentMatches[0]!.indent;
      if (indentPrefix) newStr = reindentReplacement(newStr, indentPrefix);
    }
  }

  if (ranges.length === 0) {
    const hints = findClosestLineHints(content, oldStr);
    const hintBlock =
      hints.length > 0
        ? `\nNearby matches (line numbers are not source):\n${hints.join('\n')}`
        : '';
    return {
      ok: false,
      reason: 'not-found',
      error:
        'old_string not found. The text must match exactly — including indentation — and must not include ' +
        "read_file's line-number prefixes.\n" +
        'Next step (required): call `read_file` on this path again, copy the exact current text into ' +
        '`old_string`, then retry `edit_file`. Do not retry the same old_string — the file contents ' +
        '(or your memory of them) no longer match.' +
        hintBlock,
    };
  }
  if (ranges.length > 1 && !request.replaceAll) {
    // Qoder's Edit.allow_multiple answers "which of these N did you mean"
    // before touching the file. Moss answers the same question in the failure:
    // name the sites, then give the three ways out. Nothing is written here, so
    // the caller keeps prior-read credit.
    const lineNumbers = ranges
      .map((r) => content.slice(0, Math.max(0, r.start)).split('\n').length)
      .sort((a, b) => a - b);
    const shown = lineNumbers.slice(0, 10).join(', ');
    const more = lineNumbers.length > 10 ? `, … (${lineNumbers.length - 10} more)` : '';
    return {
      ok: false,
      reason: 'ambiguous',
      error:
        `old_string is not unique (${ranges.length} matches, lines ${shown}${more}); no file was written.\n` +
        `Disambiguate: add the surrounding lines so it matches once, pass replace_all: true to replace all ${ranges.length} ` +
        'matches, or send one edits[] entry per site with distinct context.',
    };
  }

  const ordered = [...ranges].sort((a, b) => b.start - a.start);
  let updated = content;
  for (const r of ordered) {
    const inserted = withSpanEnding(newStr, replacementEnding(content, r.start, r.end));
    updated = updated.slice(0, r.start) + inserted + updated.slice(r.end);
  }
  return { ok: true, content: updated, occurrences: ranges.length, matchMode };
}

/** Map `\r\n` to one `\n`. `starts[i]` is the original offset where `lf[i]` begins. */
function projectCrLf(content: string): { lf: string; starts: number[] } {
  const starts: number[] = [];
  let lf = '';
  for (let i = 0; i < content.length; i += 1) {
    starts.push(i);
    if (content[i] === '\r' && content[i + 1] === '\n') {
      lf += '\n';
      i += 1;
    } else {
      lf += content[i] ?? '';
    }
  }
  return { lf, starts };
}

function originalRange(
  starts: number[],
  contentLength: number,
  start: number,
  end: number
): { start: number; end: number } {
  return {
    start: starts[start] ?? contentLength,
    end: end >= starts.length ? contentLength : (starts[end] ?? contentLength),
  };
}

function lineEndingForSpan(span: string): '\n' | '\r\n' | null {
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < span.length; i += 1) {
    if (span[i] === '\r' && span[i + 1] === '\n') {
      crlf += 1;
      i += 1;
    } else if (span[i] === '\n') {
      lf += 1;
    }
  }
  if (crlf === 0 && lf === 0) return null;
  return crlf >= lf ? '\r\n' : '\n';
}

/** EOL of the line that contains `index` (the break after that line, if any). */
function lineEndingOfLine(content: string, index: number): '\n' | '\r\n' | null {
  let lineStart = 0;
  for (let i = index - 1; i >= 0; i -= 1) {
    if (content[i] === '\n') {
      lineStart = i + 1;
      break;
    }
  }
  for (let i = lineStart; i < content.length; i += 1) {
    if (content[i] === '\r' && content[i + 1] === '\n') return '\r\n';
    if (content[i] === '\n') return '\n';
  }
  return null;
}

/**
 * Ending the replacement must use. Majority inside the matched span when the
 * span itself contains newlines; otherwise the ending of the line it sits on.
 */
function replacementEnding(content: string, start: number, end: number): '\n' | '\r\n' | null {
  return lineEndingForSpan(content.slice(start, end)) ?? lineEndingOfLine(content, start);
}

function withSpanEnding(text: string, ending: '\n' | '\r\n' | null): string {
  if (ending === '\r\n') return text.replace(/\r?\n/g, '\r\n');
  if (ending === '\n') return text.replace(/\r\n/g, '\n');
  return text;
}

/** Input shape shared by `edit_file`, `edit_file.edits[]` and the `multi_edit` alias. */
const EDIT_ENTRY_SCHEMA = {
  type: 'object',
  properties: {
    path: { type: 'string', description: 'File path relative to workspace root' },
    old_string: {
      type: 'string',
      description: 'Exact target text. Unique by default.',
    },
    new_string: { type: 'string', description: 'Replacement text' },
    replace_all: {
      type: 'boolean',
      description: 'Replace every occurrence in this file (default false)',
    },
  },
  required: ['path', 'old_string', 'new_string'],
};

async function loadEditableFile(
  filePath: string,
  displayPath: string,
  ctx: ToolContext,
  toolName: string,
  index?: number
) {
  const prefix = index === undefined ? 'Error: ' : `Error: edits[${index}] `;
  try {
    const { text: content, encoding } = decodeTextBytes(await fs.readFile(filePath));
    const state = fileState(ctx);
    const error =
      (await state.staleWriteError(filePath, displayPath)) ||
      (await state.requirePriorReadError(filePath, displayPath, {
        toolName,
        workspaceDir: ctx.workspaceDir,
      }));
    return error ? prefix + error : { filePath, displayPath, content, original: content, encoding };
  } catch (err) {
    switch ((err as NodeJS.ErrnoException).code) {
      case 'ENOENT':
        return (
          prefix +
          `file does not exist: ${displayPath}. Use write_file ${index === undefined ? 'to create it' : 'first'}.`
        );
      case 'EISDIR':
        return (
          prefix +
          `${displayPath} is a directory, not a file. Nothing was changed.` +
          (index === undefined ? ' Use list_directory to see what is in it.' : '')
        );
      default:
        throw err;
    }
  }
}
/**
 * Stage every replacement in memory before writing any file. The final
 * atomic rename is per file. Both edit_file and multi_edit use this path.
 */
async function applyEditBatch(
  input: Record<string, unknown>,
  ctx: ToolContext,
  toolName: string,
  steps?: FileChangePreview[]
): Promise<string | FileMutation> {
  try {
    const raw: unknown[] = Array.isArray(input.edits) ? input.edits : [];
    if (raw.length === 0) return 'Error: edits array is empty.';
    // Direct SDK calls can bypass the loop's input validation.
    const batch = normalizeEditBatch(input);
    if (typeof batch === 'string') return `Error: ${batch}`;
    if (raw.length > 40)
      return `Error: too many edits (max 40). Split into smaller ${toolName} batches.`;

    // Load each unique file once; apply edits in order into memory.
    type FileBuf = Exclude<Awaited<ReturnType<typeof loadEditableFile>>, string>;
    const buffers = new Map<string, FileBuf>();
    let previous: FileBuf | undefined;
    const summaries: string[] = [];
    const spans: (PreciseEditRequest & { start: number; end: number; delta: number })[] = [];

    for (let i = 0; i < raw.length; i++) {
      const item = raw[i] as Record<string, unknown>;
      const displayPath = editEntryPath(item, input.path);
      if (!displayPath) return `Error: edits[${i}].path is required.`;
      // The parameter alias pass only rewrites top-level keys. Honor the
      // equivalent nested names without coercing missing values to deletions.
      const {
        old_string: oldStr = item.old_str,
        new_string: newStr = item.new_str,
        replace_all: replaceAll = false,
      } = item;
      // Only an explicit empty string requests deletion. A missing replacement
      // must stop the whole proposal before it reaches the approval boundary.
      if (typeof oldStr !== 'string' || typeof newStr !== 'string')
        return `Error: edits[${i}] requires string old_string and new_string.`;
      if (typeof replaceAll !== 'boolean') return `Error: edits[${i}].replace_all must be boolean.`;

      const filePath =
        steps && previous?.displayPath === displayPath
          ? previous.filePath
          : await safePath(displayPath, ctx.workspaceDir, ctx.fileWriteRoots);
      let buf = buffers.get(filePath);
      if (!buf) {
        const loaded = await loadEditableFile(filePath, displayPath, ctx, toolName, i);
        if (typeof loaded === 'string') return loaded;
        buf = loaded;
        buffers.set(filePath, buf);
      }
      previous = buf;

      const result = applyPreciseEditToContent(buf.content, {
        oldString: oldStr,
        newString: newStr,
        replaceAll,
      });
      if (!result.ok) {
        if (steps) return result.error; // A speculative preview cannot revoke read credit.
        if (result.reason === 'not-found' || result.reason === 'ambiguous') {
          fileState(ctx).markReadContextDropped(filePath);
          if (buf.content !== buf.original) {
            return (
              `Error: edits[${i}] on ${displayPath}: old_string ` +
              (result.reason === 'not-found' ? 'not found' : 'is not unique') +
              ' after earlier edits in this batch. No files were written (all-or-nothing).\n' +
              'Call read_file for the original text. Rebuild the batch in order or split overlapping edits into separate calls.'
            );
          }
        }
        const missExtra =
          result.reason === 'not-found' || result.reason === 'ambiguous'
            ? ''
            : '\nNext step: call `read_file` on this path and retry with exact current text.';
        return (
          `Error: edits[${i}] on ${displayPath}: ${result.error}${missExtra}\n` +
          'No files were written (all-or-nothing).'
        );
      }
      const redactedEdit = redactedPlaceholderEditError(oldStr, newStr);
      if (redactedEdit) {
        return (
          `Error: edits[${i}] on ${displayPath}: ${redactedEdit}\n` +
          'No files were written (all-or-nothing).'
        );
      }
      if (steps) {
        // An ordered batch may edit newly inserted text. Separate calls can
        // share a review only when each has its own exact original span.
        const start = buf.original.indexOf(oldStr);
        const end = start + oldStr.length;
        if (
          replaceAll ||
          result.matchMode !== 'exact' ||
          start < 0 ||
          start !== buf.original.lastIndexOf(oldStr) ||
          spans.some((s) => s.start < end && start < s.end)
        )
          return 'Dependent edits';
        const offset = spans.reduce((pos, s) => (s.end <= start ? pos + s.delta : pos), start);
        if (
          buf.content.indexOf(oldStr) !== offset ||
          result.content !==
            buf.content.slice(0, offset) + newStr + buf.content.slice(offset + oldStr.length)
        )
          return 'Dependent edits';
        spans.push({
          start,
          end,
          delta: newStr.length - oldStr.length,
          oldString: oldStr,
          newString: newStr,
        });
        // Do not retain a closure over every intermediate file version.
        const step = previewChange(
          stageTextFile(displayPath, buf.content, result.content, buf.encoding),
          ctx,
          true
        );
        if (!step.diff) return 'Incomplete preview';
        steps.push(step);
        buf.content = result.content;
        continue;
      }
      buf.content = result.content;
      const preview = formatCompactEditPreview(oldStr, newStr, 6);
      summaries.push(
        `  [${i + 1}] ${displayPath}: ${result.occurrences} replacement(s) [${result.matchMode}]` +
          (preview ? `\n${preview}` : '')
      );
    }

    // Commit all files only after every edit succeeded.
    const changed = [...buffers.values()].filter((buf) => buf.content !== buf.original);
    if (steps && changed.length === 1) {
      // Also reject changes whose replacement creates another edit's anchor.
      const file = changed[0]!;
      let reversed = file.original;
      for (const span of spans.reverse()) {
        const result = applyPreciseEditToContent(reversed, span);
        if (!result.ok || result.matchMode !== 'exact') return 'Order-dependent edits';
        reversed = result.content;
      }
      if (reversed !== file.content) return 'Order-dependent edits';
    }
    return {
      files: changed.map((buf) =>
        stageTextFile(buf.displayPath, buf.original, buf.content, buf.encoding)
      ),
      commit: async () => {
        for (const buf of changed) {
          await atomicWriteBytes(buf.filePath, encodeTextBytes(buf.content, buf.encoding));
        }

        return (
          `Applied ${raw.length} edit(s) across ${buffers.size} file(s) (atomic per file).\n` +
          summaries.join('\n') +
          '\nVerify with tests instead of re-reading every file.'
        );
      },
    };
  } catch (err) {
    throw toolError(`Error applying ${toolName}`, err);
  }
}

export const editFileTool: Tool = {
  name: 'edit_file',
  async previewEdits(inputs, ctx) {
    const steps: FileChangePreview[] = [];
    const staged = await applyEditBatch({ edits: inputs }, ctx, 'edit_file', steps);
    if (typeof staged === 'string' || staged.files.length !== 1) return;
    const combined = previewChange(staged.files[0]!, ctx, true);
    return combined.diff ? { combined, steps } : undefined;
  },
  description:
    'Read the file first. Match old_string exactly, including whitespace, without line numbers. Use replace_all for repeated matches. Empty new_string deletes the match. ' +
    'For several replacements in one file use edits[] without top-level replacement fields. Not for new files (write_file). ' +
    relatedFiles,
  metadata: {
    leanDescription:
      'Read first. Match unique text. Never mix edits[] and top-level edits. ' + relatedFiles,
    promptGuidelines: [
      'After a successful file write or edit, do not re-read merely to confirm the write. Run the changed behavior.',
    ],
    classification: { singleCallExempt: true, surgicalEdit: true, fileMutation: true },
    maxResultTokens: 10_000,
    sideEffectClass: 'local_write',
    planMode: 'requires_user_confirmation',
  },
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'File path relative to workspace root (single edit)' },
      old_string: {
        type: 'string',
        description: 'Exact target text. Unique by default.',
      },
      new_string: {
        type: 'string',
        description: 'Replacement text (use "" to delete the matched text)',
      },
      replace_all: {
        type: 'boolean',
        description: 'Replace every occurrence (default false).',
      },
      edits: {
        type: 'array',
        description:
          'Ordered replacements. Each entry names its file. All matches are checked before writing.',
        items: EDIT_ENTRY_SCHEMA,
      },
    },
  },
  ...fileMutation(async (input, ctx) => {
    if (Array.isArray(input.edits)) return applyEditBatch(input, ctx, 'edit_file');
    try {
      const displayPath = String(input.path ?? '');
      if (!displayPath) {
        return 'Error: path is required for a single edit (or pass edits[] for a batch).';
      }
      if (typeof input.old_string !== 'string' || typeof input.new_string !== 'string') {
        return 'Error: old_string and new_string are required for a single edit (or pass edits[] for a batch).';
      }
      const oldStr = input.old_string;
      const newStr = input.new_string;
      const filePath = await safePath(displayPath, ctx.workspaceDir, ctx.fileWriteRoots);
      const loaded = await loadEditableFile(filePath, displayPath, ctx, 'edit_file');
      if (typeof loaded === 'string') return loaded;
      const { content, encoding } = loaded;

      const result = applyPreciseEditToContent(content, {
        oldString: oldStr,
        newString: newStr,
        replaceAll: Boolean(input.replace_all),
      });
      if (!result.ok) {
        if (result.reason === 'not-found' || result.reason === 'ambiguous') {
          fileState(ctx).markReadContextDropped(filePath);
        }
        const body = result.error.includes('old_string not found')
          ? result.error.replace('old_string not found.', `old_string not found in ${displayPath}.`)
          : result.error;
        return `Error: ${body}`;
      }
      const redactedWrite = redactedPlaceholderEditError(oldStr, newStr);
      if (redactedWrite) return `Error: ${redactedWrite}`;

      return {
        files: [stageTextFile(displayPath, content, result.content, encoding)],
        commit: async () => {
          await atomicWriteBytes(filePath, encodeTextBytes(result.content, encoding));
          const label =
            input.replace_all && result.occurrences > 1
              ? `${result.occurrences} occurrences`
              : '1 occurrence';
          const modeNote =
            result.matchMode === 'exact'
              ? ''
              : result.matchMode === 'quotes'
                ? '; matched after normalizing quote characters'
                : '; matched after ignoring trailing whitespace per line';
          // Embed a compact unified-ish preview so TUI/oneshot transcript always
          // shows what changed (even if UI collapse hides inputRaw-based diffs).
          const preview = formatCompactEditPreview(oldStr, newStr, 12);
          return (
            `Edited ${displayPath} (replaced ${label}${modeNote}; write complete — verify with tests instead of re-reading the file).` +
            (preview ? `\n${preview}` : '')
          );
        },
      };
    } catch (err) {
      throw toolError('Error editing file', err);
    }
  }),
};

/**
 * Compatibility alias. Kept registered for hosts and transcripts recorded
 * before the merge; the model is offered `edit_file` instead
 * (`docs/design/tool-surface-rea.md`, "Keep / merge / remove").
 */
export const multiEditTool: Tool = {
  name: 'multi_edit',
  description:
    'Apply ordered replacements. All matches are checked before writing. Use one edit_file per file for separate review. Not for creating files (write_file).',
  metadata: {
    leanDescription:
      'Apply ordered replacements. Prefer one edit_file per file for separate review.',
    hiddenFromModel: true,
    classification: { surgicalEdit: true, fileMutation: true },
    maxResultTokens: 10_000,
    sideEffectClass: 'local_write',
    planMode: 'requires_user_confirmation',
  },
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Path for edits entries that omit one (single-file batch)',
      },
      edits: {
        type: 'array',
        description: 'Ordered list of surgical edits to apply',
        items: EDIT_ENTRY_SCHEMA,
      },
    },
    required: ['edits'],
  },
  ...fileMutation((input, ctx) => applyEditBatch(input, ctx, 'multi_edit')),
};

export const moveFileTool: Tool = {
  name: 'move_file',
  description:
    'Move or rename a workspace path. overwrite=true requires a prior read_file of an existing destination. Not for editing a file in place — edit_file keeps the path and changes the content. A move keeps the content and changes only the path; use write_file for new content.',
  metadata: {
    leanDescription:
      'Move or rename a path; overwrite needs a read of the destination. Not for edits or new content.',
    classification: { singleCallExempt: true, fileMutation: true },
    maxResultTokens: 10_000,
    sideEffectClass: 'local_write',
    planMode: 'requires_user_confirmation',
  },
  inputSchema: {
    type: 'object',
    properties: {
      source: { type: 'string', description: 'Existing path relative to workspace root' },
      destination: { type: 'string', description: 'New path relative to workspace root' },
      overwrite: {
        type: 'boolean',
        description: 'Overwrite destination if it already exists (default false)',
      },
    },
    required: ['source', 'destination'],
  },
  ...fileMutation(async (input, ctx) => {
    try {
      const srcDisplay = String(input.source ?? '');
      const destDisplay = String(input.destination ?? '');
      // An empty path resolves to the workspace root, which turned a missing
      // argument into a rename of the whole workspace.
      if (!srcDisplay.trim() || !destDisplay.trim()) {
        return 'Error: move_file needs both source and destination paths. Nothing was moved.';
      }
      const src = await safePath(srcDisplay, ctx.workspaceDir, ctx.fileWriteRoots);
      const dest = await safePath(destDisplay, ctx.workspaceDir, ctx.fileWriteRoots);
      try {
        await fs.access(src);
      } catch {
        return `Error: source does not exist: ${srcDisplay}`;
      }
      let destExists = false;
      try {
        await fs.access(dest);
        destExists = true;
      } catch {
        destExists = false;
      }
      if (destExists && !input.overwrite) {
        return `Error: destination already exists: ${destDisplay} (pass overwrite=true to replace)`;
      }
      // Overwriting an existing destination requires prior read (same discipline
      // as write_file on existing files) so unread content is not destroyed.
      if (destExists && input.overwrite) {
        const unread = await fileState(ctx).requirePriorReadError(dest, destDisplay, {
          toolName: 'move_file',
          workspaceDir: ctx.workspaceDir,
        });
        if (unread) {
          return `Error: ${unread} Destination exists and overwrite=true — read it first or choose a new path.`;
        }
      }
      if (destExists) {
        const stale = await fileState(ctx).staleWriteError(dest, destDisplay);
        if (stale) return 'Error: ' + stale;
      }
      return {
        files: [await stageMove(srcDisplay, destDisplay, src, dest)],
        commit: async () => {
          await fs.mkdir(path.dirname(dest), { recursive: true });
          await fs.rename(src, dest);
          // Explicit move preview so transcripts show the rename without expanding input.
          return (
            `Moved ${srcDisplay} -> ${destDisplay}\n` +
            `--- move preview ---\n` +
            `- ${srcDisplay}\n` +
            `+ ${destDisplay}` +
            (input.overwrite ? '\n(overwrite)' : '')
          );
        },
      };
    } catch (err) {
      throw toolError('Error moving file', err);
    }
  }),
};

const LIST_DIR_IGNORE = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '__pycache__',
  '.tox',
  '.venv',
  'venv',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.svelte-kit',
]);

/**
 * Codex-style depth-limited directory listing (BFS). Returns relative paths
 * from the listing root with `/` for directories and `@` for symlinks.
 */
export async function listDirEntries(
  rootAbs: string,
  depth: number,
  limit: number
): Promise<string[]> {
  const maxDepth = Math.max(1, Math.min(5, Math.floor(depth)));
  const maxEntries = Math.max(1, Math.min(500, Math.floor(limit)));
  type Item = { rel: string; depth: number; kind: 'dir' | 'file' | 'link' | 'other' };
  const items: Item[] = [];
  const queue: Array<{ abs: string; rel: string; depth: number }> = [
    { abs: rootAbs, rel: '', depth: 0 },
  ];

  while (queue.length > 0 && items.length < maxEntries) {
    const cur = queue.shift()!;
    const entries = await fs.readdir(cur.abs, { withFileTypes: true });
    // Sort children for stable output
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (items.length >= maxEntries) break;
      if (e.name === '.' || e.name === '..') continue;
      // Skip heavy/noise dirs at every level
      if (e.isDirectory() && LIST_DIR_IGNORE.has(e.name)) continue;
      const childRel = cur.rel ? `${cur.rel}/${e.name}` : e.name;
      const childAbs = path.join(cur.abs, e.name);
      let kind: Item['kind'] = 'other';
      if (e.isSymbolicLink()) kind = 'link';
      else if (e.isDirectory()) kind = 'dir';
      else if (e.isFile()) kind = 'file';
      items.push({ rel: childRel, depth: cur.depth + 1, kind });
      if (kind === 'dir' && cur.depth + 1 < maxDepth) {
        queue.push({ abs: childAbs, rel: childRel, depth: cur.depth + 1 });
      }
    }
  }

  return items.map((it) => {
    const indent = '  '.repeat(Math.max(0, it.depth - 1));
    const mark = it.kind === 'dir' ? '/' : it.kind === 'link' ? '@' : '';
    return `${indent}${it.rel}${mark}`;
  });
}

export const listDirectoryTool: Tool = {
  name: 'list_directory',
  description:
    'List a directory (depth default 1, max 5). Directories end with /, symlinks with @. Skips node_modules, .git, and dist. Not for finding files by name pattern (search_files) or matching contents (search_code); it only lists what is there. A path outside the workspace is still listed.',
  metadata: {
    leanDescription:
      'List one directory (max depth 5). Not for finding names (search_files) or content (search_code).',
    classification: { singleCallExempt: true, discovery: true },
    noReplay: true,
    sideEffectClass: 'readonly',
    planMode: 'allow',
  },
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'Directory path relative to workspace root (default: root)',
      },
      depth: {
        type: 'number',
        description:
          'Max directory depth to traverse (default 1, max 5). Use 2–3 for a shallow tree.',
      },
      limit: {
        type: 'number',
        description: 'Max entries to return (default 200, max 500). Alias: head_limit.',
      },
      head_limit: {
        type: 'number',
        description: 'Alias for limit (Claude Code list_dir style cap on returned entries).',
      },
    },
  },
  async execute(input, ctx) {
    const displayPath = String(input.path || '.');
    try {
      const depth = input.depth !== undefined ? Number(input.depth) : 1;
      const dirPath = resolveReadPath(displayPath, ctx.workspaceDir);
      const target = await fs.stat(dirPath).catch((err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT') return 'missing' as const;
        return null;
      });
      if (target === 'missing') {
        return (
          `Error: no such directory: ${displayPath}. ` +
          'Use search_files to locate the path, or omit `path` to list the workspace root.'
        );
      }
      if (target && !target.isDirectory()) {
        // `readdir` on a file is ENOTDIR, which says nothing the model can use.
        return (
          `Error: ${displayPath} is a file, not a directory. ` +
          'Use read_file for its contents or search_code to search it.'
        );
      }
      const rawLimit = Number(input.head_limit ?? input.limit);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 200;
      const lines = await listDirEntries(dirPath, depth, limit);
      if (lines.length === 0) return '(empty directory)';
      const truncated = lines.length >= Math.min(500, Math.max(1, Math.floor(limit || 200)));
      const header = truncated
        ? `Listed ${lines.length} entries (limit reached, depth=${Math.max(1, Math.min(5, Math.floor(depth || 1)))}):\n`
        : '';
      return header + lines.join('\n');
    } catch (err) {
      throw toolError('Error listing directory', wrapAsMoss(err, ErrorCode.TOOL_EXECUTION_FAILED));
    }
  },
};
