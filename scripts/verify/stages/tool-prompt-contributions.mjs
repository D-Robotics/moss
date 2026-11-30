import path from 'node:path';
import { captureProcess, formatDuration } from '../lib/proc.mjs';

export const stage = {
  name: 'tool-prompt-contributions',
  requires: ['build'],
  description: 'Offered tools own their prompt snippets and guidelines across reveal',
  async run(context) {
    const result = await captureProcess(
      process.execPath,
      [path.join(context.root, 'scripts/verify/tool-prompt-contributions.mjs')],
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
    console.log(`[tool-prompt-contributions] ok in ${formatDuration(result.durationMs)}`);
    return { ok: true };
  },
};
