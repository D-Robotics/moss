/**
 * Workspace → device sync (the "deploy the project" primitive).
 *
 * The plan is pure: given the local tree and a remote listing it decides what to
 * upload and what to delete, so the rules are testable without a device. The
 * tool feeds it real data and performs the transfers.
 *
 * Only a verified content digest can justify not sending a file.
 */
import { isCredentialLikePath } from '@rdk-moss/foundation/safety/credential-path.js';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import type { DeviceConnection } from '@rdk-moss/contracts/device.js';
import fs from 'node:fs/promises';
import type { DeploymentRecord } from '@rdk-moss/contracts/deployment.js';
import path from 'node:path';

/** Directory names excluded at any depth, and file suffixes / names excluded at any depth. */
export const DEFAULT_SYNC_EXCLUDES: readonly string[] = [
  '.git',
  '.moss',
  '.rdk',
  '.idea',
  '.vscode',
  'node_modules',
  '__pycache__',
  '.venv',
  'venv',
  '.cache',
  'build',
  'install',
  'log',
  'logs',
  'dist',
  'target',
  '.DS_Store',
  '*.pyc',
  '*.pyo',
  '*.o',
  '*.obj',
  '*.swp',
  '*~',
];

export interface SyncLocalEntry extends SyncRemoteEntry {
  abs: string;
  /** Executable bit, so scripts keep their mode on the device. */
  executable: boolean;
}

export interface SyncRemoteEntry {
  sha256?: string;
  executable?: boolean;
  rel: string;
  sizeBytes: number;
}

export interface SyncPlanInput {
  local: readonly SyncLocalEntry[];
  remote: readonly SyncRemoteEntry[];
  /** Replaces {@link DEFAULT_SYNC_EXCLUDES} when given. */
  excludes?: readonly string[];
  /** Delete remote files that no longer exist locally (mirror). Off by default. */
  deleteRemoved?: boolean;
  /** Files above this size are skipped and reported, never silently dropped. */
  maxFileBytes?: number;
}

export interface SyncPlan {
  uploads: SyncLocalEntry[];
  deletes: string[];
  unchanged: number;
  skippedLarge: Array<{ rel: string; sizeBytes: number }>;
  excluded: number;
  totalBytes: number;
}

export const DEFAULT_MAX_FILE_BYTES = 64 * 1024 * 1024;

/** `name` matches a path segment exactly; `*.ext` matches a segment's suffix. */
export function isExcludedRelPath(rel: string, excludes: readonly string[]): boolean {
  const segments = rel.split('/');
  if (isCredentialLikePath(rel) || segments.includes('.moss') || segments.includes('.git'))
    return true;
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    const isLast = i === segments.length - 1;
    for (const rule of excludes) {
      if (!rule) continue;
      if (rule.startsWith('*.')) {
        if (isLast && segment.endsWith(rule.slice(1))) return true;
        continue;
      }
      if (rule.startsWith('*')) {
        if (isLast && segment.endsWith(rule.slice(1))) return true;
        continue;
      }
      if (segment === rule) return true;
    }
  }
  return false;
}

export function planWorkspaceSync(input: SyncPlanInput): SyncPlan {
  const excludes = input.excludes ?? DEFAULT_SYNC_EXCLUDES;
  const maxFileBytes = input.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const remoteByRel = new Map(input.remote.map((entry) => [entry.rel, entry]));
  const localRels = new Set<string>();
  const uploads: SyncLocalEntry[] = [];
  const skippedLarge: Array<{ rel: string; sizeBytes: number }> = [];
  let unchanged = 0;
  let excluded = 0;
  let totalBytes = 0;
  for (const entry of input.local) {
    localRels.add(entry.rel);
    if (isExcludedRelPath(entry.rel, excludes)) {
      excluded++;
      continue;
    }
    if (entry.sizeBytes > maxFileBytes) {
      skippedLarge.push({ rel: entry.rel, sizeBytes: entry.sizeBytes });
      continue;
    }
    const remote = remoteByRel.get(entry.rel);
    if (
      remote &&
      remote.sizeBytes === entry.sizeBytes &&
      remote.executable === entry.executable &&
      entry.sha256 &&
      /^[a-f0-9]{64}$/.test(entry.sha256) &&
      remote.sha256 === entry.sha256
    ) {
      unchanged++;
      continue;
    }
    uploads.push(entry);
    totalBytes += entry.sizeBytes;
  }
  const deletes: string[] = [];
  if (input.deleteRemoved) {
    for (const entry of input.remote) {
      if (localRels.has(entry.rel)) continue;
      if (isExcludedRelPath(entry.rel, excludes)) continue;
      deletes.push(entry.rel);
    }
  }
  return { uploads, deletes, unchanged, skippedLarge, excluded, totalBytes };
}

// NUL separates names, including embedded tabs and newlines. A final marker
// distinguishes an empty directory from clipped or missing transport output.
export function parseRemoteFileListing(stdout: string): SyncRemoteEntry[] {
  if (!stdout.endsWith('END\0')) throw new Error('Incomplete device listing');
  const rows = stdout.slice(0, -4).split('\0');
  if (rows.pop() !== '') throw new Error('Incomplete device listing');
  return rows.map((row) => {
    const match = /^(\d+)\t([0-7]+)\t([\s\S]+)$/.exec(row);
    if (
      !match ||
      match[3].includes('\uFFFD') ||
      match[3].split('/').some((s) => !s || s === '.' || s === '..')
    )
      throw new Error('Invalid device listing');
    return {
      rel: match[3],
      sizeBytes: Number(match[1]),
      executable: (parseInt(match[2], 8) & 0o111) !== 0,
    };
  });
}

