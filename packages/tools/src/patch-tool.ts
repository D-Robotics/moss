import fs from 'node:fs/promises';
import { fileMutation, stageTextFile } from './file-mutation.js';
import { TextDecoder } from 'node:util';
import type { Tool } from '@rdk-moss/core/tools/tool-types.js';
import {
  applyUpdateHunk,
  extractAddContent,
  parsePatch,
} from '@rdk-moss/foundation/utils/apply-patch-core.js';
import { atomicWriteFile } from '@rdk-moss/foundation/utils/atomic-write.js';
import { errorMessage } from '@rdk-moss/foundation/errors.js';
import { fileState, safePath } from './tool-helpers.js';
import { redactedPlaceholderPatchLineError } from '@rdk-moss/foundation/safety/tool-output-redact.js';

export interface PatchFileState {
  path: string;
  displayPath: string;
  originalExists: boolean;
  originalContent: string | null;
  bom?: boolean;
  nextContent?: string | null;
}

export function containsNul(bytes: Uint8Array): boolean {
  return bytes.includes(0);
}

export function decodePatchTarget(bytes: Uint8Array, displayPath: string): string {
  if (containsNul(bytes)) throw new Error(`refusing to patch binary-looking file: ${displayPath}`);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`refusing to patch non-UTF-8 file: ${displayPath}`);
  }
}

export function dominantLineEnding(original: string): '\n' | '\r\n' | null {
  const crlf = original.match(/\r\n/g)?.length ?? 0;
  const loneLf = original.match(/(?<!\r)\n/g)?.length ?? 0;
  if (crlf > loneLf) return '\r\n';
  if (loneLf > crlf) return '\n';
  return null;
}

export function restoreDominantLineEndings(content: string, original: string): string {
  return dominantLineEnding(original) === '\r\n' ? content.replace(/\n/g, '\r\n') : content;
}

