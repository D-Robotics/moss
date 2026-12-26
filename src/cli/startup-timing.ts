/** MOSS_STARTUP_TIMING records elapsed milliseconds since process start on stderr. */
export interface StartupTiming {
  readonly enabled: boolean;
  /** Record the elapsed time since process start under `label`. */
  mark(label: string): void;
  /** Print the collected phases once. Safe to call more than once. */
  finish(): void;
}

const TRUTHY = new Set(['1', 'true', 'yes', 'on']);

export function startupTimingEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = String(env.MOSS_STARTUP_TIMING ?? '')
    .trim()
    .toLowerCase();
  return TRUTHY.has(value);
}

export function createStartupTiming(env: NodeJS.ProcessEnv = process.env): StartupTiming {
  const enabled = startupTimingEnabled(env);
  // Include Node startup and module loading on the same clock as subsequent marks.
  const elapsed = () => Math.round(process.uptime() * 1000);
  const phases = new Map<string, number>();
  if (enabled) phases.set('entry', elapsed());
  let printed = false;
  return {
    enabled,
    mark(label: string): void {
      if (enabled && !phases.has(label)) phases.set(label, elapsed());
    },
    finish(): void {
      if (!enabled || printed) return;
      printed = true;
      const parts = Array.from(phases, ([label, ms]) => `${label}=${ms}ms`);
      const total = elapsed();
      process.stderr.write(`[startup] timing: ${parts.join(' ')} total=${total}ms\n`);
    },
  };
}
