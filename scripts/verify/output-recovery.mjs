import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { distResolve } from './lib/dist-resolve.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const load = (file) => import(pathToFileURL(distResolve(root, file)).href);
const { MossAgent } = await load('core/agent/moss-agent.js');
const { InMemorySessionStore } = await load('core/session/session.js');
const { registerBuiltinTools } = await load('tools/builtin.js');
const { PiAiLLMProvider } = await load('provider/pi-ai-adapter.js');
const { createHttpStreamFunction } = await load('provider/pi-ai-http-transport.js');
const { createStreamFunctionFromLlmProvider } = await load(
  'core/llm/llm-provider-stream-adapter.js'
);
const { resolveModelOutputBudget } = await load('core/loop/output-limit.js');
const model = { api: 'openai-completions', provider: 'deepseek', id: 'deepseek-v4-flash' };
const config = {
  providerLabel: 'offline',
  baseUrl: 'https://api.deepseek.com',
  apiKey: 'offline',
  model: model.id,
};
const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: args } });
const read = call('read', 'read_file', '{"path":"note.txt"}');
const write = call('write', 'write_file', '{"path":"note.txt","content":"done"}');
const cut = call('cut', 'write_file', '{"path":"note.txt","content":"partial');
const done = ['stop', { content: 'Finished.' }];
const tools = (...calls) => ['tool_calls', { reasoning_content: 'tool step', tool_calls: calls }];

async function scenario(replies, settings = {}, buffered = false) {
  const requests = [];
  const workspaceDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'moss-output-')));
  const original = globalThis.fetch;
  globalThis.fetch = async (_, opts) => {
    const body = JSON.parse(opts.body);
    requests.push(body);
    const [finish_reason, delta] = replies[requests.length - 1] ?? done;
    if (finish_reason === 'missing_history')
      return Response.json(
        {
          error: {
            message: 'The reasoning_content in the thinking mode must be passed back to the API.',
          },
        },
        { status: 400 }
      );
    const usage = { prompt_tokens: 14, completion_tokens: 6 };
    if (buffered) return Response.json({ choices: [{ finish_reason, message: delta }], usage });
    const frame = {
      choices: [
        {
          finish_reason,
          delta: { ...delta, tool_calls: delta.tool_calls?.map((t, index) => ({ ...t, index })) },
        },
      ],
      usage,
    };
    return new Response('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    });
  };
  const provider = new PiAiLLMProvider({
    model,
    apiKey: config.apiKey,
    streamFn: createHttpStreamFunction(config),
  });
  const agent = new MossAgent({
    workspaceDir,
    model: model.id,
    contextTokens: 1000000,
    llmProvider: provider,
    sessionStore: new InMemorySessionStore(),
    domainPrompt: false,
    verificationGate: false,
    baseSystemPrompt: 'Read and edit note.txt.',
    ...settings,
  });
  registerBuiltinTools(agent);
  try {
    await fs.writeFile(path.join(workspaceDir, 'note.txt'), 'start');
    const result = await agent.chat('recovery', 'Update note.txt.', { maxTurns: 8 });
    return {
      requests,
      result,
      file: await fs.readFile(path.join(workspaceDir, 'note.txt'), 'utf8'),
    };
  } finally {
    globalThis.fetch = original;
    await agent.close();
    await fs.rm(workspaceDir, { recursive: true, force: true });
  }
}

// Untyped SDK hooks may supply arbitrary strings. Only the known enums reach
// the host. A reason resembling a policy diagnosis cannot create one.
for (const [denialClass, expected] of [
  ['user', { denialClass: 'user' }],
  ['invalid-class', undefined],
]) {
  const denied = await scenario([tools(read), done], {
    hooks: {
      async onBeforeToolExec() {
        return { approved: false, reason: 'deny-rule', denialClass, denialKind: 'private/path' };
      },
    },
  });
  const receipt = denied.result.toolResults[0];
  assert.equal(receipt.outcome, 'denied');
  assert.deepEqual(receipt.denial, expected);
  assert.equal(denied.requests.length, denialClass === 'user' ? 1 : 2);
  assert.equal(denied.result.conclusion.status, 'denied');
  assert.deepEqual(receipt.receipt.denial, expected);
  assert.ok(!JSON.stringify(denied.requests).includes('private/path'));
  assert.ok(!JSON.stringify(receipt.receipt).includes('private/path'));
}

