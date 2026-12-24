import { resolveExecutable } from '@rdk-moss/foundation/utils/resolve-executable.js';
import fs from 'node:fs/promises';
import path from 'node:path';
import micromatch from 'micromatch';
import { errorMessage } from '@rdk-moss/foundation/errors.js';
import type { Tool } from '@rdk-moss/core/tools/tool-types.js';
import { runProcess, ProcessError } from '@rdk-moss/foundation/utils/run-process.js';
import { toolError } from './tool-helpers.js';
import { resolveReadPath } from '@rdk-moss/foundation/safety/read-scope.js';
import { hasUtf16Bom } from '@rdk-moss/foundation/utils/text-encoding.js';
import { redactEgress } from '@rdk-moss/foundation/safety/tool-output-redact.js';

// ── ripgrep availability ────────────────────────────────────────────────────
// ripgrep is an order of magnitude faster than the JS walk fallback and
// respects .gitignore. We probe once per process and cache the result; when rg
// is unavailable (common on Windows without explicit install) we fall back to
// the in-process walk so search_code / search_files keep working everywhere.
let rgAvailability: boolean | null = null;

export async function isRgAvailable(): Promise<boolean> {
  if (rgAvailability !== null) return rgAvailability;
  // O158: resolve in-process like the spawn itself does. `where.exe` looks in
  // the current directory first, so a workspace `rg.exe` used to count.
  rgAvailability = resolveExecutable('rg') !== null;
  return rgAvailability;
}

export type SearchCodeOutputMode = 'content' | 'files_with_matches' | 'count';

/**
 * Working directory and shape of a search target that is also passed to the
 * child as an argument. Node refuses to spawn with a file as `cwd` (ENOTDIR),
 * and ripgrep drops the path prefix from its output when the target is one
 * file — both silently turned every search scoped to a single file into
 * "No matches found".
 */
async function searchTarget(target: string): Promise<{ cwd: string; singleFile: boolean }> {
  try {
    if ((await fs.stat(target)).isFile()) return { cwd: path.dirname(target), singleFile: true };
  } catch {
    // Missing path: let the child process report it.
  }
  return { cwd: target, singleFile: false };
}

export interface GrepWithRgOptions {
  searchDir: string;
  pattern: string;
  extensions: string[] | null;
  /** rg --max-depth. Set for `/` and `$HOME` so a broad scan cannot walk forever. */
  maxDepth?: number;
  /** Optional rg --glob filter (e.g. `*.ts` or nested path globs). */
  glob?: string | null;
  /** Optional rg --type filter (e.g. "ts", "py"). */
  type?: string | null;
  limit: number;
  timeoutMs: number;
  displayRoot: string;
  caseSensitive: boolean;
  contextLines: number;
  outputMode: SearchCodeOutputMode;
  multiline?: boolean;
  /** rg -F: the pattern is literal text, not a regex. */
  fixedStrings?: boolean;
  /**
   * Qoder `Grep.max_matches_per_file`: cap matching lines per file so one
   * generated/bundled file cannot consume the whole result budget.
   */
  maxPerFile?: number;
  /**
   * Lines to gather before the caller applies its own per-file share. Larger
   * than the result budget on purpose: with only the budget's worth of lines a
   * single hot file fills the pool and later files never appear.
   */
  collectLimit?: number;
  /** Report incomplete bounded output without changing the array return contract. */
  onIncomplete?: () => void;
}

/**
 * Run the search via ripgrep. Shape depends on `outputMode`:
 * - content: `path:line:> match` / `path:line-| context` (matches grepWalk)
 * - files_with_matches: one relative path per line
 * - count: `path: N` per file
 *
 * Returns null when rg is unavailable or an unbounded invocation fails hard.
 * A failed bounded invocation retains output, including an empty array, and
 * calls onIncomplete; the caller must not treat that as a complete scan.
 */
