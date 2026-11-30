/**
 * Defaults for sub-agent runs, in one table.
 *
 * The turn budget existed twice: `create_subagent` picked a per-scope default
 * (20/24/30/64) and the runner fell back to `?? 10` when the caller passed
 * nothing. A sub-agent created by anything other than that tool got 10 turns
 * regardless of scope, and the progress line reported a different number than
 * the loop would spend. The table is the single source; both call sites read it.
 *
 * `full` is also the fallback for an unspecified scope, because a writable
 * implementation task is the widest default the tool allows.
 */
import type { SpawnToolScope } from './spawn-profile.js';

export const SUBAGENT_DEFAULT_TURNS: Record<SpawnToolScope, number> = {
  'read-only': 20,
  'device-read': 20,
  explore: 20,
  plan: 24,
  verify: 30,
  critic: 30,
  full: 64,
};

export function defaultMaxTurnsForScope(scope: SpawnToolScope | undefined): number {
  return scope ? SUBAGENT_DEFAULT_TURNS[scope] : SUBAGENT_DEFAULT_TURNS.full;
}
