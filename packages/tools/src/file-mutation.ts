import fs from 'node:fs/promises';
import type { FileChangePreview, ToolContext } from '@rdk-moss/core/tools/tool-types.js';
import { isMossCredentialPath } from '@rdk-moss/foundation/safety/read-scope.js';
import { isCredentialLikePath } from '@rdk-moss/foundation/safety/credential-path.js';
import { resolve } from 'node:path';
import { presentToolOutput } from '@rdk-moss/foundation/safety/tool-output-redact.js';
import { diffLinesForApproval } from '@rdk-moss/foundation/utils/approval-diff.js';
import { WriteChain } from '@rdk-moss/foundation/utils/write-chain.js';
import { encodeTextBytes, type TextEncoding } from '@rdk-moss/foundation/utils/text-encoding.js';
import { fileState, fileVersion, safePath } from './tool-helpers.js';

type FileChange = Omit<FileChangePreview, 'diff'>;
interface StagedFile {
  change: FileChange;
  diff: () => string | null;
}

export interface FileMutation {
  files: StagedFile[];
  commit: () => Promise<string>;
}

export function stageTextFile(
  path: string,
  before: string | null,
  after: string | null,
  encoding: TextEncoding = 'utf8'
): StagedFile {
  return {
    change: {
      path,
      kind: before === null ? 'create' : after === null ? 'delete' : 'update',
      ...(before !== null ? { beforeVersion: fileVersion(encodeTextBytes(before, encoding)) } : {}),
      ...(after !== null ? { afterVersion: fileVersion(encodeTextBytes(after, encoding)) } : {}),
    },
    diff: () => {
      const lines = diffLinesForApproval(before ?? '', after ?? '');
      return lines?.join('\n') ?? null;
    },
  };
}

async function version(path: string): Promise<string | undefined> {
  try {
    const st = await fs.stat(path);
    if (st.isDirectory()) return 'directory:' + st.dev + ':' + st.ino + ':' + st.mtimeMs;
    if (!st.isFile()) throw new Error('Expected regular file or directory.');
    return fileVersion(await fs.readFile(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function stageMove(
  source: string,
  path: string,
  src: string,
  dest: string
): Promise<StagedFile> {
  const afterVersion = await version(src);
  if (!afterVersion) throw new Error('Move source disappeared.');
  return {
    change: { source, path, kind: 'move', beforeVersion: await version(dest), afterVersion },
    diff: () => null,
  };
}

const writes = new WriteChain();
type Plan = (input: Record<string, unknown>, ctx: ToolContext) => Promise<FileMutation | string>;

export function previewChange(
  { change, diff }: StagedFile,
  ctx: ToolContext,
  complete = false
): FileChangePreview {
  const resolved = resolve(ctx.workspaceDir, change.path);
  const text = isCredentialLikePath(resolved) || isMossCredentialPath(resolved) ? null : diff();
  const visible =
    text === null
      ? null
      : presentToolOutput({
          toolName: 'read_file',
          input: { path: change.path },
          text,
          workspaceDir: ctx.workspaceDir,
        });
  return { ...change, diff: complete && visible !== text ? null : visible };
}

// Use the same matcher for the prompt and the actual tool. Re-plan under the
// current execution context so host wrappers and sandbox checks still run.
export function fileMutation(plan: Plan) {
  return {
    // Only the native workspace file implementations use this commit path.
    // An arbitrary tool offering a preview need not be confined to local files.
    mutationScope: 'local' as const,
    async prepareFileChanges(input: Record<string, unknown>, ctx: ToolContext) {
      const staged = await plan(input, ctx);
      if (typeof staged === 'string') return staged;
      return staged.files.map((file) => previewChange(file, ctx));
    },
    async execute(input: Record<string, unknown>, ctx: ToolContext) {
      const staged = await plan(input, ctx);
      if (typeof staged === 'string') return staged;
      const { commit } = staged;
      const changes = staged.files.map((f) => f.change);
      const approval = ctx.approvedFileChanges;
      if (
        approval &&
        (approval.length !== changes.length ||
          changes.some((change, i) => {
            const approved = approval[i];
            return (
              change.path !== approved.path ||
              change.kind !== approved.kind ||
              change.source !== approved.source ||
              change.beforeVersion !== approved.beforeVersion ||
              change.afterVersion !== approved.afterVersion
            );
          }))
      )
        return 'Error: file change no longer matches approval. Read the current version and retry.';
      const resolve = (path: string) => safePath(path, ctx.workspaceDir, ctx.fileWriteRoots);
      const paths = await Promise.all(changes.map((c) => resolve(c.path)));
      const sources = await Promise.all(
        changes.map((c) => (c.source ? resolve(c.source) : undefined))
      );
      const locks = [...new Set([...paths, ...sources.filter((s) => s !== undefined)])].sort();
      let result = '';
      let started = false;
      async function write(index: number): Promise<void> {
        if (index < locks.length) return writes.enqueue(locks[index], () => write(index + 1));
        for (const [i, change] of changes.entries()) {
          const source = sources[i];
          if (
            (await version(paths[i])) !== change.beforeVersion ||
            (source && (await version(source)) !== change.afterVersion)
          ) {
            result = 'Error: file changed before write. Read the current version and retry.';
            return;
          }
        }
        ctx.abortSignal?.throwIfAborted();
        started = true;
        result = await commit();
        const state = fileState(ctx);
        for (const [i, change] of changes.entries()) {
          const source = sources[i];
          if (source) state.invalidateFileState(source);
          if (
            (await version(paths[i])) !== change.afterVersion ||
            (source && (await version(source)) !== undefined)
          ) {
            ctx.reportUnknownMutation?.();
            state.invalidateFileState(paths[i]);
            result = 'Error: write readback did not match the proposed change.';
            return;
          }
          if (change.kind === 'delete') state.invalidateFileState(paths[i]);
          else await state.recordMutation(paths[i], change.afterVersion);
        }
        if (changes.length)
          ctx.reportExecutionFacts?.({
            changes,
            ...(changes.length === 1
              ? { target: changes[0].path, version: changes[0].afterVersion }
              : {}),
          });
      }
      try {
        await write(0);
      } catch (err) {
        if (started) ctx.reportUnknownMutation?.();
        throw err;
      }
      return result;
    },
  };
}
