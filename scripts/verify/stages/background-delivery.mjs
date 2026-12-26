import path from 'node:path';
import { captureProcess } from '../lib/proc.mjs';

export const stage = {
  name: 'background-delivery',
  requires: ['build'],
  description: 'Background completions stay with their session until successfully appended',
  async run({ root }) {
    const result = await captureProcess(
      process.execPath,
      [path.join(root, 'scripts/verify/background-delivery.mjs')],
      {
        cwd: root,
        env: { ...process.env, MOSS_NO_RDK_DOCS: '1', MOSS_DISABLE_NUDGES: '' },
        timeoutMs: 30000,
      }
    );
    return { ok: result.status === 0 && !result.timedOut, detail: result.stdout + result.stderr };
  },
};
