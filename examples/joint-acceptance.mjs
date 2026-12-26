// One host executor owns both checks. Only runTask can commit the verdict.
// The local check is real. The board callback below is an offline fixture.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { listTaskEvents, runAcceptanceCommandInWorkspace, runTask } from '@rdk-moss/agent';

const command = 'verify-release';
function jointAcceptance(probeBoard) {
  return async (spec, signal) => {
    assert.equal(spec.location, 'board');
    assert.equal(spec.command, command);
    const artifact = path.join(spec.workspaceDir, 'release.cjs');
    const revision = async () =>
      createHash('sha256')
        .update(await fs.readFile(artifact))
        .digest('hex');
    const expected = await revision();
    const local = await runAcceptanceCommandInWorkspace(
      { command: 'node release.cjs', workspaceDir: spec.workspaceDir },
      signal
    );
    if (!local.passed) return local;
    signal?.throwIfAborted();
    // A real host must obtain the deployed digest from the target itself.
    const report = await probeBoard(signal);
    const sameRelease = report.digest === expected && (await revision()) === expected;
    const passed = sameRelease && report.exitCode === 0 && !report.timedOut;
    return {
      passed,
      exitCode: sameRelease ? report.exitCode : 1,
      timedOut: report.timedOut,
      endedAt: Date.now(),
      tail: sameRelease ? report.output : 'Release changed or deployment is stale.',
    };
  };
}

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'moss-joint-')));
try {
  for (const [scenario, outcome] of [
    ['both', 'pass'],
    ['local-failure', 'fail'],
    ['board-failure', 'fail'],
    ['stale', 'fail'],
    ['changed', 'fail'],
    ['timeout', 'blocked'],
  ]) {
    const workspaceDir = path.join(root, scenario);
    await fs.mkdir(workspaceDir);
    const source = path.join(workspaceDir, 'release.cjs');
    const release = 'process.exitCode = 0';
    await fs.writeFile(source, scenario === 'local-failure' ? 'process.exitCode = 1' : release);
    let probes = 0;
    const result = await runTask(
      {
        workspaceDir,
        maxRepairAttempts: 0,
        acceptanceLocation: 'board',
        runTurn: async () => 'Ready for checks.',
        acceptanceExecutor: jointAcceptance(async () => {
          probes++;
          const events = await listTaskEvents(workspaceDir);
          assert.ok(!events.some((event) => event.type === 'acceptance_pass'));
          if (scenario === 'changed') await fs.writeFile(source, 'process.exitCode = 2');
          const deployed = scenario === 'stale' ? 'old release' : release;
          return {
            digest: createHash('sha256').update(deployed).digest('hex'),
            exitCode: scenario === 'board-failure' ? 1 : 0,
            timedOut: scenario === 'timeout',
            output: 'Offline board fixture: ' + scenario,
          };
        }),
      },
      'Check the same release locally and on the board.',
      { acceptanceCommand: command }
    );
    assert.equal(result.outcome, outcome, scenario);
    assert.equal(probes, scenario === 'local-failure' ? 0 : 1);
    const events = await listTaskEvents(workspaceDir, result.snapshot.taskId);
    assert.equal(
      events.filter((event) => event.type === 'acceptance_pass').length,
      outcome === 'pass' ? 1 : 0
    );
    console.log(scenario, result.outcome);
  }
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
