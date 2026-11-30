import path from 'node:path';
import { captureProcess, formatDuration } from '../lib/proc.mjs';

export const stage = {
  name: 'model-metadata',
  requires: ['build'],
  description: 'model catalog snapshot: lookup, context window order, prices, image input default',
  async run(context) {
    const result = await captureProcess(
      process.execPath,
      [path.join(context.root, 'scripts/verify/model-metadata.mjs')],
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
            -2500
          ),
      };
    }
    console.log(`[model-metadata] ${lastLine} (${formatDuration(result.durationMs)})`);
    return { ok: true };
  },
};