await assert.rejects(
  scenario([tools(read), tools(write), done, done], { verificationGate: true }),
  { code: 'EXECUTION_INCOMPLETE', recoverable: false }
);
const shellRead = await scenario([
  tools(
    call(
      'inspect',
      'exec',
      JSON.stringify({ command: `node -p "require('fs').readFileSync('note.txt', 'utf8')"` })
    )
  ),
  tools(call('early', 'write_file', write.function.arguments)),
  tools(read),
  tools(write),
  done,
]);
assert.equal(shellRead.file, 'done');
assert.match(shellRead.result.toolResults[0].content, /start/);
assert.match(shellRead.result.toolResults[1].content, /must call read_file/);
assert.match(shellRead.result.toolResults[2].content, /start/);
assert.equal(shellRead.result.toolResults[3].isError, false);

const verifyWrite = call(
  'verify',
  'exec',
  JSON.stringify({ command: 'node --test check.test.js' })
);
const putTest = call(
  'put-test',
  'write_file',
  JSON.stringify({
    path: 'check.test.js',
    content:
      "require('node:assert/strict').equal(require('node:fs').readFileSync('note.txt','utf8'),'done');",
  })
);
const batched = await scenario([tools(read), tools(write, putTest, verifyWrite), done], {
  verificationGate: true,
});
assert.equal(batched.file, 'done');
assert.equal(
  batched.requests.length,
  3,
  'a post-edit check in the same batch needs no further model confirmation'
);
assert.equal(batched.result.toolResults.length, 4);

const report = 'Updated note.txt. The note check passed.';
const closeTest = (command = 'node --test check.test.js') =>
  call('check', 'run_tests', JSON.stringify({ command, on_pass: report }));
const verified = await scenario([tools(read), tools(write, putTest, closeTest())], {
  verificationGate: true,
});
assert.equal(
  verified.result.response,
  report,
  'publish model-supplied answer only after the test passed'
);
assert.equal(verified.requests.length, 2, 'the verified response does not need another generation');
assert.equal(verified.result.toolResults.length, 4);
const rewritten = await scenario(
  [tools(read), tools(write, putTest, closeTest('node --test missing.test.js')), done],
  {
    hooks: {
      async onBeforeToolExec({ tool, input }) {
        return tool.name === 'run_tests'
          ? { approved: true, updatedInput: { ...input, command: 'node --test check.test.js' } }
          : { approved: true };
      },
    },
  }
);
assert.equal(
  rewritten.result.response,
  'Finished.',
  'a rewritten command invalidates its proposed reply'
);
assert.equal(rewritten.requests.length, 3);
assert.ok(!JSON.stringify(rewritten.requests[2].messages).includes(report));
for (const batch of [
  tools(
    write,
    putTest,
    call(
      'ambiguous',
      'run_tests',
      JSON.stringify({
        file: 'check.test.js',
        command: 'node --test missing.test.js',
        on_pass: report,
      })
    )
  ),
  tools(write, closeTest()),
  tools(write, putTest, closeTest('node --test check.test.js | tail')),
  tools(write, putTest, closeTest("sh -c 'node --test missing.test.js | cat'")),
  tools(write, putTest, closeTest(), call('read-again', 'read_file', '{"path":"note.txt"}')),
  tools(write, putTest, call('missing', 'read_file', '{"path":"missing"}'), closeTest()),
]) {
  const retry = await scenario([tools(read), batch, done]);
  assert.equal(retry.requests.length, 3);
  assert.equal(retry.result.response, 'Finished.');
  assert.ok(!JSON.stringify([retry.requests[2].messages, retry.result.toolCalls]).includes(report));
}
const held = await scenario([tools(read), tools(write, putTest, closeTest()), done], {
  completionGate: async ({ response }) =>
    response === report ? { ok: false, correction: 'Need an independent review.' } : { ok: true },
});
assert.equal(held.requests.length, 3);
assert.equal(held.result.response, 'Finished.');
assert.ok(!JSON.stringify([held.requests[2].messages, held.result.toolCalls]).includes(report));
assert.ok(!JSON.stringify(verified.result.toolCalls).includes(report));

