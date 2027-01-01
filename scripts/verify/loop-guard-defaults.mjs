#!/usr/bin/env node
/**
 * Offline regression for the tool-loop-guard limits.
 *
 * Every limit is opt-in. With no MOSS_TOOL_LOOP_* variable set the guard lets
 * the model repeat a call, rerun a failing check, retry a URL and widen a
 * search; a run ends on its own turn and tool-call budgets. A host that sets a
 * limit gets the block and its reason back. What stays on without any variable
 * is checked here too: the two budgets for fresh observations.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { distResolve } from './lib/dist-resolve.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const load = (file) => import(pathToFileURL(distResolve(root, file)).href);
const { builtinTools } = await load('tools/builtin.js');
const { installToolClassifications } = await load('core/tools/tool-classes.js');
const { createToolLoopGuardState, recordToolLoopOutcome, shouldShortCircuitToolCall } = await load(
  'core/tools/tool-loop-guard.js'
);

installToolClassifications(builtinTools);

const { collectSurgicalEditPathKeys, formatToolLoopGuardMessage } = await load(
  'core/tools/tool-loop-guard.js'
);
for (const tool of [
  'device_exec',
  'device_file_read',
  'create_subagent',
  'load_skill',
  'read_file',
]) {
  for (const reason of [
    'identical input was already requested 3 time(s) in this user turn',
    tool + ' has failed 3 times',
    'exec timed out 3 time(s) in this user turn',
    'same check failed repeatedly (3×): npm test',
    'edit thrash on file.ts: 3 failed surgical edit(s) this turn',
  ]) {
    const message = formatToolLoopGuardMessage(reason, tool);
    assert.ok(message.includes(tool) && message.includes(reason));
    assert.match(message, /No new result was produced/);
    assert.doesNotMatch(message, /Never invent|Next:|Do NOT keep|exec_background/);
  }
}
assert.deepEqual(
  collectSurgicalEditPathKeys({
    path: 'ABC',
    file_path: 'abc',
    edits: [{ path: 'd' }, { path: 'ABC' }, null],
    patch: '*** Update File: x\n*** Add File: y\n*** Delete File: d',
  }),
  ['abc', 'd', 'x', 'y']
);
assert.deepEqual(collectSurgicalEditPathKeys({ patch: 'broken' }), ['patch:6:broken']);
const { createToolFailureGuard, MossAgent, InMemorySessionStore } =
  await import('../../dist/index.js');
// Without an explicit policy the observer needs no args and cannot veto a retry.
const observed = createToolFailureGuard();
const probe = {
  name: 'read',
  get input() {
    throw new Error('arguments inspected');
  },
};
for (let i = 1; i <= 5; i++) {
  assert.equal(observed.observe(probe, { outcome: 'error' }), i);
  assert.equal(observed.inspect(probe).blocked, undefined);
  assert.equal(observed.inspect(probe).warn, false);
}
for (const outcome of ['blocked', 'denied', 'replayed']) {
  assert.equal(observed.observe(probe, { outcome, isError: true }), undefined);
}
assert.equal(observed.inspect(probe).count, 5);
observed.observe(probe, { outcome: 'ok' });
assert.equal(observed.inspect(probe).count, 0);
const guard = createToolFailureGuard({ identicalLimit: 2, toolLimit: () => 3 });
const call = { name: 'fetch', input: { data: { b: 1, a: 2 } } };
const large = {
  name: 'edit_file',
  get input() {
    throw new Error('unexpected serialization');
  },
};
assert.equal(guard.inspect(large).count, 0);
assert.equal(guard.observe(call, { isError: true }), 1);
assert.equal(guard.inspect(large).identical, 0);
guard.observe({ name: 'fetch', input: { data: { a: 2, b: 1 } } }, { isError: true });
assert.equal(guard.inspect(call).blocked, 'identical');
assert.equal(guard.inspect({ name: 'fetch' }).blocked, undefined);
assert.equal(guard.observe({ name: 'fetch' }, { isError: true }), 3);
assert.equal(guard.observe(call, { aborted: { by: 'user' }, isError: true }), undefined);
for (const outcome of ['replayed', 'denied', 'blocked', 'suppressed'])
  assert.equal(guard.observe(call, { outcome, isError: true }), undefined);
assert.equal(guard.inspect(call).count, 3);
assert.equal(guard.inspect({ name: 'fetch' }).blocked, 'tool');
guard.observe({ name: 'other' }, { isError: false });
assert.equal(guard.inspect(call).count, 0);

const discoveryTool = builtinTools.find((tool) => tool.metadata?.classification?.discovery);
assert.ok(discoveryTool, 'a builtin tool declares the discovery classification');

const cases = [
  {
    name: 'identical input',
    env: { MOSS_TOOL_LOOP_IDENTICAL_LIMIT: '3' },
    tool: 'read_file',
    input: { path: 'src/a.ts' },
    prepare(state, tool, input) {
      for (let i = 0; i < 3; i += 1)
        assert.equal(shouldShortCircuitToolCall(state, tool, input), null);
    },
    reason: /^identical input was already requested 3 time\(s\) in this user turn/,
  },
  {
    name: 'same failing check',
    env: { MOSS_TOOL_LOOP_SAME_COMMAND_LIMIT: '3' },
    tool: 'exec',
    input: { command: 'npm test' },
    prepare(state, tool, input) {
      for (let i = 0; i < 3; i += 1)
        recordToolLoopOutcome(
          state,
          { toolName: tool, status: 'failed', exitCode: 1 },
          input,
          'timed out after 5000ms'
        );
    },
    reason: /^same check failed repeatedly \(3×\): npm test$/,
  },
  {
    name: 'tool fault',
    env: { MOSS_TOOL_LOOP_FAILURE_LIMIT: '3' },
    tool: 'exec',
    input: { command: 'npm run build' },
    prepare(state, tool) {
      for (let i = 0; i < 3; i += 1)
        recordToolLoopOutcome(
          state,
          { toolName: tool, status: 'timed_out' },
          { command: 'sleep 100' },
          'exit_code: 1'
        );
    },
    reason: /^exec timed out 3 time\(s\) in this user turn$/,
  },
  {
    name: 'discovery failure',
    env: { MOSS_TOOL_LOOP_DISCOVERY_FAILURE_LIMIT: '2' },
    tool: discoveryTool.name,
    input: { pattern: '**/*.ts', path: 'src' },
    prepare(state, tool, input) {
      for (let i = 0; i < 2; i += 1)
        recordToolLoopOutcome(state, { toolName: tool, status: 'failed' }, input, 'probe failed');
    },
    reason: new RegExp(`^${discoveryTool.name} has failed 2 time\\(s\\) in this user turn$`),
  },
  {
    name: 'web_fetch per URL',
    env: { MOSS_TOOL_LOOP_FAILURE_LIMIT: '3' },
    tool: 'web_fetch',
    input: { url: 'https://example.com/a' },
    prepare(state, tool, input) {
      for (let i = 0; i < 3; i += 1)
        recordToolLoopOutcome(state, { toolName: tool, status: 'failed' }, input, 'HTTP 500');
    },
    reason: /^web_fetch on https:\/\/example\.com\/a has failed 3 time\(s\) in this user turn$/,
  },
  {
    name: 'web_search variation',
    env: { MOSS_WEB_SEARCH_VARIATION_LIMIT: '6' },
    tool: 'web_search',
    input: { query: 'seventh angle' },
    prepare(state, tool) {
      for (let i = 0; i < 6; i += 1)
        assert.equal(shouldShortCircuitToolCall(state, tool, { query: `angle ${i}` }), null);
    },
    reason: /^web_search has already been called with 6 different queries in this user turn$/,
  },
];

