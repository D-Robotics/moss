/**
 * Read model over a session's message tree.
 *
 * Stored parentage (`SessionMessage.parentMessageId`) is the source of truth,
 * so a branch copied by `forkSession` keeps its real shape instead of being
 * re-derived from array order. Sessions written before parentage existed (or
 * by custom stores that never record it) fall back to the linear chain in
 * array order, which is what those sessions actually are.
 *
 * This is a read model only: it never mutates the store or publishes a branch.
 */
import { ErrorCode, MossError } from '@rdk-moss/foundation/errors.js';
import type { SessionMessage, SessionStore } from './session.js';

export interface SessionTreeNode {
  id: string;
  parentId: string | null;
  children: string[];
}

export interface SessionTree {
  nodes: readonly SessionTreeNode[];
  roots: readonly string[];
  /** Root → id path, including both ends. Throws for an unknown id. */
  pathTo(id: string): readonly string[];
  /** Every message below id in child order, excluding id itself. Throws for an unknown id. */
  descendantsOf(id: string): readonly string[];
}

function invalidTree(message: string, code = ErrorCode.SESSION_PERSIST_FAILED): MossError {
  return new MossError({ code, message });
}

/**
 * Build the tree for one session's messages.
 *
 * `parentMessageId: null` marks a root. An entry with no recorded parentage
 * (`undefined`) uses the previous entry in array order, preserving legacy
 * linear sessions. A parent that is not part of this session is treated as a
 * root, so a partial/foreign copy cannot hide messages from `roots`.
 */
export function buildSessionTree(entries: readonly SessionMessage[]): SessionTree {
  const ids = entries.map((entry) => entry.id);
  if (ids.some((id) => !id.trim())) {
    throw invalidTree('Session tree contains a missing message ID');
  }
  if (new Set(ids).size !== ids.length) {
    throw invalidTree('Session tree contains duplicate message IDs');
  }
  const known = new Set(ids);
  const parentOf = new Map<string, string | null>();
  entries.forEach((entry, index) => {
    const recorded = entry.parentMessageId;
    if (recorded === undefined) {
      parentOf.set(entry.id, index === 0 ? null : (ids[index - 1] ?? null));
      return;
    }
    parentOf.set(entry.id, recorded !== null && known.has(recorded) ? recorded : null);
  });

  const nodes = new Map<string, SessionTreeNode>();
  for (const id of ids) {
    const parentId = parentOf.get(id) ?? null;
    if (parentId !== null && parentId === id) {
      throw invalidTree(`Session tree message ${id} is its own parent`);
    }
    nodes.set(id, { id, parentId, children: [] });
  }
  for (const id of ids) {
    const parentId = parentOf.get(id) ?? null;
    if (parentId !== null) nodes.get(parentId)!.children.push(id);
  }
  const roots = ids.filter((id) => (parentOf.get(id) ?? null) === null);

  const requireNode = (id: string): SessionTreeNode => {
    const node = nodes.get(id);
    if (!node) {
      throw invalidTree(
        `Message ${id} is not part of this session tree`,
        ErrorCode.USER_INPUT_INVALID
      );
    }
    return node;
  };

  return {
    nodes: ids.map((id) => structuredClone(nodes.get(id)!)),
    roots,
    pathTo(id) {
      const node = requireNode(id);
      const path: string[] = [];
      const seen = new Set<string>();
      let current: SessionTreeNode | undefined = node;
      while (current) {
        if (seen.has(current.id)) throw invalidTree('Session tree contains a parent cycle');
        seen.add(current.id);
        path.push(current.id);
        current = current.parentId === null ? undefined : nodes.get(current.parentId);
      }
      return path.reverse();
    },
    descendantsOf(id) {
      requireNode(id);
      const collected: string[] = [];
      const stack = [...nodes.get(id)!.children].reverse();
      while (stack.length > 0) {
        const currentId = stack.pop()!;
        const current = nodes.get(currentId)!;
        collected.push(currentId);
        for (let index = current.children.length - 1; index >= 0; index -= 1) {
          stack.push(current.children[index]!);
        }
      }
      return collected;
    },
  };
}

/** Read one session's messages from a store and build its tree. */
export async function loadSessionTree(
  sessionStore: SessionStore,
  sessionKey: string
): Promise<SessionTree> {
  if (sessionStore.loadMessageEntries) {
    const entries = await sessionStore.loadMessageEntries(sessionKey);
    return buildSessionTree(entries);
  }
  const messages = await sessionStore.loadMessages(sessionKey);
  return buildSessionTree(
    messages.map((message, index) => ({ id: `message-${index + 1}`, message }))
  );
}
