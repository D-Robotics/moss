import type { BackgroundProcSnapshot } from '../tools/background-process-registry.js';
import { redactEgress } from '@rdk-moss/foundation/safety/tool-output-redact.js';
import { isNudgeDisabled } from './nudges/disable.js';
export interface BackgroundJobs {
  /** Invoke `listener` for each process that reaches a terminal state. */
  subscribe(listener: (snapshot: BackgroundProcSnapshot) => void): () => void;
  outputTail(id: string, maxLines: number): string;
  snapshot(id: string): BackgroundProcSnapshot | null;
}

const MAX_TAIL_LINES = 40;
const MAX_REMINDER_CHARS = 4_000;

interface Tracker {
  pending: Map<string, BackgroundProcSnapshot>;
  reported: Set<string>;
  delivering: Set<string>;
}

const trackers = new WeakMap<BackgroundJobs, Tracker>();

function tracker(jobs: BackgroundJobs): Tracker {
  const existing = trackers.get(jobs);
  if (existing) return existing;
  const state: Tracker = { pending: new Map(), reported: new Set(), delivering: new Set() };
  jobs.subscribe((snap) => {
    if (snap.status !== 'running' && !state.reported.has(snap.id)) state.pending.set(snap.id, snap);
  });
  trackers.set(jobs, state);
  return state;
}

export function ensureBackgroundCompletionTracker(jobs: BackgroundJobs): void {
  tracker(jobs);
}

export function markBackgroundIdReported(jobs: BackgroundJobs, id: string): void {
  if (!id) return;
  const state = tracker(jobs);
  state.pending.delete(id);
  state.reported.add(id);
}

function formatOne(jobs: BackgroundJobs, snap: BackgroundProcSnapshot): string {
  const ageSec = Math.round(((snap.endedAt ?? Date.now()) - snap.startedAt) / 1000);
  const tag = snap.label ? ` (${snap.label})` : '';
  const exit =
    snap.status === 'error'
      ? `error: ${snap.errorMessage ?? 'unknown'}`
      : `exit ${snap.exitCode ?? '?'}${snap.signal ? ` signal ${snap.signal}` : ''}`;
  const lines = [`• ${snap.id}${tag} [${snap.status}] ${exit} · ${ageSec}s · ${snap.command}`];
  let tail = '';
  try {
    tail = redactEgress(jobs.outputTail(snap.id, MAX_TAIL_LINES));
  } catch {}
  if (!tail) tail = jobs.snapshot(snap.id)?.errorMessage ?? '';
  if (tail) {
    let body = tail;
    if (body.length > MAX_REMINDER_CHARS) {
      body =
        body.slice(0, Math.floor(MAX_REMINDER_CHARS * 0.7)) +
        `\n... [${body.length - MAX_REMINDER_CHARS} chars omitted] ...\n` +
        body.slice(-Math.floor(MAX_REMINDER_CHARS * 0.25));
    }
    lines.push(`  --- last output ---`);
    lines.push('  ' + body.replaceAll('\n', '\n  '));
    lines.push(`  (full log: exec_logs("${snap.id}"))`);
  }
  return redactEgress(lines.join('\n'));
}

// Unscoped reads are reserved for the SDK's explicit process-wide drain.
type Owner = { sessionKey: string; workspaceDir: string };
function pending(jobs: BackgroundJobs, owner?: Owner) {
  const state = tracker(jobs);
  return [...state.pending.values()].filter(
    (snap) =>
      !state.delivering.has(snap.id) &&
      (!owner ||
        (snap.sessionKey === owner.sessionKey &&
          (!snap.workspaceDir || snap.workspaceDir === owner.workspaceDir)))
  );
}

export function hasPendingBackgroundCompletions(jobs: BackgroundJobs, owner?: Owner): boolean {
  const batch = pending(jobs, owner);
  if (owner && isNudgeDisabled('background-completion')) {
    for (const snap of batch) markBackgroundIdReported(jobs, snap.id);
    return false;
  }
  return batch.length > 0;
}

export function drainBackgroundCompletionReminders(jobs: BackgroundJobs): string[] {
  const batch = pending(jobs);
  const parts = batch.map((snap) => formatOne(jobs, snap));
  for (const snap of batch) markBackgroundIdReported(jobs, snap.id);
  return parts;
}

function systemText(parts: string[]): string {
  return (
    '[System] Background command(s) finished while you were working:\n' +
    parts.join('\n\n') +
    '\n\nUse this evidence to continue (or call exec_logs for full output). ' +
    'Do not re-start the same command unless it failed and a retry is warranted.'
  );
}

export function buildBackgroundCompletionSystemText(jobs: BackgroundJobs): string | null {
  const parts = drainBackgroundCompletionReminders(jobs);
  return parts.length && !isNudgeDisabled('background-completion') ? systemText(parts) : null;
}

// Claim synchronously. A rejected append releases the batch for the next run.
export async function deliverBackgroundCompletions(
  jobs: BackgroundJobs,
  owner: Owner,
  append: (text: string | null) => Promise<void>,
  inline?: ReadonlySet<string>
): Promise<void> {
  const batch = pending(jobs, owner);
  if (!batch.length) return append(null);
  const { delivering } = tracker(jobs);
  for (const snap of batch) delivering.add(snap.id);
  try {
    const reminders = batch.filter((snap) => !inline?.has(snap.id));
    await append(
      !reminders.length || isNudgeDisabled('background-completion')
        ? null
        : systemText(reminders.map((snap) => formatOne(jobs, snap)))
    );
    for (const snap of batch) markBackgroundIdReported(jobs, snap.id);
  } finally {
    for (const snap of batch) delivering.delete(snap.id);
  }
}