export async function grepWithRg(opts: GrepWithRgOptions): Promise<string[] | null> {
  if (!(await isRgAvailable())) return null;

  const {
    searchDir,
    pattern,
    extensions,
    glob,
    type,
    maxDepth,
    limit,
    timeoutMs,
    displayRoot,
    caseSensitive,
    contextLines,
    outputMode,
    multiline,
    fixedStrings,
    maxPerFile,
    collectLimit,
    onIncomplete,
  } = opts;

  const args: string[] = ['--color=never'];
  if (fixedStrings) args.push('-F');

  if (outputMode === 'files_with_matches') {
    args.push('--files-with-matches');
  } else if (outputMode === 'count') {
    args.push('--count');
  } else {
    args.push('--line-number', '--no-heading');
    // Cap matches per file so one hot file does not dominate the budget.
    args.push('--max-count', String(Math.max(1, maxPerFile ?? Math.min(limit, 50))));
    if (contextLines > 0) {
      args.push('-C', String(contextLines));
    }
  }

  // Default case-sensitive for symbol-quality coding search (Claude Code / Codex
  // Grep defaults). Pass case_sensitive: false for case-insensitive recall.
  if (!caseSensitive) args.push('-i');
  if (multiline) args.push('-U', '--multiline-dotall');
  if (maxDepth !== undefined) args.push('--max-depth', String(maxDepth));

  if (type && /^[a-zA-Z0-9_+-]+$/.test(type)) {
    args.push('--type', type);
  }
  if (glob && glob.trim()) {
    args.push('--glob', glob.trim());
  }
  if (extensions) {
    for (const ext of extensions) {
      args.push('--glob', `*${ext.startsWith('.') ? ext : `.${ext}`}`);
    }
  }
  // Run inside the search root and name the target relative to it: with an
  // absolute target, rg matches --glob patterns against the absolute path, so
  // a documented pattern like `src/**/*.ts` matched nothing.
  const target = await searchTarget(searchDir);
  args.push(pattern, target.singleFile ? path.basename(searchDir) : '.');

  let stdout = '';
  try {
    const result = await runProcess('rg', {
      args,
      cwd: target.cwd,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
    });
    stdout = result.stdout;
  } catch (err) {
    if (err instanceof ProcessError) {
      // exit code 1 = no matches — return empty, not an error.
      if (err.exitCode === 1) return [];
      // A bounded scan of / or $HOME hits unreadable directories (exit 2)
      // and may hit the time cap. Keep the lines rg already printed.
      // Even an empty bounded result has spent this scan's budget. Falling
      // back would renew it and can block on an unreadable directory.
      if (maxDepth !== undefined) {
        stdout = err.stdout;
        onIncomplete?.();
      } else return null;
    } else {
      return null;
    }
  }

  const out = stdout.trim();
  if (!out) return [];

  const rawLines = out.split('\n').filter((l) => l.trim() && l !== '--');
  // ripgrep prints `line:content` (no path) when the target is one file, so the
  // path-prefixed parsers below would drop every line. Restore the prefix.
  const lines =
    target.singleFile && outputMode !== 'files_with_matches'
      ? rawLines.map((line) => `${searchDir}:${line}`)
      : rawLines;

  if (outputMode === 'files_with_matches') {
    const results: string[] = [];
    for (const line of lines) {
      const abs = path.isAbsolute(line) ? line : path.resolve(target.cwd, line);
      const relPath = path.relative(displayRoot, abs).split(path.sep).join('/');
      results.push(relPath);
      if (results.length >= limit) break;
    }
    return results;
  }

  if (outputMode === 'count') {
    const results: string[] = [];
    for (const line of lines) {
      // rg --count: path:count
      const m = line.match(/^(.*):(\d+)\s*$/);
      if (!m) continue;
      const abs = path.isAbsolute(m[1]) ? m[1] : path.resolve(target.cwd, m[1]);
      const relPath = path.relative(displayRoot, abs).split(path.sep).join('/');
      results.push(`${relPath}: ${m[2]}`);
      if (results.length >= limit) break;
    }
    return results;
  }

  // content mode
  const results: string[] = [];
  for (const line of lines) {
    const m = line.match(/^(.*?):(\d+)([:-])(.*)$/);
    if (!m) continue;
    const [, file, lineNo, sep, content] = m;
    const abs = path.isAbsolute(file) ? file : path.resolve(target.cwd, file);
    const relPath = path.relative(displayRoot, abs).split(path.sep).join('/');
    const marker = sep === ':' ? ':>' : '-|';
    results.push(`${relPath}:${lineNo}${marker} ${content.slice(0, 200)}`);
    if (results.length >= (collectLimit ?? limit) * (contextLines > 0 ? contextLines * 2 + 1 : 1))
      break;
  }
  return results;
}

/**
 * Find files via `rg --files` (respects .gitignore). Returns absolute paths
 * sorted by mtime descending (Claude Code Glob parity — recent files first).
 * Returns null when rg is unavailable. Failed bounded attempts retain output
 * and notify onIncomplete instead of requesting another scan.
 */
