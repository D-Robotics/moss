import assert from 'node:assert/strict';
import { runAgentLoop, createStreamFunctionFromLlmProvider } from '../../dist/index.js';

async function run(mode) {
  const controller = new AbortController();
  const sessionKey = 'interrupt-' + mode;
  const saved = [],
    started = [],
    approvals = [],
    events = [],
    finished = [];
  let turns = 0;
  const calls = ['fast', 'slow', 'write'];
  const toolsForRun = calls.map((name) => ({
    name,
    description: 'fixture',
    inputSchema: { type: 'object', properties: {} },
    metadata: { sideEffectClass: name === 'write' ? 'local_write' : 'readonly' },
    async execute() {
      started.push(name);
      if (name === 'slow') {
        await new Promise((resolve) => setImmediate(resolve));
        if (mode === 'queued') controller.abort();
      }
      finished.push(name);
      return 'observed ' + name;
    },
  }));
  const stream = runAgentLoop({
    runId: sessionKey,
    agentId: 'probe',
    sessionKey,
    systemPrompt: 'offline',
    currentMessages: [{ role: 'user', content: 'exercise batch', timestamp: 1 }],
    toolsForRun,
    toolCtx: { workspaceDir: process.cwd(), sessionKey },
    modelDef: {
      id: 'offline',
      provider: 'offline',
      api: 'openai-completions',
      contextWindow: 32000,
      maxTokens: 1000,
    },
    contextTokens: 32000,
    maxTurns: 3,
    abortSignal: controller.signal,
    enrichToolContext(ctx) {
      if (mode === 'preapproval' && ctx.toolCallId === 'id-write') controller.abort();
      return ctx;
    },
    streamFn: createStreamFunctionFromLlmProvider({
      provider: {
        id: 'offline',
        capabilities: { streaming: false },
        async complete() {
          if (++turns > 1)
            return { stopReason: 'end_turn', content: [{ type: 'text', text: 'end' }] };
          return {
            stopReason: mode === 'truncated' ? 'max_tokens' : 'tool_use',
            content: calls.map((name) => ({ type: 'tool_use', id: 'id-' + name, name, input: {} })),
          };
        },
      },
    }),
    async checkToolApproval({ name }) {
      approvals.push(name);
      if (name === 'write' && mode === 'approving') {
        await new Promise((resolve) => setImmediate(resolve));
        controller.abort();
        return { approved: true, decision: 'allow-once' };
      }
      return null;
    },
    appendMessage: async (_key, m) => saved.push(structuredClone(m)),
  });
  for await (const e of stream) events.push(e);
  const uses = saved
    .flatMap((m) => m.content)
    .filter((b) => b.type === 'tool_use')
    .map((b) => b.id);
  const results = saved
    .flatMap((m) => m.content)
    .filter((b) => b.type === 'tool_result')
    .map((b) => b.tool_use_id);
  assert.equal(events.filter((e) => e.type === 'agent_end').length, 1);
  assert.equal(events.filter((e) => e.type === 'agent_error').length, 0);
  assert.deepEqual(uses, results);
  assert.deepEqual(started, finished);
  if (mode === 'truncated') {
    assert.deepEqual(started, []);
    assert.deepEqual(uses, []);
    assert.equal(events.filter((e) => e.type === 'output_continuation').length, 1);
    assert.equal(turns, 2);
  } else {
    assert.deepEqual(
      uses,
      calls.map((n) => 'id-' + n)
    );
    assert.deepEqual(started, mode === 'normal' ? calls : ['fast', 'slow']);
    assert.equal(turns, mode === 'normal' ? 2 : 1);
    assert.equal(
      approvals.includes('write'),
      mode === 'normal' || mode === 'approving',
      'cancelled queued writes must never request approval'
    );
  }
}
for (const mode of ['normal', 'approving', 'truncated', 'queued', 'preapproval']) await run(mode);
console.log(
  '[turn-interruptions] cancellation during reads and approval, truncation and normal dispatch passed'
);
