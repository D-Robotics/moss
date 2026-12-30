import { createHash } from 'node:crypto';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { runGit } from '@rdk-moss/foundation/utils/git-spawn.js';
import { envForSystemPaths } from '@rdk-moss/foundation/utils/startup-env.js';

export const UNSTABLE_INPUTS =
  'Workspace inputs changed or could not be confirmed during verification. Stabilize the workspace and resume the task.';

function inputStat(file: string) {
  return lstat(file, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
}

// Git itself resolves gitfiles, bare repositories and ambiguous paths.
async function mayUseGit(root: string, signal?: AbortSignal) {
  if (Object.keys(envForSystemPaths()).some((key) => /^GIT_(DIR|WORK_TREE|COMMON_DIR)$/i.test(key)))
    return true;
  for (let dir = await realpath(root); ; dir = path.dirname(dir)) {
    signal?.throwIfAborted();
    const markers = ['.git', 'HEAD'].map((name) => inputStat(path.join(dir, name)));
    if ((await Promise.all(markers)).some(Boolean)) return true;
    if (dir === path.dirname(dir)) return false;
  }
}

/** A CTest binary directory owns its generated report files, never tracked inputs. */
function withoutGeneratedReports(files: string[], tracked?: Set<string>) {
  const dirs = tracked ? path.posix : path;
  const outputs = new Set(
    files.flatMap((file) =>
      dirs.basename(file) === 'CTestTestfile.cmake'
        ? [dirs.join(dirs.dirname(file), 'Testing', 'Temporary')]
        : []
    )
  );
  if (!outputs.size) return files;
  return files.filter(
    (file) =>
      tracked?.has(file) ||
      !outputs.has(dirs.dirname(file)) ||
      !(file.endsWith('.log') || dirs.basename(file) === 'CTestCostData.txt')
  );
}

async function inputPaths(root: string, signal?: AbortSignal): Promise<string[]> {
  const useGit = await mayUseGit(root, signal).catch(() => true);
  signal?.throwIfAborted();
  if (useGit) {
    const git = await runGit(
      ['ls-files', '-t', '-z', '--cached', '--others', '--exclude-standard', '--', '.'],
      { cwd: root, signal, timeout: 10000, maxBuffer: 16 * 1024 * 1024 }
    ).catch(() => undefined);
    signal?.throwIfAborted();
    if (git?.exitCode === 0 && !git.stdoutOverflow && !git.stdout.includes('\uFFFD')) {
      const files: string[] = [];
      const tracked = new Set<string>();
      for (const row of git.stdout.split('\0')) {
        const name = row.slice(2);
        if (!name || name.startsWith('.moss/')) continue;
        if (row[0] !== '?' && name.includes('Testing/Temporary/')) tracked.add(name);
        files.push(name);
      }
      return withoutGeneratedReports(files, tracked);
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
  return withoutGeneratedReports(files);
}

// Metadata only. ctime catches equal-size rewrites, inode catches atomic replacement.
export async function workspaceInputVersion(root: string, signal?: AbortSignal, paths?: string[]) {
  const stamp = async (name: string) => {
    const st = await inputStat(path.join(root, name));
    return st ? [st.dev, st.ino, st.mode, st.size, st.mtimeNs, st.ctimeNs].join('/') : '';
  };
  try {
    signal?.throwIfAborted();
    const directory = await stat(root, { bigint: true });
    if (!directory.isDirectory()) return;
    const inputs = paths ?? (await inputPaths(root, signal)).sort();
    const hash = createHash('sha256');
    // Generated files change directory timestamps without replacing the workspace.
    hash.update(`${directory.dev}/${directory.ino}\0`);
    for (let i = 0; i < inputs.length; i += 32) {
      signal?.throwIfAborted();
      const names = inputs.slice(i, i + 32);
      hash.update(JSON.stringify([names, await Promise.all(names.map(stamp))]));
    }
    const current = await stat(root, { bigint: true });
    if (current.dev !== directory.dev || current.ino !== directory.ino) return;
    return hash.digest('hex');
  } catch {
    return undefined;
  } finally {
    signal?.throwIfAborted();
  }
}

/** Capture before an asynchronous host measurement and pass back as hostInputVersion. */
export function hostEvidenceInputVersion(
  workspaceDir: string,
  signal?: AbortSignal,
  paths?: string[]
) {
  return workspaceInputVersion(workspaceDir, signal, paths);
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
