import path from 'node:path';
import { captureProcess, formatDuration } from '../lib/proc.mjs';

export const stage = {
  name: 'execution-adapter-contract',
  requires: ['build'],
  description: 'Shared local/device execution adapter preserves exec and device_exec behavior',
  async run(context) {
    const result = await captureProcess(
      process.execPath,
      [path.join(context.root, 'scripts/verify/execution-adapter-contract.mjs')],
      {
        cwd: context.root,
        env: { ...process.env, MOSS_NO_RDK_DOCS: '1' },
        timeoutMs: 30_000,
      }
    );
    if (result.timedOut || result.status !== 0) {
      return { ok: false, detail: `${result.stdout}${result.stderr}` };
    }
    console.log(result.stdout.trim());
    console.log(`[execution-adapter-contract] ok in ${formatDuration(result.durationMs)}`);
    return { ok: true };
  },
};
