import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ErrorCode, MossError } from '@rdk-moss/foundation/errors.js';
import { getMossWorkspacePaths } from '@rdk-moss/foundation/utils/workspace-paths.js';
import type { LLMMessage } from '@rdk-moss/ai/llm/llm-provider.js';
import type { ContextEpoch } from './context-epoch.js';
import { loadContextEpoch, saveContextEpoch } from './context-epoch-store.js';
import { rewriteJsonlFileDurably } from './jsonl-session-store.js';
import { isInternalUserText, stripTurnContext } from './internal-transcript.js';
import { redactJsonLine } from './redact-json-line.js';
import type { SessionEvent } from './session-event.js';
import { loadSessionEventLog } from './session-event-store.js';
import { projectSessionMessages, type ProjectedMessage } from './session-event-projector.js';
import type { SessionDeliverySnapshot, SessionMessage, SessionStore } from './session.js';

export interface ForkSessionInput {
  sessionStore: SessionStore;
  sessionKey: string;
  /** Copy through this message, including the message itself. Omit for the current history. */
  atMessageId?: string;
  newSessionKey?: string;
  /** Copies the workspace event ledger and context epoch when present. */
  workspaceDir?: string;
}

interface PreparedArtifacts {
  events?: { filePath: string; entries: SessionEvent[] };
  epoch?: { filePath: string; value: ContextEpoch };
}

export async function listSessionMessages(
  sessionStore: SessionStore,
  sessionKey: string
): Promise<SessionMessage[]> {
  if (sessionStore.loadMessageEntries) {
    const entries = await sessionStore.loadMessageEntries(sessionKey);
    if (
      entries.some((entry) => !entry.id.trim()) ||
      new Set(entries.map((entry) => entry.id)).size !== entries.length
    ) {
      throw new MossError({
        code: ErrorCode.SESSION_PERSIST_FAILED,
        message: `Session ${sessionKey} has missing or duplicate message IDs`,
      });
    }
    return entries.map((entry) => ({ id: entry.id, message: structuredClone(entry.message) }));
  }
  return (await sessionStore.loadMessages(sessionKey)).map((message, index) => ({
    id: `message-${index + 1}`,
    message: structuredClone(message),
  }));
}

function eventPath(workspaceDir: string, sessionKey: string): string {
  return path.join(
    getMossWorkspacePaths(workspaceDir).runtimeDir,
    'events',
    `${encodeURIComponent(sessionKey)}.jsonl`
  );
}

