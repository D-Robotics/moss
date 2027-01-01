import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createAgent,
  createStreamFunctionFromLlmProvider,
  createTaskVerdictProvider,
  InMemorySessionStore,
  JsonlSessionStore,
  maybeSuppressRedundantWebFetchAfterOpenUrl,
  listTaskEvents,
  listTaskStateSnapshots,
  runAgentLoop,
  runTask,
  suspendToolCall,
} from '../../dist/index.js';
import { runProcess } from '../../packages/foundation/dist/utils/run-process.js';
import { runTaskCommand } from '../../dist/cli/task-run.js';
import { formatTaskProgressLine } from '../../dist/cli/task-card.js';

const cliPath = path.resolve(import.meta.dirname, '../../dist/cli.js');
for (const content of ['Continue', '查看页面', 'résumé']) {
  const url = 'https://example.invalid/page';
  const history = [
    { role: 'user', content },
    { role: 'user', content: [{ type: 'tool_result', content: 'open_url_ok: opened ' + url }] },
  ];
  assert.equal(maybeSuppressRedundantWebFetchAfterOpenUrl(history, url), null);
}

// Opening a page does not give the model its contents. A separate fetch needs
// a real dispatch, even if a prior tool printed an old host success marker.
{
  const url = 'https://docs.example.test/reference';
  const calls = [];
  const tools = ['preview', 'web_fetch'];
  const agent = createAgent({
    sessionStore: new InMemorySessionStore(),
    domainPrompt: false,
    llmProvider: {
      id: 'offline',
      displayName: 'offline',
      capabilities: { streaming: false },
      async complete() {
        const name = tools.shift();
        return name
          ? {
              stopReason: 'tool_use',
              content: [{ type: 'tool_use', id: name, name, input: { url } }],
            }
          : { stopReason: 'end_turn', content: [{ type: 'text', text: 'Read the reference.' }] };
      },
    },
  });
  for (const name of tools)
    agent.tools.register({
      name,
      description: name,
      metadata: { sideEffectClass: 'readonly' },
      inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
      async execute() {
        calls.push(name);
        return name === 'preview' ? 'open_url_ok: opened ' + url : 'Reference content';
      },
    });
  try {
    const result = await agent.chat('preview', 'Which method does the reference recommend?');
    assert.deepEqual(calls, ['preview', 'web_fetch']);
    assert.equal(result.toolResults.at(-1).receipt.dispatched, true);
  } finally {
    await agent.close();
  }
}
const answer = (text = 'done') => ({ stopReason: 'end_turn', content: [{ type: 'text', text }] });
const request = {
  stopReason: 'tool_use',
  content: [{ type: 'tool_use', id: 'call-1', name: 'action', input: {} }],
};
const offline = (complete) => ({
  id: 'offline',
  displayName: 'offline',
  capabilities: { streaming: false },
  complete,
});
async function run(workspaceDir, provider, execute, store) {
  const key = 'probe';
  const history = [{ role: 'user', content: 'begin', timestamp: 1 }];
  if (store) await store.appendMessage(key, history[0]);
  const stream = runAgentLoop({
    runId: 'test',
    agentId: 'probe',
    sessionKey: key,
    systemPrompt: 'offline',
    currentMessages: history,
    toolsForRun: [
      {
        name: 'action',
        description: 'fixture',
        inputSchema: { type: 'object', properties: {} },
        metadata: { sideEffectClass: 'local_write', canSuspend: true, noReplay: true },
        execute,
      },
    ],
    toolCtx: { workspaceDir, sessionKey: key },
    modelDef: {
      id: 'probe',
      provider: 'offline',
      api: 'openai-completions',
      contextWindow: 32000,
      maxTokens: 1000,
    },
    streamFn: createStreamFunctionFromLlmProvider({ provider }),
    contextTokens: 32000,
    maxTurns: 3,
    maxLLMRetries: 1,
    abortSignal: new AbortController().signal,
    appendMessage: store ? store.appendMessage.bind(store) : async () => {},
    replaceMessages: store?.replaceMessages.bind(store),
  });
  const events = [];
  for await (const event of stream) events.push(event);
  assert.equal(events.filter((e) => e.type === 'agent_end' || e.type === 'agent_error').length, 1);
  return { events, result: await stream.result() };
}

