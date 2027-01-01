import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { distResolve } from './lib/dist-resolve.mjs';
const root = process.env.MOSS_VERIFY_DIST_ROOT ?? path.resolve('dist');
const repoRoot = path.resolve(path.dirname(root));
const load = (file) => import(pathToFileURL(distResolve(repoRoot, file)).href);
const { PiAiLLMProvider } = await load('provider/pi-ai-adapter.js');
const { MossError, mossErrorToOutcome, mossErrorFromOutcome } = await load('errors.js');
const { MossAgent } = await load('core/agent/moss-agent.js');
const { InMemorySessionStore } = await load('core/session/session.js');
const { createHttpStreamFunction } = await load('provider/pi-ai-http-transport.js');
const { classifyProviderError } = await load('provider/error-classify.js');

const model = { id: 'offline', provider: 'custom', api: 'openai-completions' };
const interrupted = {
  code: 'PROVIDER_UPSTREAM_ERROR',
  source: 'runtime',
  providerCode: 'STREAM_INCOMPLETE',
};
const text = 'A valid answer can end with a comma,';
const request = { ...model, messages: [{ role: 'user', content: 'Answer.' }] };
const providerFor = (streamFn) => new PiAiLLMProvider({ apiKey: 'offline', model, streamFn });
for (const terminal of [undefined, 'result', 'done']) {
  const provider = providerFor(async function* () {
    yield { type: 'text_delta', delta: text };
    if (terminal) yield { type: terminal, stopReason: 'stop' };
  });
  if (!terminal) {
    await assert.rejects(provider.complete(request), interrupted);
    const partial = await provider.stream(request, () => {});
    assert.equal(partial.incomplete.errorDetails.providerCode, interrupted.providerCode);
  } else assert.equal((await provider.complete(request)).content[0].text, text);
}

async function chat(llmProvider, options = {}, maxLLMRetries = 0) {
  const agent = new MossAgent({
    llmProvider,
    maxLLMRetries,
    domainPrompt: false,
    taskIntent: false,
    sessionStore: new InMemorySessionStore(),
  });
  agent.tools.register({
    name: 'observe',
    description: 'offline probe',
    metadata: { sideEffectClass: 'readonly' },
    inputSchema: { type: 'object', properties: {} },
    async execute() {
      executions++;
      return 'observed';
    },
  });
  try {
    return await agent.chat('identity', 'Inspect.', { maxTurns: 4, ...options });
  } finally {
    await agent.close();
  }
}
let executions = 0;
for (const [code, providerCode] of [
  ['PROVIDER_AUTH_FAILED', 'NO_ACCESS'],
  ['PROVIDER_RATE_LIMITED', 'CAPACITY'],
]) {
  const error = { code, source: 'upstream', providerCode };
  const provider = providerFor(async function* () {
    yield { type: 'text_delta', delta: text };
    throw new MossError({
      ...error,
      message: 'Localized rejection',
      cause: new Error('do not forward'),
    });
  });
  await assert.rejects(chat(provider), error);
}

