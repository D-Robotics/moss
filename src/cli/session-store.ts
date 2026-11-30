import fs from 'node:fs';
import path from 'node:path';
import { JsonlSessionStore, VersionedSessionStore, type SessionStore } from '@rdk-moss/core';
import { resolveContextEngine, type ContextEngine } from '@rdk-moss/core/session/context-engine.js';

export interface WorkspaceSessionStoreInput {
  /** The workspace's `.moss/` directory. */
  runtimeDir: string;
  /** Where the legacy engine's JSONL sessions live. */
  sessionsDir: string;
  /** Pass it when the caller has already resolved the engine. */
  engine?: ContextEngine;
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
  const versionedContextPath = path.join(input.runtimeDir, 'runtime', 'context.sqlite');
  const engine =
    input.engine ??
    resolveContextEngine({
      env: input.env,
      versionedStoreExists: fs.existsSync(versionedContextPath),
    });
  return engine === 'versioned' ? new VersionedSessionStore(versionedContextPath, legacy) : legacy;
}