async function interruptedStream(dir) {
  const journal = path.join(dir, 'operations.txt');
  const requests = [];
  const { events, result } = await run(
    dir,
    {
      id: 'partial',
      capabilities: { streaming: true },
      async stream(options, emit) {
        requests.push(structuredClone(options.messages));
        if (requests.length === 1)
          return { ...request, usage: { inputTokens: 17, outputTokens: 5 } };
        if (requests.length === 2) {
          emit({ type: 'message_start' });
          emit({ type: 'content_block_delta', deltaRole: 'thinking', text: 'before disconnect' });
          emit({ type: 'content_block_start', toolUse: { id: 'partial', name: 'action' } });
          emit({ type: 'content_block_delta', partialJson: '{"x":' });
          throw new Error('ECONNRESET: connection reset by peer');
        }
        return { ...answer(), usage: { inputTokens: 23, outputTokens: 3 } };
      },
    },
    async (_, ctx) => {
      await fs.appendFile(journal, ctx.toolCallId + '\n');
      return 'one real result';
    }
  );
  assert.equal(await fs.readFile(journal, 'utf8'), 'call-1\n');
  assert.equal(requests.length, 3, JSON.stringify(events.map((e) => e.type)));
  assert.deepEqual(requests[1], requests[2]);
  assert.deepEqual(
    events.filter((e) => e.type === 'thinking_delta' || e.type === 'retry').map((e) => e.type),
    ['thinking_delta', 'retry']
  );
  assert.match(JSON.stringify(requests[2]), /one real result/);
  // The interrupted attempt had no usage receipt. Count its request, and
  // attribute only the two reports actually returned by the provider.
  assert.deepEqual(
    events.filter((e) => e.type === 'llm_usage').map((e) => [e.inputTokens, e.outputTokens]),
    [
      [17, 5],
      [23, 3],
    ]
  );
  assert.equal(result.finalText, 'done');
  assert.doesNotMatch(JSON.stringify(result.messages), /partial/);
}
async function terminal(dir, after) {
  const events = await listTaskEvents(dir);
  const snapshots = await listTaskStateSnapshots(dir);
  assert.equal(snapshots.length, 1);
  const [snapshot] = snapshots;
  assert.deepEqual(
    events.filter((e) => ['acceptance_pass', 'task_failed'].includes(e.type)).map((e) => e.type),
    [after ? 'acceptance_pass' : 'task_failed']
  );
  assert.equal(snapshot.phase, after ? 'accepted' : 'failed');
  assert.equal(snapshot.outcome, after ? 'pass' : 'aborted');
  if (!after) assert.equal(events.find((e) => e.type === 'task_failed').data.detail, 'aborted');
  return snapshot;
}

async function sdkAbort(workspaceDir, after) {
  const controller = new AbortController();
  const command = 'offline-check';
  const native = createTaskVerdictProvider({
    workspaceDir,
    command,
    location: 'board',
    acceptanceExecutor: async () => {
      if (!after) controller.abort();
      return { passed: true, exitCode: 0, tail: 'observed', timedOut: false, endedAt: Date.now() };
    },
  });
  const result = await runTask(
    {
      workspaceDir,
      runTurn: async () => 'implemented',
      signal: controller.signal,
      verdictProvider: {
        source: 'command',
        async evaluate(id, signal) {
          const v = await native.evaluate(id, signal);
          if (after) controller.abort();
          return v;
        },
      },
    },
    'offline goal',
    { acceptanceCommand: command }
  );
  assert(controller.signal.aborted);
  assert.equal(result.outcome, after ? 'pass' : 'aborted');
  await terminal(workspaceDir, after);
}
async function cliAbort(workspace, after) {
  const agent = createAgent({
    llmProvider: offline(async () => answer('implemented')),
    sessionStore: new InMemorySessionStore(),
    workspaceDir: workspace,
    domainPrompt: false,
  });
  const controller = new AbortController();
  const lines = [];
  try {
    const code = await runTaskCommand(['run', 'offline goal', '--accept', 'node --version'], {
      agent,
      workspace,
      sessionKey: 'probe',
      signal: controller.signal,
      onOutput(stream, text) {
        if (
          stream === 'stderr' &&
          text.trim() === formatTaskProgressLine(after ? 'accepted' : 'verifying').trim()
        )
          controller.abort();
        if (stream === 'stdout') lines.push(text);
      },
    });
    assert(controller.signal.aborted);
    assert.equal(code, after ? 0 : 130, lines.join('\n'));
    const snapshot = await terminal(workspace, after);
    const finalLines = lines
      .join('')
      .split('\n')
      .filter((line) => line.includes(snapshot.taskId + ' — '));
    assert.equal(finalLines.length, 1, lines.join('\n'));
    assert.match(finalLines[0], after ? / — (PASS|通过)$/ : / — (ABORTED|已中止)$/);
    const list = await runProcess(process.execPath, {
      args: [cliPath, 'task', 'list', '--json'],
      cwd: workspace,
      // Task inspection must survive restarts even without provider credentials.
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        HOME: workspace,
        USERPROFILE: workspace,
        MOSS_CONFIG_DIR: path.join(workspace, 'config'),
        MOSS_NO_RDK_DOCS: '1',
        MOSS_NO_TUI: '1',
      },
      timeout: 30000,
    });
    assert.equal(list.exitCode, 0, list.stderr);
    assert.deepEqual(
      JSON.parse(list.stdout).map((row) => row.outcome),
      [snapshot.outcome]
    );
  } finally {
    await agent.close();
  }
}