export async function filesWithRg(
  searchDir: string,
  pattern: string,
  limit: number,
  timeoutMs = 30_000,
  maxDepth?: number,
  onIncomplete?: () => void
): Promise<string[] | null> {
  if (!(await isRgAvailable())) return null;

  // rg --files lists all files; -g applies the glob. Patterns without a path
  // separator also match basename via a second glob on **/pattern.
  const args = ['--files', '--color=never'];
  const normalized = pattern.replace(/\\/g, '/').trim() || '*';
  args.push('--glob', normalized);
  if (!normalized.includes('/')) {
    // Also match the pattern anywhere under the tree (basename-style).
    args.push('--glob', `**/${normalized}`);
  }
  if (maxDepth !== undefined) args.push('--max-depth', String(maxDepth));

  // Relative target for the same reason as grepWithRg: an absolute search root
  // makes a nested --glob miss.
  const target = await searchTarget(searchDir);
  args.push(target.singleFile ? path.basename(searchDir) : '.');

  let stdout = '';
  try {
    const result = await runProcess('rg', {
      args,
      cwd: target.cwd,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
    });
    stdout = result.stdout;
  } catch (err) {
    if (err instanceof ProcessError) {
      if (err.exitCode === 1) return [];
      if (maxDepth !== undefined) {
        stdout = err.stdout;
        onIncomplete?.();
      } else return null;
    } else {
      return null;
    }
  }

  const lines = stdout
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];

  // A depth-capped scan of / or $HOME can list far more paths than the result
  // cap. Stat only that prefix so the time bound is not spent sorting mtimes.
  const candidates = maxDepth !== undefined ? lines.slice(0, limit) : lines;

  // Resolve to absolute, stat for mtime, sort newest first, cap at limit.
  const withMtime: Array<{ abs: string; mtime: number }> = [];
  for (const line of candidates) {
    const abs = path.isAbsolute(line) ? line : path.resolve(target.cwd, line);
    try {
      const st = await fs.stat(abs);
      if (st.isFile()) withMtime.push({ abs, mtime: st.mtimeMs });
    } catch {
      // skip vanished paths
    }
  }
  withMtime.sort((a, b) => b.mtime - a.mtime);
  return withMtime.slice(0, limit).map((x) => x.abs);
}

export async function walkMatch(
  dir: string,
  pattern: string,
  limit: number,
  options: { maxDepth?: number; timeoutMs?: number } = {}
): Promise<string[]> {
  const results: string[] = [];
  const normalizedPattern = pattern.replace(/\\/g, '/');
  const matchRelativePath = normalizedPattern.includes('/');
  const root = dir;
  const maxDepth = options.maxDepth;
  const deadline =
    options.timeoutMs !== undefined ? Date.now() + options.timeoutMs : Number.POSITIVE_INFINITY;

  async function walk(d: string, depth: number) {
    if (results.length >= limit || Date.now() > deadline) return;
    if (maxDepth !== undefined && depth > maxDepth) return;
    let entries;
    try {
      entries = await fs.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (results.length >= limit || Date.now() > deadline) return;
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (IGNORE_DIRS.has(e.name)) continue;
        await walk(full, depth + 1);
      } else {
        const relPath = path.relative(root, full).split(path.sep).join('/');
        const target = matchRelativePath ? relPath : e.name;
        if (
          micromatch.isMatch(target, normalizedPattern, {
            dot: false,
            basename: false,
            nocase: true,
          })
        ) {
          results.push(full);
        }
      }
    }
  }

  await walk(dir, 0);

  // Sort by mtime descending (Claude Glob parity) when under a small limit
  // so walk fallback feels similar to the rg path.
  if (results.length <= 200) {
    const scored = await Promise.all(
      results.map(async (abs) => {
        try {
          const st = await fs.stat(abs);
          return { abs, mtime: st.mtimeMs };
        } catch {
          return { abs, mtime: 0 };
        }
      })
    );
    scored.sort((a, b) => b.mtime - a.mtime);
    return scored.map((s) => s.abs);
  }
  return results;
}

const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  '.hg',
  '.svn',
  '__pycache__',
  '.tox',
  '.venv',
  'venv',
  '.next',
  '.nuxt',
  '.svelte-kit',
  'dist',
  'build',
  'out',
  // moss-internal: session transcripts / memory / checkpoints contain the
  // exact strings agents search for (they log tool calls), creating a feedback
  // loop where search_code returns old session logs instead of source. rg
  // skips these via .gitignore; this keeps the JS-walk fallback (used when rg
  // is unavailable) at parity. .moss/skills discovery uses its own walker, so
  // search_code ignoring .moss does not break installed-skill lookup.
  '.moss',
  // Common generated/cache dirs — never source, and crowd out real results in
  // the JS-walk fallback (which does not parse .gitignore).
  'coverage',
  '.cache',
  '.turbo',
  '.parcel-cache',
]);

/** Escape regex metacharacters so literal text can go through the regex paths. */
function literalPattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function isSafeRegex(pattern: string): boolean {
  if (/(\([^)]*[+*]\)[+*])/.test(pattern)) return false;
  if (/(\([^)]*\|[^)]*\)[+*])/.test(pattern)) return false;
  if (pattern.length > 500) return false;
  return true;
}

