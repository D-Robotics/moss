/**
 * Defaults for sub-agent runs, in one table.
 *
 * The turn budget existed twice: `create_subagent` carried the per-scope table
 * (20/24/30/64) while the runner fell back to a hardcoded 10. A child created by
 * anything other than that tool got 10 turns whatever its scope, and the tool's
 * table was the only place that knew better. The table is the single source;
 * the runner, the tool and the forced-finalization budget all read it.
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
