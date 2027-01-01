import { stableSerializeToolInput } from './tool-idempotent-replay.js';
import {
  isDiscoveryTool,
  isFileMutationTool,
  isFileReadTool,
  isShellCommandTool,
  isSingleCallExemptTool,
  isSurgicalEditTool,
  isVerifyShellTool,
} from './tool-classes.js';
import { createHash } from 'node:crypto';
import { ErrorCode } from '@rdk-moss/foundation/errors.js';
import { readEnv } from '@rdk-moss/foundation/utils/env-compat.js';
import type { ToolExecutionReceipt } from '@rdk-moss/contracts/messages.js';
import path from 'node:path';
import {
  canonicalPath,
  findProtectedWrite,
} from '@rdk-moss/foundation/safety/shell-write-detect.js';
import {
  FILE_UNCHANGED_TRUNCATED_STUB,
  FULL_FILE_HEADER,
} from '@rdk-moss/contracts/file-read-observation.js';

// No limit in this file has a default. Each one is the harness deciding that
// the model has repeated, failed, re-read or searched enough, and the call it
// stops never runs. A host that runs unattended work can set a limit for one
// run with the MOSS_TOOL_LOOP_* variables; without them the model decides when
// to stop retrying. What stays on is what does not judge the model: the
// read-scope lock and the two budgets below.
//
// No matter how often an observation changes, bounded probes cannot extend a
// single signature indefinitely or collectively evade the run's other limits.
const FRESH_OBSERVATION_SIGNATURE_LIMIT = 12;
const FRESH_OBSERVATION_EXTRA_LIMIT = 24;
/** Ordinary repeats a fresh observation may make before it counts as extra. */
const FRESH_OBSERVATION_BASE_LIMIT = 3;

export type SameCommandFailureStreak = {
  count: number;
  outputKey: string;
  displayCommand: string;
};

export type ToolLoopGuardState = {
  bySignature: Map<string, number>;
  freshObservations: Map<
    string,
    { fingerprint?: string; unchanged: number; probed: boolean; unverified?: boolean }
  >;
  freshObservationExtras: number;
  byTool: Map<string, number>;
  byToolFailure: Map<string, { count: number; timeouts: number }>;
  // Per-URL failure count for web_fetch. web_fetch targets are independent
  // (different hosts fail for different reasons — a 401 on Reuters says
  // nothing about whether IEEE's RSS is fetchable), so a tool-level failure
  // cap would punish legitimate source-switching. Only a *single URL*
  // failing repeatedly counts toward blocking that URL.
  byWebFetchUrlFailure: Map<string, number>;
  /**
   * Per-file surgical-edit failures (edit_file / multi_edit). Prevents
   * thrashing the same path with slightly different old_string after reads
   * go stale — Claude Code "read then edit" discipline at the loop layer.
   */
  byEditPathFailure: Map<string, number>;
  /**
   * O96: per normalized command signature — consecutive normal non-zero exits
   * with substantially identical output. Does not feed byToolFailure.
   */
  bySameCommandFailure: Map<string, SameCommandFailureStreak>;
  /**
   * O97: paths whose edit/write was just refused for read scope (partial
   * window, file content not attached). While locked, an exec that would write
   * the same file is blocked too, so the model cannot route around the edit
   * tool with `node -e` / `sed -i` / redirects. Cleared by a full read_file of
   * the path or a successful edit/write to it.
   */
  readScopeLockedPaths: Set<string>;
  /** O97: thrash counter key → path as the model wrote it (for realpath compare). */
  editPathRaw?: Map<string, string>;
  /** Workspace the run's tools resolve relative paths against. */
  workspaceDir?: string;

  webSearchQueries: Set<string>;
  total: number;
};

