import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import * as sdk from '@rdk-moss/agent';

assert.equal(typeof sdk.runAgentWorkflow, 'function');
const schedule = sdk.scheduleWorkflowSteps;
const steps = [
  { id: 'A', dependsOn: [] },
  { id: 'B', dependsOn: [] },
  { id: 'C', dependsOn: ['A'] },
  { id: 'D', dependsOn: ['C'] },
];
const started = [];
const blocked = [];
await assert.rejects(
  schedule({
    steps: [...steps, { id: 'X', dependsOn: ['X'] }],
    concurrency: 2,
    run: async (step) => started.push(step.id),
  }),
  /dependency/
);
assert.deepEqual(started, []);
const outcome = await schedule({
  steps,
  concurrency: 2,
  run: async (step) => {
    started.push(step.id);
    return step.id !== 'A';
  },
  onBlocked: (step) => blocked.push(step.id),
});
assert.deepEqual(started, ['A', 'B']);
assert.deepEqual(blocked, ['C', 'D']);
assert.equal(outcome.waves, 1);
const queued = [];
const stopped = await schedule({
  steps,
  concurrency: 1,
  failFast: true,
  run: async (step) => {
    queued.push(step.id);
    return false;
  },
});
assert.deepEqual(queued, ['A']);
assert.equal(stopped.failedAt, 'A');
const workspaceDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'moss-agent-dag-')));
let active = 0,
  peak = 0;
const counts = new Map();
const calls = [];
const barrier = Promise.withResolvers();
const plan = {
  name: 'probe',
  concurrency: 3,
  steps: [
    { id: 'a', task: 'look up a' },
    { id: 'b', task: 'look up b' },
    { id: 'c', task: 'look up c', dependsOn: ['a', 'b'] },
    { id: 'd', task: 'look up d', dependsOn: ['c'] },
  ],
};
const controller = new AbortController();
const agent = new sdk.MossAgent({
  workspaceDir,
  sessionStore: new sdk.InMemorySessionStore(),
  verificationGate: false,
  llmProvider: {
    id: 'offline',
    displayName: 'offline',
    capabilities: { streaming: false },
    async complete({ messages, tools }) {
      const prompt = JSON.stringify(messages);
      const end = { stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] };
      if (prompt.includes('tool_result')) return end;
      const call = (name, input) => ({
        stopReason: 'tool_use',
        content: [{ type: 'tool_use', name, input, id: 'call' }],
      });
      if (tools.some((t) => t.name === 'propose_workflow')) return call('propose_workflow', plan);
      const id = /look up (\w+)/.exec(prompt)?.[1];
      assert.ok(id);
      if (id === 'c') assert.match(prompt, /done/);
      calls.push(id);
      return call(id === 'write' || id === 'unknown' ? 'change' : 'read_file', { id });
    },
  },
});
for (const name of ['read_file', 'change'])
  agent.tools.register({
    name,
    description: 'inspect',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
    metadata: { sideEffectClass: name === 'change' ? 'local_write' : 'readonly' },
    async execute({ id }, ctx) {
      counts.set(id, (counts.get(id) ?? 0) + 1);
      active++;
      peak = Math.max(active, peak);
      if (active === 2) barrier.resolve();
      if (id === 'a' || id === 'b') await barrier.promise;
      active--;
      if (id === 'cancel') controller.abort();
      if (id === 'unknown') ctx.reportUnknownMutation();
      if ((id === 'b' && counts.get(id) === 1) || id === 'c' || id === 'write')
        ctx.markResultError();
      ctx.reportExecutionFacts({ version: 'v1', target: id, evidenceIds: ['obs-' + id] });
      return 'observation';
    },
  });
