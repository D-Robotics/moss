/**
 * D11 inline skill policy probe (build dependency): `model:`/`effort:`
 * frontmatter, live catalog replacement and per-run activation state.
 */
import path from 'node:path';
import { formatDuration, runProcess } from '../lib/proc.mjs';

export const stage = {
  name: 'skill-policy',
  requires: ['build'],
  description: 'Skills: inline model/effort policy is parsed and recorded per run',
  async run(context) {
    const result = await runProcess(
      process.execPath,
      [path.join(context.root, 'scripts/verify/skill-policy.mjs')],
      { cwd: context.root, env: { ...process.env, MOSS_NO_RDK_DOCS: '1' }, timeoutMs: 60_000 }
    );
    if (result.timedOut)
      return { ok: false, detail: `timed out after ${formatDuration(result.durationMs)}` };
    if (result.status !== 0)
      return { ok: false, detail: `probe exited ${result.status ?? result.signal}` };
    console.log(`[skill-policy] ok in ${formatDuration(result.durationMs)}`);
    return { ok: true };
  },
};