function parseOutputMode(raw: unknown): SearchCodeOutputMode {
  const v = String(raw ?? 'content')
    .trim()
    .toLowerCase();
  if (v === 'files_with_matches' || v === 'files' || v === 'files-with-matches') {
    return 'files_with_matches';
  }
  if (v === 'count') return 'count';
  return 'content';
}

/** Caps for a recursive scan of `/` or `$HOME`. Reads stay allowed; they just stay bounded. */
export const BROAD_SEARCH_LIMITS = {
  filesystemRoot: { maxDepth: 2, timeoutMs: 8_000, maxResults: 40 },
  home: { maxDepth: 3, timeoutMs: 8_000, maxResults: 40 },
} as const;

export interface SearchBound {
  label: '/' | '$HOME';
  maxDepth: number;
  timeoutMs: number;
  maxResults: number;
  note: string;
}

export interface SearchLocation {
  dir: string;
  bound: SearchBound | null;
}

function boundNote(
  label: '/' | '$HOME',
  limits: { maxDepth: number; timeoutMs: number; maxResults: number }
): string {
  const seconds = Math.round(limits.timeoutMs / 1000);
  return (
    `Note: recursive search of ${label} is bounded ` +
    `(depth <= ${limits.maxDepth}, ${seconds}s, <= ${limits.maxResults} results). ` +
    'Narrow the path to the workspace for a full search.'
  );
}

/**
 * Default root is the workspace. Every path is searched. A recursive scan of
 * `/` or `$HOME` is depth-, time-, and result-capped; nothing is denied.
 */
export function resolveSearchLocation(raw: unknown, workspaceDir: string): SearchLocation {
  const dir = resolveReadPath(typeof raw === 'string' ? raw : '', workspaceDir);
  if (dir === path.parse(dir).root) {
    const limits = BROAD_SEARCH_LIMITS.filesystemRoot;
    return { dir, bound: { label: '/', ...limits, note: boundNote('/', limits) } };
  }
  if (dir === resolveReadPath('$HOME', workspaceDir)) {
    const limits = BROAD_SEARCH_LIMITS.home;
    return { dir, bound: { label: '$HOME', ...limits, note: boundNote('$HOME', limits) } };
  }
  return { dir, bound: null };
}

/**
 * Keep at most `share` matching lines per file, in the order the search found
 * them, so one hot file cannot fill the result list. Context lines stay with
 * the matches they belong to; once a file is capped, the rest of it is dropped.
 */
function applyPerFileShare(
  matches: string[],
  share: number
): { kept: string[]; capped: Set<string> } {
  const kept: string[] = [];
  const counts = new Map<string, number>();
  const capped = new Set<string>();
  for (const line of matches) {
    // Rendered as `path:line:> content`; `path:line-| content` is context.
    const parsed = line.match(/^(.*):\d+(:>|-\|) /);
    if (!parsed) {
      kept.push(line);
      continue;
    }
    const [, file, marker] = parsed;
    if (marker === '-|') {
      if (!capped.has(file)) kept.push(line);
      continue;
    }
    const count = counts.get(file) ?? 0;
    if (count >= share) {
      capped.add(file);
      continue;
    }
    counts.set(file, count + 1);
    kept.push(line);
  }
  return { kept, capped };
}

/** Name the files whose match list stopped at the per-file share. */
function perFileCappedNote(capped: Set<string>, share: number): string {
  if (capped.size === 0) return '';
  const names = [...capped];
  const shown = names.slice(0, 3).join(', ');
  const rest = names.length > 3 ? ` and ${names.length - 3} more` : '';
  return (
    `\n\n(per-file cap of ${share} matches hit in ${shown}${rest} — ` +
    'search one file directly, raise max_matches_per_file, or narrow the glob)'
  );
}

/**
 * Offset of the first NUL byte in the first 8 KB of a file, or null for text.
 * ripgrep skips binary files, so a match that exists only inside one came back
 * as "No matches found". A UTF-16 BOM means the NULs are text: ripgrep
 * transcodes those files, so calling them binary would be a false negative.
 */
