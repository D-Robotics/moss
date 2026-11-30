import path from 'node:path';
import { captureProcess, formatDuration } from '../lib/proc.mjs';

export const stage = {
  name: 'provider-gateway-fallbacks',
  requires: ['build'],
  description: 'OpenAI-compatible gateway fallbacks and provider error codes stay pinned',
  async run(context) {
    const result = await captureProcess(
      process.execPath,
      [path.join(context.root, 'scripts/verify/provider-gateway-fallbacks.mjs')],
      {
        cwd: context.root,
        env: { ...process.env, MOSS_NO_RDK_DOCS: '1' },
        timeoutMs: 60_000,
      }
    );
    if (result.timedOut || result.status !== 0) {
      return { ok: false, detail: `${result.stdout}${result.stderr}` };
    }
    console.log(result.stdout.trim());
    console.log(`[provider-gateway-fallbacks] ok in ${formatDuration(result.durationMs)}`);
    return { ok: true };
  },
};