function resolveOptionalPositiveIntEnv(name: string, fallback?: number): number | undefined {
  const raw = readEnv(name);
  if (!raw) return fallback;
  const normalized = raw.trim().toLowerCase();
  if (
    normalized === '0' ||
    normalized === 'off' ||
    normalized === 'false' ||
    normalized === 'disabled'
  ) {
    return undefined;
  }
  const value = Number.parseInt(raw, 10);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizePathKey(raw: string): string {
  return raw.trim().replace(/\\/g, '/').toLowerCase();
}

/** One instance per run. Without an explicit budget only count failures. */
export function createToolFailureGuard(policy?: {
  identicalLimit: number;
  toolLimit: (name: string) => number;
}) {
  type Call = { name: string; input?: Record<string, unknown> };
  const failures = new Map<string, number>();
  const key = ({ name, input }: Call) =>
    createHash('sha256')
      .update(stableSerializeToolInput({ name, input: input ?? {} }))
      .digest('hex');
  return {
    observe(call: Call, result: { isError?: boolean; aborted?: unknown; outcome?: string }) {
      if (
        !call.name ||
        result.aborted ||
        (result.outcome && !['ok', 'error'].includes(result.outcome))
      )
        return;
      if (!result.isError && result.outcome !== 'error') return failures.clear();
      const id = `tool:${call.name}`;
      const count = (failures.get(id) ?? 0) + 1;
      failures.set(id, count);
      if (policy) {
        const args = key(call);
        failures.set(args, (failures.get(args) ?? 0) + 1);
      }
      return count;
    },
    inspect(call: Call) {
      const count = failures.get(`tool:${call.name}`) ?? 0;
      if (!policy) return { count, identical: 0, blocked: undefined, warn: false };
      const identical = count ? (failures.get(key(call)) ?? 0) : 0;
      const limit = policy.toolLimit(call.name);
      const blocked: 'identical' | 'tool' | undefined =
        identical >= policy.identicalLimit ? 'identical' : count >= limit ? 'tool' : undefined;
      return { identical, count, blocked, warn: !!blocked || count >= Math.max(2, limit - 1) };
    },
  };
}

/**
 * All workspace paths touched by a surgical edit call. multi_edit / apply_patch
 * can touch many files — thrash must count every path, not only the first.
 * @internal exported for tests
 */
export function collectSurgicalEditPathKeys(input?: Record<string, unknown>): string[] {
  const keys = rawMutationPaths('edit_file', input).map(normalizePathKey);
  const patch = input?.patch;
  if (!keys.length && typeof patch === 'string' && patch.trim())
    keys.push(normalizePathKey(`patch:${patch.length}:${patch.slice(0, 64)}`));
  return [...new Set(keys)];
}

export function rawMutationPaths(toolName: string, input?: Record<string, unknown>): string[] {
  if (!input) return [];
  const out: string[] = [];
  if (typeof input.path === 'string' && input.path.trim()) out.push(input.path);
  if (typeof input.file_path === 'string' && input.file_path.trim()) out.push(input.file_path);
  if (Array.isArray(input.edits)) {
    for (const e of input.edits) {
      const p = (e as { path?: unknown } | null)?.path;
      if (typeof p === 'string' && p.trim()) out.push(p);
    }
  }
  if (typeof input.patch === 'string') {
    for (const m of input.patch.matchAll(/\*\*\*\s+(?:Update|Delete|Add)\s+File:\s*(\S+)/gi)) {
      if (m[1]) out.push(m[1]);
    }
  }
  if (toolName === 'move_file' && typeof input.destination === 'string')
    out.push(input.destination);
  return out;
}

function lockKey(state: ToolLoopGuardState, raw: string): string {
  return canonicalPath(path.resolve(state.workspaceDir ?? process.cwd(), raw));
}

export function recordPartialReadRefusal(state: ToolLoopGuardState, file: string) {
  state.readScopeLockedPaths.add(lockKey(state, file));
}

function trackReadScopeLocks(
  state: ToolLoopGuardState,
  toolName: string,
  isError: boolean,
  resultText: string | undefined,
  input: Record<string, unknown> | undefined,
  outputTruncated: boolean
): void {
  const locks = state.readScopeLockedPaths;
  if (!locks) return;
  if (toolName === 'read_file' || isFileReadTool(toolName)) {
    const full =
      input && input.offset === undefined && input.limit === undefined && input.format !== 'csv';
    const readPath = input?.path ?? input?.file_path;
    const complete =
      typeof resultText === 'string' &&
      resultText !== FILE_UNCHANGED_TRUNCATED_STUB &&
      (resultText.startsWith(FULL_FILE_HEADER) ||
        !/(?:^|\n)\[\.\.\.(?: truncated\b|输出已)/.test(resultText)) &&
      !outputTruncated;
    if (full && !isError && complete && typeof readPath === 'string') {
      const readKey = lockKey(state, readPath);
      locks.delete(readKey);
      // A new full observation is the recovery promised by the edit guard.
      // Resolve aliases so reading an absolute path also recovers relative edits.
      for (const key of state.byEditPathFailure.keys()) {
        if (lockKey(state, state.editPathRaw?.get(key) ?? key) !== readKey) continue;
        state.byEditPathFailure.delete(key);
        state.editPathRaw?.delete(key);
      }
    }
    return;
  }
  if (!isFileMutationTool(toolName)) return;
  if (!locks.size && !resolveOptionalPositiveIntEnv('MOSS_TOOL_LOOP_EDIT_PATH_FAILURE_LIMIT'))
    return;
  for (const raw of rawMutationPaths(toolName, input)) {
    // Remember the real path behind the (lower-cased) thrash counter key.
    state.editPathRaw?.set(normalizePathKey(raw), raw);
    if (!isError) locks.delete(lockKey(state, raw));
  }
}

export function createToolLoopGuardState(
  options: { workspaceDir?: string } = {}
): ToolLoopGuardState {
  return {
    ...(options.workspaceDir ? { workspaceDir: options.workspaceDir } : {}),
    editPathRaw: new Map(),
    bySignature: new Map(),
    freshObservations: new Map(),
    freshObservationExtras: 0,
    byTool: new Map(),
    byToolFailure: new Map(),
    byWebFetchUrlFailure: new Map(),
    byEditPathFailure: new Map(),
    bySameCommandFailure: new Map(),
    readScopeLockedPaths: new Set(),
    webSearchQueries: new Set(),
    total: 0,
  };
}

/** Record only an actual, successful observation for the original input. */
export function recordFreshObservationOutcome(
  state: ToolLoopGuardState,
  toolName: string,
  input: Record<string, unknown>,
  resultText: string,
  options: { unchanged?: boolean } = {}
): void {
  const signature = `${toolName}:${stableSerializeToolInput(input)}`;
  const observation = state.freshObservations.get(signature);
  if (!observation) return;
  observation.unverified = false;
  if (options.unchanged) {
    observation.unchanged += 1;
    return;
  }
  const fingerprint = createHash('sha256').update(resultText).digest('hex');
  if (fingerprint === observation.fingerprint) {
    observation.unchanged += 1;
  } else {
    observation.fingerprint = fingerprint;
    observation.unchanged = 1;
    observation.probed = false;
  }
}

/** A rewritten or failed call cannot establish freshness for the requested input. */
export function markFreshObservationUnverified(
  state: ToolLoopGuardState,
  toolName: string,
  inputSignature: string
): void {
  const observation = state.freshObservations.get(`${toolName}:${inputSignature}`);
  if (observation) observation.unverified = true;
}

// Normalize a web_fetch URL to a stable key for per-URL failure counting.
// Strips the fragment and a trailing slash so trivial variations (a `#section`
// anchor, a cosmetic trailing slash) don't let the model reset the counter on
// what is effectively the same fetch. Query string is kept — different query
// strings can be genuinely different resources. Returns null if the input has
// no usable URL (empty, wrong type, or unparseable), in which case callers
// fall back to tool-level tracking rather than silently dropping the signal.
function normalizeWebFetchUrlKey(input: unknown): string | null {
  const raw =
    typeof input === 'object' && input !== null
      ? String((input as Record<string, unknown>)?.url ?? '').trim()
      : '';
  if (!raw) return null;
  try {
    const url = new URL(raw);
    url.hash = '';
    const key = `${url.origin}${url.pathname}${url.search}`.replace(/\/$/, '') || url.origin;
    return key || null;
  } catch {
    // Not a valid absolute URL — key on the raw string so repeated identical
    // garbage still counts, but distinct garbage strings don't collide.
    return raw;
  }
}

/**
 * O96: normalize exec / run_tests command for same-command streak keys.
 * @internal exported for tests
 */
export function normalizeVerifyCommandSignature(
  toolName: string,
  input?: Record<string, unknown>
): { key: string; display: string } | null {
  if (toolName === 'exec') {
    const cmd = typeof input?.command === 'string' ? input.command.trim().replace(/\s+/g, ' ') : '';
    if (!cmd) return null;
    return { key: `exec:${cmd.toLowerCase()}`, display: cmd };
  }
  if (toolName === 'run_tests') {
    const file = typeof input?.file === 'string' && input.file.trim() ? input.file.trim() : '';
    const cmd =
      typeof input?.command === 'string' && input.command.trim() ? input.command.trim() : '';
    const display = file ? `node --test ${file}` : cmd || 'npm test';
    return { key: `run_tests:${display.toLowerCase().replace(/\s+/g, ' ')}`, display };
  }
  return null;
}

function normalizeShellOutputFingerprint(resultText: string): string {
  return resultText
    .trim()
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n');
}

export function recordToolLoopOutcome(
  state: ToolLoopGuardState,
  receipt: Pick<
    ToolExecutionReceipt,
    'toolName' | 'status' | 'exitCode' | 'verification' | 'errorCode' | 'denial'
  >,
  input: Record<string, unknown>,
  resultText: string,
  outputTruncated = false
): void {
  const { toolName, status, exitCode, verification } = receipt;
  // File preflight can lock a path before dispatch. Only a real success unlocks it.
  trackReadScopeLocks(state, toolName, status !== 'succeeded', resultText, input, outputTruncated);
  if (status === 'cancelled' || status === 'replayed' || status === 'denied' || receipt.denial)
    return;
  // With approvals enabled an invalid edit can fail in preflight. It consumes
  // only the opt-in edit budget, never a dispatch or a general tool failure.
  const proposal = status === 'not_executed';
  if (
    isSurgicalEditTool(toolName) &&
    status !== 'succeeded' &&
    (!proposal || receipt.errorCode === ErrorCode.USER_INPUT_INVALID)
  ) {
    if (!resolveOptionalPositiveIntEnv('MOSS_TOOL_LOOP_EDIT_PATH_FAILURE_LIMIT')) return;
    const keys = collectSurgicalEditPathKeys(input);
    for (const key of keys)
      state.byEditPathFailure.set(key, (state.byEditPathFailure.get(key) ?? 0) + 1);
    if (keys.length) return;
  }
  if (proposal) return;
  if (isVerifyShellTool(toolName)) {
    const sig = normalizeVerifyCommandSignature(toolName, input);
    // Shell launch failures consume the tool budget. A completed check only
    // counts against repetitions of the same command with unchanged output.
    const launchFailed =
      exitCode === 126 || exitCode === 127 || (exitCode === 9009 && process.platform === 'win32');
    if (
      status === 'failed' &&
      !launchFailed &&
      (verification === 'failed' || (exitCode != null && exitCode !== 0))
    ) {
      if (sig) {
        const outputKey = normalizeShellOutputFingerprint(resultText);
        const prev = state.bySameCommandFailure.get(sig.key);
        state.bySameCommandFailure.set(sig.key, {
          count: prev?.outputKey === outputKey ? prev.count + 1 : 1,
          outputKey,
          displayCommand: sig.display,
        });
      }
      return;
    }
    if (sig) state.bySameCommandFailure.delete(sig.key);
  }
  if (status === 'succeeded') return;
  // web_fetch failures are tracked per-URL (see ToolLoopGuardState) so that a
  // failed host doesn't poison the tool's reputation for unrelated hosts.
  if (toolName === 'web_fetch') {
    const url = normalizeWebFetchUrlKey(input);
    if (url) {
      state.byWebFetchUrlFailure.set(url, (state.byWebFetchUrlFailure.get(url) ?? 0) + 1);
      return;
    }
    // No URL to key on (shouldn't happen for web_fetch) — fall through to the
    // generic tool-level counter rather than silently dropping the signal.
  }
  const failures = state.byToolFailure.get(toolName) ?? { count: 0, timeouts: 0 };
  failures.count++;
  if (status === 'timed_out') failures.timeouts++;
  state.byToolFailure.set(toolName, failures);
}

export function formatToolLoopGuardMessage(reason: string, toolName: string): string {
  return `[moss-agent] Tool loop guard stopped ${toolName} before execution (${reason}). No new result was produced.`;
}

export function shouldShortCircuitToolCall(
  state: ToolLoopGuardState,
  toolName: string,
  input: Record<string, unknown>,
  options: { freshObservation?: boolean } = {}
): string | null {
  const identicalLimit = resolveOptionalPositiveIntEnv('MOSS_TOOL_LOOP_IDENTICAL_LIMIT');
  const singleToolLimit = resolveOptionalPositiveIntEnv('MOSS_TOOL_LOOP_SINGLE_TOOL_LIMIT');
  const totalLimit = resolveOptionalPositiveIntEnv('MOSS_TOOL_LOOP_TOTAL_LIMIT');
  const failureLimit = resolveOptionalPositiveIntEnv('MOSS_TOOL_LOOP_FAILURE_LIMIT');
  const discoveryFailureLimit = resolveOptionalPositiveIntEnv(
    'MOSS_TOOL_LOOP_DISCOVERY_FAILURE_LIMIT'
  );
  const editPathFailureLimit = resolveOptionalPositiveIntEnv(
    'MOSS_TOOL_LOOP_EDIT_PATH_FAILURE_LIMIT'
  );
  const signature = `${toolName}:${stableSerializeToolInput(input)}`;
  const sameSignatureCount = state.bySignature.get(signature) ?? 0;
  const sameToolCount = state.byTool.get(toolName) ?? 0;
  const failures = state.byToolFailure.get(toolName);
  const effectiveFailureLimit =
    isDiscoveryTool(toolName) && discoveryFailureLimit !== undefined
      ? discoveryFailureLimit
      : failureLimit;

  // A batch can exceed an explicit limit on any of its paths.
  if (isSurgicalEditTool(toolName) && editPathFailureLimit !== undefined) {
    const pathKeys = collectSurgicalEditPathKeys(input);
    for (const pathKey of pathKeys) {
      const pathFails = state.byEditPathFailure.get(pathKey) ?? 0;
      if (pathFails >= editPathFailureLimit) {
        return `edit thrash on ${pathKey}: ${pathFails} failed surgical edit(s) this turn`;
      }
    }
  }

  // O97: once the edit tools refused a path (read scope, or edit thrash), an
  // exec must not write that same file behind their back.
  if (isShellCommandTool(toolName) && typeof input.command === 'string') {
    const locked = new Set(state.readScopeLockedPaths ?? []);
    const display = new Map<string, string>();
    if (editPathFailureLimit !== undefined) {
      for (const [key, fails] of state.byEditPathFailure) {
        if (fails < editPathFailureLimit) continue;
        const raw = state.editPathRaw?.get(key) ?? key;
        const k = lockKey(state, raw);
        locked.add(k);
        // Display keys keep real casing (findProtectedWrite returns the
        // case-preserving canonical path); folded keys only match the set.
        display.set(
          canonicalPath(path.resolve(state.workspaceDir ?? process.cwd(), raw), false),
          raw
        );
      }
    }
    const base = state.workspaceDir ? canonicalPath(state.workspaceDir, false) : process.cwd();
    const cwd = typeof input.cwd === 'string' && input.cwd ? path.resolve(base, input.cwd) : base;
    const hit = findProtectedWrite(input.command, cwd, locked);
    if (hit) {
      const shown = display.get(hit) ?? path.relative(base, hit) ?? hit;
      return `shell write to edit-locked file ${(shown || hit).split(path.sep).join('/')}`;
    }
  }

  // O96: same-command identical-output streak (independent of byToolFailure).
  if (isVerifyShellTool(toolName)) {
    const sameCmdLimit = resolveOptionalPositiveIntEnv('MOSS_TOOL_LOOP_SAME_COMMAND_LIMIT');
    const sig = normalizeVerifyCommandSignature(toolName, input);
    if (sig && sameCmdLimit !== undefined) {
      const streak = state.bySameCommandFailure.get(sig.key);
      if (streak && streak.count >= sameCmdLimit) {
        return `same check failed repeatedly (${streak.count}×): ${streak.displayCommand}`;
      }
    }
  }

  // web_fetch failures are tracked per-URL (see ToolLoopGuardState), so the
  // block decision for a given web_fetch call keys off its own URL, not the
  // aggregate tool-level counter. A different URL that has never failed stays
  // at 0 and is never blocked by other hosts' failures.
  if (toolName === 'web_fetch' && failureLimit !== undefined) {
    const urlKey = normalizeWebFetchUrlKey(input);
    if (urlKey) {
      const urlFailureCount = state.byWebFetchUrlFailure.get(urlKey) ?? 0;
      if (urlFailureCount >= failureLimit) {
        return `web_fetch on ${urlKey} has failed ${urlFailureCount} time(s) in this user turn`;
      }
    }
    // web_fetch without a URL (or with an unparseable one) skips the
    // failure-based short-circuit entirely — there's no stable key to count
    // against, and the identical-input / single-tool / total guards below
    // still bound it.
  } else if (
    effectiveFailureLimit !== undefined &&
    failures &&
    failures.count >= effectiveFailureLimit
  ) {
    const reason = failures.count === failures.timeouts ? 'timed out' : 'has failed';
    return `${toolName} ${reason} ${failures.count} time(s) in this user turn`;
  }
  const observation = options.freshObservation ? state.freshObservations.get(signature) : undefined;
  // A host can set or raise the ordinary identical-call limit. Fresh
  // observations still need their own absolute budgets in those modes; count
  // calls beyond at most the base allowance as extra observations.
  const freshBaseLimit = Math.min(
    identicalLimit ?? FRESH_OBSERVATION_BASE_LIMIT,
    FRESH_OBSERVATION_BASE_LIMIT
  );
  if (
    options.freshObservation &&
    (sameSignatureCount >= FRESH_OBSERVATION_SIGNATURE_LIMIT ||
      (sameSignatureCount >= freshBaseLimit &&
        state.freshObservationExtras >= FRESH_OBSERVATION_EXTRA_LIMIT))
  ) {
    return `identical input was already requested ${sameSignatureCount} time(s) in this user turn`;
  }
  if (identicalLimit !== undefined && sameSignatureCount >= identicalLimit) {
    if (
      !observation ||
      observation.unverified ||
      (observation.unchanged >= identicalLimit && observation.probed)
    ) {
      return `identical input was already requested ${sameSignatureCount} time(s) in this user turn`;
    }
  }
  if (
    singleToolLimit !== undefined &&
    !isSingleCallExemptTool(toolName) &&
    sameToolCount >= singleToolLimit
  ) {
    return `${toolName} has already been requested ${sameToolCount} time(s) in this user turn`;
  }
  // Per call, including calls batched in one response. A limit of 10 must
  // not let one response execute 30 calls.
  if (totalLimit !== undefined && state.total >= totalLimit) {
    return `the user turn already requested ${state.total} tool call(s)`;
  }

  const webSearchVariationLimit = resolveOptionalPositiveIntEnv('MOSS_WEB_SEARCH_VARIATION_LIMIT');
  if (webSearchVariationLimit !== undefined && toolName === 'web_search') {
    const query = String(input?.query ?? '')
      .trim()
      .toLowerCase();
    if (query && !state.webSearchQueries.has(query)) {
      const distinctCount = state.webSearchQueries.size;
      if (distinctCount >= webSearchVariationLimit) {
        return `web_search has already been called with ${distinctCount} different queries in this user turn`;
      }
    }
  }

  if (options.freshObservation) {
    const current = observation ?? { unchanged: 0, probed: false };
    if (!observation) state.freshObservations.set(signature, current);
    if (sameSignatureCount >= freshBaseLimit) state.freshObservationExtras += 1;
    if (identicalLimit !== undefined && current.unchanged >= identicalLimit) current.probed = true;
  }
  state.bySignature.set(signature, sameSignatureCount + 1);
  state.byTool.set(toolName, sameToolCount + 1);
  state.total += 1;
  if (toolName === 'web_search') {
    const query = String(input?.query ?? '')
      .trim()
      .toLowerCase();
    if (query) state.webSearchQueries.add(query);
  }
  return null;
}