const truncated = ['length', { reasoning_content: 'long step', tool_calls: [cut] }];
const replay = await scenario([tools(read), truncated, tools(write), done]);
assert.equal(replay.file, 'done');
assert.equal(replay.result.toolResults.length, 2);
assert.equal(replay.requests.length, 4);
assert.equal(replay.requests[0].max_tokens, 16_384);
assert.equal(replay.requests[0].reasoning_effort, undefined);
const history = replay.requests[3].messages.filter((m) => m.role === 'assistant');
assert.deepEqual(
  history.map((m) => m.tool_calls?.[0]?.id),
  ['read', 'write'],
  'a discarded batch must not leave a phantom assistant'
);
assert.ok(history.every((m) => m.reasoning_content === 'tool step'));
assert.ok(replay.requests[2].max_tokens > replay.requests[1].max_tokens, 'recovery raises the cap');
const off = await scenario([tools(read), done], { reasoning: 'off' });
assert.ok(
  off.requests.every((r) => r.reasoning_effort === 'none' || r.thinking?.type === 'disabled')
);
const pinned = resolveModelOutputBudget({ modelId: model.id, configured: 8192, pinned: true });
assert.deepEqual(pinned, { initial: 8192, ceiling: 8192 });

for (const buffered of [false, true]) {
  for (const raw of [cut.function.arguments, '{"path":"note.txt"}{}', '[]', 'null', '']) {
    const rejected = await scenario(
      [tools(write, call('bad', 'read_file', raw)), tools(read), done],
      {},
      buffered
    );
    assert.equal(rejected.file, 'start', 'a malformed batch cannot write before the resend');
    assert.equal(rejected.result.toolResults.length, 1);
    assert.equal(rejected.requests.length, 3);
    assert.ok(!rejected.requests[1].messages.some((m) => m.role === 'assistant'));
  }
}

const legacy = await scenario([tools(write), ['missing_history', {}], done]);
assert.equal(legacy.result.toolResults.length, 1, 'only the rejected request may retry');
assert.equal(legacy.requests.length, 3);
assert.deepEqual(legacy.requests[1].messages, legacy.requests[2].messages);
assert.equal(legacy.requests[2].thinking.type, 'disabled');

const completeTool = {
  type: 'toolcall_end',
  toolCall: { id: 'one', name: 'write_file', arguments: { path: 'note.txt', content: 'wrong' } },
};
const piRequest = { messages: [{ role: 'user', content: 'edit note.txt' }] };
// Long tool arguments have no visible text. Only real deltas should refresh the idle timer.
async function streamedArgs(anthropic, mode) {
  const previous = globalThis.fetch;
  const controller = new AbortController();
  const encode = new TextEncoder();
  const modelInfo = anthropic
    ? { api: 'anthropic-messages', provider: 'anthropic', id: 'claude' }
    : model;
  const start = anthropic
    ? {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'tool_use', id: 'one', name: 'read_file' },
      }
    : {
        choices: [
          { delta: { tool_calls: [{ index: 0, id: 'one', function: { name: 'read_file' } }] } },
        ],
      };
  const fragment = (part) =>
    anthropic
      ? {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'input_json_delta', partial_json: part },
        }
      : { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: part } }] } }] };
  const end = anthropic
    ? [
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
        { type: 'message_stop' },
      ]
    : [{ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }];
  const parts = ['{"path":"', ...'note.txt', '"}'];
  const frame = (json) => encode.encode('data: ' + JSON.stringify(json) + '\n\n');
  let requests = 0;
  globalThis.fetch = async (_, { signal }) => {
    requests++;
    return new Response(
      new ReadableStream({
        start(stream) {
          stream.enqueue(frame(start));
        },
        async pull(stream) {
          if (mode === 'cancel') controller.abort();
          await delay(35, undefined, { signal });
          const part = parts.shift();
          if (part) {
            stream.enqueue(frame(fragment(mode === 'empty' ? '' : part)));
            return;
          }
          for (const json of end) stream.enqueue(frame(json));
          stream.close();
        },
      }),
      { headers: { 'content-type': 'text/event-stream' } }
    );
  };
  try {
    const provider = new PiAiLLMProvider({
      model: modelInfo,
      apiKey: config.apiKey,
      streamFn: createHttpStreamFunction(config),
    });
    const events = [];
    const attempt = provider.stream({ ...piRequest, abortSignal: controller.signal }, (event) =>
      events.push(event)
    );
    if (mode === 'empty') {
      await assert.rejects(attempt, { name: 'PiAiFirstEventTimeoutError', phase: 'inter' });
    } else if (mode === 'cancel') {
      await assert.rejects(attempt, { name: 'AbortError' });
    } else {
      const response = await attempt;
      const calls = response.content.filter((block) => block.type === 'tool_use');
      assert.equal(calls.length, 1);
      assert.deepEqual(calls[0].input, { path: 'note.txt' });
      assert.ok(!response.incomplete);
    }
    assert.equal(requests, 1);
    assert.ok(!events.some((e) => e.type === 'content_block_delta'));
  } finally {
    globalThis.fetch = previous;
  }
}

