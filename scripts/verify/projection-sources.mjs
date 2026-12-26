import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { MossAgent } from '../../packages/core/dist/agent/moss-agent.js';
import {
  readContextToolEvidence,
  VersionedContextPipeline,
} from '../../packages/core/dist/session/versioned-context.js';
import { VersionedSessionStore } from '../../packages/core/dist/session/versioned-session-store.js';

const marker = 'P06_MIDDLE_RECEIPT';
const call = {
  type: 'tool_use',
  id: 'read-1',
  name: 'read_file',
  input: { path: 'README.md', offset: 25 },
};
const size = (value) => Buffer.byteLength(JSON.stringify(value));

export async function createProjectionFixture(dir, count) {
  const messages = Array.from({ length: count }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: i % 2 ? 'Observation ' + i : 'Inspect step ' + i,
  }));
  messages[1].content = [structuredClone(call)];
  messages[2].content = [
    {
      type: 'tool_result',
      tool_use_id: call.id,
      is_error: false,
      content: 'head '.repeat(500) + marker + ' tail'.repeat(500),
    },
  ];
  const input = {
    sessionKey: 'projection-' + count,
    window: 1_000_000,
    output: 1024,
    minOutput: 1024,
    signal: new AbortController().signal,
    policyKey: 'offline',
    measure: size,
    skipModelSummary: true,
    summarize: async () => '[]',
  };
  const store = new VersionedSessionStore(path.join(dir, input.sessionKey + '.sqlite'));
  try {
    await store.seedIfEmpty(input.sessionKey, messages);
    return { store, pipeline: new VersionedContextPipeline(store), input, messages };
  } catch (error) {
    store.close();
    throw error;
  }
}

// This standalone probe runs serially. Count exact, distinct fixture bodies only.
// The counters are diagnostics, never pass criteria or estimated cache hits.
async function observe(bodies, run) {
  const parse = JSON.parse;
  const seen = new Set();
  let parsed = 0;
  let bytes = 0;
  JSON.parse = function (body, ...rest) {
    if (bodies.has(body)) {
      seen.add(body);
      parsed++;
      bytes += Buffer.byteLength(body);
    }
    return parse(body, ...rest);
  };
  try {
    const value = await run();
    return { value, counts: { parsed, bytes, distinct: seen.size, repeated: parsed - seen.size } };
  } finally {
    JSON.parse = parse;
  }
}

async function sdkRequest(dir, fixture, bodies) {
  const { store, input } = fixture;
  const requests = [];
  const agent = new MossAgent({
    sessionStore: store,
    workspaceDir: dir,
    domainPrompt: false,
    taskIntent: false,
    model: 'offline',
    contextTokens: input.window,
    maxTokens: input.output,
    llmProvider: {
      id: 'offline',
      displayName: 'offline',
      capabilities: { streaming: false },
      async complete({ messages }) {
        requests.push(structuredClone(messages));
        return { stopReason: 'end_turn', content: [{ type: 'text', text: 'observed' }] };
      },
    },
  });
  try {
    const { value, counts } = await observe(bodies, () =>
      agent.chat(input.sessionKey, 'Check the last receipt.')
    );
    assert.equal(value.response, 'observed');
    assert.equal(requests.length, 1);
    const [request] = requests;
    // The SDK normalizes assistant prose into text blocks before dispatch.
    const expected = fixture.messages.map((m) =>
      m.role === 'assistant' && typeof m.content === 'string'
        ? { role: m.role, content: [{ type: 'text', text: m.content }] }
        : m
    );
    expected.push({ role: 'user', content: 'Check the last receipt.' });
    assert.deepEqual(request, expected);
    return {
      ...counts,
      calls: requests.length,
      requestMessages: request.length,
      requestMessageBytes: size(request),
    };
  } finally {
    await agent.close();
  }
}

