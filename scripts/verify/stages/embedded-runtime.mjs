import path from 'node:path';
import { captureProcess } from '../lib/proc.mjs';

function probes(name, description, files) {
  return {
    name,
    description,
    requires: ['build'],
    async run({ root }) {
      const env = { ...process.env, MOSS_NO_RDK_DOCS: '1' };
      for (const key of Object.keys(env)) {
        if (key.endsWith('_API_KEY') || key.startsWith('MOSS_DEVICE_')) delete env[key];
      }
      for (const file of files) {
        const probe = path.join(root, file + '.mjs');
        const result = await captureProcess(process.execPath, [probe], {
          cwd: root,
          env,
          timeoutMs: 120_000,
        });
        if (result.timedOut || result.status !== 0)
          return {
            ok: false,
            detail: `${file} exited ${String(result.status ?? result.signal)}\n${result.stdout}${result.stderr}`,
          };
        console.log(`[${name}] ${file} passed`);
      }
      return { ok: true };
    },
  };
}

export const embeddedRuntimeStage = probes(
  'embedded-runtime',
  'Public runtime, external evidence, lifecycle, capabilities and orchestration',
  [
    'scripts/verify/runtime-conclusion',
    'scripts/verify/scoped-verification',
    'scripts/verify/command-receipts',
    'scripts/verify/host-evidence',
    'scripts/verify/embedded-lifecycle',
    'scripts/verify/host-execution',
    'scripts/verify/sdk-discovery',
    'scripts/verify/agent-workflow',
    'examples/embedded-runtime',
  ]
);
export const embeddingParityStage = probes(
  'embedding-parity',
  'CLI and SDK rejection, reauthorization, real tests and restored receipts',
  [
    'scripts/verify/tool-receipts',
    'scripts/verify/file-preflight',
    'scripts/verify/authorized-edits',
    'scripts/verify/embedding-parity',
  ]
);