export const applyPatchTool: Tool = {
  name: 'apply_patch',
  description:
    'Apply an add/update/delete patch. Hunks are checked before any write; a failed apply restores files. Context lines must match the file exactly — include enough surrounding lines that each hunk lands in one place. read_file existing targets first. Not for a single targeted replacement (edit_file) or a new file with plain content (write_file). A delete is a patch hunk; renaming a path is move_file.',
  metadata: {
    leanDescription:
      'Apply *** Begin Patch / *** End Patch. Use small @@ hunks with unique context. For replacements prefer edit_file.',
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
      patch: {
        type: 'string',
        description: 'Patch text using *** Begin Patch / *** End Patch format',
      },
    },
    required: ['patch'],
  },
  ...fileMutation(async (input, ctx) => {
    const parsed = parsePatch(String(input.patch ?? ''));
    if (parsed.errors.length > 0) return `Patch rejected:\n${parsed.errors.join('\n')}`;
    if (parsed.hunks.length === 0) return 'Patch rejected: no hunks found.';

    const states = new Map<string, PatchFileState>();

    const loadState = async (displayPath: string, filePath: string): Promise<PatchFileState> => {
      const existing = states.get(filePath);
      if (existing) return existing;
      try {
        const bytes = await fs.readFile(filePath);
        const state: PatchFileState = {
          path: filePath,
          displayPath,
          originalExists: true,
          originalContent: decodePatchTarget(bytes, displayPath),
          bom: bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf,
        };
        states.set(filePath, state);
        return state;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        const state: PatchFileState = {
          path: filePath,
          displayPath,
          originalExists: false,
          originalContent: null,
        };
        states.set(filePath, state);
        return state;
      }
    };

    try {
      for (const hunk of parsed.hunks) {
        const filePath = await safePath(hunk.path, ctx.workspaceDir, ctx.fileWriteRoots);
        const state = await loadState(hunk.path, filePath);

        if (hunk.type === 'add') {
          if (state.originalExists || state.nextContent !== undefined) {
            return `Patch rejected: add target already exists: ${hunk.path}`;
          }
          const content = extractAddContent(hunk);
          state.nextContent = content;
          continue;
        }

        if (hunk.type === 'delete') {
          if (!state.originalExists && state.nextContent === undefined) {
            return `Patch rejected: delete target does not exist: ${hunk.path}`;
          }
          if (!state.originalExists && state.nextContent !== undefined) {
            return `Patch rejected: cannot delete file added in same patch: ${hunk.path}`;
          }
          if (state.nextContent === null) {
            return `Patch rejected: file already deleted in same patch: ${hunk.path}`;
          }
          // Existing files: require prior read_file (Claude FileEdit parity).
          if (state.originalExists) {
            const unread = await fileState(ctx).requirePriorReadError(filePath, hunk.path, {
              toolName: 'apply_patch',
              workspaceDir: ctx.workspaceDir,
            });
            if (unread) {
              return `Patch rejected for ${hunk.path}: ${unread}`;
            }
            const stale = await fileState(ctx).staleWriteError(filePath, hunk.path);
            if (stale) {
              return `Patch rejected for ${hunk.path}: ${stale}`;
            }
          }
          state.nextContent = null;
          continue;
        }

        const previous =
          state.nextContent !== undefined ? state.nextContent : state.originalContent;
        if (!state.originalExists && state.nextContent === undefined) {
          return `Patch rejected: update target does not exist: ${hunk.path}`;
        }
        if (previous === null)
          return `Patch rejected: cannot update deleted file in same patch: ${hunk.path}`;
        // Existing files (or files already staged in this patch as content): require
        // a prior read_file before the first update of an on-disk file.
        if (state.originalExists && state.nextContent === undefined) {
          const unread = await fileState(ctx).requirePriorReadError(filePath, hunk.path, {
            toolName: 'apply_patch',
            workspaceDir: ctx.workspaceDir,
          });
          if (unread) {
            return `Patch rejected for ${hunk.path}: ${unread}`;
          }
          // Concurrent mtime change since last full read (editor/linter/other tool).
          const stale = await fileState(ctx).staleWriteError(filePath, hunk.path);
          if (stale) {
            return `Patch rejected for ${hunk.path}: ${stale}`;
          }
        }
        const normalizedPrevious = previous.replace(/\r\n/g, '\n');
        const updated = applyUpdateHunk(normalizedPrevious, hunk);
        if (updated.error) {
          fileState(ctx).markReadContextDropped(filePath);
          return (
            `Patch rejected for ${hunk.path}: ${updated.error}\n` +
            'Next step: call `read_file` on this path, rebuild the hunk from the exact current text, then retry. ' +
            'Do not resubmit the same failed patch body.'
          );
        }
        state.nextContent = restoreDominantLineEndings(updated.result, previous);
      }

      const linesByPath = new Map<string, { op: string; text: string }[]>();
      for (const hunk of parsed.hunks) {
        const lines = linesByPath.get(hunk.path) ?? [];
        lines.push(...hunk.lines);
        linesByPath.set(hunk.path, lines);
      }
      for (const [displayPath, lines] of linesByPath) {
        const redactedWrite = redactedPlaceholderPatchLineError(lines);
        if (redactedWrite) return `Patch rejected for ${displayPath}: ${redactedWrite}`;
      }

      const changedStates = [...states.values()].filter((state) => state.nextContent !== undefined);
      return {
        files: changedStates.map((s) =>
          stageTextFile(
            s.displayPath,
            s.originalContent,
            s.nextContent ?? null,
            s.bom ? 'utf8bom' : 'utf8'
          )
        ),
        commit: async () => {
          const applied: PatchFileState[] = [];
          try {
            for (const state of changedStates) {
              const nextContent = state.nextContent;
              if (nextContent === undefined) continue;
              if (nextContent === null) {
                await fs.rm(state.path, { force: false });
              } else {
                await atomicWriteFile(state.path, state.bom ? '\uFEFF' + nextContent : nextContent);
              }
              applied.push(state);
            }
          } catch (err) {
            for (const state of applied.reverse()) {
              if (state.originalExists && state.originalContent !== null) {
                await atomicWriteFile(
                  state.path,
                  state.bom ? '\uFEFF' + state.originalContent : state.originalContent
                );
              } else {
                await fs.rm(state.path, { force: true });
              }
            }
            throw err;
          }

          const summary = changedStates.map((state) => {
            if (!state.originalExists && state.nextContent !== null) {
              return `add ${state.displayPath}`;
            }
            if (state.originalExists && state.nextContent === null) {
              return `delete ${state.displayPath}`;
            }
            if (state.originalExists && state.nextContent !== undefined) {
              return `update ${state.displayPath}`;
            } else {
              return `change ${state.displayPath}`;
            }
          });

          // Embed a compact patch body so transcript/TUI always shows what changed
          // even when UI tool rows collapse inputRaw (parity with edit_file previews).
          const patchBody = String(input.patch ?? '');
          const previewLines = patchBody
            .split('\n')
            .filter((l) => {
              const t = l.trimEnd();
              return (
                t.startsWith('***') ||
                t.startsWith('@@') ||
                (t.startsWith('+') && !t.startsWith('+++')) ||
                (t.startsWith('-') && !t.startsWith('---'))
              );
            })
            .slice(0, 32);
          const preview =
            previewLines.length > 0
              ? `\n--- patch preview ---\n${previewLines.join('\n')}${
                  patchBody.split('\n').length > previewLines.length
                    ? `\n… (${patchBody.split('\n').length - previewLines.length} more lines)`
                    : ''
                }`
              : '';

          return (
            `Patch applied:\n${summary.map((line) => `- ${line}`).join('\n')}` +
            `${preview}\n(write complete — verify with tests instead of re-reading patched files)`
          );
        },
      };
    } catch (err) {
      return `Error: Patch failed: ${errorMessage(err)}`;
    }
  }),
};