const fetchBefore = globalThis.fetch;
try {
  const http = providerFor(
    createHttpStreamFunction({
      providerLabel: 'offline',
      apiKey: 'offline',
      baseUrl: 'https://offline.invalid',
    })
  );
  let requests = 0;
  const tool = {
    tool_calls: [
      { index: 0, id: 'one', type: 'function', function: { name: 'observe', arguments: '{}' } },
    ],
  };
  const frame = (delta, finish_reason) =>
    'data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n';
  const event = (body) => new Response(body, { headers: { 'content-type': 'text/event-stream' } });
  for (const delta of [{ content: text }, tool]) {
    globalThis.fetch = async () => event(frame(delta));
    await assert.rejects(chat(http), interrupted);
    assert.equal(executions, 0);
  }
  for (const body of [
    frame({ content: text }, 'stop'),
    frame({ content: text }) + 'data: [DONE]\n\n',
  ]) {
    globalThis.fetch = async () => event(body);
    assert.equal((await chat(http)).response, text);
  }
  globalThis.fetch = async () =>
    Response.json({ choices: [{ message: { content: text }, finish_reason: 'stop' }] });
  assert.equal((await chat(http)).response, text);
  const replies = [
    frame(tool, 'tool_calls'),
    frame({ content: 'partial' }),
    frame({ content: 'complete' }, 'stop'),
  ];
  globalThis.fetch = async () => event(replies[requests++]);
  const result = await chat(http, {}, 1);
  assert.equal(result.response, 'complete');
  assert.equal(requests, 3);
  assert.equal(executions, 1);
  const controller = new AbortController();
  requests = 0;
  globalThis.fetch = async () => {
    requests++;
    controller.abort();
    return event(frame(tool));
  };
  const events = [];
  await assert.rejects(
    chat(http, { abortSignal: controller.signal, onEvent: (e) => events.push(e) }, 1),
    { code: 'USER_ABORTED' }
  );
  assert.equal(events.find((e) => e.type === 'done')?.result.stopReason, 'aborted_by_user');
  assert.equal(events.find((e) => e.type === 'error')?.errorDetails.code, 'USER_ABORTED');
  assert.equal(requests, 1);
  assert.equal(executions, 1);
} finally {
  globalThis.fetch = fetchBefore;
}
console.log(
  'PASS terminal events, typed interruptions, retry without tool replay and cancellation'
);
for (const entry of ['complete', 'stream']) {
  const provider = new PiAiLLMProvider({
    apiKey: 'offline',
    model: { id: 'offline', provider: 'custom', api: 'openai-completions' },
    streamFn: () => ({
      [Symbol.asyncIterator]() {
        return {
          next: async () => {
            throw Object.assign(new Error('Synthetic localized capacity rejection'), {
              code: 'context_length_exceeded',
              source: 'upstream',
              secret: 'DO_NOT_FORWARD',
            });
          },
        };
      },
    }),
  });
  const request = {
    model: 'offline',
    systemPrompt: '',
    messages: [{ role: 'user', content: 'Summarize.' }],
    maxTokens: 128,
  };
  await assert.rejects(
    entry === 'complete' ? provider.complete(request) : provider.stream(request, () => {}),
    (error) => {
      assert.equal(error.code, 'PROVIDER_CONTEXT_OVERFLOW');
      assert.equal(error.source, 'upstream');
      assert.equal(error.providerCode, 'context_length_exceeded');
      const serialized = JSON.stringify(mossErrorToOutcome(error));
      assert.doesNotMatch(serialized, /DO_NOT_FORWARD|secret|cause|stack/);
      const rebuilt = mossErrorFromOutcome(JSON.parse(serialized));
      assert.equal(rebuilt.code, error.code);
      assert.equal(rebuilt.source, error.source);
      assert.equal(rebuilt.providerCode, error.providerCode);
      assert.equal(
        classifyProviderError({ code: rebuilt.code, errorMessage: rebuilt.message }).category,
        'context_length_exceeded'
      );
      return true;
    }
  );
}
console.log(
  'PASS typed capacity identity survives complete/stream and JSON outcome without raw payloads'
);

const { processEvent } = await load('provider/pi-ai-stream-parser.js');
assert.throws(
  () =>
    processEvent(
      {
        type: 'error',
        error: {
          code: 'context_length_exceeded',
          errorMessage: 'Synthetic capacity error',
          source: 'gateway',
        },
      },
      [],
      (url) => url
    ),
  (error) => {
    assert.equal(error.code, 'PROVIDER_CONTEXT_OVERFLOW');
    assert.equal(error.source, 'gateway');
    assert.equal(error.providerCode, 'context_length_exceeded');
    return true;
  }
);

const textOnly = new PiAiLLMProvider({
  apiKey: 'offline',
  model: { id: 'offline', provider: 'custom', api: 'openai-completions' },
  streamFn: async function* () {
    yield { type: 'error', error: { errorMessage: 'context_length_exceeded' } };
  },
});
await assert.rejects(
  textOnly.stream(
    {
      model: 'offline',
      systemPrompt: '',
      messages: [{ role: 'user', content: 'synthetic' }],
      maxTokens: 128,
    },
    () => {}
  ),
  (error) => {
    assert.equal(error.code, 'PROVIDER_CONTEXT_OVERFLOW');
    assert.equal(error.providerCode, undefined);
    assert.equal(error.source, undefined);
    return true;
  }
);
