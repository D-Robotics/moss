import path from 'node:path';
import { captureProcess, formatDuration } from '../lib/proc.mjs';

export const stage = {
  name: 'device-target-resolver',
  requires: ['build'],
  description:
    'Host deviceTargetResolver is consulted per call and offers device tools without a process target; a host deviceConnectionFactory replaces the SSH connection; a host deviceApprovalPolicy is read by the device risk gate',
  async run(context) {
    const result = await captureProcess(
      process.execPath,
      [path.join(context.root, 'scripts/verify/device-target-resolver.mjs')],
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
    console.log(`[device-target-resolver] ok in ${formatDuration(result.durationMs)}`);
    return { ok: true };
  },
};