for (const name of Object.keys(process.env)) {
  assert.ok(
    !/^MOSS_TOOL_LOOP_|^MOSS_WEB_SEARCH_VARIATION_LIMIT$/.test(name),
    `${name} is set in the probe environment`
  );
}

for (const item of cases) {
  {
    const state = createToolLoopGuardState();
    item.prepare(state, item.tool, item.input);
    assert.equal(
      shouldShortCircuitToolCall(state, item.tool, item.input),
      null,
      `${item.name}: no block without a host limit`
    );
  }
  for (const [name, value] of Object.entries(item.env)) process.env[name] = value;
  try {
    const state = createToolLoopGuardState();
    item.prepare(state, item.tool, item.input);
    assert.match(
      shouldShortCircuitToolCall(state, item.tool, item.input) ?? '',
      item.reason,
      `${item.name}: the host limit blocks with its reason`
    );
  } finally {
    for (const name of Object.keys(item.env)) delete process.env[name];
  }
  console.log(`[loop-guard-defaults] ok ${item.name}: off by default, blocks when set`);
}

process.env.MOSS_TOOL_LOOP_FAILURE_LIMIT = '2';
process.env.MOSS_TOOL_LOOP_SAME_COMMAND_LIMIT = '2';
try {
  const state = createToolLoopGuardState();
  const url = { url: 'https://example.com/a' };
  for (const text of ['web_fetch_error: HTTP 500', 'source: page\nhttp_ok: false']) {
    recordToolLoopOutcome(state, { toolName: 'web_fetch', status: 'succeeded' }, url, text);
  }
  assert.equal(shouldShortCircuitToolCall(state, 'web_fetch', url), null);
  const check = { command: 'npm test' };
  for (const status of ['cancelled', 'not_executed', 'denied', 'replayed']) {
    recordToolLoopOutcome(state, { toolName: 'exec', status }, check, 'timed out after 5000ms');
  }
  assert.equal(shouldShortCircuitToolCall(state, 'exec', check), null);
  const failed = { toolName: 'run_tests', status: 'failed', verification: 'failed' };
  recordToolLoopOutcome(state, failed, check, 'diagnostic A');
  recordToolLoopOutcome(state, failed, check, 'diagnostic B');
  assert.equal(shouldShortCircuitToolCall(state, 'run_tests', check), null);
  recordToolLoopOutcome(state, failed, check, 'diagnostic B');
  assert.match(shouldShortCircuitToolCall(state, 'run_tests', check), /same check failed/);
  assert.equal(shouldShortCircuitToolCall(state, 'run_tests', { file: 'other.js' }), null);
  recordToolLoopOutcome(
    state,
    { toolName: 'run_tests', status: 'succeeded' },
    check,
    'exit_code: 1'
  );
  assert.equal(shouldShortCircuitToolCall(state, 'run_tests', check), null);
  for (const exitCode of [126, 127]) {
    recordToolLoopOutcome(
      state,
      { toolName: 'exec', status: 'failed', exitCode },
      check,
      'exit_code: 1'
    );
  }
  assert.match(
    shouldShortCircuitToolCall(state, 'exec', { command: 'other' }),
    /exec has failed 2/
  );
} finally {
  delete process.env.MOSS_TOOL_LOOP_FAILURE_LIMIT;
  delete process.env.MOSS_TOOL_LOOP_SAME_COMMAND_LIMIT;
}

