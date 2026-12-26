import { createHash } from 'node:crypto';
import { ErrorCode, MossError } from '@rdk-moss/foundation/errors.js';
import { isExcludedRelPath } from './workspace-sync.js';

type Manifest = readonly { path: string; sha256: string }[];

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
      typeof path !== 'string' ||
      /[:\\\p{Cc}]/u.test(path) ||
      path.split('/').some((part) => !part || /[. ]$/.test(part)) ||
      isExcludedRelPath(path.toLowerCase(), ['.ssh', '.apikey-key']) ||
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
