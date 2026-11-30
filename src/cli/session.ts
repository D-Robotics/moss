import { randomUUID } from 'node:crypto';
import * as readline from 'node:readline';
import type { SessionMeta, SessionStore } from '@rdk-moss/core/session/session.js';
import { forkSession } from '@rdk-moss/core/session/fork-session.js';

export interface CliSessionResolution {
  sessionKey: string;
  sourceSessionKey?: string;
  forked: boolean;
  notice?: string;

  error?: string;
}

function sortRecent(sessions: SessionMeta[]): SessionMeta[] {
  return [...sessions].sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Local wall-clock stamp (`YYYYMMDDHHmmss`), not UTC. */
export function formatCliSessionTimestamp(now = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
}

export function createCliSessionKey(now = new Date()): string {
  return `cli-${formatCliSessionTimestamp(now)}-${randomUUID().slice(0, 8)}`;
}

function describeSession(meta: SessionMeta): string {
  const updated = Number.isFinite(meta.updatedAt)
    ? new Date(meta.updatedAt).toLocaleString()
    : 'unknown time';
  return `${meta.sessionKey} (${meta.messageCount} messages, updated ${updated})`;
}

function formatResumeMatch(meta: SessionMeta): string {
  const updated = Number.isFinite(meta.updatedAt)
    ? new Date(meta.updatedAt).toISOString()
    : 'unknown time';
  const title = meta.title?.trim() ? meta.title.trim() : '(no title)';
  return `${meta.sessionKey}  ${title}  updated ${updated}`;
}

export interface ResumeSelection {
  sessionKey: string | null;
  notice: string;
}

/**
 * `/resume` for the readline REPL. A query matches session key or title.
 * One match resumes it. Several matches use the numbered picker on a TTY.
 * With no query and no TTY, the latest session is resumed. A query that
 * matches several sessions on a non-TTY resumes nothing and lists up to 10
 * matches so the caller can refine.
 */
export async function selectSessionForResume(
  store: SessionStore,
  query?: string
): Promise<ResumeSelection> {
  // B206: a session with 0 messages (e.g. after /undo dropped its turns) has
  // nothing to resume; never offer it as the latest match.
  const sessions = sortRecent(await store.listSessions()).filter(
    (session) => (session.messageCount ?? 0) > 0
  );
  const needle = query?.trim().toLowerCase() ?? '';
  const pool = needle
    ? sessions.filter(
        (session) =>
          session.sessionKey.toLowerCase().includes(needle) ||
          (session.title ?? '').toLowerCase().includes(needle)
      )
    : sessions;
  if (pool.length === 0) {
    return {
      sessionKey: null,
      notice: needle
        ? `No saved session matches "${query}".`
        : 'No saved sessions. Start talking to create one.',
    };
  }
  if (pool.length === 1) {
    return { sessionKey: pool[0].sessionKey, notice: `Resuming session: ${pool[0].sessionKey}` };
  }
  if (needle && !process.stdin.isTTY) {
    const shown = pool.slice(0, 10);
    const hidden = pool.length - shown.length;
    const lines = [
      `Several sessions match "${query}". No session was resumed.`,
      ...shown.map(formatResumeMatch),
    ];
    if (hidden > 0) lines.push(`${hidden} more not shown. Refine the query.`);
    return { sessionKey: null, notice: lines.join('\n') };
  }
  const selected = await promptForSession(pool);
  if (selected) return { sessionKey: selected, notice: `Resuming session: ${selected}` };
  const latest = pool[0].sessionKey;
  return {
    sessionKey: latest,
    notice: `No interactive session picker available; using latest session. Resuming session: ${latest}`,
  };
}

async function promptForSession(sessions: SessionMeta[]): Promise<string | null> {
  if (!process.stdin.isTTY) return null;
  const recent = sortRecent(sessions).slice(0, 10);
  process.stderr.write('[sessions]\n');
  recent.forEach((session, idx) => {
    process.stderr.write(`  ${idx + 1}. ${describeSession(session)}\n`);
  });
  process.stderr.write('Select a session number, or press Enter for the latest: ');
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
    rl.question('', (answer) => {
      rl.close();
      const trimmed = answer.trim();
      if (!trimmed) {
        resolve(recent[0]?.sessionKey ?? null);
        return;
      }
      const selected = Number.parseInt(trimmed, 10);
      if (Number.isFinite(selected) && selected >= 1 && selected <= recent.length) {
        resolve(recent[selected - 1].sessionKey);
        return;
      }
      resolve(trimmed);
    });
  });
}

async function resolveExistingSession(
  store: SessionStore,
  explicit: string | undefined,
  useLast: boolean
): Promise<{ key: string; notice?: string; error?: string } | null> {
  if (explicit) {
    if (await store.exists(explicit)) return { key: explicit };
    return { key: explicit, error: `No saved session named "${explicit}" in this workspace.` };
  }
  const sessions = sortRecent(await store.listSessions()).filter(
    (session) => (session.messageCount ?? 0) > 0
  );
  if (sessions.length === 0) return null;
  if (useLast) return { key: sessions[0].sessionKey };
  const selected = await promptForSession(sessions);
  if (selected) return { key: selected };
  return {
    key: sessions[0].sessionKey,
    notice: 'No interactive session picker available; using latest session.',
  };
}

export async function resolveCliSession(options: {
  command: 'chat' | 'resume' | 'fork';
  store: SessionStore;
  sessionKey?: string;
  useLast?: boolean;
  forkSource?: string;
  workspaceDir?: string;
}): Promise<CliSessionResolution> {
  if (options.command === 'chat') {
    return { sessionKey: options.sessionKey || createCliSessionKey(), forked: false };
  }

  if (options.command === 'resume') {
    const resolved = await resolveExistingSession(
      options.store,
      options.sessionKey,
      Boolean(options.useLast)
    );
    if (resolved?.error) {
      return { sessionKey: resolved.key, forked: false, error: resolved.error };
    }
    if (!resolved) {
      const sessionKey = options.sessionKey || createCliSessionKey();
      return {
        sessionKey,
        forked: false,
        notice: `No saved sessions found; starting a new session: ${sessionKey}`,
      };
    }
    return {
      sessionKey: resolved.key,
      forked: false,
      notice: resolved.notice || `Resuming session: ${resolved.key}`,
    };
  }

  const source = await resolveExistingSession(
    options.store,
    options.forkSource || options.sessionKey,
    Boolean(options.useLast)
  );
  if (source?.error) {
    return { sessionKey: source.key, forked: true, error: source.error };
  }
  if (!source) {
    const fallback = `cli-fork-${formatCliSessionTimestamp()}-${randomUUID().slice(0, 8)}`;
    return {
      sessionKey: fallback,
      forked: true,
      notice: `No saved sessions found; starting empty fork: ${fallback}`,
    };
  }
  const forkKey = `cli-fork-${formatCliSessionTimestamp()}-${randomUUID().slice(0, 8)}`;
  await forkSession({
    sessionStore: options.store,
    sessionKey: source.key,
    newSessionKey: forkKey,
    ...(options.workspaceDir ? { workspaceDir: options.workspaceDir } : {}),
  });
  return {
    sessionKey: forkKey,
    sourceSessionKey: source.key,
    forked: true,
    notice: `Forked ${source.key} -> ${forkKey}`,
  };
}
