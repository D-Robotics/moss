import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, openSync, closeSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { ensureMossRuntimeGitignore } from '@rdk-moss/foundation/utils/workspace-paths.js';
import type { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { isDeepStrictEqual } from 'node:util';
import type {
  CommittedContextCorrection,
  ContextCheckpoint,
  ContextClaim,
  ContextClaimDraft,
  ContextCorrection,
  ContextMessageOrigin,
  ContextSourceMessage,
  VersionedContextSnapshot,
} from '@rdk-moss/contracts/versioned-context.js';
import { ErrorCode, MossError } from '@rdk-moss/foundation/errors.js';
import type { LLMMessage } from '@rdk-moss/ai/llm/llm-provider.js';
import type { Tool } from '../tools/tool-types.js';
import { redactJsonLine } from './redact-json-line.js';
import { CONTEXT_CLAIMS_TOOL, ContextClaimRejection } from './context-claim-declaration.js';
import { TURN_DECISION_TOOL } from '@rdk-moss/contracts/task-intent.js';
import {
  CONTEXT_TOOL_EVIDENCE_TOOL,
  hashContextSources,
  sourceCorrected,
  originalToolCalls,
  projectContextHandoff,
  readContextToolEvidence,
  type ContextToolEvidenceQuery,
} from './versioned-context.js';
import {
  type SessionDeliverySnapshot,
  type SessionMeta,
  type SessionMessage,
  type SessionReplaceOptions,
  type SessionStore,
  linearMessageParents,
  replacementIdentity,
  replayMessageIdentity,
} from './session.js';
import { SessionInbox, type SessionInboxEntry } from './session-inbox.js';
import { loadSessionInbox } from './session-inbox-store.js';
import {
  emptyTaskIntent,
  readTaskIntent,
  validatePersistedTaskIntent,
} from './task-intent-state.js';

import { assertTaskExecutionCurrent } from '../task/task-execution-guard.js';

const loadBuiltin = createRequire(import.meta.url);
// append uses JSON.stringify for all keys. Possible matches still require a full history check.
const MAY_SUSPEND = `active=1 AND instr(body, '"continuation"')`;
// Redacted JSON rows use literal keys. Include every possible control call, even if a model reuses its ID.
const CONTROL_CALLS = `active=1 AND instr(body, '"tool_use"') AND (${[CONTEXT_CLAIMS_TOOL, TURN_DECISION_TOOL, CONTEXT_TOOL_EVIDENCE_TOOL].map((name) => `instr(body, '"${name}"')`).join(' OR ')})`;
const SCHEMA = `
  CREATE TABLE IF NOT EXISTS sessions (
    key TEXT PRIMARY KEY, revision INTEGER NOT NULL DEFAULT 0,
    created INTEGER NOT NULL, updated INTEGER NOT NULL, imported INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS context_scopes (
    session TEXT PRIMARY KEY REFERENCES sessions(key) ON DELETE CASCADE,
    scope TEXT NOT NULL, first_ordinal INTEGER NOT NULL, first_revision INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS context_bindings (
    session TEXT PRIMARY KEY REFERENCES context_scopes(session) ON DELETE CASCADE,
    binding TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS transcript_starts (
    session TEXT PRIMARY KEY REFERENCES context_scopes(session) ON DELETE CASCADE,
    first_ordinal INTEGER NOT NULL, first_revision INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS messages (
    session TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL, id TEXT NOT NULL, origin TEXT NOT NULL, body TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1, generation INTEGER,
    PRIMARY KEY (session, ordinal), UNIQUE (session, id)
  );
  CREATE INDEX IF NOT EXISTS suspended_candidates ON messages(session) WHERE ${MAY_SUSPEND};
  CREATE INDEX IF NOT EXISTS control_calls ON messages(session) WHERE ${CONTROL_CALLS};
  CREATE TABLE IF NOT EXISTS receipts (
    session TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
    id TEXT NOT NULL, PRIMARY KEY (session, id)
  );
  CREATE TABLE IF NOT EXISTS corrections (
    session TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
    id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (session, id)
  );
  CREATE TABLE IF NOT EXISTS checkpoints (
    session TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
    revision INTEGER NOT NULL, covered INTEGER NOT NULL, policy TEXT NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY (session, revision, covered, policy)
  );
  CREATE TABLE IF NOT EXISTS claims (
    session TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
    id TEXT NOT NULL, ordinal INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1,
    body TEXT NOT NULL, PRIMARY KEY (session, id)
  );
  CREATE TABLE IF NOT EXISTS inboxes (
    session TEXT PRIMARY KEY REFERENCES sessions(key) ON DELETE CASCADE, body TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS summary_usage (
    session TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
    id TEXT NOT NULL, run TEXT NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY(session, id)
  );
  CREATE TABLE IF NOT EXISTS summary_leases (
    session TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
    source_key TEXT NOT NULL, owner TEXT NOT NULL, expires INTEGER NOT NULL,
    PRIMARY KEY(session, source_key)
  );
  CREATE TABLE IF NOT EXISTS requests (
    session TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
    id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY(session, id)
  );
  CREATE TABLE IF NOT EXISTS execution_receipts (
    scope TEXT NOT NULL,
    id TEXT NOT NULL,
    PRIMARY KEY(scope, id)
  );
  CREATE TABLE IF NOT EXISTS task_sessions (
    session TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
    task TEXT NOT NULL, binding TEXT NOT NULL UNIQUE, PRIMARY KEY(session,task)
  );
  CREATE TABLE IF NOT EXISTS invocations (
    session TEXT NOT NULL REFERENCES sessions(key) ON DELETE CASCADE,
    id TEXT NOT NULL, revision INTEGER NOT NULL, started INTEGER NOT NULL, settled INTEGER,
    tool TEXT NOT NULL, mutates INTEGER NOT NULL, resolution TEXT,
    PRIMARY KEY(session, id)
  );
  CREATE TABLE IF NOT EXISTS invocation_scopes (
    session TEXT NOT NULL, id TEXT NOT NULL, scope TEXT NOT NULL CHECK(scope IN ('local','device')),
    PRIMARY KEY(session, id),
    FOREIGN KEY(session, id) REFERENCES invocations(session, id) ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS overlays (
    session TEXT PRIMARY KEY REFERENCES sessions(key) ON DELETE CASCADE,
    covered INTEGER NOT NULL, body TEXT NOT NULL
  );
`;

function parse<T>(value: unknown): T {
  return JSON.parse(String(value)) as T;
}

function readOverlay(
  key: string,
  covered: number,
  body: unknown
): { messages: LLMMessage[]; messageIds: string[]; parentMessageIds: (string | null)[] } {
  const value = parse<LLMMessage[] | SessionDeliverySnapshot>(body);
  const snapshot = Array.isArray(value)
    ? { messages: value }
    : Array.isArray(value?.messages)
      ? value
      : { messages: [] };
  const { messageIds, parentMessageIds } = replayMessageIdentity(snapshot, (message, index) => {
    const digest = createHash('sha256')
      .update(JSON.stringify([key, covered, index, message]))
      .digest('hex');
    return `legacy-overlay-${index + 1}-${digest.slice(0, 16)}`;
  });
  return {
    messages: snapshot.messages,
    messageIds,
    parentMessageIds: parentMessageIds ?? linearMessageParents(messageIds),
  };
}

export class VersionedSessionStore implements SessionStore {
  private connection?: DatabaseSync;

  constructor(
    readonly databasePath: string,
    private readonly legacy?: SessionStore
  ) {}

  close(): void {
    this.connection?.close();
    this.connection = undefined;
  }

  private get db(): DatabaseSync {
    if (this.connection) return this.connection;
    const directory = dirname(this.databasePath);
    const mossDir = dirname(directory);
    if (basename(directory) === 'runtime' && basename(mossDir) === '.moss')
      ensureMossRuntimeGitignore(dirname(mossDir));
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    closeSync(openSync(this.databasePath, 'a', 0o600));
    chmodSync(this.databasePath, 0o600);
    const { DatabaseSync: SQLite } = loadBuiltin('node:sqlite') as typeof import('node:sqlite');
    const db = new SQLite(this.databasePath);
    try {
      db.exec(
        'PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL'
      );
      const version = db.prepare('PRAGMA user_version').get()?.user_version;
      if (version !== 0 && version !== 1) throw new Error('Unsupported context database version');
      db.exec(SCHEMA);
      if (version === 0) db.exec('PRAGMA user_version=1');
      this.connection = db;
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  private transaction<T>(work: () => T, write = true): T {
    const db = this.db;
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  private has(key: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM sessions WHERE key=?').get(key));
  }

  private create(key: string): void {
    const now = Date.now();
    this.db
      .prepare('INSERT OR IGNORE INTO sessions(key,created,updated) VALUES(?,?,?)')
      .run(key, now, now);
  }

  private lastOrdinal(key: string): number {
    const query = this.db.prepare('SELECT max(ordinal) AS ordinal FROM messages WHERE session=?');
    return Number(query.get(key)?.ordinal ?? 0);
  }

  revision(key: string): number {
    const session = this.db.prepare('SELECT revision FROM sessions WHERE key=?').get(key);
    return Number(session?.revision ?? 0);
  }

  private append(
    key: string,
    message: LLMMessage,
    origin: ContextMessageOrigin,
    id: string = randomUUID(),
    generation?: number
  ): void {
    this.db
      .prepare(
        'INSERT INTO messages(session,ordinal,id,origin,body,generation) VALUES(?,?,?,?,?,?)'
      )
      .run(key, this.lastOrdinal(key) + 1, id, origin, redactJsonLine(message), generation ?? null);
    this.db.prepare('UPDATE sessions SET updated=? WHERE key=?').run(Date.now(), key);
  }

  private async adopt(key: string): Promise<void> {
    if (!this.legacy) return;
    const imported = this.db.prepare('SELECT imported FROM sessions WHERE key=?');
    if (imported.get(key)?.imported === 1) return;
    const snapshot = this.legacy.loadDeliverySnapshot
      ? await this.legacy.loadDeliverySnapshot(key)
      : { messages: await this.legacy.loadMessages(key), deliveryIds: [] };
    this.transaction(() => {
      if (imported.get(key)?.imported === 1) return;
      this.create(key);
      this.db.prepare('UPDATE sessions SET imported=1 WHERE key=?').run(key);
      snapshot.messages.forEach((message, index) =>
        this.append(key, message, 'legacy', snapshot.messageIds?.[index])
      );
      for (const id of snapshot.deliveryIds)
        this.db.prepare('INSERT INTO receipts VALUES(?,?)').run(key, id);
    });
  }

  private contextScope(key: string, transcript = false) {
    const query = this.db.prepare(`SELECT scope,binding,
      COALESCE(t.first_ordinal,s.first_ordinal) AS start,
      COALESCE(t.first_revision,s.first_revision) AS revision
      FROM context_scopes s LEFT JOIN context_bindings USING(session)
      LEFT JOIN transcript_starts t ON t.session=s.session AND ? WHERE s.session=?`);
    const row = query.get(Number(transcript), key);
    if (!row) return;
    return {
      scope: String(row.scope),
      firstOrdinal: Number(row.start),
      firstRevision: Number(row.revision),
      ...(typeof row.binding === 'string' && { binding: row.binding }),
    };
  }

  activeContextScope(key: string): { id: string; revision: number; binding?: string } | undefined {
    const current = this.contextScope(key);
    if (!current) return;
    const { scope, firstRevision, binding } = current;
    return { id: scope, revision: firstRevision, ...(binding && { binding }) };
  }

  private sourceRows(
    key: string,
    options: {
      archive?: boolean;
      firstOrdinal?: number;
      sourceId?: string;
      range?: { firstOrdinal: number; firstRevision: number };
    } = {}
  ): ContextSourceMessage[] {
    const { archive: includeInactive, firstOrdinal = 0, sourceId } = options;
    const scope = includeInactive ? undefined : (options.range ?? this.contextScope(key));
    const start = Math.max(scope?.firstOrdinal ?? 0, firstOrdinal);
    return this.db
      .prepare(
        `SELECT id,ordinal,origin,body,generation FROM messages WHERE session=?
      ${includeInactive ? '' : 'AND active=1 AND ordinal>=? AND (generation IS NULL OR generation>=?)'}
      ${sourceId ? 'AND id=?' : ''}
      ORDER BY ordinal`
      )
      .all(
        ...(includeInactive ? [key] : [key, start, scope?.firstRevision ?? 0]),
        ...(sourceId ? [sourceId] : [])
      )
      .map((row) => ({
        id: String(row.id),
        ordinal: Number(row.ordinal),
        origin: String(row.origin) as ContextMessageOrigin,
        message: parse<LLMMessage>(row.body),
        ...(row.generation === null ? {} : { generatedRevision: Number(row.generation) }),
      }));
  }

  private activeCorrections(
    key: string,
    firstRevision = this.contextScope(key)?.firstRevision ?? 0
  ): CommittedContextCorrection[] {
    return this.db
      .prepare('SELECT body FROM corrections WHERE session=? AND revision>=? ORDER BY revision')
      .all(key, firstRevision)
      .map((row) => parse<CommittedContextCorrection>(row.body));
  }

  /** A trusted host can move the active context to a new scope without changing the source archive. */
  async enterContextScope(
    key: string,
    scope: string,
    options: {
      adoptCurrent?: boolean;
      boundaryMessage?: string;
      legacyInboxPath?: string;
      binding?: string;
    } = {}
  ): Promise<boolean> {
    if (!scope.trim() || scope.length > 240)
      throw new MossError({ code: ErrorCode.USER_INPUT_INVALID, message: 'Invalid context scope' });
    const { binding } = options;
    if (
      binding !== undefined &&
      (typeof binding !== 'string' || !binding.trim() || binding.length > 240)
    )
      throw new MossError({
        code: ErrorCode.USER_INPUT_INVALID,
        message: 'Invalid context binding',
      });
    await this.adopt(key);
    return this.transaction(() => {
      const previous = this.contextScope(key);
      const recordBinding = () => {
        if (binding) this.db.prepare('INSERT INTO context_bindings VALUES(?,?)').run(key, binding);
      };
      if (previous?.scope === scope) {
        if (!binding || previous.binding === binding) return false;
        if (!previous.binding) {
          // Adopting the host identity on an older session is not a context switch.
          recordBinding();
          return false;
        }
      }
      const lastOrdinal = this.lastOrdinal(key);
      const inbox = this.readInbox(key, () =>
        options.legacyInboxPath ? loadSessionInbox(options.legacyInboxPath) : new SessionInbox()
      );
      const startFresh =
        (lastOrdinal > 0 || Boolean(previous) || inbox.toEntries().length > 0) &&
        !(options.adoptCurrent && !previous);
      this.create(key);
      if (startFresh) this.retireContextIntent(inbox);
      this.saveInbox(key, inbox);
      const revision = this.revision(key) + 1;
      const transcript = previous?.scope === scope ? this.contextScope(key, true) : undefined;
      this.db
        .prepare('INSERT OR REPLACE INTO context_scopes VALUES(?,?,?,?)')
        .run(key, scope, startFresh ? lastOrdinal + 1 : 0, startFresh ? revision : 0);
      if (transcript)
        this.db
          .prepare('INSERT INTO transcript_starts VALUES(?,?,?)')
          .run(key, transcript.firstOrdinal, transcript.firstRevision);
      recordBinding();
      if (startFresh) {
        this.db.prepare('UPDATE claims SET active=0 WHERE session=?').run(key);
        this.db.prepare('DELETE FROM overlays WHERE session=?').run(key);
        this.db
          .prepare('UPDATE sessions SET revision=?,updated=? WHERE key=?')
          .run(revision, Date.now(), key);
        if (options.boundaryMessage?.trim()) {
          this.append(key, { role: 'user', content: options.boundaryMessage }, 'runtime');
        }
      }
      return true;
    });
  }

  private retireContextIntent(inbox: SessionInbox): void {
    const current = readTaskIntent(inbox.toEntries());
    if (current.pending || inbox.pending().length) {
      throw new MossError({
        code: ErrorCode.EXECUTION_STATE_INVALID,
        message: 'Resolve pending input in the current context before switching scopes',
      });
    }
    if (!current.inputSeq) return;
    const entry = inbox.admit({
      id: `context-scope:${randomUUID()}`,
      prompt: '',
      metadata: { intentOnly: true },
    });
    inbox.promote(entry.id);
    inbox.setIntent(entry.id, {
      status: 'committed',
      snapshot: {
        ...emptyTaskIntent(),
        revision: current.revision + 1,
        inputSeq: entry.admittedSeq,
        processedSeq: entry.admittedSeq,
      },
    });
  }

  readInbox(key: string, legacy?: () => SessionInbox): SessionInbox {
    const row = this.db.prepare('SELECT body FROM inboxes WHERE session=?').get(key);
    if (!row) return legacy?.() ?? new SessionInbox();
    const entries = parse<SessionInboxEntry[]>(row.body);
    for (const entry of entries) {
      if (entry.intent) validatePersistedTaskIntent(entry.intent);
    }
    return SessionInbox.fromEntries(entries);
  }

  private saveInbox(key: string, inbox: SessionInbox): void {
    this.db
      .prepare('INSERT OR REPLACE INTO inboxes VALUES(?,?)')
      .run(key, JSON.stringify(inbox.toEntries()));
  }

  updateInbox<T>(
    key: string,
    update: (inbox: SessionInbox) => T,
    legacy?: () => SessionInbox
  ): { inbox: SessionInbox; result: T } {
    return this.transaction(() => {
      this.create(key);
      const inbox = this.readInbox(key, legacy);
      const result = update(inbox);
      this.saveInbox(key, inbox);
      return { inbox, result };
    });
  }

  async sourceMessages(key: string): Promise<ContextSourceMessage[]> {
    await this.adopt(key);
    return this.sourceRows(key, { archive: true });
  }

  /** Ordinary appends keep the revision. Check other writers and this connection separately. */
  captureReadGuard() {
    const db = this.db;
    const query = db.prepare(
      "SELECT data_version || ':' || total_changes() AS stamp FROM pragma_data_version"
    );
    const stamp = query.get()!.stamp;
    return () => this.connection === db && query.get()!.stamp === stamp;
  }

  /** Opt in per session. A child cannot use a parent's reader even with a valid source ID. */
  contextSourceReadTool(key: string): Tool<ContextToolEvidenceQuery> {
    const text = { type: 'string', minLength: 1, maxLength: 200 };
    const index = { type: 'integer', minimum: 0 };
    const properties = {
      sourceId: { ...text, description: 'Exact original evidence source ID.' },
      block: { ...index, description: 'Zero-based result block.' },
      offset: { ...index, description: 'Start or nextOffset in the original text.' },
      match: { ...text, description: 'Literal substring to find from offset.' },
    };
    return {
      name: CONTEXT_TOOL_EVIDENCE_TOOL,
      description:
        'Read a bounded excerpt of an original tool receipt by source ID in this conversation. This never reruns the tool or searches other sessions.',
      metadata: { sideEffectClass: 'readonly', planMode: 'allow' },
      inputSchema: { type: 'object', properties, required: ['sourceId'] },
      execute: async (input, ctx) => {
        const result =
          key &&
          ctx.sessionKey === key &&
          input &&
          Object.keys(input).every((field) => Object.hasOwn(properties, field)) &&
          this.readToolEvidence(key, input);
        if (!result)
          throw new MossError({
            code: ErrorCode.USER_INPUT_INVALID,
            message: 'Original tool evidence is unavailable in the active conversation.',
          });
        return JSON.stringify(result);
      },
    };
  }

  /** Read through the unique (session, id) index in the current scope. */
  readToolEvidence(key: string, query: ContextToolEvidenceQuery) {
    if (typeof query.sourceId !== 'string' || !query.sourceId || query.sourceId.length > 200)
      return null;
    return this.transaction(() => {
      let messages = this.sourceRows(key, { sourceId: query.sourceId });
      const source = messages[0];
      if (!source || !['tool', 'legacy'].includes(source.origin)) return null;
      const content = source.message.content;
      if (!Array.isArray(content)) return null;
      // Only parse other messages for ambiguous calls. False positives use the full projection.
      const control = this.db.prepare(`SELECT 1 FROM messages INDEXED BY control_calls
        WHERE session=? AND ${CONTROL_CALLS} AND instr(body,?) LIMIT 1`);
      if (
        content.some(
          (b) =>
            b.type === 'tool_result' &&
            ((!b.name && source.origin === 'tool') ||
              typeof b.tool_use_id !== 'string' ||
              control.get(key, JSON.stringify(b.tool_use_id)))
        )
      )
        messages = this.sourceRows(key);
      // Corrections hide prose only. The same projection filters internal calls and derived results.
      return readContextToolEvidence(
        { revision: this.revision(key), messages, corrections: [], claims: [] },
        query
      );
    }, false);
  }

  /** Native requests and receipts only, inside this session's active scope.
   * The caller retains ownership checks and must not expose raw arguments. */
  originalToolCalls(key: string) {
    return originalToolCalls(key, this.snapshot(key).messages);
  }

  /** Corrected prose in the current logical scope, even after several binding
   * changes. The wider range never applies to evidence, intent or execution. */
  handoffTranscript(key: string) {
    return this.transaction(() => {
      const range = this.contextScope(key, true);
      const revision = this.revision(key);
      const corrections = this.activeCorrections(key, range?.firstRevision);
      const messages = projectContextHandoff({
        revision,
        corrections,
        messages: this.sourceRows(key, { range }),
        claims: [],
      });
      return { revision, messages, corrections: corrections.map(({ id, text }) => ({ id, text })) };
    }, false);
  }

  snapshot(key: string): VersionedContextSnapshot {
    return this.transaction(
      () => ({
        revision: this.revision(key),
        messages: this.sourceRows(key),
        corrections: this.activeCorrections(key),
        claims: this.claimRows(key),
      }),
      false
    );
  }

  async loadMessages(key: string): Promise<LLMMessage[]> {
    return (await this.loadDeliverySnapshot(key)).messages;
  }

  async mayHaveSuspendedTool(key: string): Promise<boolean> {
    await this.adopt(key);
    const query = `SELECT 1 FROM overlays WHERE session=?
      UNION ALL SELECT 1 FROM messages WHERE session=? AND ${MAY_SUSPEND} LIMIT 1`;
    return Boolean(this.db.prepare(query).get(key, key));
  }

  async loadDeliverySnapshot(key: string): Promise<SessionDeliverySnapshot> {
    await this.adopt(key);
    return this.transaction(() => {
      const row = this.db.prepare('SELECT covered,body FROM overlays WHERE session=?').get(key);
      const overlay = row ? readOverlay(key, Number(row.covered), row.body) : undefined;
      const suffix = this.sourceRows(key, { firstOrdinal: row ? Number(row.covered) + 1 : 0 });
      const messages = overlay?.messages ?? [];
      const messageIds = overlay?.messageIds ?? [];
      const parentMessageIds = overlay?.parentMessageIds ?? [];
      for (const { id, message } of suffix) {
        parentMessageIds.push(messageIds.at(-1) ?? null);
        messageIds.push(id);
        messages.push(message);
      }
      const deliveryIds = this.db
        .prepare('SELECT id FROM receipts WHERE session=?')
        .all(key)
        .map((receipt) => String(receipt.id));
      return { messages, messageIds, parentMessageIds, deliveryIds };
    }, false);
  }

  async loadMessageEntries(key: string): Promise<SessionMessage[]> {
    const snapshot = await this.loadDeliverySnapshot(key);
    return snapshot.messages.map((message, index) => ({
      id: snapshot.messageIds?.[index] ?? `message-${index + 1}`,
      parentMessageId: snapshot.parentMessageIds?.[index] ?? null,
      message,
    }));
  }

  async appendMessage(
    key: string,
    message: LLMMessage,
    origin: ContextMessageOrigin = inferOrigin(message),
    generatedRevision?: number
  ): Promise<void> {
    await this.adopt(key);
    this.transaction(() => {
      this.create(key);
      this.append(key, message, origin, undefined, generatedRevision);
    });
  }

  async appendMessageOnce(key: string, id: string, message: LLMMessage): Promise<boolean> {
    if (!id) throw new Error('A non-empty deliveryId is required');
    await this.adopt(key);
    return this.transaction(() => {
      this.create(key);
      if (!this.db.prepare('INSERT OR IGNORE INTO receipts VALUES(?,?)').run(key, id).changes)
        return false;
      this.append(key, message, id.startsWith('tool-continuation:') ? 'tool' : 'user', id);
      return true;
    });
  }

  /** Import quoted historical context without admitting it as a new user input. */
  async appendContextHandoffOnce(input: {
    sourceKey: string;
    sourceRevision: number;
    targetKey: string;
    deliveryId: string;
    message: LLMMessage;
    scopeCheck?: {
      source?: ReturnType<VersionedSessionStore['activeContextScope']>;
      target?: ReturnType<VersionedSessionStore['activeContextScope']>;
    };
  }): Promise<'imported' | 'duplicate' | 'source-changed'> {
    const { sourceKey, sourceRevision, targetKey, deliveryId, message } = input;
    if (
      !sourceKey ||
      !targetKey ||
      sourceKey === targetKey ||
      !deliveryId ||
      message.role !== 'assistant'
    ) {
      throw new Error(
        'A context handoff requires distinct sessions, a delivery ID, and historical assistant text'
      );
    }
    await this.adopt(targetKey);
    return this.transaction(() => {
      const receipt = this.db.prepare('SELECT 1 FROM receipts WHERE session=? AND id=?');
      if (receipt.get(targetKey, deliveryId)) return 'duplicate';
      const { scopeCheck } = input;
      if (
        !this.has(sourceKey) ||
        this.revision(sourceKey) !== sourceRevision ||
        this.readInbox(sourceKey).pending().length ||
        (scopeCheck &&
          (!isDeepStrictEqual(this.activeContextScope(sourceKey), scopeCheck.source) ||
            !isDeepStrictEqual(this.activeContextScope(targetKey), scopeCheck.target)))
      )
        return 'source-changed';
      this.create(targetKey);
      this.db.prepare('INSERT INTO receipts VALUES(?,?)').run(targetKey, deliveryId);
      this.append(targetKey, message, 'assistant', undefined, this.revision(targetKey));
      return 'imported';
    });
  }

  /** Claim a host-owned action before dispatch. A receipt makes no claim about its outcome. */
  claimExecutionReceipt(scope: string, id: string): boolean {
    if (!scope || !id) throw new Error('Execution receipt requires a host scope and identity');
    assertTaskExecutionCurrent();
    return this.transaction(() =>
      Boolean(
        this.db.prepare('INSERT OR IGNORE INTO execution_receipts VALUES(?,?)').run(scope, id)
          .changes
      )
    );
  }

  async seedIfEmpty(key: string, messages: LLMMessage[]): Promise<LLMMessage[]> {
    await this.adopt(key);
    return this.transaction(() => {
      this.create(key);
      if (!this.lastOrdinal(key)) {
        for (const message of messages) this.append(key, message, 'legacy');
      }
      return this.sourceRows(key).map((row) => row.message);
    });
  }

  async replaceMessages(
    key: string,
    messages: LLMMessage[],
    options?: SessionReplaceOptions
  ): Promise<void> {
    const { messageIds, parentMessageIds } = replacementIdentity(messages, options);
    await this.adopt(key);
    this.transaction(() => {
      this.create(key);
      if (this.lastOrdinal(key) === 0) {
        messages.forEach((message, index) =>
          this.append(key, message, 'legacy', messageIds[index])
        );
      }
      this.db
        .prepare('INSERT OR REPLACE INTO overlays VALUES(?,?,?)')
        .run(
          key,
          this.lastOrdinal(key),
          redactJsonLine({ messages, messageIds, parentMessageIds })
        );
      for (const id of options?.deliveryIds ?? [])
        this.db.prepare('INSERT OR IGNORE INTO receipts VALUES(?,?)').run(key, id);
    });
  }

  private prefixLength(rows: ContextSourceMessage[], prefix: readonly LLMMessage[]) {
    if (
      prefix.length > rows.length ||
      !isDeepStrictEqual(
        prefix,
        rows.slice(0, prefix.length).map((row) => row.message)
      )
    )
      throw new MossError({
        code: ErrorCode.USER_INPUT_INVALID,
        message: 'The checkpoint is not a prefix of the active conversation',
      });
    return prefix.length;
  }

  async validateRewindPrefix(key: string, prefix: readonly LLMMessage[]): Promise<void> {
    await this.adopt(key);
    this.transaction(() => this.prefixLength(this.sourceRows(key), prefix), false);
  }

  /** Pass the checkpoint itself to compare and rewind within the same transaction. */
  async rewind(key: string, count: number | readonly LLMMessage[]): Promise<number> {
    await this.adopt(key);
    return this.transaction(() => {
      const source = this.sourceRows(key);
      const keep =
        typeof count === 'number'
          ? Math.max(0, Math.floor(count))
          : this.prefixLength(source, count);
      if (keep >= source.length) return 0;
      this.db
        .prepare('UPDATE messages SET active=0 WHERE session=? AND ordinal>?')
        .run(key, keep === 0 ? 0 : source[keep - 1]!.ordinal);
      this.db.prepare('DELETE FROM overlays WHERE session=?').run(key);
      const kept = new Set(source.slice(0, keep).map((row) => row.id));
      this.invalidateClaims(key, ({ sourceIds }) => sourceIds.some((id) => !kept.has(id)));
      this.db
        .prepare('UPDATE sessions SET revision=revision+1,updated=? WHERE key=?')
        .run(Date.now(), key);
      return source.length - keep;
    });
  }

  async correct(
    key: string,
    input: ContextCorrection,
    admission?: { apply(inbox: SessionInbox): void; legacy?: () => SessionInbox }
  ): Promise<CommittedContextCorrection> {
    await this.adopt(key);
    return this.transaction(() => {
      const result = this.correctInTransaction(key, input);
      if (admission) {
        const inbox = this.readInbox(key, admission.legacy);
        admission.apply(inbox);
        this.saveInbox(key, inbox);
      }
      return result;
    });
  }

  /** Called only by an intent commit already inside the session transaction. */
  correctInTransaction(key: string, input: ContextCorrection): CommittedContextCorrection {
    if (
      !input.id.trim() ||
      !input.targetId.trim() ||
      !input.text.trim() ||
      input.text.length > 8000 ||
      (input.quotes !== undefined &&
        (!Array.isArray(input.quotes) ||
          input.quotes.length > 16 ||
          !input.quotes.every((q) => typeof q === 'string' && q.trim()) ||
          input.quotes.join('\n') !== input.text))
    ) {
      throw new MossError({
        code: ErrorCode.USER_INPUT_INVALID,
        message: 'A correction requires an ID, a target and bounded text',
      });
    }
    const clean = parse<ContextCorrection>(redactJsonLine(input));
    const previous = this.db
      .prepare('SELECT body FROM corrections WHERE session=? AND id=?')
      .get(key, input.id);
    if (previous) {
      const value = parse<CommittedContextCorrection>(previous.body);
      if (
        value.targetId !== clean.targetId ||
        value.text !== clean.text ||
        value.revision < (this.contextScope(key)?.firstRevision ?? 0)
      ) {
        throw new MossError({
          code: ErrorCode.EXECUTION_REVISION_CONFLICT,
          message: 'Correction ID was reused for different content',
        });
      }
      return value;
    }
    const target = this.db
      .prepare(
        'SELECT ordinal,body FROM messages WHERE session=? AND id=? AND active=1 AND ordinal>=?'
      )
      .get(key, clean.targetId, this.contextScope(key)?.firstOrdinal ?? 0);
    const claims = this.claimRows(key);
    const claim = claims.find((item) => item.id === clean.targetId && item.status === 'active');
    if ((!target || parse<LLMMessage>(target.body).role !== 'assistant') && !claim) {
      throw new MossError({
        code: ErrorCode.USER_INPUT_INVALID,
        message: 'Target must be an active assistant message or claim in this session',
      });
    }
    const revision = this.revision(key) + 1;
    const row: CommittedContextCorrection = {
      ...clean,
      revision,
      fromOrdinal: target ? Number(target.ordinal) : claim!.ordinal,
      throughOrdinal: this.lastOrdinal(key),
    };
    this.invalidateClaims(
      key,
      (item) => item.id === clean.targetId || item.sourceIds.includes(clean.targetId),
      claims
    );
    this.db
      .prepare('INSERT INTO corrections VALUES(?,?,?,?)')
      .run(key, row.id, revision, redactJsonLine(row));
    this.db
      .prepare('UPDATE sessions SET revision=?,updated=? WHERE key=?')
      .run(revision, Date.now(), key);
    return row;
  }

  private claimRows(key: string): ContextClaim[] {
    return this.db
      .prepare('SELECT body,active FROM claims WHERE session=? ORDER BY ordinal,id')
      .all(key)
      .map((row) => ({
        ...parse<ContextClaim>(row.body),
        status: row.active ? 'active' : 'invalidated',
      }));
  }

  private invalidateClaims(
    key: string,
    matches: (claim: ContextClaim) => boolean,
    claims = this.claimRows(key)
  ): void {
    const invalid = new Set(
      claims.filter((claim) => claim.status === 'invalidated' || matches(claim)).map(({ id }) => id)
    );
    let changed = true;
    while (changed) {
      changed = false;
      for (const claim of claims) {
        if (!invalid.has(claim.id) && claim.dependsOn.some((id) => invalid.has(id))) {
          invalid.add(claim.id);
          changed = true;
        }
      }
    }
    const update = this.db.prepare(
      'UPDATE claims SET active=0 WHERE session=? AND id=? AND active=1'
    );
    for (const id of invalid) update.run(key, id);
  }

  /** Joins the transaction that is recording the model's validated declaration. */
  registerClaimsInTransaction(key: string, drafts: ContextClaimDraft[]): ContextClaim[] {
    const sources = new Map(this.sourceRows(key).map((row) => [row.id, row]));
    const corrections = this.activeCorrections(key);
    const active = new Set(
      this.claimRows(key)
        .filter((claim) => claim.status === 'active')
        .map(({ id }) => id)
    );
    const insert = this.db.prepare('INSERT INTO claims(session,id,ordinal,body) VALUES(?,?,?,?)');
    return drafts.map((draft) => {
      const inactive = draft.dependsOn.filter((id) => !active.has(id));
      if (inactive.length) throw new ContextClaimRejection('inactive_dependency', inactive);
      for (const id of draft.sourceIds) {
        const source = sources.get(id);
        if (!source) throw new ContextClaimRejection('missing_source', [id]);
        if (
          source.origin !== 'user' &&
          source.origin !== 'tool' &&
          sourceCorrected(source, corrections)
        )
          throw new ContextClaimRejection('invalidated_source', [id]);
      }
      const ordinal = this.lastOrdinal(key) + 1;
      const claim: ContextClaim = { ...draft, id: randomUUID(), ordinal, status: 'active' };
      insert.run(key, claim.id, ordinal, redactJsonLine(claim));
      return claim;
    });
  }

  assertClaimsActive(key: string, dependencies: string[]): boolean {
    const exists = this.db.prepare('SELECT active FROM claims WHERE session=? AND id=?');
    return dependencies.every((id) => exists.get(key, id)?.active === 1);
  }

  recordSummaryUsage(key: string, run: string, usage: unknown): void {
    this.connection
      ?.prepare('INSERT INTO summary_usage VALUES(?,?,?,?)')
      .run(key, randomUUID(), run, redactJsonLine(usage));
  }

  reserveSummary(
    key: string,
    revision: number,
    sourceKey: string,
    owner: string,
    ttlMs: number
  ): boolean {
    return this.transaction(() => {
      if (this.revision(key) !== revision || !this.has(key)) return false;
      this.db
        .prepare('DELETE FROM summary_leases WHERE session=? AND expires<=?')
        .run(key, Date.now());
      return Boolean(
        this.db
          .prepare('INSERT OR IGNORE INTO summary_leases VALUES(?,?,?,?)')
          .run(key, sourceKey, owner, Date.now() + ttlMs).changes
      );
    });
  }

  releaseSummary(key: string, sourceKey: string, owner: string): void {
    this.connection
      ?.prepare('DELETE FROM summary_leases WHERE session=? AND source_key=? AND owner=?')
      .run(key, sourceKey, owner);
  }

  /** Admit a dispatch and record its metadata atomically. Source history lives in messages. */
  recordRequest(key: string, revision: number, metadata: unknown): boolean {
    return this.transaction(() => {
      if (this.revision(key) !== revision) return false;
      this.create(key);
      this.db
        .prepare('INSERT INTO requests VALUES(?,?,?,?)')
        .run(key, randomUUID(), revision, redactJsonLine(metadata));
      return true;
    });
  }

  /** A session key can be reused after deletion. Its task binding cannot. */
  taskRecovery(key: string, task: string, previous?: string, workspaceSessions = false) {
    return this.transaction(() => {
      if (previous !== undefined) {
        const source = this.db
          .prepare('SELECT session FROM task_sessions WHERE binding=? AND task=?')
          .get(previous, task)?.session;
        if (typeof source !== 'string' || (source !== key && !workspaceSessions)) return;
        const pending = this.unsettledInvocations(source).length > 0;
        if (source === key || pending) return { taskSession: previous, pending };
      }
      this.create(key);
      this.db
        .prepare('INSERT INTO task_sessions VALUES(?,?,?) ON CONFLICT(session,task) DO NOTHING')
        .run(key, task, randomUUID());
      const binding = this.db
        .prepare('SELECT binding FROM task_sessions WHERE session=? AND task=?')
        .get(key, task)!.binding;
      return { taskSession: String(binding), pending: this.unsettledInvocations(key).length > 0 };
    });
  }

  /** Read-only admission check. Never reserves a write or substitutes for registration. */
  assertMutationAllowed(key: string, scope?: Tool['mutationScope']): void {
    // Older records and mixed operations have no scope and conflict with both sides.
    const conflict = this.db
      .prepare(
        `SELECT 1 FROM invocations LEFT JOIN invocation_scopes USING(session,id)
         WHERE session=? AND mutates=1 AND settled IS NULL
           AND (? IS NULL OR scope IS NULL OR scope=?) LIMIT 1`
      )
      .get(key, scope ?? null, scope ?? null);
    if (conflict)
      throw new MossError({
        code: ErrorCode.TOOL_NOT_ALLOWED,
        context: { unsettledMutation: true },
        message:
          'A previously dispatched mutation has an unknown outcome. This write was not dispatched. Check the original target with a read-only tool and report what you verified. Conflicting writes require user reconciliation. Do not retry or switch tools to repeat the write.',
      });
  }

  registerInvocation(
    key: string,
    id: string,
    revision: number,
    tool: string,
    mutates: boolean,
    assertIntent: () => void,
    scope?: Tool['mutationScope']
  ): () => void {
    this.transaction(() => {
      assertIntent();
      if (this.revision(key) !== revision) {
        throw new MossError({
          code: ErrorCode.EXECUTION_REVISION_CONFLICT,
          message: 'Context changed before tool dispatch',
        });
      }
      if (mutates) this.assertMutationAllowed(key, scope);
      this.db
        .prepare(
          'INSERT INTO invocations(session,id,revision,started,tool,mutates) VALUES(?,?,?,?,?,?)'
        )
        .run(key, id, revision, Date.now(), tool, mutates ? 1 : 0);
      if (mutates && scope !== undefined)
        this.db
          .prepare('INSERT INTO invocation_scopes(session,id,scope) VALUES(?,?,?)')
          .run(key, id, scope);
    });
    return () => {
      this.db
        .prepare('UPDATE invocations SET settled=? WHERE session=? AND id=?')
        .run(Date.now(), key, id);
    };
  }

  unsettledInvocations(key: string): Array<{
    id: string;
    tool: string;
    startedAt: number;
    scope?: Tool['mutationScope'];
  }> {
    return this.db
      .prepare(
        `SELECT id,tool,started,scope FROM invocations LEFT JOIN invocation_scopes USING(session,id)
         WHERE session=? AND mutates=1 AND settled IS NULL ORDER BY started`
      )
      .all(key)
      .map((row) => ({
        id: String(row.id),
        tool: String(row.tool),
        startedAt: Number(row.started),
        ...(row.scope === 'device' || row.scope === 'local' ? { scope: row.scope } : {}),
      }));
  }

  reconcileInvocation(key: string, id: string, observation: string): boolean {
    const text = observation.trim();
    if (!text || text.length > 8000)
      throw new MossError({
        code: ErrorCode.USER_INPUT_INVALID,
        message: 'Provide a bounded observation of the tool outcome',
      });
    return this.transaction(() => {
      const row = this.db
        .prepare(
          'SELECT tool FROM invocations WHERE session=? AND id=? AND settled IS NULL AND mutates=1'
        )
        .get(key, id);
      if (!row) return false;
      this.db
        .prepare('UPDATE invocations SET settled=?, resolution=? WHERE session=? AND id=?')
        .run(Date.now(), redactJsonLine(text), key, id);
      this.append(
        key,
        {
          role: 'user',
          content: `Observed outcome of ${String(row.tool)} (${id}): ${text}`,
        },
        'user'
      );
      this.db.prepare('UPDATE sessions SET revision=revision+1 WHERE key=?').run(key);
      return true;
    });
  }

  earlierCheckpointBoundary(key: string, revision: number, policyKey: string): number | undefined {
    const row = this.db
      .prepare(
        `SELECT covered FROM checkpoints WHERE session=? AND revision<? AND covered>=? AND substr(policy,instr(policy,':')+1)=? ORDER BY revision DESC, covered DESC LIMIT 1`
      )
      .get(key, revision, this.contextScope(key)?.firstOrdinal ?? 0, policyKey);
    return row ? Number(row.covered) : undefined;
  }

  hasRecordedCorrection(key: string, targetId: string, text: string): boolean {
    const clean = parse<Pick<ContextCorrection, 'targetId' | 'text'>>(
      redactJsonLine({ targetId, text })
    );
    return this.activeCorrections(key).some(
      (correction) =>
        correction.targetId === clean.targetId &&
        (correction.text === clean.text || correction.quotes?.includes(clean.text) === true)
    );
  }

  checkpoint(key: string, revision: number, policy: string): ContextCheckpoint | undefined {
    const row = this.db
      .prepare(
        'SELECT body FROM checkpoints WHERE session=? AND revision=? AND policy=? ORDER BY covered DESC LIMIT 1'
      )
      .get(key, revision, policy);
    return row ? parse<ContextCheckpoint>(row.body) : undefined;
  }

  commitCheckpoint(key: string, checkpoint: ContextCheckpoint): boolean {
    return this.transaction(() => {
      if (this.revision(key) !== checkpoint.revision) return false;
      const covered = this.sourceRows(key).filter(
        (row) => row.ordinal <= checkpoint.throughOrdinal
      );
      if (!covered.length || hashContextSources(covered) !== checkpoint.sourceHash) return false;
      this.db
        .prepare('INSERT OR IGNORE INTO checkpoints VALUES(?,?,?,?,?)')
        .run(
          key,
          checkpoint.revision,
          checkpoint.throughOrdinal,
          checkpoint.policy,
          redactJsonLine(checkpoint)
        );
      return true;
    });
  }

  async listSessions(): Promise<SessionMeta[]> {
    const legacy = (await this.legacy?.listSessions()) ?? [];
    const rows = this.db
      .prepare(
        `SELECT key,created,updated,
      (SELECT count(*) FROM messages WHERE session=key AND active=1) AS count
      FROM sessions ORDER BY updated DESC`
      )
      .all()
      .map((row) => ({
        sessionKey: String(row.key),
        createdAt: Number(row.created),
        updatedAt: Number(row.updated),
        messageCount: Number(row.count),
      }));
    const keys = new Set(rows.map((row) => row.sessionKey));
    return [...rows, ...legacy.filter((row) => !keys.has(row.sessionKey))].sort(
      (a, b) => b.updatedAt - a.updatedAt
    );
  }

  async deleteSession(key: string): Promise<void> {
    if (this.legacy && (await this.legacy.exists(key))) await this.legacy.deleteSession(key);
    this.db.prepare('DELETE FROM sessions WHERE key=?').run(key);
  }

  async exists(key: string): Promise<boolean> {
    return this.has(key) || (await this.legacy?.exists(key)) === true;
  }
}

function inferOrigin(message: LLMMessage): ContextMessageOrigin {
  if (message.role === 'assistant') return 'assistant';
  if (
    Array.isArray(message.content) &&
    message.content.some((block) => block.type === 'tool_result')
  )
    return 'tool';
  return 'runtime';
}
