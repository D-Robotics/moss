import { createHash } from 'node:crypto';
import { ErrorCode, MossError } from '@rdk-moss/foundation/errors.js';
import { DEFAULT_SYNC_EXCLUDES, isExcludedRelPath } from './workspace-sync.js';

type Manifest = readonly { path: string; sha256: string }[];

const discoveryExcludes = DEFAULT_SYNC_EXCLUDES.map((rule) => rule.toLowerCase());

/** Directory scans skip hidden entries and build products. Explicit selections still require safe paths. */
export function isProjectTransferPath(path: string, options?: { discovery?: boolean }): boolean {
  if (typeof path !== 'string' || /[:\\\p{Cc}]/u.test(path)) return false;
  const parts = path.split('/');
  if (parts.some((part) => !part || /[. ]$/.test(part))) return false;
  const lower = path.toLowerCase();
  if (isExcludedRelPath(lower, ['.ssh', '.apikey-key'])) return false;
  return (
    !options?.discovery ||
    (!parts.some((part) => part.startsWith('.')) &&
      !/\.(?:pem|p12|pfx|key|jks)$/.test(lower) &&
      !isExcludedRelPath(lower, discoveryExcludes))
  );
}

/** Partition a selection in caller order, without loading the payload or silently skipping a file. */
export function batchProjectTransfer(
  files: readonly { path: string; bytes: number }[],
  limits: { maxFiles: number; maxBytes: number }
): string[][] {
  const invalid = () =>
    new MossError({
      code: ErrorCode.USER_INPUT_INVALID,
      message: 'Expected safe, unique project files within the transfer batch limits.',
    });
  if (
    !Array.isArray(files) ||
    !Number.isSafeInteger(limits?.maxFiles) ||
    limits.maxFiles <= 0 ||
    !Number.isSafeInteger(limits.maxBytes) ||
    limits.maxBytes <= 0
  )
    throw invalid();
  const paths = new Set<string>();
  const result: string[][] = [];
  let batch: string[] = [];
  let remaining = limits.maxBytes;
  for (const file of files) {
    if (
      !isProjectTransferPath(file?.path) ||
      paths.has(file.path) ||
      !Number.isSafeInteger(file.bytes) ||
      file.bytes < 0 ||
      file.bytes > limits.maxBytes
    )
      throw invalid();
    paths.add(file.path);
    if (batch.length === limits.maxFiles || file.bytes > remaining) {
      result.push(batch);
      batch = [];
      remaining = limits.maxBytes;
    }
    batch.push(file.path);
    remaining -= file.bytes;
  }
  if (batch.length) result.push(batch);
  return result;
}

function indexManifest(files: Manifest) {
  const invalid = () =>
    new MossError({
      code: ErrorCode.USER_INPUT_INVALID,
      message: 'Expected unique, safe relative file paths and SHA-256 digests.',
    });
  if (!Array.isArray(files)) throw invalid();
  const index = new Map<string, string>();
  for (const file of files) {
    const path = file?.path;
    if (
      !isProjectTransferPath(path) ||
      index.has(path) ||
      typeof file.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/i.test(file.sha256)
    )
      throw invalid();
    index.set(path, file.sha256.toLowerCase());
  }
  return index;
}

/** Selected files only. An existing target is writable only against the last confirmed copy. */
export function planProjectTransfer(input: {
  source: Manifest;
  destination: Manifest;
  previous?: Manifest;
}) {
  const source = indexManifest(input.source);
  const destination = indexManifest(input.destination);
  const previous = indexManifest(input.previous ?? []);
  const upload: string[] = [];
  const unchanged: string[] = [];
  const conflicts: string[] = [];
  const removed = [...previous.keys()].filter((path) => !source.has(path)).sort();
  const version = createHash('sha256');
  for (const path of [...source.keys()].sort()) {
    const hash = source.get(path);
    version.update(JSON.stringify([path, hash]));
    const current = destination.get(path);
    if (current !== previous.get(path)) conflicts.push(path);
    else if (current === hash) unchanged.push(path);
    else upload.push(path);
  }
  return { upload, unchanged, conflicts, removed, version: version.digest('hex') };
}
