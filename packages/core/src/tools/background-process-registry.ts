/**
 * Background process registry: the agent-loop-facing state that tracks
 * spawned background commands (snapshots, output buffers, lifecycle
 * listeners, waits). Lives in core so the loop's completion reminders can
 * read it without crossing into the tools layer; the exec tool family is
 * the writer.
 */
import { randomBytes } from 'node:crypto';
import { runProcessSync, type ChildProcess } from '@rdk-moss/foundation/utils/run-process.js';
import type { CommandExecutionAdapter } from '@rdk-moss/contracts/execution.js';

export const IS_WIN = process.platform === 'win32';

const MAX_BUFFER = 256 * 1024;

export const MAX_PROCS = 32;

export const DEFAULT_SETTLE_MS = 1200;

export function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error)) return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

const KILL_ESCALATION_MS = 2000;

type BackgroundStatus = 'running' | 'exited' | 'killed' | 'error';

export interface BackgroundProcSnapshot {
  workspaceDir?: string;
  id: string;
  command: string;
  label?: string;
  /** Session that started the process, when the host provided one. */
  sessionKey?: string;
  pid?: number;
  status: BackgroundStatus;
  exitCode: number | null;
  timedOut?: boolean;
  target?: string;
  signal: NodeJS.Signals | null;
  startedAt: number;
  endedAt?: number;
  errorMessage?: string;
  droppedBytes?: number;
  /**
   * O108: protected-path changes detected by layer-3 snapshot when this
   * process fully exited (metadata only — never file contents).
   */
  protectedPathChanges?: ReadonlyArray<{
    path: string;
    kind: string;
    keys?: string[];
    reason?: string;
  }>;
}

export interface BackgroundOutputChunk {
  id: string;
  stream: 'stdout' | 'stderr';
  chunk: string;
}

export type BackgroundOutputListener = (event: BackgroundOutputChunk) => void;

export type BackgroundLifecycleListener = (snapshot: BackgroundProcSnapshot) => void;

export interface BackgroundProc {
  /** Object identity is private to this process and never included in snapshots. */
  owner?: object;
  workspaceDir?: string;
  id: string;
  command: string;
  label?: string;
  /** Session that started the process, when the host provided one. */
  sessionKey?: string;
  child?: ChildProcess;
  host?: {
    adapter: WeakRef<CommandExecutionAdapter>;
    target?: string;
    controller: AbortController;
  };
  timedOut?: boolean;
  /** SDK-owned Windows Job bootstrap; user code cannot dispatch before Assign succeeds. */
  windowsJobOwner?: boolean;
  pid?: number;
  status: BackgroundStatus;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  startedAt: number;
  endedAt?: number;
  buffer: string;
  errorMessage?: string;
  droppedBytes: number;
  /**
   * O108: set on full exit when layer-3 snapshot detects protected-path
   * modifications (paths + kind only).
   */
  protectedPathChanges?: Array<{ path: string; kind: string; keys?: string[]; reason?: string }>;

  killTimer?: ReturnType<typeof setTimeout>;
  killRequested?: boolean;
  progressInterval?: ReturnType<typeof setInterval>;

  outputListeners: Set<BackgroundOutputListener>;
}

export const backgroundProcesses = new Map<string, BackgroundProc>();
// Old job handles can survive the host process in a transcript or a stop button.
const processPrefix = randomBytes(8).toString('hex');
let counter = 0;

export function nextBackgroundId(): string {
  return `bg_${processPrefix}_${++counter}`;
}

const lifecycleListeners = new Set<BackgroundLifecycleListener>();

export function toSnapshot(proc: BackgroundProc): BackgroundProcSnapshot {
  return {
    workspaceDir: proc.workspaceDir,
    id: proc.id,
    command: proc.command,
    label: proc.label,
    ...(proc.sessionKey ? { sessionKey: proc.sessionKey } : {}),
    pid: proc.pid,
    status: proc.status,
    exitCode: proc.exitCode,
    ...(proc.timedOut && { timedOut: true }),
    ...(proc.host?.target && { target: proc.host.target }),
    signal: proc.signal,
    startedAt: proc.startedAt,
    endedAt: proc.endedAt,
    errorMessage: proc.errorMessage,
    droppedBytes: proc.droppedBytes > 0 ? proc.droppedBytes : undefined,
    ...(proc.protectedPathChanges && proc.protectedPathChanges.length > 0
      ? { protectedPathChanges: proc.protectedPathChanges }
      : {}),
  };
}

function notify<T>(listeners: Set<(event: T) => void>, event: T) {
  for (const listener of listeners) {
    try {
      listener(event);
    } catch {}
  }
}