// A recency parameter describes a search. It does not reserve the rest of the run.
{
  const state = createToolLoopGuardState();
  const first = { query: 'launch date', recency: 'day' };
  assert.equal(shouldShortCircuitToolCall(state, 'web_search', first), null);
  recordToolLoopOutcome(state, { toolName: 'web_search', status: 'succeeded' }, first, 'done');
  assert.equal(
    shouldShortCircuitToolCall(state, 'web_search', { query: 'release notes', recency: 'week' }),
    null
  );
}
console.log('[loop-guard-defaults] ok recency leaves subsequent searches available');

// A bounded probe may repeat one signature 12 times; the 13th is over budget.
{
  const state = createToolLoopGuardState();
  const input = { kind: 'temperature' };
  for (let i = 0; i < 12; i += 1)
    assert.equal(
      shouldShortCircuitToolCall(state, 'device_probe', input, { freshObservation: true }),
      null
    );
  assert.match(
    shouldShortCircuitToolCall(state, 'device_probe', input, { freshObservation: true }) ?? '',
    /^identical input was already requested 12 time\(s\) in this user turn$/
  );
}
console.log('[loop-guard-defaults] ok fresh observation budget: 12 of one signature, then stopped');

{
  let requests = 0;
  let approvals = 0;
  let executions = 0;
  const agent = new MossAgent({
    domainPrompt: false,
    taskIntent: false,
    sessionStore: new InMemorySessionStore(),
    hooks: {
      async onBeforeToolExec() {
        approvals++;
        return { approved: true };
      },
    },
    llmProvider: {
      id: 'loop-check',
      displayName: 'loop-check',
      capabilities: { streaming: false },
      async complete() {
        if (++requests > 2)
          return { stopReason: 'end_turn', content: [{ type: 'text', text: 'Done.' }] };
        return {
          stopReason: 'tool_use',
          content: [{ type: 'tool_use', id: 'call-' + requests, name: 'observe', input: {} }],
        };
      },
    },
  });
  agent.tools.register({
    name: 'observe',
    description: 'Offline observation',
    metadata: { sideEffectClass: 'readonly', noReplay: true },
    inputSchema: { type: 'object', properties: {} },
    async execute() {
      executions++;
      return 'observed';
    },
  });
  process.env.MOSS_TOOL_LOOP_IDENTICAL_LIMIT = '1';
  try {
    const {
      toolResults: [actual, blocked],
    } = await agent.chat('guard', 'Observe twice.', { maxTurns: 4 });
    assert.equal(approvals, 1);
    assert.equal(executions, 1);
    assert.equal(actual.receipt.status, 'succeeded');
    assert.equal(blocked.outcome, 'blocked');
    assert.equal(blocked.receipt.status, 'not_executed');
    assert.equal(blocked.receipt.dispatched, false);
    assert.equal(blocked.receipt.errorCode, 'TOOL_LOOP_GUARD');
    assert.equal(blocked.error.message, blocked.content);
    assert.match(blocked.content, /identical input/);
  } finally {
    delete process.env.MOSS_TOOL_LOOP_IDENTICAL_LIMIT;
    await agent.close();
  }
}

