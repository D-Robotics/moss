import path from 'node:path';
import { captureProcess } from '../lib/proc.mjs';

const probe = (name, description) => ({
  name,
  requires: ['build'],
  description,
  async run({ root }) {
    const result = await captureProcess(
      process.execPath,
      [path.join(root, 'scripts/verify', `${name}.mjs`)],
      {
        cwd: root,
        env: { ...process.env, MOSS_NO_RDK_DOCS: '1', MOSS_DISABLE_NUDGES: '' },
        timeoutMs: 90000,
      }
    );
    return { ok: result.status === 0 && !result.timedOut, detail: result.stdout + result.stderr };
  },
});

export const offlineProbes = [
  probe('pending-projection', 'Check continuation lookups across migration, overlays and updates'),
  probe('device-bpu-perf', 'Require one current X5 receipt for latency and FPS'),
  probe('projection-sources', 'Check source identity and changes across long context projections'),
  probe('turn-policy', 'Check steering, cancellation and publication across turn phases'),
  probe('loop-boundaries', 'Check stream loss, acceptance cancellation and suspension recovery'),
  probe('workflow-recovery', 'Check durable step attempts at process interruption boundaries'),
  probe('turn-delivery', 'Check same-key workspace isolation and failed tool result recovery'),
  probe(
    'turn-interruptions',
    'Interruptions and truncation preserve tool result pairing without late approvals'
  ),
  probe(
    'background-delivery',
    'Background completions stay with their session until successfully appended'
  ),
  probe('bench-comparison', 'Paired benchmark statistics, delivery costs and retries'),
  probe('device-bench-evidence', 'Device benchmarks require matching measurements and deployment'),
];
