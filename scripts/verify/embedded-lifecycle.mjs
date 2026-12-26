import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createMossRuntime, mossRuntimeCapabilities } from '@rdk-moss/agent';
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'moss-sdk-')));
const workspaceDir = path.join(root, 'src');
const storageDir = path.join(root, 'state');
await fs.mkdir(workspaceDir);
let calls = 0,
  checks = 0;
const options = {
  workspaceDir,
  storageDir,
  sessionKey: 'session',
  llmProvider: {
    id: 'mock',
    displayName: 'Fixture',
    capabilities: { streaming: false },
    async complete() {
      calls++;
      return { stopReason: 'end_turn', content: [{ type: 'text', text: 'ready' }] };
    },
  },
  hooks: { onBeforeToolExec: async () => ({ approved: true }) },
  requireExecutionAdapter: true,
  acceptanceExecutor: async (spec) => {
    checks++;
    assert.equal(spec.workspaceDir, workspaceDir);
    return { exitCode: 0, passed: true, timedOut: false, endedAt: Date.now(), tail: 'ok' };
  },
};
let runtime;
try {
  assert.equal(mossRuntimeCapabilities.version, 1);
  runtime = createMossRuntime(options);
  const events = [];
  let stop = 'pause';
  const unsubscribe = runtime.subscribe((event) => {
    events.push(event);
    if (event.type === 'task_progress' && stop) runtime[stop]();
  });
  const paused = await runtime.runTask('verify', { acceptanceCommand: 'check' });
  assert.equal(paused.snapshot.blockedKind, 'paused');
  assert.equal(checks, 0);
  stop = 'cancel';
  const cancelled = await runtime.runTask('cancel this', { acceptanceCommand: 'check' });
  assert.equal(cancelled.snapshot.phase, 'abandoned');
  assert.equal(cancelled.conclusion.status, 'cancelled');
  assert.equal(checks, 0);
  unsubscribe();
  await runtime.close();
  runtime = createMossRuntime(options);
  const id = paused.snapshot.taskId;
  assert.equal((await runtime.status(id)).snapshot.phase, 'blocked');
  const finished = await runtime.resumeTask(id);
  assert.equal(finished.conclusion.status, 'accepted');
  assert.equal(checks, 1);
  assert.equal((await runtime.events(id)).filter((e) => e.type === 'acceptance_pass').length, 1);
  assert.equal((await runtime.status(id)).conclusion.status, 'accepted');
  await assert.rejects(runtime.resumeTask(id));
  assert.equal(checks, 1);
  assert.ok(events.some((e) => e.type === 'task_end'));
  assert.equal((await runtime.listTasks()).length, 2);
  const echo = [];
  runtime.subscribe((event) => echo.push(event));
  const reply = await runtime.chat('Hello');
  assert.equal(echo.at(-1).result, reply);
  assert.ok((await runtime.history()).length >= 2);
  assert.equal(reply.conclusion.status, 'unverified');
  assert.equal(
    await fs.stat(path.join(workspaceDir, '.moss', 'tasks.jsonl')).catch(() => null),
    null
  );
  console.log('Runtime lifecycle passed', calls, checks);
} finally {
  await runtime?.close();
  await fs.rm(root, { recursive: true, force: true });
}