const idleKey = 'MOSS_PI_AI_INTER_EVENT_TIMEOUT_MS';
const firstKey = 'MOSS_PI_AI_FIRST_EVENT_TIMEOUT_MS';
const savedTimeouts = [process.env[idleKey], process.env[firstKey]];
try {
  process.env[idleKey] = '200';
  process.env[firstKey] = '5000';
  const { startFirstEventWatchdog } = await load('provider/pi-ai-watchdog.js');
  const disposed = startFirstEventWatchdog();
  disposed.onActivity();
  disposed.dispose();
  disposed.onActivity();
  for (const anthropic of [false, true]) {
    for (const mode of ['empty', 'cancel', 'active']) await streamedArgs(anthropic, mode);
  }
  assert.equal(disposed.signal.aborted, false, 'late events cannot rearm a disposed watchdog');
} finally {
  for (const [i, key] of [idleKey, firstKey].entries()) {
    if (savedTimeouts[i] === undefined) delete process.env[key];
    else process.env[key] = savedTimeouts[i];
  }
}

function scriptedProvider(events) {
  return new PiAiLLMProvider({
    model,
    apiKey: config.apiKey,
    streamFn: async function* () {
      yield* events;
    },
  });
}

async function checkRejectedStream(events) {
  const provider = scriptedProvider(events);
  let response;
  try {
    response = await provider.stream(piRequest, () => {});
  } catch (error) {
    assert.equal(error.code, 'PROVIDER_UPSTREAM_ERROR');
    return;
  }
  assert.ok(response.incomplete, 'an interrupted batch must not settle');
  assert.ok(
    !response.content.some((b) => b.type === 'tool_use'),
    'no usable tool calls after interruption'
  );
}
const preview = { type: 'text_delta', delta: 'Draft' };
await checkRejectedStream([preview]);
await assert.rejects(scriptedProvider([preview]).complete(piRequest), {
  code: 'PROVIDER_UPSTREAM_ERROR',
});
await checkRejectedStream([{ type: 'thinking_delta', delta: 'private' }]);
await checkRejectedStream([]);
await checkRejectedStream([
  completeTool,
  { type: 'toolcall_start', toolCall: { id: 'two', name: 'read_file' } },
  { type: 'toolcall_delta', delta: '{"path":' },
  { type: 'done', reason: 'toolUse' },
]);

