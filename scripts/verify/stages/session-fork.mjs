import path from 'node:path';
import { captureProcess, formatDuration } from '../lib/proc.mjs';

export const stage = {
  name: 'session-fork',
  requires: ['build'],
  description: 'Stable message IDs fork transcripts, event ledgers, and context epochs',
  async run(context) {
    const result = await captureProcess(
      process.execPath,
      [path.join(context.root, 'scripts/verify/session-fork.mjs')],
      {
        cwd: context.root,
        env: { ...process.env, MOSS_NO_RDK_DOCS: '1' },
        timeoutMs: 45_000,
      }
    );
    if (result.timedOut || result.status !== 0) {
      return { ok: false, detail: `${result.stdout}${result.stderr}` };
    }
    console.log(result.stdout.trim());
    console.log(`[session-fork] ok in ${formatDuration(result.durationMs)}`);
    return { ok: true };
  },
};
