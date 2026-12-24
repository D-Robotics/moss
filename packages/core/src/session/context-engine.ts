export type ContextEngine = 'legacy' | 'versioned';

/** `1`/`true`/`versioned`/`legacy`; anything else is ignored. */
export function parseContextEngine(value: string | undefined): ContextEngine | undefined {
  const normalized = (value ?? '').trim().toLowerCase();
  if (['versioned', '1', 'true', 'yes', 'on'].includes(normalized)) return 'versioned';
  if (['legacy', '0', 'false', 'no', 'off'].includes(normalized)) return 'legacy';
  return undefined;
}

export function resolveContextEngine(env: NodeJS.ProcessEnv = process.env): ContextEngine {
  return (
    parseContextEngine(env.MOSS_CONTEXT_ENGINE) ??
    parseContextEngine(env.MOSS_VERSIONED_CONTEXT) ??
    'versioned'
  );
}

export function taskIntentRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return (
    parseContextEngine(env.MOSS_TASK_INTENT) === 'versioned' &&
    resolveContextEngine(env) === 'versioned'
  );
}
