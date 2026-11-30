import path from 'node:path';
import { captureProcess, formatDuration } from '../lib/proc.mjs';

export const stage = {
  name: 'sessions-engine',
  requires: ['build'],
  description: "moss sessions list/search/export/delete see the default engine's sessions",
  async run(context) {
    const result = await captureProcess(
      process.execPath,
      [path.join(context.root, 'scripts/verify/sessions-engine.mjs')],
      { cwd: context.root, env: { ...process.env, MOSS_NO_RDK_DOCS: '1' }, timeoutMs: 120_000 }
    );
    if (result.timedOut) {
      return { ok: false, detail: `timed out after ${formatDuration(result.durationMs)}` };
    }
    const lastLine = result.stdout.trim().split('\n').at(-1) ?? '';
    if (result.status !== 0) {
      return {
        ok: false,
        detail:
          `probe exited ${String(result.status ?? result.signal)}\n${result.stdout}${result.stderr}`.slice(
            -2000
          ),
      };
    }
    console.log(`[sessions-engine] ${lastLine} (${formatDuration(result.durationMs)})`);
    return { ok: true };
  },
};
