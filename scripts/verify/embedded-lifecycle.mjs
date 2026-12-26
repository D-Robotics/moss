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
  await runtime.close();

  const question = 'Which file?';
  const answers = [{ question, answer: 'report.txt' }];
  const receipts = [];
  let requests = 0;
  const deferred = {
    ...options,
    sessionKey: 'deferred',
    userQuestionMode: 'deferred',
    maxLLMRetries: 0,
    hooks: { ...options.hooks, onToolResult: (_, result) => receipts.push(result.receipt) },
    llmProvider: {
      ...options.llmProvider,
      async complete() {
        requests++;
        if (requests === 1 || requests === 4)
          return {
            stopReason: 'tool_use',
            content: [
              {
                type: 'tool_use',
                id: 'ask',
                name: 'ask_user_question',
                input: { questions: [{ question }] },
              },
            ],
          };
        if (requests === 2)
          return {
            stopReason: 'tool_use',
            content: [
              { type: 'tool_use', id: 'read', name: 'read_file', input: { path: 'report.txt' } },
            ],
          };
        return { stopReason: 'end_turn', content: [{ type: 'text', text: 'resolved' }] };
      },
    },
  };
  await fs.writeFile(path.join(workspaceDir, 'report.txt'), 'verified');
  runtime = createMossRuntime(deferred);
  const held = await runtime.runTask('Ask which file and read it.', { acceptanceCommand: 'check' });
  assert.equal(held.snapshot.blockedKind, 'suspended');
  const pending = await runtime.pendingTool();
  assert.equal(pending.taskId, held.snapshot.taskId);
  assert.equal(checks, 1);
  await runtime.close();
  runtime = createMossRuntime(deferred);
  assert.equal((await runtime.pendingQuestion()).questions[0].question, question);
  await assert.rejects(runtime.resumeTask(held.snapshot.taskId), /pending tool or question/);
  assert.equal(checks, 1);
  const resumed = [],
    observed = [];
  runtime.subscribe((event) => resumed.push(event));
  const answered = await runtime.answer(answers, { onEvent: (event) => observed.push(event) });
  assert.deepEqual(resumed, observed);
  assert.equal(resumed[0].type, 'tool_end');
  assert.equal(resumed.at(-1).result, answered);
  assert.ok(resumed.some((event) => event.type === 'text_delta'));
  assert.deepEqual(
    receipts.map((r) => r.toolCallId),
    ['ask', 'read']
  );
  assert.deepEqual(
    receipts,
    resumed.filter((e) => e.type === 'tool_end').map((e) => e.receipt)
  );
  assert.deepEqual(
    receipts,
    answered.toolResults.map((r) => r.receipt)
  );
  assert.deepEqual(
    receipts,
    (await runtime.history()).flatMap(({ message }) =>
      Array.isArray(message.content) ? message.content.flatMap((b) => b.receipt ?? []) : []
    )
  );
  assert.equal(receipts[0].runId, pending.runId);
  assert.equal(receipts[1].taskId, held.snapshot.taskId);
  assert.equal(await runtime.pendingQuestion(), undefined);
  await assert.rejects(runtime.answer(answers), /No pending user question/);
  await assert.rejects(
    runtime.resumeTool({ ...pending, result: answered.toolResults[0] }),
    /already advanced/
  );
  assert.equal((await runtime.resumeTask(held.snapshot.taskId)).conclusion.status, 'accepted');
  assert.equal(requests, 3);
  assert.equal(checks, 2);
  // Model call IDs can repeat on another run. Only its own receipt may settle it.
  assert.equal((await runtime.chat('Ask again')).stopReason, 'suspended');
  await assert.rejects(
    runtime.resumeTool({ ...pending, result: { toolUseId: 'ask', content: 'stale' } })
  );
  await assert.rejects(
    runtime.resumeTool({
      continuationId: 'ask',
      toolCallId: 'ask',
      result: answered.toolResults[0],
    })
  );
  assert.equal((await runtime.answer(answers)).response, 'resolved');
  assert.equal(requests, 5);
  assert.equal(receipts.length, 3);
  assert.notEqual(receipts[0].receiptId, receipts[2].receiptId);
  console.log('Runtime lifecycle passed', calls, checks);
} finally {
  await runtime?.close();
  await fs.rm(root, { recursive: true, force: true });
}