function epochPath(workspaceDir: string, sessionKey: string): string {
  return path.join(
    getMossWorkspacePaths(workspaceDir).runtimeDir,
    'context-epoch',
    `${encodeURIComponent(sessionKey)}.json`
  );
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function invalidFork(message: string, code = ErrorCode.USER_INPUT_INVALID): MossError {
  return new MossError({ code, message });
}

function messageText(message: LLMMessage): string {
  return typeof message.content === 'string'
    ? message.content
    : message.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('');
}

function sourceSignature(entry: SessionMessage): string | undefined {
  const { message } = entry;
  if (message.role === 'system') return undefined;
  if (message.role === 'user') {
    if (
      Array.isArray(message.content) &&
      message.content.some((block) => block.type === 'tool_result')
    ) {
      return undefined;
    }
    const text = stripTurnContext(messageText(message));
    if (isInternalUserText(text)) return undefined;
    return `user\0${text.trim()}`;
  }
  const tools = Array.isArray(message.content)
    ? message.content
        .filter((block) => block.type === 'tool_use')
        .map((block) => `${block.id}:${block.name}`)
        .join('\0')
    : '';
  return `assistant\0${messageText(message)}\0${tools}`;
}

function projectedSignature(message: ProjectedMessage): string {
  if (message.role === 'user') return `user\0${message.text.trim()}`;
  const tools = (message.tools ?? []).map((tool) => `${tool.callId}:${tool.name}`).join('\0');
  return `assistant\0${message.text}\0${tools}`;
}

function projectedEndSequences(events: readonly SessionEvent[]): number[] {
  const ends: number[] = [];
  let assistant = -1;
  for (const event of events) {
    if (event.type === 'prompt.promoted') {
      ends.push(event.seq);
      assistant = -1;
    } else if (event.type === 'step.started') {
      ends.push(event.seq);
      assistant = ends.length - 1;
    } else if (assistant >= 0) {
      ends[assistant] = event.seq;
    }
  }
  return ends;
}

function eventPrefixLength(
  entries: readonly SessionMessage[],
  prefixLength: number,
  events: readonly SessionEvent[]
): number {
  if (prefixLength === entries.length) return events.length;
  if (prefixLength === 0 || events.length === 0) return 0;
  const projected = projectSessionMessages(events);
  const ends = projectedEndSequences(events);
  if (projected.length !== ends.length) {
    throw invalidFork(
      'Session event ledger cannot be aligned with its projected messages',
      ErrorCode.EXECUTION_STATE_INVALID
    );
  }
  const mapped = new Map<number, number>();
  let projectedIndex = 0;
  for (let index = 0; index < entries.length; index += 1) {
    const signature = sourceSignature(entries[index]!);
    if (!signature) continue;
    while (
      projectedIndex < projected.length &&
      projectedSignature(projected[projectedIndex]!) !== signature
    ) {
      projectedIndex += 1;
    }
    if (projectedIndex >= projected.length) break;
    mapped.set(index, ends[projectedIndex]!);
    projectedIndex += 1;
  }

  const boundary = prefixLength - 1;
  const direct = mapped.get(boundary);
  if (direct !== undefined) return direct;
  if (sourceSignature(entries[boundary]!)) {
    throw invalidFork(
      `Session event ledger cannot be aligned with message ${entries[boundary]!.id}`,
      ErrorCode.EXECUTION_STATE_INVALID
    );
  }
  for (let index = boundary - 1; index >= 0; index -= 1) {
    const inherited = mapped.get(index);
    if (inherited !== undefined) return inherited;
  }
  return 0;
}

async function prepareArtifacts(
  input: ForkSessionInput,
  entries: readonly SessionMessage[],
  prefixLength: number,
  targetKey: string
): Promise<PreparedArtifacts> {
  if (!input.workspaceDir) return {};
  const sourceEventsPath = eventPath(input.workspaceDir, input.sessionKey);
  const targetEventsPath = eventPath(input.workspaceDir, targetKey);
  const sourceEpochPath = epochPath(input.workspaceDir, input.sessionKey);
  const targetEpochPath = epochPath(input.workspaceDir, targetKey);
  if ((await fileExists(targetEventsPath)) || (await fileExists(targetEpochPath))) {
    throw invalidFork(
      `Fork runtime artifacts already exist for ${targetKey}`,
      ErrorCode.SESSION_PERSIST_FAILED
    );
  }

  const prepared: PreparedArtifacts = {};
  if (await fileExists(sourceEventsPath)) {
    const sourceEvents = loadSessionEventLog(input.sessionKey, sourceEventsPath).all();
    const count = eventPrefixLength(entries, prefixLength, sourceEvents);
    prepared.events = {
      filePath: targetEventsPath,
      entries: sourceEvents.slice(0, count).map((event) => ({
        ...structuredClone(event),
        aggregateId: targetKey,
      })),
    };
  }
  const sourceEpoch = loadContextEpoch(sourceEpochPath);
  if (sourceEpoch) {
    prepared.epoch = {
      filePath: targetEpochPath,
      value: {
        ...structuredClone(sourceEpoch),
        baselineSeq: Math.min(sourceEpoch.baselineSeq, prepared.events?.entries.length ?? 0),
      },
    };
  }
  return prepared;
}

async function commitArtifacts(artifacts: PreparedArtifacts): Promise<string[]> {
  const written: string[] = [];
  if (artifacts.events) {
    const { filePath, entries } = artifacts.events;
    await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const body = entries.map((event) => `${redactJsonLine(event)}\n`).join('');
    await rewriteJsonlFileDurably(filePath, body);
    written.push(filePath);
  }
  if (artifacts.epoch) {
    const { filePath, value } = artifacts.epoch;
    await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
    saveContextEpoch(filePath, value);
    written.push(filePath);
  }
  return written;
}

/** Copy a message prefix and its runtime state into a new independent session. */
export async function forkSession(input: ForkSessionInput): Promise<{ sessionKey: string }> {
  if (!input.sessionKey.trim()) throw invalidFork('A source sessionKey is required');
  if (!(await input.sessionStore.exists(input.sessionKey))) {
    throw invalidFork(`Session ${input.sessionKey} not found`, ErrorCode.SESSION_NOT_FOUND);
  }
  const entries = await listSessionMessages(input.sessionStore, input.sessionKey);
  let prefixLength = entries.length;
  if (input.atMessageId !== undefined) {
    const id = input.atMessageId.trim();
    if (!id) throw invalidFork('atMessageId must not be empty');
    const boundary = entries.findIndex((entry) => entry.id === id);
    if (boundary < 0) throw invalidFork(`Message ${id} not found in session ${input.sessionKey}`);
    prefixLength = boundary + 1;
  }
  const sessionKey = input.newSessionKey?.trim() || `fork-${randomUUID()}`;
  if (sessionKey === input.sessionKey) {
    throw invalidFork('A fork requires a newSessionKey different from the source session');
  }
  if (await input.sessionStore.exists(sessionKey)) {
    throw invalidFork(`Session ${sessionKey} already exists`, ErrorCode.SESSION_PERSIST_FAILED);
  }

  const delivery: SessionDeliverySnapshot = input.sessionStore.loadDeliverySnapshot
    ? await input.sessionStore.loadDeliverySnapshot(input.sessionKey)
    : { messages: [], deliveryIds: [] as string[] };
  // Keep the source tree shape in the branch copy. A store without recorded
  // parentage leaves it undefined, and the replacement derives a linear chain.
  const sourceParents =
    delivery.parentMessageIds ??
    (entries.every((entry) => entry.parentMessageId !== undefined)
      ? entries.map((entry) => entry.parentMessageId ?? null)
      : undefined);
  const allIds = new Set(entries.map((entry) => entry.id));
  const prefixIds = new Set(entries.slice(0, prefixLength).map((entry) => entry.id));
  const deliveryIds = delivery.deliveryIds.filter((id) => prefixIds.has(id) || !allIds.has(id));
  const artifacts = await prepareArtifacts(input, entries, prefixLength, sessionKey);
  let storeCreated = false;
  const written: string[] = [];
  try {
    await input.sessionStore.replaceMessages(
      sessionKey,
      entries.slice(0, prefixLength).map((entry) => structuredClone(entry.message)),
      {
        deliveryIds,
        messageIds: entries.slice(0, prefixLength).map((entry) => entry.id),
        ...(sourceParents ? { parentMessageIds: sourceParents.slice(0, prefixLength) } : {}),
      }
    );
    storeCreated = true;
    written.push(...(await commitArtifacts(artifacts)));
    return { sessionKey };
  } catch (error) {
    await Promise.allSettled(written.map((filePath) => fs.rm(filePath, { force: true })));
    if (storeCreated) await input.sessionStore.deleteSession(sessionKey).catch(() => {});
    throw error;
  }
}
