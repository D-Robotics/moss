import assert from 'node:assert/strict';
import { runTurnEngine, createStreamFunctionFromLlmProvider } from '../../dist/index.js';
import {
  ensureBackgroundCompletionTracker as track,
  drainBackgroundCompletionReminders as drain,
} from '../../packages/core/dist/loop/background-completion.js';

function host() {
  const listeners = new Set();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    snapshot: () => null,
    outputTail: () => '',
    finish(id, sessionKey) {
      const event = {
        id,
        sessionKey,
        command: 'example',
        startedAt: 0,
        endedAt: 1,
        status: 'exited',
        exitCode: 0,
      };
      for (const listener of listeners) listener(event);
    },
  };
}

let runId = 0;
async function run(jobs, sessionKey, options = {}) {
  const saved = [];
  const requests = [];
  const stream = runTurnEngine({
    runId: String(++runId),
    agentId: 'probe',
    sessionKey,
    systemPrompt: 'offline',
    currentMessages: [{ role: 'user', content: 'hello', timestamp: 1 }],
    toolsForRun: options.onTool
      ? [
          {
            name: 'observe',
            description: 'fixture',
            inputSchema: { type: 'object', properties: {} },
            metadata: { sideEffectClass: 'readonly' },
          },
        ]
      : [],
    toolCtx: { workspaceDir: process.cwd(), sessionKey },
    modelDef: {
      id: 'probe',
      provider: 'offline',
      api: 'openai-completions',
      contextWindow: 32000,
      maxTokens: 1000,
    },
    streamFn: createStreamFunctionFromLlmProvider({
      provider: {
        id: 'offline',
        capabilities: { streaming: false },
        async complete(input) {
          requests.push(input.messages);
          options.onModel?.(requests.length);
          if (options.onTool && requests.length === 1)
            return {
              stopReason: 'tool_use',
              content: [{ type: 'tool_use', id: 'call', name: 'observe', input: {} }],
            };
          return { stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] };
        },
      },
    }),
    contextTokens: 32000,
    maxTurns: 3,
    budget: options.budget,
    abortSignal: options.signal ?? new AbortController().signal,
    appendMessage: async (key, msg) => {
      options.beforeAppend?.(msg);
      saved.push(msg);
    },
    ports: {
      backgroundJobs: jobs,
      getSkillRunPolicy: () => undefined,
      taskGuard: {
        assertCurrent() {},
        isSuperseded: () => false,
        inAcceptanceScope: async (_dir, action) => ({ value: await action() }),
      },
      async executeToolCall() {
        options.onTool();
        return { kind: 'completed', text: 'observed', isError: false, durationMs: 1 };
      },
    },
  });
  const events = [];
  for await (const e of stream) events.push(e);
  return {
    saved: JSON.stringify(saved),
    requests,
    errors: events.filter((e) => e.type === 'agent_error'),
  };
}

const a = host();
const b = host();
track(a);
track(b);
a.finish('same', 'alice');
b.finish('same', 'bob');
assert.equal(drain(a).length, 1);
assert.equal(drain(b).length, 1, 'independent hosts may use the same job id');

const jobs = host();
track(jobs);
jobs.finish('forAlice', 'alice');
jobs.finish('forBob', 'bob');
jobs.finish('unowned');
const alice = await run(jobs, 'alice');
assert.deepEqual(alice.errors, []);
assert.equal(alice.requests.length, 1);
assert.match(alice.saved, /forAlice/);
assert.doesNotMatch(alice.saved, /forBob|unowned/);
assert.match(JSON.stringify(alice.requests), /forAlice/);
assert.match((await run(jobs, 'bob')).saved, /forBob/);
assert.match(drain(jobs).join(''), /unowned/);
jobs.finish('forAlice', 'alice');
assert.doesNotMatch((await run(jobs, 'alice')).saved, /forAlice/);

jobs.finish('held', 'alice');
assert.equal((await run(jobs, 'alice', { budget: { maxTurns: 0 } })).requests.length, 0);
assert.match((await run(jobs, 'alice')).saved, /held/);
jobs.finish('cancelled', 'alice');
const cancelled = AbortSignal.abort();
assert.equal((await run(jobs, 'alice', { signal: cancelled })).requests.length, 0);
assert.match((await run(jobs, 'alice')).saved, /cancelled/);
jobs.finish('retryAppend', 'alice');
let failures = 0;
let claimed;
const failed = await run(jobs, 'alice', {
  budget: { maxTurns: 1 },
  beforeAppend(msg) {
    if (JSON.stringify(msg).includes('retryAppend')) {
      failures++;
      claimed = drain(jobs);
      throw new Error('fixture write failed');
    }
  },
});
assert.equal(failures, 1);
assert.deepEqual(claimed, [], 'a concurrent SDK drain must skip the claimed reminder');
assert.doesNotMatch(failed.saved, /retryAppend/);
assert.match((await run(jobs, 'alice')).saved, /retryAppend/);
assert.doesNotMatch((await run(jobs, 'alice')).saved, /retryAppend/);
const late = await run(jobs, 'alice', {
  onModel(n) {
    if (n === 1) jobs.finish('late', 'alice');
  },
});
assert.equal(late.requests.length, 2);
assert.match(JSON.stringify(late.requests[1]), /late/);
const toolRun = await run(jobs, 'alice', {
  onTool() {
    jobs.finish('duringTool', 'alice');
    jobs.finish('otherSession', 'bob');
  },
});
assert.equal(toolRun.requests.length, 2);
assert.match(toolRun.saved, /observed.*duringTool/);
assert.doesNotMatch(toolRun.saved, /otherSession/);
assert.match(JSON.stringify(toolRun.requests[1]), /duringTool/);
assert.match((await run(jobs, 'bob')).saved, /otherSession/);
jobs.finish('muted', 'alice');
jobs.finish('kept', 'bob');
process.env.MOSS_DISABLE_NUDGES = 'background-completion';
assert.doesNotMatch((await run(jobs, 'alice')).saved, /muted/);
delete process.env.MOSS_DISABLE_NUDGES;
assert.doesNotMatch((await run(jobs, 'alice')).saved, /muted/);
assert.match((await run(jobs, 'bob')).saved, /kept/);
console.log(
  '[background-delivery] host/session ownership, duplicate delivery, budget, abort, append retry and late completion passed'
);