async function binaryOffsetAt(file: string): Promise<number | null> {
  try {
    const handle = await fs.open(file, 'r');
    try {
      const buf = Buffer.alloc(8192);
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      const head = buf.subarray(0, bytesRead);
      if (hasUtf16Bom(head)) return null;
      const at = head.indexOf(0);
      return at >= 0 ? at : null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

function withBoundNote(text: string, location: SearchLocation): string {
  if (!location.bound) return text;
  return `${text}\n${location.bound.note}`;
}

/**
 * A search under a path that does not exist used to answer "No matches found",
 * which reads as "the code is not there". Stat first, so a typo says so.
 * Returns the refusal text, or null when the target exists (or cannot be
 * judged, in which case the search itself will report its own failure).
 */
async function missingSearchTarget(
  location: SearchLocation,
  rawPath: unknown
): Promise<string | null> {
  try {
    await fs.stat(location.dir);
    return null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null;
  }
  const shown = typeof rawPath === 'string' && rawPath.trim() ? rawPath.trim() : '.';
  return (
    `Error: no such path: ${shown}. Nothing was searched. ` +
    'Use list_directory to check the path, or omit path to search the workspace root.'
  );
}

function presentSearch(text: string, location: SearchLocation, incomplete = false): string {
  if (incomplete) {
    if (text === 'No files found' || text === 'No matches found')
      text = 'No matching output collected.';
    text +=
      '\nIncomplete bounded search: rg ended with errors or a time limit. Results may be empty or partial; narrow the search path.';
  }
  return redactEgress(withBoundNote(text, location));
}

export const searchFilesTool: Tool = {
  name: 'search_files',
  description:
    'Find files by glob (gitignore-aware, newest first). Default root is the workspace. Searches of / or $HOME are capped. Prefer this over exec find. Not for matching file contents (search_code) or listing one directory (list_directory). For an open-ended pass, call tool_search group=subagent, then create_subagent scope=explore.',
  metadata: {
    leanDescription:
      'Find files by glob (gitignore-aware, newest first). Prefer over exec find. Not for contents (search_code).',
    promptGuidelines: [
      'Batch independent reads and searches. Find paths with search_files, not shell find.',
    ],
    classification: { singleCallExempt: true, discovery: true },
    noReplay: true,
    sideEffectClass: 'readonly',
    planMode: 'allow',
  },
  inputSchema: {
    type: 'object',
    properties: {
      pattern: {
        type: 'string',
        description: 'Glob pattern (e.g. "*.py", "src/**/*.ts", "**/SKILL.md")',
      },
      path: {
        type: 'string',
        description:
          'Directory to search. Defaults to the workspace root, not the filesystem root.',
      },
      maxResults: {
        type: 'number',
        description:
          'Max paths to return (default 100, max 500). Alias: head_limit (Claude Code Glob).',
      },
      head_limit: {
        type: 'number',
        description:
          'Alias for maxResults (Claude Code Glob head_limit). Cap on returned paths (newest first).',
      },
    },
    required: ['pattern'],
  },
  async execute(input, ctx) {
    try {
      const location = resolveSearchLocation(input.path, ctx.workspaceDir);
      const missing = await missingSearchTarget(location, input.path);
      if (missing) return redactEgress(missing);
      const rawLimit = Number(input.head_limit ?? input.maxResults);
      const requested = Math.min(
        500,
        Math.max(1, Math.floor(Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 100))
      );
      const limit = location.bound ? Math.min(requested, location.bound.maxResults) : requested;
      const pattern = String(input.pattern ?? '*');
      const timeoutMs = location.bound?.timeoutMs ?? 30_000;
      const maxDepth = location.bound?.maxDepth;

      // Prefer rg --files: gitignore-aware and fast on monorepos.
      let incomplete = false;
      let absPaths = await filesWithRg(location.dir, pattern, limit, timeoutMs, maxDepth, () => {
        incomplete = true;
      });
      if (absPaths === null) {
        absPaths = await walkMatch(location.dir, pattern, limit, {
          ...(maxDepth !== undefined ? { maxDepth, timeoutMs } : {}),
        });
      }

      const relative = absPaths.map((file) =>
        path.relative(ctx.workspaceDir, file).split(path.sep).join('/')
      );
      if (relative.length === 0) return presentSearch('No files found', location, incomplete);
      const truncated = absPaths.length >= limit;
      const header = truncated
        ? `Found ${relative.length}+ files (showing first ${limit}, newest first):\n`
        : `Found ${relative.length} file(s) (newest first):\n`;
      return presentSearch(header + relative.join('\n'), location, incomplete);
    } catch (err) {
      throw toolError('Error searching files', err);
    }
  },
};

export const searchCodeTool: Tool = {
  name: 'search_code',
  description:
    'Search file contents with a regex or literal (ripgrep when available). Default root is the workspace; / and $HOME are capped. Prefer this over exec grep. Not for reading a file you already know (read_file) or listing a directory (list_directory).\n' +
    'output_mode: content (default, matching lines), files_with_matches (paths only), or count. Filter with glob or type. case_sensitive defaults to true.',
  metadata: {
    leanDescription:
      'Search file contents by regex/literal (ripgrep). Not for a known file (read_file) or listing (list_directory).',
    promptGuidelines: ['Search content with search_code. Do not use shell grep for code search.'],
    classification: { singleCallExempt: true, discovery: true },
    noReplay: true,
    sideEffectClass: 'readonly',
    planMode: 'allow',
  },
  inputSchema: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'Regex or literal text to search for' },
      path: {
        type: 'string',
        description: 'File or directory. Defaults to the workspace. / and $HOME are capped.',
      },
      fileTypes: {
        type: 'string',
        description: 'Comma-separated extensions, e.g. ".ts,.js" (prefer glob or type).',
      },
      glob: {
        type: 'string',
        description: 'Glob filter for files (rg --glob), e.g. "*.ts", "src/**/*.{ts,tsx}"',
      },
      type: {
        type: 'string',
        description: 'ripgrep file type (rg --type), e.g. "ts", "py", "rust", "go", "java"',
      },
      output_mode: {
        type: 'string',
        enum: ['content', 'files_with_matches', 'count'],
        description:
          'content = matching lines (default); files_with_matches = paths only; count = per-file counts',
      },
      maxResults: {
        type: 'number',
        description: 'Max results (default 50, max 200). Alias: head_limit.',
      },
      head_limit: {
        type: 'number',
        description: 'Alias for maxResults.',
      },
      maxFileSize: {
        type: 'number',
        description: 'JS-fallback size cap in bytes (default 100KB).',
      },
      case_sensitive: {
        type: 'boolean',
        description: 'Case-sensitive match (default true).',
      },
      context_lines: {
        type: 'number',
        description: 'Context lines in content mode (default 1, max 3).',
      },
      multiline: {
        type: 'boolean',
        description: 'Multiline regex (default false).',
      },
      fixed_strings: {
        type: 'boolean',
        description: 'Treat pattern as literal text (no regex metacharacters; rg -F).',
      },
      max_matches_per_file: {
        type: 'number',
        description:
          'Max matching lines kept per file (default: a quarter of head_limit, min 3) so one bundled file cannot fill the result cap.',
      },
    },
    required: ['pattern'],
  },
  async execute(input, ctx) {
    // A blank pattern is a zero-length regex: it matches every line of every
    // file, so the "result" was a dump of the whole workspace. Refuse and name
    // the shape instead of spending the context budget on it.
    if (typeof input.pattern !== 'string' || !input.pattern.trim()) {
      return (
        'Error: search_code needs a pattern. Nothing was searched — pass the text or regex to find ' +
        '(e.g. "handleRequest", "TODO"). To match whitespace itself, pass a regex such as "\\\\s".'
      );
    }
    // head_limit is the Claude Code Grep name; maxResults is the Moss name.
    const rawLimit = Number(input.head_limit ?? input.maxResults);
    const maxResults = Math.min(Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 50, 200);
    const maxFileSize = Number(input.maxFileSize) || 100 * 1024;
    const caseSensitive = input.case_sensitive !== false;
    const contextLines = Math.min(3, Math.max(0, Math.floor(Number(input.context_lines ?? 1))));
    const outputMode = parseOutputMode(input.output_mode);
    const multiline = input.multiline === true;
    // Qoder Grep `fixed_strings`: search text that contains regex punctuation
    // (`foo(`, `a.b`, `x[0]`) without hand-escaping it.
    const fixedStrings = input.fixed_strings === true;
    // Fair share of the result cap per file. Searching one file on purpose
    // (`path: 'src/loop.ts'`) keeps the full budget: that file is the subject,
    // so capping it would hide the calls the model asked for.
    const rawPerFile = Math.floor(Number(input.max_matches_per_file));
    const fairShare = Number.isFinite(rawPerFile) && rawPerFile > 0 ? rawPerFile : null;
    const globFilter =
      typeof input.glob === 'string' && input.glob.trim() ? input.glob.trim() : null;
    const typeFilter =
      typeof input.type === 'string' && input.type.trim() ? input.type.trim() : null;
    const extensions = input.fileTypes
      ? String(input.fileTypes)
          .split(',')
          .map((e) => {
            const t = e.trim().toLowerCase();
            return t.startsWith('.') ? t : `.${t}`;
          })
          .filter(Boolean)
      : null;

    let regex: RegExp;
    try {
      if (!fixedStrings && !isSafeRegex(String(input.pattern))) {
        return redactEgress(
          'Error: pattern rejected as potentially unsafe (ReDoS risk). Use a simpler pattern.'
        );
      }
      regex = new RegExp(
        fixedStrings ? literalPattern(String(input.pattern)) : String(input.pattern),
        caseSensitive ? (multiline ? 'ms' : '') : multiline ? 'ims' : 'i'
      );
    } catch (err) {
      return redactEgress(
        `Invalid regex pattern: ${errorMessage(err)}` +
          (fixedStrings ? '' : ' (pass fixed_strings: true to search the text literally)')
      );
    }

    try {
      const location = resolveSearchLocation(input.path, ctx.workspaceDir);
      const missing = await missingSearchTarget(location, input.path);
      if (missing) return redactEgress(missing);
      const patternStr = String(input.pattern);
      const cappedResults = location.bound
        ? Math.min(maxResults, location.bound.maxResults)
        : maxResults;
      const timeoutMs = location.bound?.timeoutMs ?? 30_000;
      const maxDepth = location.bound?.maxDepth;
      const targetIsFile = await fs
        .stat(location.dir)
        .then((stat) => stat.isFile())
        .catch(() => false);
      const fairShareLimit =
        outputMode === 'content' && !targetIsFile
          ? (fairShare ?? Math.max(3, Math.ceil(cappedResults / 4)))
          : null;
      // Gather four budgets' worth so later files still appear after the share
      // is applied; with only one budget's worth the first hot file fills it.
      const collectLimit = fairShareLimit !== null ? cappedResults * 4 : cappedResults;
      let incomplete = false;
      // Prefer ripgrep when available: respects .gitignore and is far
      // faster than the in-process walk on large repos.
      const rgResults = await grepWithRg({
        searchDir: location.dir,
        pattern: patternStr,
        extensions,
        glob: globFilter,
        type: typeFilter,
        limit: cappedResults,
        timeoutMs,
        displayRoot: ctx.workspaceDir,
        caseSensitive,
        contextLines: outputMode === 'content' ? contextLines : 0,
        outputMode,
        multiline,
        fixedStrings,
        maxPerFile: collectLimit,
        collectLimit,
        onIncomplete: () => {
          incomplete = true;
        },
        ...(maxDepth !== undefined ? { maxDepth } : {}),
      });

      let matches: string[];
      if (rgResults !== null) {
        matches = rgResults;
      } else {
        // JS fallback — limited output_mode support (content + files_with_matches + count)
        matches = await grepWalk(
          location.dir,
          regex,
          extensions,
          cappedResults,
          maxFileSize,
          timeoutMs,
          ctx.workspaceDir,
          {
            outputMode,
            contextLines: outputMode === 'content' ? contextLines : 0,
            glob: globFilter,
            maxPerFile: collectLimit,
            collectLimit,
            ...(maxDepth !== undefined ? { maxDepth } : {}),
          }
        );
      }
      if (matches.length === 0) {
        const binaryAt = targetIsFile ? await binaryOffsetAt(location.dir) : null;
        if (binaryAt !== null) {
          const shown = String(input.path ?? '');
          return presentSearch(
            `No text matches in ${shown} — the file is binary (NUL byte at offset ${String(binaryAt)}), ` +
              'so its contents were skipped. To match inside it, run ' +
              `exec: rg -a ${JSON.stringify(patternStr)} ${JSON.stringify(shown)}`,
            location,
            incomplete
          );
        }
        return presentSearch('No matches found', location, incomplete);
      }
      // A capped search has to say so: an unmarked short list reads as "these
      // are all the matches". Content mode budgets result lines, and each match
      // brings up to 2*contextLines-1 extra context lines with it.
      const resultCap =
        outputMode === 'content'
          ? cappedResults * (contextLines > 0 ? contextLines * 2 + 1 : 1)
          : cappedResults;
      const rawCount = matches.length;
      // Qoder `Grep.max_matches_per_file`: one hot file must not spend the whole
      // result budget — but only when the result actually overflows. A 6-match
      // file inside a 20-line budget is a complete answer and stays complete.
      let saturatedNote = '';
      if (fairShareLimit !== null && (rawCount >= resultCap || fairShare !== null)) {
        const share = applyPerFileShare(matches, fairShareLimit);
        matches = share.kept;
        saturatedNote = perFileCappedNote(share.capped, fairShareLimit);
      }
      // With the wider pool, "more than the budget" is proof; without it the
      // pool ends at the budget, so filling it is the only signal there is.
      const truncated = fairShareLimit !== null ? rawCount > resultCap : rawCount >= resultCap;
      if (matches.length > resultCap) matches = matches.slice(0, resultCap);
      const capNote = truncated
        ? `\n\n(results truncated at ${matches.length} ${
            outputMode === 'content' ? 'lines' : 'files'
          }; raise head_limit (max 200) or narrow the pattern/glob for the rest)`
        : '';
      if (outputMode === 'files_with_matches') {
        return presentSearch(
          `Files with matches (${matches.length}):\n${matches.join('\n')}${capNote}`,
          location,
          incomplete
        );
      }
      if (outputMode === 'count') {
        return presentSearch(
          `Match counts (${matches.length} files):\n${matches.join('\n')}${capNote}`,
          location,
          incomplete
        );
      }
      return presentSearch(matches.join('\n') + capNote + saturatedNote, location, incomplete);
    } catch (err) {
      throw toolError('Error searching code', err);
    }
  },
};

