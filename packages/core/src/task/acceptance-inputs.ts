import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { runGit } from '@rdk-moss/foundation/utils/git-spawn.js';

export const UNSTABLE_INPUTS =
  'Workspace inputs changed or could not be confirmed during verification. Stabilize the workspace and resume the task.';

// Check pre-existing inputs, not newly created reports. Never load file contents
// or follow a directory symlink. This is a drift check, not an immutable checkout.
async function inputPaths(root: string, signal?: AbortSignal): Promise<string[]> {
  const git = await runGit(
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', '.'],
    { cwd: root, signal, timeout: 10000, maxBuffer: 16 * 1024 * 1024 }
  ).catch(() => undefined);
  signal?.throwIfAborted();
  if (git?.exitCode === 0 && !git.stdoutOverflow && !git.stdout.includes('\uFFFD')) {
    return git.stdout.split('\0').filter((name) => name && !name.startsWith('.moss/'));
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

export async function captureAcceptanceInputs(
  root: string,
  signal?: AbortSignal
): Promise<() => Promise<boolean>> {
  const inputs = await inputPaths(root, signal).catch(() => null);
  signal?.throwIfAborted();
  if (!inputs) return async () => false;
  // inode catches atomic replacement. ctime catches equal-size rewrites even
  // when a formatter restores mtime. Deleted paths may still be in the index.
  const stamp = async (name: string) => {
    const st = await lstat(path.join(root, name), { bigint: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined;
        throw error;
      }
    );
    return st ? [st.dev, st.ino, st.mode, st.size, st.mtimeNs, st.ctimeNs].join('/') : '';
  };
  const initial: string[] = [];
  const check = async (capture: boolean): Promise<boolean> => {
    for (let i = 0; i < inputs.length; i += 32) {
      signal?.throwIfAborted();
      const batch = await Promise.all(inputs.slice(i, i + 32).map(stamp));
      if (capture) initial.push(...batch);
      else if (batch.some((value, j) => value !== initial[i + j])) return false;
    }
    return true;
  };
  const captured = await check(true).catch(() => false);
  signal?.throwIfAborted();
  return async () => {
    const confirmed = captured && (await check(false).catch(() => false));
    signal?.throwIfAborted();
    return confirmed;
  };
}
