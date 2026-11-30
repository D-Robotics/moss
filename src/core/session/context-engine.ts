/**
 * Which context engine a run uses, decided in one place.
 *
 * The run assembles context through one of two engines: the legacy
 * `prepareTurnContext` path or `VersionedContextPipeline`. Which one ran was a
 * side effect of how the session store was built (`MOSS_VERSIONED_CONTEXT=1` or
 * an existing `runtime/context.sqlite`), so reading the code did not answer
 * "which engine am I on" without finding the store constructor.
 *
 * This names the decision and gives it an explicit override. Full unification
 * of the two engines is a separate change: it alters provider payloads and
 * tool-result elision, and prompt-cache and bench baselines depend on the
 * current bytes.
 */

export type ContextEngine = 'legacy' | 'versioned';

export interface ContextEngineInput {
  env?: NodeJS.ProcessEnv;
  /** True when a versioned context store already exists for this workspace. */
  versionedStoreExists: boolean;
}

/** `1`/`true`/`versioned`/`legacy`; anything else is ignored. */
export function parseContextEngine(value: string | undefined): ContextEngine | undefined {
  const normalized = (value ?? '').trim().toLowerCase();
  if (['versioned', '1', 'true', 'yes', 'on'].includes(normalized)) return 'versioned';
  if (['legacy', '0', 'false', 'no', 'off'].includes(normalized)) return 'legacy';
  return undefined;
}

/**
 * Precedence: `MOSS_CONTEXT_ENGINE` wins, then the older
 * `MOSS_VERSIONED_CONTEXT=1` switch, then an existing versioned store, else
 * legacy. The explicit overrides come first so a user can move a workspace off
 * an engine without deleting its store.
 */
export function resolveContextEngine(input: ContextEngineInput): ContextEngine {
  const env = input.env ?? process.env;
  const explicit = parseContextEngine(env.MOSS_CONTEXT_ENGINE);
  if (explicit) return explicit;
  const legacySwitch = parseContextEngine(env.MOSS_VERSIONED_CONTEXT);
  if (legacySwitch) return legacySwitch;
  return input.versionedStoreExists ? 'versioned' : 'legacy';
}