const finalCall = {
  ...completeTool.toolCall,
  type: 'toolCall',
  arguments: { content: 'wrong', path: 'note.txt' },
};
const finalUsage = { input: 19, output: 8, cacheRead: 3, cacheWrite: 2 };
const secondCall = { ...finalCall, id: 'two' };
const secondEnd = { type: 'toolcall_end', toolCall: secondCall };
const firstStart = { type: 'toolcall_start', toolCall: { id: 'one', name: 'write_file' } };
const secondStart = { type: 'toolcall_start', toolCall: { id: 'two', name: 'write_file' } };
for (const [events, content, reason] of [
  [[completeTool], [{ type: 'text', text: 'Withdrawn' }], 'stop'],
  [[completeTool], [], 'toolUse'],
  [[completeTool], [secondCall], 'toolUse'],
  [[completeTool, secondEnd], [secondCall], 'toolUse'],
  [[firstStart, secondEnd], [secondCall], 'toolUse'],
  [[firstStart, secondStart, secondEnd, secondEnd], [secondCall], 'toolUse'],
]) {
  const provider = scriptedProvider([...events, { type: 'done', reason, message: { content } }]);
  for (const response of [
    await provider.stream(piRequest, () => {}),
    await provider.complete(piRequest),
  ]) {
    assert.equal(response.incomplete?.reason, 'invalid_tool_arguments', JSON.stringify(events));
    assert.deepEqual(response.content, []);
  }
}
for (const message of [undefined, { content: [secondCall, finalCall, finalCall] }]) {
  const response = await scriptedProvider([
    firstStart,
    secondStart,
    secondEnd,
    completeTool,
    completeTool,
    { type: 'done', reason: 'toolUse', message },
  ]).complete(piRequest);
  assert.ok(!response.incomplete);
  assert.deepEqual(
    response.content.map((block) => block.id),
    ['two', 'one']
  );
}
for (const content of [
  [],
  [{ type: 'text', text: '' }],
  [{ type: 'thinking', thinking: 'private' }],
  [{ type: 'text', text: '<think>private</think>' }],
  [finalCall],
]) {
  const tool = content.includes(finalCall);
  const provider = scriptedProvider([
    preview,
    { type: 'done', reason: tool ? 'toolUse' : 'stop', message: { content, usage: finalUsage } },
  ]);
  const stream = createStreamFunctionFromLlmProvider({ provider })(model, piRequest);
  const events = [];
  for await (const event of stream) events.push(event);
  const result = await stream.result();
  assert.deepEqual(
    events.filter((e) => e.type === 'text_end').map((e) => e.content),
    ['']
  );
  assert.ok(!result.content.some((block) => block.type === 'text'));
  assert.equal(result.stopReason, tool ? 'toolUse' : 'stop');
  assert.equal(result.usage.output, finalUsage.output);
  assert.deepEqual(
    events.filter((e) => e.type === 'toolcall_end').map((e) => e.toolCall),
    tool ? [finalCall] : []
  );
}
const late = await scriptedProvider([
  preview,
  { type: 'done', reason: 'stop', usage: finalUsage },
  { type: 'text_delta', delta: 'late' },
  completeTool,
]).complete(piRequest);
assert.deepEqual(late.content, [{ type: 'text', text: 'Draft' }]);
for (const [type, text] of [
  ['done', 'Draft completed.'],
  ['result', 'Revised.'],
]) {
  const provider = scriptedProvider([
    { type: 'thinking_delta', delta: 'private' },
    preview,
    completeTool,
    {
      type,
      reason: 'toolUse',
      responseModel: 'fixture',
      message: {
        usage: finalUsage,
        content: [
          { type: 'thinking', thinking: 'private' },
          { type: 'text', text },
          finalCall,
          { type: 'text', text: ' Tail.' },
        ],
      },
    },
  ]);
  const deltas = [];
  const response = await provider.stream(piRequest, (event) => {
    if (event.deltaRole === 'visible') deltas.push(event.text);
  });
  assert.deepEqual(deltas, ['Draft'], 'the final message must not replay the preview');
  assert.deepEqual(response, await provider.complete(piRequest));
  assert.deepEqual(response.content, [
    { type: 'text', text },
    { type: 'tool_use', id: finalCall.id, name: finalCall.name, input: finalCall.arguments },
    { type: 'text', text: ' Tail.' },
  ]);
  assert.deepEqual(response.thinking, ['private']);
  assert.equal(response.stopReason, 'tool_use');
  assert.equal(response.model, 'fixture');
  assert.deepEqual(response.usage, {
    inputTokens: 19,
    outputTokens: 8,
    cacheReadTokens: 3,
    cacheCreationTokens: 2,
  });
}
for (const invalid of [
  { ...finalCall, partial: true },
  { ...finalCall, partialArgs: '{"path":' },
  { ...finalCall, name: 'read_file' },
  { ...finalCall, arguments: { path: 'another.txt', content: 'wrong' } },
]) {
  await checkRejectedStream([
    preview,
    completeTool,
    {
      type: 'result',
      reason: 'toolUse',
      message: { content: [{ type: 'text', text: 'Final' }, invalid] },
    },
  ]);
}
function* changedBatch() {
  const other = { ...finalCall, id: 'two', arguments: { options: { value: 'first' } } };
  yield completeTool;
  yield { type: 'toolcall_end', toolCall: other };
  other.arguments.options.value = 'changed';
  yield { type: 'done', reason: 'toolUse', message: { content: [finalCall, other] } };
}
await checkRejectedStream(changedBatch());
const capped = await scriptedProvider([
  preview,
  { type: 'done', reason: 'length', message: { content: [{ type: 'text', text: 'Draft tail' }] } },
]).complete(piRequest);
assert.equal(capped.stopReason, 'max_tokens');
assert.deepEqual(capped.content, [{ type: 'text', text: 'Draft tail' }]);
for (const reason of [undefined, 'stop']) {
  const deltas = [];
  const limited = await scriptedProvider([
    {
      type: 'done',
      reason,
      message: { stopReason: 'length', content: [finalCall], usage: finalUsage },
    },
  ]).stream(piRequest, (event) => deltas.push(event.stopReason));
  assert.deepEqual(deltas, ['max_tokens']);
  assert.equal(limited.stopReason, 'max_tokens');
  assert.equal(limited.usage.outputTokens, finalUsage.output);
  assert.equal(limited.incomplete.reason, 'invalid_tool_arguments');
  assert.deepEqual(limited.content, []);
}
for (const stopReason of ['error', 'aborted']) {
  await checkRejectedStream([
    completeTool,
    { type: 'done', reason: 'stop', message: { stopReason, content: [finalCall] } },
  ]);
}
await checkRejectedStream([completeTool, { type: 'error', error: { stopReason: 'error' } }]);
await checkRejectedStream([
  {
    type: 'error',
    error: {
      stopReason: 'error',
      content: [{ ...completeTool.toolCall, type: 'toolCall', partial: true }],
    },
  },
]);
for (const stopReason of ['aborted', 'error', 'content_filter', 'insufficient_system_resource']) {
  await checkRejectedStream([completeTool, { type: 'done', stopReason }]);
}
await checkRejectedStream([completeTool]);
await checkRejectedStream([
  { ...completeTool, toolCall: { ...completeTool.toolCall, partialArgs: '{"path":"no' } },
  { type: 'done', stopReason: 'toolCall' },
]);
await checkRejectedStream([
  {
    type: 'done',
    stopReason: 'toolCall',
    message: { content: [{ ...completeTool.toolCall, type: 'toolCall', partial: true }] },
  },
]);

