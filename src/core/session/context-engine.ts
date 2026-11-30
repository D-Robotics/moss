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
 * `MOSS_VERSIONED_CONTEXT` switch, then an existing versioned store, else
 * versioned. Legacy is now reachable only by asking for it, which keeps one
 * engine on the default path while a workspace can still roll back for a
 * release without deleting its store.
 *
 * `taskIntentRequested` is separate on purpose: task intent was only ever on
 * when the user opted into the versioned engine, so making the engine the
 * default must not switch a decision tool on for everyone. A run that still
 * asks for versioned explicitly keeps the old behaviour.
 */
export function resolveContextEngine(input: ContextEngineInput): ContextEngine {
  const env = input.env ?? process.env;
  const explicit = parseContextEngine(env.MOSS_CONTEXT_ENGINE);
  if (explicit) return explicit;
  const legacySwitch = parseContextEngine(env.MOSS_VERSIONED_CONTEXT);
  if (legacySwitch) return legacySwitch;
  return 'versioned';
}

/**
 * Whether this run enables task intent. `MOSS_TASK_INTENT` wins; otherwise an
 * explicit request for the versioned engine keeps the pre-default behaviour.
 */
export function taskIntentRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  const explicit = parseContextEngine(env.MOSS_TASK_INTENT);
  if (explicit) return explicit === 'versioned';
  return (
    parseContextEngine(env.MOSS_CONTEXT_ENGINE) === 'versioned' ||
    parseContextEngine(env.MOSS_VERSIONED_CONTEXT) === 'versioned'
  );
}