export function remoteFileListingCommand(dir: string): string {
  const q = shellQuote(dir);
  return `test "$(realpath -m -- ${q})" = ${q} && { test ! -e ${q} || (cd ${q} && find . -type f -printf '%s\\t%m\\t%P\\0'); } && printf 'END\\0'`;
}

export async function checkedSyncCommand(
  conn: DeviceConnection,
  command: string,
  signal?: AbortSignal
) {
  signal?.throwIfAborted();
  const result = await conn.exec(command, { timeoutMs: 120_000, signal });
  signal?.throwIfAborted();
  if (result.exitCode !== 0 || result.timedOut !== false)
    throw new Error(
      `Device sync unverified (${result.timedOut ? 'timeout' : 'exit ' + result.exitCode})`
    );
  return result.stdout;
}

// Limit each batch below the Linux single-argument limit. Only files with
// matching size and mode can be skipped; no reads of unrelated device data.
export async function inspectWorkspace(
  conn: DeviceConnection,
  dir: string,
  local: SyncLocalEntry[],
  signal?: AbortSignal
) {
  const remote = parseRemoteFileListing(
    await checkedSyncCommand(conn, remoteFileListingCommand(dir), signal)
  );
  const index = new Map(remote.map((r) => [r.rel, r]));
  const batch: SyncRemoteEntry[] = [];
  const prefix = `cd ${shellQuote(dir)} && sha256sum -z --`;
  let command = prefix;
  async function flush() {
    if (!batch.length) return;
    const hashes = (await checkedSyncCommand(conn, command, signal)).split('\0');
    if (hashes.pop() !== '' || hashes.length !== batch.length)
      throw new Error('Incomplete device digests');
    for (const [i, r] of batch.entries()) {
      if (hashes[i].slice(64) !== '  ./' + r.rel || !/^[a-f0-9]{64}/.test(hashes[i]))
        throw new Error('Invalid device digest');
      r.sha256 = hashes[i].slice(0, 64);
    }
    batch.length = 0;
    command = prefix;
  }
  for (const f of local) {
    const r = index.get(f.rel);
    if (!f.sha256 || !r || r.sizeBytes !== f.sizeBytes || r.executable !== f.executable) continue;
    command += ' ' + shellQuote('./' + r.rel);
    batch.push(r);
    if (command.length > 24000) await flush();
  }
  await flush();
  return remote;
}

export function workspaceVersion(files: SyncLocalEntry[]) {
  return createHash('sha256')
    .update(JSON.stringify(files.map((f) => [f.rel, f.executable, f.sha256])))
    .digest('hex');
}

// The ledger is workspace data, not authority to read arbitrary paths.
export async function sourceMatchesDeployment(
  root: string,
  record: DeploymentRecord
): Promise<boolean> {
  if (!record.sync || !record.artifactPath) return false;
  try {
    const dir = await fs.realpath(record.artifactPath);
    const rel = path.relative(await fs.realpath(root), dir);
    if (path.isAbsolute(rel) || rel.split(path.sep)[0] === '..') return false;
    const { excludes, maxFileBytes, version } = record.sync;
    const { files } = await listLocalWorkspaceFiles(dir, excludes, maxFileBytes);
    return files.every((f) => f.sha256) && workspaceVersion(files) === version;
  } catch {
    return false;
  }
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export interface LocalWorkspaceListing {
  files: SyncLocalEntry[];
  /** Entries dropped by the exclude list (whole excluded directories count once). */
  excluded: number;
}

/** Walk a local directory (no symlink following) and collect files with size + mode. */
export async function listLocalWorkspaceFiles(
  root: string,
  excludes: readonly string[] = DEFAULT_SYNC_EXCLUDES,
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  signal?: AbortSignal
): Promise<LocalWorkspaceListing> {
  const out: SyncLocalEntry[] = [];
  let excluded = 0;
  const walk = async (dir: string, rel: string): Promise<void> => {
    signal?.throwIfAborted();
    const entries = await fs.readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (isExcludedRelPath(childRel, excludes)) {
        excluded++;
        continue;
      }
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs, childRel);
        continue;
      }
      if (!entry.isFile()) continue;
      const stat = await fs.lstat(abs);
      if (!stat.isFile()) throw new Error('Workspace changed during scan');
      let sha256;
      if (stat.size <= maxFileBytes) {
        const digest = createHash('sha256');
        for await (const chunk of createReadStream(abs, { signal })) digest.update(chunk);
        sha256 = digest.digest('hex');
      }
      out.push({
        rel: childRel.split(path.sep).join('/'),
        abs,
        sha256,
        sizeBytes: stat.size,
        executable: (stat.mode & 0o111) !== 0,
      });
    }
  };
  await walk(root, '');
  return { files: out, excluded };
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

export function formatSyncPlan(
  plan: SyncPlan,
  target: { localDir: string; remoteDir: string }
): string {
  const lines = [
    `sync ${target.localDir} → ${target.remoteDir}`,
    `upload ${plan.uploads.length} file(s), ${formatBytes(plan.totalBytes)}; unchanged ${plan.unchanged}; excluded ${plan.excluded}`,
  ];
  if (plan.deletes.length) lines.push(`delete ${plan.deletes.length} stale remote file(s)`);
  if (plan.skippedLarge.length) {
    lines.push(
      `skipped ${plan.skippedLarge.length} file(s) above the size cap: ` +
        plan.skippedLarge
          .slice(0, 8)
          .map((f) => `${f.rel} (${formatBytes(f.sizeBytes)})`)
          .join(', ') +
        (plan.skippedLarge.length > 8 ? ', …' : '')
    );
  }
  return lines.join('\n');
}