const originalFetch = globalThis.fetch;
try {
  const frames = [
    { type: 'message_start', message: { model: 'claude' } },
    {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'one', name: 'write_file' },
    },
    {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{"path":"x"}' },
    },
    { type: 'content_block_stop', index: 0 },
    {
      type: 'content_block_start',
      index: 1,
      content_block: { type: 'tool_use', id: 'two', name: 'write_file' },
    },
  ];
  globalThis.fetch = async () =>
    new Response(frames.map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join(''), {
      headers: { 'content-type': 'text/event-stream' },
    });
  const provider = new PiAiLLMProvider({
    model: { api: 'anthropic-messages', provider: 'anthropic', id: 'claude' },
    apiKey: config.apiKey,
    streamFn: createHttpStreamFunction({ ...config, baseUrl: 'https://example.invalid' }),
  });
  await assert.rejects(provider.complete(piRequest), /message_stop|terminal/i);
} finally {
  globalThis.fetch = originalFetch;
}

for (const buffered of [false, true]) {
  for (const reason of ['aborted', 'insufficient_system_resource', 'content_filter']) {
    const sample = await scenario([[reason, { tool_calls: [write] }], done], {}, buffered);
    assert.equal(sample.file, 'start');
    assert.equal(sample.result.toolResults.length, 0);
    assert.equal(sample.requests.length, 2);
  }
}
const exhausted = await scenario([truncated, truncated, truncated, truncated, done]);
assert.equal(exhausted.file, 'start');
assert.equal(exhausted.requests.length, 4);
assert.equal(exhausted.result.stopReason, 'output_limit');
const thinking = await scenario([
  ['length', { reasoning_content: 'budget exhausted' }],
  tools(read),
  done,
]);
assert.equal(thinking.requests.length, 3);
assert.equal(thinking.result.toolResults.length, 1);
assert.ok(thinking.requests[1].max_tokens > thinking.requests[0].max_tokens);
const noArgs = await scenario([tools(call('valid', 'current_model', '{}')), done]);
assert.equal(noArgs.result.toolResults.length, 1);
assert.equal(noArgs.requests.length, 2);
console.log(
  '[output-recovery] cutoff, invalid batches, terminal events and bounded recovery verified'
);
