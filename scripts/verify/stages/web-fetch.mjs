/**
 * `web_fetch` host-port stage: a host adds request headers (e.g. its UI
 * locale) and decides private-network access per hop, with the redirect hop
 * re-checked by the same rule. Loopback HTTP only; no network.
 */
import path from 'node:path';
import { captureProcess, formatDuration } from '../lib/proc.mjs';

export const stage = {
  name: 'web-fetch',
  requires: ['build'],
  description:
    'web_fetch host ports and inspect: extra headers on every hop, a per-hop private-network policy with resolved addresses (redirect included), bounded source-status/link JSON',
  async run(context) {
    const result = await captureProcess(
      process.execPath,
      [path.join(context.root, 'scripts/verify/web-fetch.mjs')],
      { cwd: context.root, env: { ...process.env, MOSS_NO_RDK_DOCS: '1' }, timeoutMs: 120_000 }
    );
    if (result.timedOut) {
      return { ok: false, detail: `timed out after ${formatDuration(result.durationMs)}` };
    }
    if (result.status !== 0) {
      const lastLine = result.stderr.trim().split('\n').slice(-1)[0] ?? '';
      return {
        ok: false,
        detail: `probe exited ${String(result.status ?? result.signal)}${lastLine ? `: ${lastLine}` : ''}`,
      };
    }
    console.log(`[web-fetch] ok in ${formatDuration(result.durationMs)}`);
    return { ok: true };
  },
};