export function notifyLifecycle(proc: BackgroundProc): void {
  if (lifecycleListeners.size) notify(lifecycleListeners, toSnapshot(proc));
}

export function appendOutput(
  proc: BackgroundProc,
  stream: 'stdout' | 'stderr',
  chunk: string
): void {
  proc.buffer += chunk;
  if (proc.buffer.length > MAX_BUFFER) {
    const dropped = proc.buffer.length - MAX_BUFFER;
    proc.droppedBytes += dropped;
    proc.buffer = proc.buffer.slice(proc.buffer.length - MAX_BUFFER);
  }
  if (proc.outputListeners.size) notify(proc.outputListeners, { id: proc.id, stream, chunk });
}

/**
 * Replace the published buffer with a fully redacted transcript. Listeners
 * receive the new suffix when the redaction stays prefix-stable, otherwise
 * the whole published buffer (the buffer itself is what completion reads).
 */
export function replaceBackgroundOutput(proc: BackgroundProc, text: string): void {
  const previous = proc.buffer;
  const next = text.length > MAX_BUFFER ? text.slice(text.length - MAX_BUFFER) : text;
  proc.buffer = next;
  if (proc.outputListeners.size === 0) return;
  const chunk = next.startsWith(previous) ? next.slice(previous.length) : next;
  if (chunk) notify(proc.outputListeners, { id: proc.id, stream: 'stdout', chunk });
}

export function subscribeBackgroundOutput(
  id: string,
  listener: BackgroundOutputListener
): () => void {
  const proc = backgroundProcesses.get(id);
  if (!proc) return () => {};
  proc.outputListeners.add(listener);
  return () => {
    proc.outputListeners.delete(listener);
  };
}

export function subscribeBackgroundLifecycle(listener: BackgroundLifecycleListener): () => void {
  lifecycleListeners.add(listener);
  return () => {
    lifecycleListeners.delete(listener);
  };
}

export function getBackgroundProcessSnapshot(id: string): BackgroundProcSnapshot | null {
  const proc = backgroundProcesses.get(id);
  return proc ? toSnapshot(proc) : null;
}

export function hasRunningBackgroundProcess(sessionKey: string): boolean {
  for (const proc of backgroundProcesses.values()) {
    if (proc.sessionKey === sessionKey && proc.status === 'running') return true;
  }
  return false;
}

export function listBackgroundProcessSnapshots(): BackgroundProcSnapshot[] {
  return [...backgroundProcesses.values()].map(toSnapshot);
}

/**
 * Wait until no background process is still running, or until timeoutMs elapses.
 * Used by oneshot CLI to flush user-visible completion notices before process exit.
 * Returns true if idle (or never had running procs), false on timeout.
 */
export async function waitForBackgroundProcessesIdle(
  timeoutMs = 1500,
  pollMs = 50
): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (true) {
    const running = [...backgroundProcesses.values()].some((p) => p.status === 'running');
    if (!running) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, Math.max(10, pollMs)));
  }
}

export type BackgroundWaitMode = 'wait_any' | 'wait_all';

export interface BackgroundWaitResult {
  /** Whether the mode condition was satisfied before the timeout. */
  completed: boolean;
  /** Whether the wait was cut short by an abort signal. */
  aborted: boolean;
  /** ids the caller asked for that are not in the registry (reported, not waited). */
  missing: string[];
  /** Snapshots of the known ids at wait end. */
  snapshots: BackgroundProcSnapshot[];
}

/**
 * Wait for a specific subset of background processes to finish — `wait_any`
 * resolves when the first completes, `wait_all` waits for every one. Mirrors
 * grok-build's `wait_commands_or_subagents`. Unlike `waitForBackgroundProcessesIdle`
 * (which waits for ALL processes), this scopes to caller-named ids and supports
 * `wait_any` + abort. Unknown ids are reported in `missing` (not treated as
 * pending). Exported for unit testing.
 */
