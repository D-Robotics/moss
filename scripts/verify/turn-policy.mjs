import assert from 'node:assert/strict';
import { createStreamFunctionFromLlmProvider, runAgentLoop } from '../../dist/index.js';

const text = (value) => ({ role: 'user', content: value, timestamp: 1 });
const corrected = 'replacement goal';
async function drive(mode) {
  const sessionKey = 'policy-' + mode;
  const controller = new AbortController();
  const saved = [text('initial goal')],
    issued = [],
    starts = [],
    steers = [],
    trace = [];
  let projections = 0,
    polls = 0,
    followUps = 0,
    approvals = 0;
  const steer = () => steers.push(text(corrected));
  const call = { type: 'tool_use', id: 'original', name: 'change', input: {} };
  const stream = runAgentLoop({
    sessionKey,
    agentId: 'probe',
    runId: sessionKey,
    systemPrompt: 'offline',
    currentMessages: [...saved],
    toolCtx: { workspaceDir: process.cwd(), sessionKey },
    toolsForRun: [
      {
        name: 'change',
        description: 'count one write',
        inputSchema: { type: 'object', properties: {} },
        metadata: { sideEffectClass: 'local_write' },
        async execute() {
          starts.push('write');
          return 'observed';
        },
      },
    ],
    checkToolApproval: async () => {
      approvals++;
      return null;
    },
    modelDef: {
      id: 'probe',
      provider: 'offline',
      api: 'openai-completions',
      contextWindow: 32000,
      maxTokens: 1000,
    },
    contextTokens: 32000,
    maxTurns: 4,
    abortSignal: controller.signal,
    budget:
      mode === 'projection'
        ? { maxTurns: 1 }
        : mode === 'empty-budget'
          ? { maxTurns: 0 }
          : undefined,
    getSteeringMessages: async () => {
      polls++;
      return steers.splice(0);
    },
    getFollowUpMessages: async () =>
      mode === 'follow-up' && followUps++ === 0 ? [text('second question')] : [],
    prepareContextProjection: async () => {
      const messages = structuredClone(saved);
      if (++projections === 1) {
        await new Promise((resolve) => setImmediate(resolve));
        if (mode === 'projection' || mode === 'stale-revision') steer();
        if (mode === 'cancel-prepare') controller.abort();
      }
      return { messages, output: 1000, revision: projections, stages: [], sourceIds: [] };
    },
    assertContextRevision(rev) {
      if (mode === 'stale-revision' && rev === 1 && steers.length)
        throw new Error('stale context reached publication');
    },
    streamFn: createStreamFunctionFromLlmProvider({
      provider: {
        id: 'offline',
        capabilities: { streaming: false },
        async complete(input) {
          const history = JSON.stringify(input.messages);
          issued.push(
            history.includes(corrected)
              ? 'current'
              : history.includes('second question')
                ? 'follow-up'
                : 'initial'
          );
          if (issued.length === 1) {
            if (mode === 'in-flight') steer();
            if (
              mode === 'tool' ||
              mode === 'in-flight' ||
              ((mode === 'projection' || mode === 'stale-revision') && !history.includes(corrected))
            )
              return { stopReason: 'tool_use', content: [call] };
            if (mode === 'truncate') return { stopReason: 'max_tokens', content: [call] };
          }
          return { stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] };
        },
      },
    }),
    appendMessage: async (_key, msg) => {
      saved.push(structuredClone(msg));
    },
  });
  for await (const e of stream) trace.push(e.type === 'turn_transition' ? e.reason : e.type);
  const blocks = saved.flatMap((m) => m.content);
  const receipts = blocks.filter((b) => b.type === 'tool_result').map((b) => b.tool_use_id);
  const calls = blocks.filter((b) => b.type === 'tool_use').map((b) => b.id);
  const accepted = saved.filter((m) => m.content === corrected).length;
  const report = { mode, issued, starts, approvals, accepted, projections, polls, trace };
  if (process.argv.includes('--trace')) console.log(JSON.stringify(report));
  assert.deepEqual(calls, receipts);
  assert.equal(trace.filter((t) => t === 'agent_end').length, 1);
  assert.ok(!trace.includes('agent_error'));
  assert.deepEqual(starts, mode === 'tool' ? ['write'] : []);
  assert.equal(approvals, starts.length);
  const expected = {
    plain: ['initial'],
    tool: ['initial', 'initial'],
    'empty-budget': [],
    'cancel-prepare': [],
    'follow-up': ['initial', 'follow-up'],
    projection: ['current'],
    'stale-revision': ['current'],
    'in-flight': ['initial', 'current'],
    truncate: ['initial', 'initial'],
  }[mode];
  assert.deepEqual(issued, expected);
  assert.equal(accepted, expected.includes('current') ? 1 : 0);
  if (mode === 'projection' || mode === 'stale-revision')
    assert.equal(trace.filter((t) => t === 'turn_start').length, 1);
  if (mode === 'cancel-prepare') assert.ok(trace.includes('aborted_by_user'));
}
const failures = [];
for (const mode of [
  'plain',
  'tool',
  'follow-up',
  'truncate',
  'empty-budget',
  'projection',
  'stale-revision',
  'in-flight',
  'cancel-prepare',
]) {
  try {
    await drive(mode);
  } catch (e) {
    failures.push(mode + ' ' + e.message);
  }
}
assert.deepEqual(failures, []);
console.log('[turn-policy] nine offline turn transitions passed');
