import path from 'node:path';
import { captureProcess, formatDuration } from '../lib/proc.mjs';

export const stage = {
  name: 'load-order',
  requires: ['build', 'structure'],
  description: 'Every member of a runtime import cycle loads first in a fresh process',
  async run(context) {
    const result = await captureProcess(
      process.execPath,
      [path.join(context.root, 'scripts/verify/load-order.mjs')],
      { cwd: context.root, timeoutMs: 120_000 }
    );
    if (result.timedOut) {
      return { ok: false, detail: `timed out after ${formatDuration(result.durationMs)}` };
    }
    console.log(result.stdout.trim());
    if (result.status !== 0) {
      return {
        ok: false,
        detail: `probe exited ${result.status ?? result.signal}\n${result.stderr}`,
      };
    }
    return { ok: true };
  },
};
