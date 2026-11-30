import { randomUUID } from 'node:crypto';
import type { LLMMessage } from '@rdk-moss/ai/llm/llm-provider.js';

export interface SessionMeta {
  sessionKey: string;
  createdAt: number;
  updatedAt: number;
  title?: string;
  messageCount: number;
}

export interface SessionMessage {
  id: string;
  /**
   * Message this one was appended after. `null` marks a tree root. Undefined
   * means the store keeps no parentage (legacy file or custom store); the tree
   * read model then falls back to array order for that entry.
   */
  parentMessageId?: string | null;
  message: LLMMessage;
}

export interface SessionDeliverySnapshot {
  messages: LLMMessage[];
  deliveryIds: string[];
  /** IDs aligned with messages when the store has stable message identity. */
  messageIds?: string[];
  /** Tree parentage aligned with messages, when the store persists it. */
  parentMessageIds?: (string | null)[];
}

export interface SessionReplaceOptions {
  deliveryIds?: readonly string[];
  /** Preserve stable IDs when copying a message prefix into a branch. */
  messageIds?: readonly string[];
  /**
   * Tree parentage aligned with messages. Fork copies pass the source
   * parentage so a branch keeps the real tree instead of re-deriving it from
   * array order.
   */
  parentMessageIds?: readonly (string | null)[];
}

export function sessionMessageIdsForReplacement(
  messages: readonly LLMMessage[],
  supplied?: readonly string[]
): string[] {
  if (supplied === undefined) return messages.map(() => `message-${randomUUID()}`);
  if (
    supplied.length !== messages.length ||
    supplied.some((id) => typeof id !== 'string' || !id.trim()) ||
    new Set(supplied).size !== supplied.length
  ) {
    throw new Error('Replacement messageIds must be non-empty, unique, and aligned with messages');
  }
  return [...supplied];
}

/**
 * Validate replacement parentage. Omitted parentage means "derive the linear
 * chain from the message IDs", which is what every non-fork replacement wants.
 */
export function sessionMessageParentsForReplacement(
  messages: readonly LLMMessage[],
  supplied: readonly (string | null)[] | undefined
): (string | null)[] | undefined {
  if (supplied === undefined) return undefined;
  if (supplied.length !== messages.length) {
    throw new Error('Replacement parentMessageIds must be aligned with messages');
  }
  for (const parent of supplied) {
    if (parent !== null && (typeof parent !== 'string' || !parent.trim())) {
      throw new Error('Replacement parentMessageIds must be null or a non-empty message ID');
    }
  }
  return [...supplied];
}

/** Linear parent chain for a message list whose parentage is not recorded. */
export function linearMessageParents(messageIds: readonly string[]): (string | null)[] {
  return messageIds.map((_, index) => (index === 0 ? null : (messageIds[index - 1] ?? null)));
}

export interface SessionStore {
  loadMessages(sessionKey: string): Promise<LLMMessage[]>;

  /** Stable message IDs for hosts that address a branch point. */
  loadMessageEntries?(sessionKey: string): Promise<SessionMessage[]>;

  /** One coherent history and receipt image, for a canonical store handoff. */
  loadDeliverySnapshot?(sessionKey: string): Promise<SessionDeliverySnapshot>;

  appendMessage(sessionKey: string, message: LLMMessage): Promise<void>;

  /**
   * Atomically adopt a delivery and its message. Returns false for an already
   * adopted ID, including after replacement/compaction. The caller must reuse
   * an ID only for the same logical message. Durability follows the store:
   * an in-memory implementation only deduplicates for its own lifetime.
   * Custom stores may omit this method; appendMessage alone cannot provide a
   * crash-safe acknowledgement boundary.
   */
  appendMessageOnce?(sessionKey: string, deliveryId: string, message: LLMMessage): Promise<boolean>;

  /**
   * Optional one-way adoption into durable canonical storage, invoked before
   * automatic deferred delivery. Capture the current history atomically, then
   * route all later reads and mutations to that same durable history. Do not
   * restore messages from a separate delivery journal after compaction.
   */
  ensureDurableSession?(sessionKey: string): Promise<void>;

  replaceMessages(
    sessionKey: string,
    messages: LLMMessage[],
    options?: SessionReplaceOptions
  ): Promise<void>;

  listSessions(): Promise<SessionMeta[]>;

  deleteSession(sessionKey: string): Promise<void>;

  exists(sessionKey: string): Promise<boolean>;