try {
  const seen = [];
  const result = await sdk.runAgentWorkflow(agent, {
    goal: 'investigate',
    maxConcurrency: 2,
    maxRetries: 3,
    onStep: (s) => seen.push(s.status),
  });
  assert.equal(peak, 2);
  assert.deepEqual(
    result.steps.map((s) => s.status),
    ['passed', 'passed', 'failed', 'blocked']
  );
  assert.ok(seen.includes('running') && seen.includes('blocked'));
  assert.equal(result.steps[1].attempts.length, 2);
  assert.equal(result.steps[2].error, 'no_progress');
  assert.deepEqual(result.steps[0].attempts[0].receipts[0].evidenceIds, ['obs-a']);
  assert.equal(counts.get('c'), 2);
  assert.equal(counts.has('d'), false);
  assert.deepEqual(
    sdk.loadWorkflowState(workspaceDir, result.runId).steps,
    JSON.parse(JSON.stringify(result.steps))
  );
  await sdk.runAgentWorkflow(agent, { resumeRunId: result.runId, maxRetries: 0 });
  assert.equal(counts.get('a'), 1);
  assert.equal(counts.get('b'), 2);
  const one = (...ids) => ({
    name: 'one',
    concurrency: 1,
    steps: ids.map((id) => ({ id, task: 'look up ' + id })),
  });
  const write = await sdk.runAgentWorkflow(agent, {
    plan: one('write'),
    scope: 'full',
    maxRetries: 2,
  });
  assert.equal(write.steps[0].status, 'failed');
  assert.equal(counts.get('write'), 1);
  const unknown = await sdk.runAgentWorkflow(agent, { plan: one('unknown'), scope: 'full' });
  assert.equal(unknown.steps[0].status, 'running');
  await assert.rejects(sdk.runAgentWorkflow(agent, { resumeRunId: unknown.runId, scope: 'full' }));
  assert.equal(counts.get('unknown'), 1);
  const cancelled = await sdk.runAgentWorkflow(agent, {
    plan: one('cancel', 'later'),
    signal: controller.signal,
  });
  assert.equal(cancelled.steps[1].status, 'blocked');
  assert.equal(calls.includes('later'), false);
  await assert.rejects(
    sdk.runAgentWorkflow(agent, {
      plan: { name: 'invalid', steps: [{ id: 'a', task: 'x', dependsOn: ['a'] }] },
    })
  );
  await assert.rejects(sdk.runAgentWorkflow(agent, { resumeRunId: '../invalid' }));
  const runtime = sdk.createMossRuntime({
    workspaceDir,
    sessionKey: 'embedding',
    storageDir: path.join(workspaceDir, 'state'),
    allowedTools: ['read_file'],
    llmProvider: {
      id: 'offline',
      displayName: 'offline',
      capabilities: { streaming: false },
      async complete({ messages }) {
        return JSON.stringify(messages).includes('tool_result')
          ? { stopReason: 'end_turn', content: [{ type: 'text', text: 'read' }] }
          : {
              stopReason: 'tool_use',
              content: [
                { type: 'tool_use', id: 'read', name: 'read_file', input: { path: 'sample.txt' } },
              ],
            };
      },
    },
  });
  try {
    await fs.writeFile(path.join(workspaceDir, 'sample.txt'), 'sample');
    const streamed = [];
    runtime.subscribe((e) => {
      if (e.type === 'workflow_event' && e.event.type === 'tool_end')
        streamed.push(e.event.receipt);
    });
    assert.ok(runtime.discoverCapabilities('read').offeredTools.includes('read_file'));
    const state = await runtime.runWorkflow({ plan: one('inspect') });
    assert.equal(state.steps[0].status, 'passed');
    assert.equal(streamed.length, 1);
    assert.deepEqual(
      runtime.workflows().map((w) => w.runId),
      [state.runId]
    );
    assert.deepEqual(runtime.workflows()[0].steps[0].attempts[0].receipts, streamed);
  } finally {
    await runtime.close();
  }
  console.log(
    '[agent-workflow] model plan, fan-out, dependency, durable evidence, bounded retry, no progress, cancellation, resume passed'
  );
} finally {
  await agent.close();
  await fs.rm(workspaceDir, { recursive: true, force: true });
}
