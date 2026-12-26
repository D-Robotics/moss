import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { runGit } from '@rdk-moss/foundation/utils/git-spawn.js';
import { envForSystemPaths } from '@rdk-moss/foundation/utils/startup-env.js';

export const UNSTABLE_INPUTS =
  'Workspace inputs changed or could not be confirmed during verification. Stabilize the workspace and resume the task.';

// Skip Git's config discovery and ls-files only when there is no repository
// marker. Git itself resolves gitfiles, bare repositories and ambiguous paths.
async function mayUseGit(root: string, signal?: AbortSignal): Promise<boolean> {
  if (Object.keys(envForSystemPaths()).some((key) => /^GIT_(DIR|WORK_TREE|COMMON_DIR)$/i.test(key)))
    return true;
  const possible = (file: string) =>
    lstat(file).then(
      () => true,
      (error: NodeJS.ErrnoException) => error.code !== 'ENOENT'
    );
  let dir = await realpath(root).catch(() => null);
  if (!dir) return true;
  for (;;) {
    signal?.throwIfAborted();
    const markers = await Promise.all([
      possible(path.join(dir, '.git')),
      possible(path.join(dir, 'HEAD')),
    ]);
    if (markers.some(Boolean)) return true;
    const parent = path.dirname(dir);
    if (dir === parent) return false;
    dir = parent;
  }
}

async function inputPaths(root: string, signal?: AbortSignal): Promise<string[]> {
  signal?.throwIfAborted();
  if (await mayUseGit(root, signal)) {
    const git = await runGit(
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.'],
      { cwd: root, signal, timeout: 10000, maxBuffer: 16 * 1024 * 1024 }
    ).catch(() => undefined);
    signal?.throwIfAborted();
    if (git?.exitCode === 0 && !git.stdoutOverflow && !git.stdout.includes('\uFFFD')) {
      return git.stdout.split('\0').filter((name) => name && !name.startsWith('.moss/'));
    }
  }
  // Plain directories and hosts without Git. Avoid runtime state, dependency
  // installations and interpreter caches. Never silently skip a failed read.
  const skip = new Set(['.git', '.moss', 'node_modules', '.venv', '__pycache__']);
  const dirs = [''];
  const files: string[] = [];
  while (dirs.length) {
    signal?.throwIfAborted();
    const dir = dirs.pop()!;
    for (const entry of await readdir(path.join(root, dir), { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const name = path.join(dir, entry.name);
      if (entry.isDirectory()) dirs.push(name);
      else files.push(name);
    }
  }
  return files;
}

// Metadata only. ctime catches equal-size rewrites, inode catches atomic replacement.
export async function workspaceInputVersion(root: string, signal?: AbortSignal, paths?: string[]) {
  const stamp = async (name: string) => {
    const st = await lstat(path.join(root, name), { bigint: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      }
    );
    return st ? [st.dev, st.ino, st.mode, st.size, st.mtimeNs, st.ctimeNs].join('/') : '';
  };
  try {
    const inputs = paths ?? (await inputPaths(root, signal)).sort();
    const hash = createHash('sha256');
    for (let i = 0; i < inputs.length; i += 32) {
      signal?.throwIfAborted();
      const names = inputs.slice(i, i + 32);
      hash.update(JSON.stringify([names, await Promise.all(names.map(stamp))]));
    }
    return hash.digest('hex');
  } catch {
    return undefined;
  } finally {
    signal?.throwIfAborted();
  }
}

export async function captureAcceptanceInputs(root: string, signal?: AbortSignal, durable = false) {
  // One-shot commands may create reports. Reusable receipts also cover new input paths.
  const paths = durable ? undefined : await inputPaths(root, signal).catch(() => null);
  signal?.throwIfAborted();
  const version = paths === null ? undefined : await workspaceInputVersion(root, signal, paths);
  const unchanged = async () =>
    !!version && version === (await workspaceInputVersion(root, signal, paths ?? undefined));
  return Object.assign(unchanged, { version });
}