  /**
   * Absolute path of the session's durable transcript, when the store has one.
   * Compaction appends this to the checkpoint so the next model can look a
   * dropped detail up with read_file / grep instead of re-deriving it.
   * Stores that keep no file omit this method.
   */
  transcriptPath?(sessionKey: string): string | undefined;
}

interface InMemorySession {
  messages: LLMMessage[];
  messageIds: string[];
  messageParents: (string | null)[];
  meta: SessionMeta;
}

export class InMemorySessionStore implements SessionStore {
  private sessions = new Map<string, InMemorySession>();
  private readonly deliveries = new Map<string, Set<string>>();

  async loadMessages(sessionKey: string): Promise<LLMMessage[]> {
    return [...(this.sessions.get(sessionKey)?.messages ?? [])];
  }

  async loadMessageEntries(sessionKey: string): Promise<SessionMessage[]> {
    const session = this.sessions.get(sessionKey);
    return (session?.messages ?? []).map((message, index) => ({
      id: session!.messageIds[index]!,
      parentMessageId: session!.messageParents[index] ?? null,
      message,
    }));
  }

  async loadDeliverySnapshot(sessionKey: string): Promise<SessionDeliverySnapshot> {
    // All reads happen synchronously, before yielding to another mutation.
    const session = this.sessions.get(sessionKey);
    return {
      messages: [...(session?.messages ?? [])],
      messageIds: [...(session?.messageIds ?? [])],
      parentMessageIds: [...(session?.messageParents ?? [])],
      deliveryIds: [...(this.deliveries.get(sessionKey) ?? [])],
    };
  }

  async appendMessage(sessionKey: string, message: LLMMessage): Promise<void> {
    this.appendToSession(sessionKey, message);
  }

  private appendToSession(sessionKey: string, message: LLMMessage, messageId?: string): void {
    let session = this.sessions.get(sessionKey);
    if (!session) {
      session = {
        messages: [],
        messageIds: [],
        messageParents: [],
        meta: { sessionKey, createdAt: Date.now(), updatedAt: Date.now(), messageCount: 0 },
      };
      this.sessions.set(sessionKey, session);
    }
    const previousId = session.messageIds[session.messageIds.length - 1] ?? null;
    session.messages.push(message);
    session.messageIds.push(messageId ?? `message-${randomUUID()}`);
    session.messageParents.push(previousId);
    session.meta.updatedAt = Date.now();
    session.meta.messageCount = session.messages.length;
  }

  async appendMessageOnce(
    sessionKey: string,
    deliveryId: string,
    message: LLMMessage
  ): Promise<boolean> {
    if (!deliveryId) throw new Error('A non-empty deliveryId is required');
    const deliveries = this.deliveries.get(sessionKey) ?? new Set<string>();
    if (deliveries.has(deliveryId)) return false;
    this.appendToSession(sessionKey, message, deliveryId);
    deliveries.add(deliveryId);
    this.deliveries.set(sessionKey, deliveries);
    return true;
  }

  async replaceMessages(
    sessionKey: string,
    messages: LLMMessage[],
    options?: SessionReplaceOptions
  ): Promise<void> {
    if (options?.deliveryIds?.some((id) => typeof id !== 'string' || !id)) {
      throw new Error('Delivery snapshot contains an invalid deliveryId');
    }
    const messageIds = sessionMessageIdsForReplacement(messages, options?.messageIds);
    const messageParents =
      sessionMessageParentsForReplacement(messages, options?.parentMessageIds) ??
      linearMessageParents(messageIds);
    let session = this.sessions.get(sessionKey);
    if (!session) {
      session = {
        messages: [],
        messageIds: [],
        messageParents: [],
        meta: { sessionKey, createdAt: Date.now(), updatedAt: Date.now(), messageCount: 0 },
      };
      this.sessions.set(sessionKey, session);
    }
    session.messages = [...messages];
    session.messageIds = messageIds;
    session.messageParents = messageParents;
    session.meta.updatedAt = Date.now();
    session.meta.messageCount = messages.length;
    if (options?.deliveryIds) {
      this.deliveries.set(
        sessionKey,
        new Set([...(this.deliveries.get(sessionKey) ?? []), ...options.deliveryIds])
      );
    }
  }

  async listSessions(): Promise<SessionMeta[]> {
    return [...this.sessions.values()].map((s) => ({ ...s.meta }));
  }

  async deleteSession(sessionKey: string): Promise<void> {
    this.sessions.delete(sessionKey);
    this.deliveries.delete(sessionKey);
  }

  async exists(sessionKey: string): Promise<boolean> {
    return this.sessions.has(sessionKey);
  }
}