export interface GrepWalkOptions {
  outputMode?: SearchCodeOutputMode;
  contextLines?: number;
  glob?: string | null;
  maxDepth?: number;
  /** Matching lines kept per file in content mode (same share as ripgrep). */
  maxPerFile?: number;
  /** Lines gathered before the caller applies its per-file share. */
  collectLimit?: number;
}

export async function grepWalk(
  dir: string,
  regex: RegExp,
  extensions: string[] | null,
  limit: number,
  maxFileSize: number,
  timeoutMs: number,
  displayRoot = dir,
  options: GrepWalkOptions = {}
): Promise<string[]> {
  const outputMode = options.outputMode ?? 'content';
  const contextLines = options.contextLines ?? 2;
  const globFilter = options.glob ?? null;
  const maxDepth = options.maxDepth;
  const maxPerFile = Math.max(1, options.maxPerFile ?? limit);
  const collectLimit = Math.max(limit, options.collectLimit ?? limit);
  const results: string[] = [];
  const fileCounts = new Map<string, number>();
  const deadline = Date.now() + timeoutMs;

  async function walk(d: string, depth: number) {
    if (results.length >= collectLimit || Date.now() > deadline) return;
    if (maxDepth !== undefined && depth > maxDepth) return;
    if (outputMode !== 'content' && fileCounts.size >= limit) return;
    let entries;
    try {
      entries = await fs.readdir(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (results.length >= collectLimit || Date.now() > deadline) return;
      if (outputMode !== 'content' && fileCounts.size >= limit) return;
      const full = path.join(d, e.name);
      if (e.isDirectory()) {
        if (IGNORE_DIRS.has(e.name)) continue;
        await walk(full, depth + 1);
      } else if (e.isFile()) {
        if (extensions && !extensions.some((ext) => e.name.toLowerCase().endsWith(ext))) continue;
        const relPath = path.relative(displayRoot, full).split(path.sep).join('/');
        if (globFilter) {
          try {
            if (
              !micromatch.isMatch(relPath, globFilter, { dot: false, nocase: true }) &&
              !micromatch.isMatch(e.name, globFilter, { dot: false, nocase: true })
            ) {
              continue;
            }
          } catch {
            // invalid glob — skip filter
          }
        }
        await scanFile(full, relPath);
      }
    }
  }

  async function scanFile(full: string, relPath: string) {
    try {
      const stat = await fs.stat(full);
      if (stat.size > maxFileSize) return;
      const content = await fs.readFile(full, 'utf-8');
      const lines = content.split('\n');
      let fileMatchCount = 0;
      for (let i = 0; i < lines.length; i++) {
        regex.lastIndex = 0;
        if (!regex.test(lines[i])) continue;
        if (outputMode === 'content' && fileMatchCount >= maxPerFile) break;
        fileMatchCount++;
        if (outputMode === 'content') {
          if (results.length >= collectLimit) break;
          const ctxBefore = Math.max(0, i - contextLines);
          const ctxAfter = Math.min(lines.length - 1, i + contextLines);
          for (let j = ctxBefore; j <= ctxAfter; j++) {
            const marker = j === i ? ':>' : '-|';
            results.push(`${relPath}:${j + 1}${marker} ${lines[j].slice(0, 200)}`);
          }
          i = ctxAfter;
        }
      }
      // Multiline whole-file fallback when per-line scan found nothing.
      if (fileMatchCount === 0 && (regex.flags.includes('s') || regex.flags.includes('m'))) {
        regex.lastIndex = 0;
        if (regex.test(content)) {
          fileMatchCount = 1;
          if (outputMode === 'content' && results.length < collectLimit) {
            results.push(`${relPath}:1:> [multiline match]`);
          }
        }
      }
      if (fileMatchCount > 0) {
        if (outputMode === 'files_with_matches') {
          if (!fileCounts.has(relPath)) {
            fileCounts.set(relPath, fileMatchCount);
            results.push(relPath);
          }
        } else if (outputMode === 'count') {
          if (!fileCounts.has(relPath)) {
            fileCounts.set(relPath, fileMatchCount);
            results.push(`${relPath}: ${fileMatchCount}`);
          }
        }
      }
    } catch {
      // unreadable file
    }
  }

  // A target that is itself a file was previously invisible: `readdir` on it
  // fails and the walk returned nothing, so `path: 'src/x.ts'` said
  // "No matches found" about a file that matched.
  const target = await fs.stat(dir).catch(() => null);
  if (target?.isFile()) {
    await scanFile(dir, path.relative(displayRoot, dir).split(path.sep).join('/'));
    return results;
  }
  await walk(dir, 0);
  return results;
}

// Tool naming convention:
// - Function/const names use camelCase (e.g., editFileTool, webFetchTool)
// - tool.name fields use snake_case (e.g., 'edit_file', 'web_fetch')
// This convention is relied upon by tool classification logic (e.g., classifyTool in onboarding.ts)
// and capability pack registration. Maintain consistency when adding new tools.
