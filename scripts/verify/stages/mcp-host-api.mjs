/**
 * SDK host MCP API probe (build dependency): a host hands the package-root API
 * a stdio server, a streamable-http server and a dead one, and gets the
 * wire-named tools, the prompt layer and per-server status back through real
 * transports (a fake stdio child and a loopback HTTP server). No network, no
 * model call.
 */
import path from 'node:path';
import { formatDuration, runProcess } from '../lib/proc.mjs';

export const stage = {
  name: 'mcp-host-api',
  requires: ['build'],
  description:
    'MCP host API: root exports, wire naming, prompt layer, per-server status, credential/workspace/approval/failure/visibility ports over fake stdio + http servers',
  async run(context) {
    const result = await runProcess(
      process.execPath,
      [path.join(context.root, 'scripts/verify/mcp-host-api.mjs')],
      { cwd: context.root, env: { ...process.env, MOSS_NO_RDK_DOCS: '1' }, timeoutMs: 60_000 }
    );
    if (result.timedOut)
      return { ok: false, detail: `timed out after ${formatDuration(result.durationMs)}` };
    if (result.status !== 0)
      return { ok: false, detail: `probe exited ${result.status ?? result.signal}` };
    console.log(`[mcp-host-api] ok in ${formatDuration(result.durationMs)}`);
    return { ok: true };
  },
};
