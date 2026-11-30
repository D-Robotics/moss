#!/usr/bin/env node
/**
 * Provider gateway compatibility contract.
 *
 * The vendored pi-format transport is kept instead of swapping in the
 * published pi-ai package (see the migration decision log). That decision is
 * only defensible if the gateway behaviors Moss relies on are pinned: real
 * OpenAI-compatible gateways ignore `stream`, reject `stream_options`, answer
 * with an HTML login page, or return provider errors Moss maps to typed
 * failure codes. This probe runs the real transport against a local server for
 * each of those shapes.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '../..');
const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);
const { createHttpStreamFunction } = await load(
  'packages/ai/dist/provider/pi-ai-http-transport.js'
);

let checks = 0;
function ok(name) {
  checks += 1;
  console.log(`[provider-gateway-fallbacks] ok ${name}`);
}

const requests = [];
let scenario = 'sse';

const sseFrames = [
  {
    id: 'c1',
    object: 'chat.completion.chunk',
    model: 'deepseek-flash',
    choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
  },
  {
    id: 'c1',
    object: 'chat.completion.chunk',
    model: 'deepseek-flash',
    choices: [{ index: 0, delta: { reasoning_content: 'thinking ' }, finish_reason: null }],
  },
  {
    id: 'c1',
    object: 'chat.completion.chunk',
    model: 'deepseek-flash',
    choices: [{ index: 0, delta: { content: 'hello ' }, finish_reason: null }],
  },
  {
    id: 'c1',
    object: 'chat.completion.chunk',
    model: 'deepseek-flash',
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              index: 0,
              id: 't1',
              type: 'function',
              function: { name: 'probe_fixture', arguments: '{"index":1}' },
            },
          ],
        },
        finish_reason: null,
      },
    ],
  },
  {
    id: 'c1',
    object: 'chat.completion.chunk',
    model: 'deepseek-flash',
    choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
  },
  {
    id: 'c1',
    object: 'chat.completion.chunk',
    model: 'deepseek-flash',
    choices: [],
    usage: { prompt_tokens: 11, completion_tokens: 5 },
  },
];

const completion = {
  id: 'c2',
  object: 'chat.completion',
  model: 'deepseek-flash',
  choices: [
    {
      index: 0,
      message: {
        role: 'assistant',
        content: 'buffered answer',
        tool_calls: [
          {
            id: 't2',
            type: 'function',
            function: { name: 'probe_fixture', arguments: '{"index":2}' },
          },
        ],
      },
      finish_reason: 'tool_calls',
    },
  ],
  usage: { prompt_tokens: 7, completion_tokens: 3 },
};

const server = http.createServer((req, res) => {
  let raw = '';
  req.on('data', (chunk) => {
    raw += chunk;
  });
  req.on('end', () => {
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      body = {};
    }
    requests.push({ body, url: req.url });
    if (scenario === 'sse') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (const frame of sseFrames) res.write(`data: ${JSON.stringify(frame)}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    if (scenario === 'json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(completion));
      return;
    }
    if (scenario === 'html') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<!doctype html><html><body>captive portal login required</body></html>');
      return;
    }
    if (scenario === 'stream-reject') {
      if (body.stream !== false) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({ error: { message: 'stream_options is not supported by this gateway' } })
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(completion));
      return;
    }
    if (scenario === 'auth') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid api key' } }));
      return;
    }
    if (scenario === 'rate') {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'rate limit reached' } }));
      return;
    }
    if (scenario === 'model-access') {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: 'model deepseek-flash is not available; supported models: a, b' },
        })
      );
      return;
    }
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: { message: `unknown scenario ${scenario}` } }));
  });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const baseUrl = `http://127.0.0.1:${server.address().port}`;

function makeTransport() {
  return createHttpStreamFunction({
    providerLabel: 'Offline gateway',
    apiKey: 'offline-key',
    model: 'deepseek-flash',
    baseUrl,
  });
}

const model = { api: 'openai-chat', provider: 'custom', id: 'deepseek-flash', baseUrl };
const context = {
  systemPrompt: 'Answer the user.',
  messages: [{ role: 'user', content: 'say hello' }],
  tools: [
    {
      name: 'probe_fixture',
      description: 'Return synthetic fixture data',
      parameters: { type: 'object', properties: {} },
    },
  ],
  apiKey: 'offline-key',
};

async function collect(options = {}) {
  const events = [];
  for await (const event of makeTransport()(model, context, {
    apiKey: 'offline-key',
    maxTokens: 64,
    reasoning: 'high',
    toolChoice: 'required',
    ...options,
  })) {
    events.push(event);
  }
  return events;
}

try {
  // ── the wire request: the fields real gateways depend on ──
  requests.length = 0;
  scenario = 'sse';
  const events = await collect();

  assert.equal(requests.length, 1);
  const body = requests[0].body;
  assert.equal(body.stream, true, 'streams by default');
  assert.deepEqual(body.stream_options, { include_usage: true }, 'asks for usage in the stream');
  assert.equal(body.max_tokens, 64, 'sends max_tokens, the field older gateways accept');
  assert.equal('max_completion_tokens' in body, false, 'never sends the newer token field');
  assert.equal('store' in body, false, 'never sends the OpenAI `store` field');
  assert.equal(body.model, 'deepseek-flash');
  assert.equal(body.tool_choice, 'required', 'passes a required tool choice through');
  assert.equal(body.reasoning_effort, 'high', 'sends the reasoning level as reasoning_effort');
  assert.equal(body.messages.at(-1).role, 'user');
  assert.equal(body.tools[0].type, 'function');
  assert.equal(body.tools[0].function.name, 'probe_fixture');
  assert.match(requests[0].url, /\/chat\/completions$/);
  ok('the streaming request keeps the gateway wire contract');

  // ── SSE frames become content, tool-call, usage, and stop events ──
  const deltas = events.filter((event) => event.type === 'text_delta').map((e) => e.delta);
  assert.deepEqual(deltas, ['hello ']);
  assert.equal(
    events.some((event) => event.type === 'thinking_delta' && event.delta === 'thinking '),
    true
  );
  const toolCall = events.find((event) => event.type === 'toolcall_end')?.toolCall;
  assert.deepEqual(toolCall, { id: 't1', name: 'probe_fixture', arguments: { index: 1 } });
  const done = events.find((event) => event.type === 'done');
  assert.equal(done.stopReason, 'toolCall');
  assert.deepEqual(done.usage, { input: 11, output: 5 });
  assert.equal(done.responseModel, 'deepseek-flash', 'reports the gateway model identity');
  ok('SSE streams yield text, thinking, tool calls, usage, stop reason, and model identity');

  // ── a gateway that ignores `stream` and answers JSON still works ──
  requests.length = 0;
  scenario = 'json';
  const buffered = await collect();
  assert.equal(requests.length, 1);
  assert.match(requests[0].url, /chat\/completions$/);
  const bufferedDone = buffered.find((event) => event.type === 'done');
  assert.deepEqual(bufferedDone.usage, { input: 7, output: 3 });
  assert.equal(bufferedDone.stopReason, 'toolCall');
  assert.equal(bufferedDone.responseModel, 'deepseek-flash');
  assert.equal(
    buffered.some(
      (event) => event.type === 'toolcall_end' && event.toolCall?.arguments?.index === 2
    ),
    true,
    'the buffered tool call survives'
  );
  ok('a JSON response for a streaming request is parsed as one buffered result');

  // ── a gateway that rejects streaming gets one retry without it ──
  requests.length = 0;
  scenario = 'stream-reject';
  const retried = await collect();
  assert.equal(requests.length, 2, 'one rejected stream request plus one buffered retry');
  assert.equal(requests[0].body.stream, true);
  assert.equal(requests[1].body.stream, false, 'the retry does not ask to stream');
  assert.equal(retried.find((event) => event.type === 'done')?.stopReason, 'toolCall');
  ok('a gateway that rejects streaming gets a buffered retry');

  // ── an HTML login page is reported as an error, not parsed as content ──
  scenario = 'html';
  await assert.rejects(
    () => collect(),
    (error) => {
      assert.match(error.message, /captive portal|login required|<html/i);
      return true;
    }
  );
  ok('an HTML login page fails the request with the page text');

  // ── HTTP failures keep the typed Moss provider codes ──
  scenario = 'auth';
  await assert.rejects(
    () => collect(),
    (error) => {
      assert.equal(error.code, 'PROVIDER_AUTH_FAILED');
      assert.match(error.message, /HTTP 401/);
      assert.equal(error.context?.status, 401);
      return true;
    }
  );
  scenario = 'rate';
  await assert.rejects(
    () => collect(),
    (error) => {
      assert.equal(error.code, 'PROVIDER_RATE_LIMITED');
      assert.equal(error.recoverable, true);
      return true;
    }
  );
  scenario = 'model-access';
  await assert.rejects(
    () => collect(),
    (error) => {
      assert.equal(error.code, 'PROVIDER_UPSTREAM_ERROR');
      assert.match(error.message, /model/i);
      return true;
    }
  );
  ok('HTTP failures keep provider codes, status, and recoverability');

  // ── an aborted request stops instead of hanging ──
  scenario = 'sse';
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => collect({ abortSignal: controller.signal }));
  ok('an already-aborted request rejects');
} finally {
  server.close();
}

console.log(`[provider-gateway-fallbacks] PASS (${checks} checks)`);