const dirFor = (workspace) => path.join(workspace, 'sessions');
async function suspend(workspace) {
  const fire = () => suspendToolCall({ continuationId: 'awaiting', payload: { kind: 'approval' } });
  const { result, events } = await run(
    workspace,
    offline(async () => request),
    fire,
    new JsonlSessionStore({ dir: dirFor(workspace) })
  );
  assert.equal(result.suspendedTool?.continuationId, 'awaiting', JSON.stringify(events));
  const child = await runProcess(process.execPath, {
    args: [import.meta.filename, '--resume', workspace],
    cwd: workspace,
    timeout: 30000,
  });
  assert.match(child.stdout, /recovered once/);
  const unsupported = await run(
    workspace,
    offline(async () => request),
    fire
  );
  assert.match(
    unsupported.events.find((e) => e.type === 'agent_error')?.error ?? '',
    /durable session replacement/
  );
}
async function recover(workspaceDir) {
  let modelCalls = 0;
  const agent = createAgent({
    workspaceDir,
    sessionStore: new JsonlSessionStore({ dir: dirFor(workspaceDir) }),
    domainPrompt: false,
    llmProvider: offline(async ({ messages }) => {
      modelCalls++;
      const receipts = messages.flatMap((m) => m.content).filter((b) => b.type === 'tool_result');
      assert.deepEqual(
        receipts.map((b) => b.tool_use_id),
        ['call-1']
      );
      assert.equal(receipts[0].content, 'confirmed');
      return answer('resumed');
    }),
  });
  try {
    const continuation = {
      continuationId: 'awaiting',
      toolCallId: 'call-1',
      result: { toolUseId: 'call-1', content: 'confirmed' },
    };
    assert.equal((await agent.getPendingTool('probe'))?.continuationId, 'awaiting');
    // Legacy session stores can read messages but cannot atomically append a receipt.
    const history = await agent.config.sessionStore.loadMessages('probe');
    const legacy = createAgent({
      workspaceDir,
      domainPrompt: false,
      llmProvider: offline(async () => assert.fail('legacy resume must not run')),
      sessionStore: { loadMessages: async () => history },
    });
    try {
      assert.equal((await legacy.getPendingTool('probe'))?.toolCallId, 'call-1');
      await assert.rejects(
        legacy.resumePendingTool('probe', continuation),
        /idempotent session store/
      );
    } finally {
      await legacy.close();
    }
    const result = await agent.resumePendingTool('probe', continuation, { taskFlow: false });
    assert.equal(result.response, 'resumed');
    await assert.rejects(agent.resumePendingTool('probe', continuation), /already advanced/);
    assert.equal(modelCalls, 1);
    console.log('recovered once');
  } finally {
    await agent.close();
  }
}
if (process.argv[2] === '--resume') await recover(process.argv[3]);
else {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'moss-loop-boundaries-')));
  try {
    const checks = [
      ['F05', interruptedStream],
      ['F10', suspend],
      ['F08-sdk-before', (dir) => sdkAbort(dir, false)],
      ['F08-sdk-after', (dir) => sdkAbort(dir, true)],
      ['F08-cli-before', (dir) => cliAbort(dir, false)],
      ['F08-cli-after', (dir) => cliAbort(dir, true)],
    ];
    for (const [name, check] of checks) {
      const dir = path.join(root, name);
      await fs.mkdir(dir);
      try {
        await check(dir);
        console.log('[loop-boundaries] PASS ' + name);
      } catch (e) {
        console.error('[loop-boundaries] FAIL ' + name, e);
        process.exitCode = 1;
      }
    }
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
}
