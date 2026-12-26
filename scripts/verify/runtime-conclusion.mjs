import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as sdk from '@rdk-moss/agent';
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'moss-conclusion-')));
try {
  const criterion = { metric: 'quality', expected: '>=30' };
  const measure = (taskId, taskRevision, observed) => ({
    taskId,
    taskRevision,
    source: 'external',
    metric: 'quality',
    observed,
    result: 'pass',
    timestamp: 1,
    evidenceId: 'host-1',
  });
  const result = await sdk.runTask(
    {
      workspaceDir: root,
      maxTurns: 1,
      runTurn: async (_, __, { taskId }) => {
        await sdk.appendEvidenceRecord(root, measure(taskId, 0, 31));
        return 'draft';
      },
    },
    'Check quality',
    { acceptanceCriteria: [criterion] }
  );
  assert.equal(result.conclusion?.status, 'accepted');
  assert.deepEqual(result.conclusion.evidenceIds, ['host-1']);
  assert.deepEqual(sdk.taskConclusion(result.snapshot), result.conclusion);
  const sessionStore = new sdk.InMemorySessionStore();
  const agent = new sdk.MossAgent({
    workspaceDir: root,
    llmProvider: {
      id: 'fixture',
      displayName: 'fixture',
      capabilities: { streaming: false },
      async complete() {
        return { stopReason: 'end_turn', content: [{ type: 'text', text: 'all passed' }] };
      },
    },
    sessionStore,
  });
  try {
    const evaluate = async (revision, criteria, observations) =>
      (
        await agent.chat('demo', 'Check', {
          runId: 'sample',
          acceptance: { revision, criteria, collectEvidence: () => observations },
        })
      ).conclusion;
    assert.equal((await agent.chat('demo', 'hi')).conclusion.status, 'unverified');
    const evidence = measure('sample', 1, 31);
    assert.equal((await evaluate(1, [criterion], [evidence])).status, 'accepted');
    assert.equal((await evaluate(2, [criterion], [evidence])).status, 'incomplete');
    assert.equal(
      (await evaluate(1, [criterion], [{ ...evidence, observed: 29 }])).status,
      'failed'
    );
    const partial = await evaluate(
      1,
      [criterion, { metric: 'optional', expected: '==true', required: false }],
      [evidence]
    );
    assert.equal(partial.status, 'partial');
    assert.deepEqual(
      partial.unmet.map((r) => r.metric),
      ['optional']
    );
    assert.equal((await sdk.listTaskRecords(root)).length, 1);
  } finally {
    await agent.close();
  }
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
