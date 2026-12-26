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

const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'moss-state-')));
try {
  const workspaceDir = path.join(base, 'source');
  await fs.mkdir(workspaceDir);
  const owners = ['one', 'two'];
  const results = await Promise.all(
    owners.map((owner) =>
      sdk.withTaskStorage(workspaceDir, path.join(base, owner), async () => {
        const result = await sdk.runTask(
          {
            workspaceDir,
            maxTurns: 2,
            runTurn: async () => 'ready',
            acceptanceExecutor: async (spec) => {
              assert.equal(spec.workspaceDir, workspaceDir);
              return {
                exitCode: 0,
                passed: true,
                timedOut: false,
                endedAt: Date.now(),
                tail: 'observed',
              };
            },
          },
          owner,
          { acceptanceCommand: 'external' }
        );
        assert.equal(result.conclusion.status, 'accepted');
        assert.equal(result.conclusion.criteria[0].observed, 0);
        assert.equal(result.conclusion.evidenceIds.length, 1);
        assert.equal((await sdk.listTaskRecords(workspaceDir)).length, 1);
        return result.snapshot.taskId;
      })
    )
  );
  assert.notEqual(...results);
  assert.equal((await sdk.listTaskRecords(workspaceDir)).length, 0);
  assert.deepEqual(await fs.readdir(workspaceDir), []);
  for (const [i, owner] of owners.entries())
    assert.deepEqual(
      (await sdk.listTaskRecords(path.join(base, owner))).map((t) => t.taskId),
      [results[i]]
    );
} finally {
  await fs.rm(base, { recursive: true, force: true });
}

const testA = { name: 'run_tests', input: { file: 'a.js' }, ok: true };
const local = async (...rows) =>
  sdk.evaluateChatConclusion(
    {
      response: 'pass',
      stopReason: 'end_turn',
      toolCalls: rows.map(({ name, input }, i) => ({ id: String(i), name, input })),
      toolResults: rows.map(({ ok, changes }, i) => ({
        toolUseId: String(i),
        content: '',
        isError: !ok,
        outcome: ok ? 'ok' : 'error',
        receipt: { status: ok ? 'succeeded' : 'failed', receiptId: String(i), changes },
      })),
    },
    {
      runId: 'check',
      sessionKey: 'chat',
      acceptance: { criteria: [{ metric: 'tests_pass', expected: '==true', scope: 'local' }] },
    }
  );
assert.equal(
  (
    await local(testA, {
      name: 'custom',
      input: {},
      ok: true,
      changes: [{ path: 'src.js', kind: 'update' }],
    })
  ).status,
  'incomplete'
);
assert.equal(
  (await local({ name: 'device_exec', input: { command: 'npm test' }, ok: true })).status,
  'incomplete'
);
const outstanding = await local({ ...testA, ok: false }, { ...testA, input: { file: 'b.js' } });
assert.equal(outstanding.status, 'failed');
assert.deepEqual(
  outstanding.unmet.map((c) => c.evidenceId),
  ['0']
);
assert.equal((await local({ ...testA, ok: false }, testA)).status, 'accepted');

const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'moss-owner-')));
const host = {
  workspaceDir: dir,
  requireExecutionAdapter: true,
  llmProvider: {
    id: 'offline',
    displayName: 'offline',
    capabilities: { streaming: false },
    async complete() {
      return { stopReason: 'end_turn', content: [{ type: 'text', text: 'draft' }] };
    },
  },
};
const ready = Promise.withResolvers();
const done = Promise.withResolvers();
const owner = sdk.createMossRuntime({
  ...host,
  sessionKey: 'owner',
  executionAdapter: {
    async execute(spec) {
      ready.resolve(spec.purpose);
      await done.promise;
      return { exitCode: 0, timedOut: false, stdout: 'ok', stderr: '' };
    },
  },
});
const other = sdk.createMossRuntime({ ...host, sessionKey: 'visitor' });
try {
  const run = owner.runTask('verify project', { acceptanceCommand: 'check' });
  assert.equal(await Promise.race([ready.promise, run]), 'acceptance');
  const [task] = await owner.listTasks();
  const before = await owner.events(task.taskId);
  const blocked = await other.resumeTask(task.taskId);
  assert.equal(blocked.resume.blocked, 'session_unavailable');
  assert.deepEqual(await owner.events(task.taskId), before);
  done.resolve();
  assert.equal((await run).conclusion.status, 'accepted');
  let checks = 0;
  const refused = await sdk.runTask(
    {
      workspaceDir: dir,
      runTurn: sdk.createAgentTurnRunner(
        {
          async chat() {
            return { response: 'draft', conclusion: { status: 'denied' } };
          },
        },
        'chat'
      ),
      acceptanceExecutor: async () => {
        checks++;
        return { exitCode: 0, timedOut: false, passed: true, tail: '', endedAt: Date.now() };
      },
    },
    'decline',
    { acceptanceCommand: 'check' }
  );
  assert.equal(checks, 0);
  assert.equal(refused.conclusion.status, 'denied');
} finally {
  done.resolve();
  await Promise.all([owner.close(), other.close()]);
  await fs.rm(dir, { recursive: true, force: true });
}
