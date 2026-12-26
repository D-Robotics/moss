import path from 'node:path';
import { resolveContextEngine } from '@rdk-moss/core/session/context-engine.js';
import { JsonlSessionStore } from '@rdk-moss/core/session/jsonl-session-store.js';
import type { SessionStore } from '@rdk-moss/core/session/session.js';
import { VersionedSessionStore } from '@rdk-moss/core/session/versioned-session-store.js';

export interface WorkspaceSessionStoreInput {
  /** The workspace's `.moss/` directory. */
  runtimeDir: string;
  /** Where the legacy engine's JSONL sessions live. */
  sessionsDir: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * The one way the CLI builds a session store for a workspace.
 *
 * Which engine a workspace runs on is decided by `resolveContextEngine`, and
 * it is the versioned engine by default: a session created there is written
 * to `runtime/context.sqlite` and is not mirrored into JSONL. A command that
 * built a `JsonlSessionStore` on its own would list, search, export and delete
 * only the legacy files, so it would miss every session the default engine
 * wrote, while `moss resume` on the same workspace found them.
 */
export function createWorkspaceSessionStore(input: WorkspaceSessionStoreInput): SessionStore {
  const legacy = new JsonlSessionStore({ dir: input.sessionsDir });
  if (resolveContextEngine(input.env) === 'legacy') return legacy;
  return new VersionedSessionStore(
    path.join(input.runtimeDir, 'runtime', 'context.sqlite'),
    legacy
  );
}