// Independent reads can run together, but the same query must see a preceding
// write, even when the model emitted both calls in one response.
{
  const { registerBuiltinTools } = await load('tools/builtin.js');
  const workspaceDir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'moss-fresh-')));
  const file = 'a.txt';
  const search = ['search_code', { pattern: 'marker', glob: '*.txt' }];
  const paths = [
    ['search_files', { pattern: '*.txt' }],
    ['list_directory', { path: '.' }],
  ];
  const batches = [
    [['read_file', { path: file }], search, ...paths],
    [
      ['edit_file', { path: file, old_string: 'marker old', new_string: 'marker new' }],
      search,
      ['write_file', { path: 'b.txt', content: 'marker added' }],
    ],
    [search, ...paths],
  ];
  let turn = 0;
  const agent = new MossAgent({
    workspaceDir,
    sessionStore: new InMemorySessionStore(),
    baseSystemPrompt: 'Check the workspace after each change.',
    domainPrompt: false,
    llmProvider: {
      id: 'workspace-observations',
      displayName: 'Workspace observations',
      capabilities: { streaming: false },
      async complete() {
        const batch = batches[turn++];
        if (!batch)
          return { stopReason: 'end_turn', content: [{ type: 'text', text: 'Checked.' }] };
        return {
          stopReason: 'tool_use',
          content: batch.map(([name, input], index) => ({
            type: 'tool_use',
            id: `batch-${turn}-${index}`,
            name,
            input,
          })),
        };
      },
    },
  });
  try {
    registerBuiltinTools(agent);
    const source = path.join(workspaceDir, file);
    await fs.writeFile(source, 'marker old\n');
    const { toolResults } = await agent.chat('fresh', 'Edit a.txt and add b.txt.', { maxTurns: 6 });
    assert.equal(await fs.readFile(source, 'utf8'), 'marker new\n');
    assert.equal(await fs.readFile(path.join(workspaceDir, 'b.txt'), 'utf8'), 'marker added');
    assert.equal(toolResults.length, 10);
    for (const result of toolResults) assert.equal(result.isError, false, result.content);
    const texts = toolResults.map((result) => result.content);
    assert.match(texts[1], /marker old/);
    for (const initial of texts.slice(2, 4)) assert.doesNotMatch(initial, /b\.txt/);
    assert.match(texts[5], /marker new/, 'same-batch search must see the edit');
    assert.doesNotMatch(texts[5], /marker added/, 'later write must not race the search');
    assert.match(texts[7], /marker added/, 'next batch must see the new file content');
    for (const listing of texts.slice(8)) assert.match(listing, /b\.txt/);
    console.log('[loop-guard-defaults] ok fresh workspace queries within and across batches');
  } finally {
    await agent.close();
    await fs.rm(workspaceDir, { recursive: true, force: true });
  }
}