async function checkTransitions({ store, pipeline, input, messages }, baseline) {
  const key = input.sessionKey;
  const writer = new VersionedSessionStore(store.databasePath);
  const prepare = () => pipeline.prepare(input);
  try {
    // An external append, dispatch and settlement all leave the revision unchanged.
    await writer.appendMessage(key, { role: 'user', content: 'Inspect updated requirements.' });
    const appended = await prepare();
    assert.equal(appended.revision, baseline.revision);
    assert.equal(appended.messages.at(-1).content, 'Inspect updated requirements.');
    assert.deepEqual(appended.sourceIds.slice(0, -1), baseline.sourceIds);
    const settle = writer.registerInvocation(
      key,
      'pending-write',
      appended.revision,
      'write_file',
      true,
      () => {}
    );
    const pending = await prepare();
    assert.equal(pending.revision, appended.revision);
    assert.match(JSON.stringify(pending.messages), /pending-write/);
    settle();
    assert.deepEqual(await prepare(), appended);
    const targetId = baseline.sourceIds.at(-1);
    await writer.correct(key, { id: 'fix', targetId, text: 'The receipt is incomplete.' });
    const corrected = await prepare();
    assert(!corrected.sourceIds.includes(targetId));
    assert(!corrected.messages.some((m) => m.content === messages.at(-1).content));
    assert.match(JSON.stringify(corrected.messages), /The receipt is incomplete/);
    const compact = await pipeline.prepare({ ...input, force: true, skipModelSummary: false });
    assert(compact.stages.includes('S5'));
    const replay = await prepare();
    assert(replay.stages.includes('S4'));
    assert.deepEqual(replay.messages, compact.messages);
    assert.deepEqual(replay.sourceIds, compact.sourceIds);
    const sourceId = baseline.sourceIds[2];
    assert(compact.sourceIds.includes(sourceId));
    assert.doesNotMatch(JSON.stringify(compact.messages), /P06_MIDDLE_RECEIPT/);
    assert.match(
      readContextToolEvidence(store.snapshot(key), { sourceId, match: marker }).text,
      /P06_MIDDLE_RECEIPT/
    );
    assert.equal(await writer.rewind(key, 1), messages.length);
    assert.deepEqual((await prepare()).sourceIds, [baseline.sourceIds[0]]);
    assert.equal(readContextToolEvidence(store.snapshot(key), { sourceId }), null);
    await writer.enterContextScope(key, 'new-scope', { boundaryMessage: 'Fresh context.' });
    const fresh = await prepare();
    assert.deepEqual(
      fresh.messages.map((m) => m.content),
      ['Fresh context.']
    );
    assert(!fresh.sourceIds.some((id) => baseline.sourceIds.includes(id)));
  } finally {
    writer.close();
  }
}

async function check(dir, count) {
  const fixture = await createProjectionFixture(dir, count);
  const { store, pipeline, input, messages } = fixture;
  try {
    const bodies = new Set(messages.map((message) => JSON.stringify(message)));
    assert.equal(bodies.size, count);
    const first = await observe(bodies, () => pipeline.prepare(input));
    const baseline = structuredClone(first.value);
    const source = store.snapshot(input.sessionKey).messages;
    assert.equal(source.length, count);
    assert.deepEqual(
      baseline.sourceIds,
      source.map((s) => s.id)
    );
    assert.deepEqual(
      baseline.messages,
      messages.map((m, i) => ({ ...m, timestamp: source[i].ordinal }))
    );
    // Returned content belongs to the caller. Reuse must not propagate its mutations.
    first.value.messages[1].content[0].input.offset = -1;
    const next = await observe(bodies, () => pipeline.prepare(input));
    assert.deepEqual(next.value, baseline);
    const sdk = await sdkRequest(dir, fixture, bodies);
    assert.equal(await store.rewind(input.sessionKey, count), 2);
    const restored = await pipeline.prepare(input);
    assert.deepEqual(restored.sourceIds, baseline.sourceIds);
    await checkTransitions(fixture, restored);
    console.log(JSON.stringify({ active: count, first: first.counts, next: next.counts, sdk }));
  } finally {
    store.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'moss-projection-')));
  try {
    for (const count of [50, 500, 5000]) await check(dir, count);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}
