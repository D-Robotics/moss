import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { distResolve } from './lib/dist-resolve.mjs';

const root = process.env.MOSS_VERIFY_DIST_ROOT
  ? path.resolve(process.env.MOSS_VERIFY_DIST_ROOT, '..')
  : path.resolve(import.meta.dirname, '../..');
const load = (file) => import(pathToFileURL(distResolve(root, file)).href);
const { createStreamFunctionFromLlmProvider } = await load(
  'core/llm/llm-provider-stream-adapter.js'
);
const { createHttpStreamFunction } = await load('provider/pi-ai-http-transport.js');
const model = { api: 'openai-completions', provider: 'offline', id: 'fixture' };
const tool = {
  name: 'turn_decision',
  description: '',
  parameters: { type: 'object', properties: {} },
};
const original = Object.freeze([{ role: 'user', content: 'Read the project.' }]);
const extraBody = Object.freeze({ tools: [tool], tool_choice: 'required', temperature: 0 });
const text = (text) => ({ type: 'text', text });
const answer = { disposition: 'answer', answer: 'Examples: "a": 1, \\ "x": 2' };
const value = JSON.stringify({ turn_decision: answer });
const native = { type: 'tool_use', name: tool.name, id: 'one', input: answer };
const reply = (str) => ({ content: [text(str)], stopReason: 'end_turn' });

async function run(response, { structured = false, duplicate = false, repair = true } = {}) {
  const sent = [],
    events = [],
    dispatches = [];
  const send = async (request, emit) => {
    sent.push(request);
    emit?.({ type: 'content_block_delta', text: value });
    return response;
  };
  const stream = createStreamFunctionFromLlmProvider({
    provider: {
      id: 'offline',
      displayName: 'offline',
      capabilities: { structuredOutput: structured },
      complete: send,
      stream: send,
    },
    decisionRepair: () =>
      repair
        ? {
            envelopeOnly: duplicate,
            check() {},
            dispatch(fallback) {
              dispatches.push(fallback);
            },
          }
        : undefined,
    getToolChoice: () => (repair ? 'required' : undefined),
    preferStructuredOutput: () => structured,
    onProviderEvent: (event) => events.push(event),
    extraBody,
  });
  const result = await stream(model, {
    messages: original,
    tools: [tool],
    systemPrompt: 'stable\n\ndynamic',
    systemPromptParts: { stable: 'stable', dynamic: 'dynamic' },
  }).result();
  assert.equal(sent.length, 1);
  assert.deepEqual(dispatches, repair ? [false] : []);
  assert.deepEqual(sent[0].messages, original);
  assert.equal(events.length, repair ? 0 : 1);
  if (duplicate && !structured) {
    assert.equal(sent[0].toolChoice, undefined);
    assert.equal(sent[0].tools, undefined);
    assert.deepEqual(sent[0].extraBody, { temperature: 0 });
    assert.match(sent[0].systemPrompt, /"turn_decision"/);
    assert.equal(sent[0].systemPromptParts.stable, 'stable');
    assert.ok(sent[0].systemPromptParts.dynamic.includes(JSON.stringify(tool.parameters)));
  }
  return result.content;
}

for (const mode of [
  { structured: true },
  { duplicate: true },
  { duplicate: true, structured: true },
]) {
  for (const bad of [
    reply('Plain text'),
    reply('example ' + value),
    reply(value + value),
    reply('{"turn_decision":{},"turn_decision":{"disposition":"execute"}}'),
    reply('{"turn_decision":{"disposition":"cancel","dispositi\\u006fn":"execute"}}'),
    reply('{"turn_decision":{"changes":[{"value":"a","value":"b"}]}}'),
    reply('{"turn_decision":{},"other":1}'),
    reply('{"turn_decision":[]}'),
    { ...reply(value), stopReason: 'max_tokens' },
    { ...reply(value), incomplete: { reason: 'invalid_tool_arguments' } },
    { content: [native], stopReason: 'tool_use' },
    { content: [text(value), native], stopReason: 'tool_use' },
  ])
    assert.deepEqual(await run(bad, mode), []);
  for (const stopReason of ['end_turn', 'stop_sequence']) {
    const blocks = await run(
      { content: [text(value.slice(0, 9)), text(value.slice(9))], stopReason },
      mode
    );
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].name, 'turn_decision');
    assert.deepEqual(blocks[0].arguments, answer);
  }
}
assert.equal((await run(reply(value)))[0].name, 'turn_decision');
assert.equal((await run(reply('ordinary answer')))[0].text, 'ordinary answer');
assert.equal((await run(reply(value), { repair: false }))[0].text, value);
assert.equal((await run({ content: [native], stopReason: 'tool_use' }))[0].id, 'one');
console.log(
  'PASS only single complete decision envelopes decode; ordinary text and original inputs are preserved'
);

const saved = globalThis.fetch;
try {
  const transport = createHttpStreamFunction({
    providerLabel: 'offline',
    apiKey: '',
    model: model.id,
    baseUrl: 'http://127.0.0.1:1/v1',
  });
  for (const name of ['turn_decision', 'example']) {
    const fn = { name, arguments: '{"disposition":"answer","dispositi\\u006fn":"execute"}' };
    globalThis.fetch = async () =>
      new Response(
        'data: ' +
          JSON.stringify({
            choices: [
              {
                delta: { tool_calls: [{ index: 0, id: 'a', function: fn }] },
                finish_reason: 'tool_calls',
              },
            ],
          }) +
          '\n\ndata: [DONE]\n\n',
        { headers: { 'Content-Type': 'text/event-stream' } }
      );
    const events = [];
    for await (const event of transport(model, { messages: [] }, {})) events.push(event);
    const result = events.find((event) => event.type === 'toolcall_end').toolCall;
    if (name === 'turn_decision') assert.equal(result.partial, true);
    else assert.equal(result.arguments.disposition, 'execute');
  }
} finally {
  globalThis.fetch = saved;
}
console.log('PASS duplicate native turn_decision keys cannot bypass the envelope checks');