export async function waitForBackgroundProcesses(
  ids: string[],
  mode: BackgroundWaitMode = 'wait_all',
  timeoutMs = 30_000,
  options: { pollMs?: number; signal?: AbortSignal } = {}
): Promise<BackgroundWaitResult> {
  const pollMs = Math.max(10, options.pollMs ?? 50);
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const missing: string[] = [];
  for (const id of ids) {
    if (!backgroundProcesses.has(id)) missing.push(id);
  }
  const isDone = (id: string): boolean => {
    const p = backgroundProcesses.get(id);
    // Unknown ids are not "still running" — don't let a typo hang the wait.
    return p ? p.status !== 'running' : true;
  };
  const check = (): boolean => (mode === 'wait_any' ? ids.some(isDone) : ids.every(isDone));
  while (true) {
    if (check()) {
      return { completed: true, aborted: false, missing, snapshots: snapshotsFor(ids) };
    }
    if (options.signal?.aborted) {
      return { completed: false, aborted: true, missing, snapshots: snapshotsFor(ids) };
    }
    if (Date.now() >= deadline) {
      return { completed: false, aborted: false, missing, snapshots: snapshotsFor(ids) };
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}

function snapshotsFor(ids: string[]): BackgroundProcSnapshot[] {
  const out: BackgroundProcSnapshot[] = [];
  for (const id of ids) {
    const p = backgroundProcesses.get(id);
    if (p) out.push(toSnapshot(p));
  }
  return out;
}

/** Trailing output lines for a background process (model-facing reminders). */
export function getBackgroundProcessOutputTail(id: string, lines = 40): string {
  const proc = backgroundProcesses.get(id);
  if (!proc) return '';
  return tailLines(proc.buffer, lines);
}

/** True means a stop was requested. The lifecycle event carries the outcome. */
export function stopBackgroundProcess(id: string): boolean {
  const proc = backgroundProcesses.get(id);
  if (!proc || proc.status !== 'running') return false;
  killProc(proc);
  return true;
}

/**
 * Stop running background processes. With a session key, only processes that
 * session started are signaled — another session's jobs keep running.
 * Omit the key for explicit process-wide shutdown. The returned ids are
 * pending stop requests. Inspect lifecycle snapshots to confirm exit.
 */
export function stopAllBackgroundProcesses(sessionKey?: string): string[] {
  return stopRunning((proc) => sessionKey === undefined || proc.sessionKey === sessionKey);
}

export function stopOwnedBackgroundProcesses(owner: object): string[] {
  return stopRunning((proc) => proc.owner === owner);
}

function stopRunning(matches: (proc: BackgroundProc) => boolean): string[] {
  const ids: string[] = [];
  for (const proc of [...backgroundProcesses.values()]) {
    if (proc.status !== 'running' || !matches(proc)) continue;
    ids.push(proc.id);
    if (!proc.killRequested) killProc(proc);
  }
  return ids;
}

export function tailLines(text: string, n: number): string {
  const lines = text.split('\n');

  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines.slice(Math.max(0, lines.length - n)).join('\n');
}

export function killProc(proc: BackgroundProc): void {
  proc.killRequested = true;
  if (!proc.child) {
    proc.host?.controller.abort();
    return;
  }
  const pid = proc.child.pid;
  try {
    if (IS_WIN && pid) {
      // The noninheritable KILL_ON_JOB_CLOSE handle belongs to this owner.
      // Killing it also terminates its descendants; before Job assignment no
      // user command has dispatched. Do not block close/stdio events on a
      // synchronous taskkill enumeration of an already terminated owner.
      if (proc.windowsJobOwner) {
        proc.child.kill();
        return;
      }
      runProcessSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 2_000,
      });
      proc.child.kill();
    } else if (pid) {
      process.kill(-pid, 'SIGTERM');
      scheduleSigkillEscalation(proc, pid);
    } else {
      proc.child.kill('SIGTERM');
      scheduleSigkillEscalation(proc, undefined);
    }
  } catch {
    try {
      proc.child.kill('SIGKILL');
    } catch {}
  }
}

function scheduleSigkillEscalation(proc: BackgroundProc, pid: number | undefined): void {
  if (proc.killTimer) return;
  const timer = setTimeout(() => {
    proc.killTimer = undefined;
    if (proc.status !== 'running') return;
    try {
      if (pid) process.kill(-pid, 'SIGKILL');
      else proc.child?.kill('SIGKILL');
    } catch {}
  }, KILL_ESCALATION_MS);
  if (typeof timer.unref === 'function') timer.unref();
  proc.killTimer = timer;
}

export function describe(proc: BackgroundProc): string {
  const age = Math.round(((proc.endedAt ?? Date.now()) - proc.startedAt) / 1000);
  const tag = proc.label ? ` (${proc.label})` : '';
  const status = proc.status;
  const statusLine = `[${status}]${tag} pid=${proc.pid ?? '?'} age=${age}s`;

  const parts = [`${proc.id}: ${proc.command}`, statusLine];

  if (status === 'error') {
    parts.push(`error: ${proc.errorMessage ?? 'unknown'}`);
  } else if (status !== 'running') {
    parts.push(`exit: ${proc.exitCode ?? '?'}${proc.signal ? ` (signal ${proc.signal})` : ''}`);
  }

  if (proc.droppedBytes > 0) {
    parts.push(`buffer: truncated (${proc.droppedBytes} bytes discarded)`);
  }

  return parts.join('\n  ');
}
