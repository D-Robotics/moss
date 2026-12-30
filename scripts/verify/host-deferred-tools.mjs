#!/usr/bin/env node
import assert from 'node:assert/strict';
import {
  DEFAULT_DEFERRED_TOOL_GROUPS,
  DeferredToolOffer,
  InMemorySessionStore,
  createAgent,
  createToolSearchTool,
  registerBuiltinTools,
} from '@rdk-moss/agent';

let checks = 0;
function ok(name) {
  checks += 1;
  console.log(`[host-deferred-tools] ok ${name}`);
}

const offer = new DeferredToolOffer(
  { mesh: ['mesh_run'], task: ['task_define'] },
  { revealOnStart: ['task'] }
);
assert.equal(offer.isOffered('mesh_run'), false);
assert.equal(offer.isOffered('task_define'), true);
assert.equal(offer.isOffered('create_subagent'), true);
assert.match(offer.reveal('mesh'), /Loaded mesh tools: mesh_run/);
assert.equal(offer.isOffered('mesh_run'), true);
assert.equal(offer.isRevealed('mesh'), true);
assert.match(new DeferredToolOffer({ mesh: ['mesh_run'] }).reveal('missing'), /Groups: mesh/);
assert.throws(
  () => new DeferredToolOffer({ mesh: ['mesh_run'] }, { revealOnStart: ['missing'] }),
  /unknown tool group "missing"/
);
assert.throws(() => new DeferredToolOffer({ one: ['same'], two: ['same'] }), /assigned to both/);
ok('custom groups replace defaults and startup reveal is sticky');

const search = createToolSearchTool({ mesh: ['mesh_run'] });
const fresh = new DeferredToolOffer({ mesh: ['mesh_run'] });
assert.match(
  await search.execute(
    { query: 'MESH_RUN' },
    {
      revealDeferredTools: (group, query) => fresh.reveal(group, undefined, query),
    }
  ),
  /Loaded mesh tools/
);
assert.equal(fresh.isRevealed('mesh'), true);

const requests = [];
const provider = {
  id: 'scripted-deferred-host',
  displayName: 'Scripted deferred host',
  capabilities: { streaming: false },
  async complete(request) {
    requests.push(structuredClone(request));
    if (requests.length === 1) {
      return {
        stopReason: 'tool_use',
        content: [
          { type: 'tool_use', id: 'load-mesh', name: 'tool_search', input: { group: 'mesh' } },
        ],
      };
    }
    if (requests.length === 2) {
      return {
        stopReason: 'tool_use',
        content: [{ type: 'tool_use', id: 'run-mesh', name: 'mesh_run', input: {} }],
      };
    }
    return { stopReason: 'end_turn', content: [{ type: 'text', text: 'mesh finished' }] };
  },
};

const agent = createAgent({
  llmProvider: provider,
  sessionStore: new InMemorySessionStore(),
  deferredToolGroups: { ' mesh ': [' mesh_run '], task: ['task_define'] },
  revealOnStart: [' task '],
  revealTaskGroupOnIntent: false,
  domainPrompt: false,
  maxLLMRetries: 0,
});
registerBuiltinTools(agent);
let executions = 0;
agent.tools.register({
  name: 'mesh_run',
  description: 'Run the host mesh tool',
  inputSchema: { type: 'object', properties: {} },
  metadata: { sideEffectClass: 'readonly' },
  async execute() {
    executions++;
    return 'mesh output';
  },
});

try {
  const result = await agent.chat('deferred-host', '/goal run acceptance', { maxTurns: 4 });
  assert.equal(result.response, 'mesh finished');
  assert.equal(requests.length, 3);
  const names = (request) => request.tools.map((tool) => tool.name);
  assert.equal(names(requests[0]).includes('task_define'), true);
  assert.equal(names(requests[0]).includes('mesh_run'), false);
  assert.equal(names(requests[0]).includes('create_subagent'), true);
  const search = requests[0].tools.find((tool) => tool.name === 'tool_search');
  assert.deepEqual(search.input_schema.properties.group.enum, ['mesh', 'task']);
  assert.match(search.description, /mesh_run/);
  assert.equal(names(requests[1]).includes('mesh_run'), true);
  assert.equal(names(requests[2]).includes('mesh_run'), true);
  const history = await agent.config.sessionStore.loadMessages('deferred-host');
  assert.match(JSON.stringify(history), /mesh output/);
  ok('tool_search schema, reveal, and later model calls use host groups');

  // Repeat the same scripted calls in a filtered run. Model
  // requests for an excluded tool must not make it executable again.
  assert.equal(executions, 1);
  requests.length = 0;
  await agent.chat('deferred-disabled', 'no tools', { toolFilter: () => false, maxTurns: 4 });
  assert.equal(requests.length, 3);
  for (const request of requests) assert.equal(request.tools?.length ?? 0, 0);
  assert.equal(executions, 1);
  ok('a run filter excludes even previously revealed tools from declarations and execution');
} finally {
  await agent.close();
}

const missingRequests = [];
const missingProvider = {
  id: 'scripted-deferred-missing',
  displayName: 'Scripted deferred missing tool',
  capabilities: { streaming: false },
  async complete(request) {
    missingRequests.push(structuredClone(request));
    if (missingRequests.length === 1) {
      return {
        stopReason: 'tool_use',
        content: [{ type: 'tool_use', id: 'early-mesh', name: 'mesh_run', input: {} }],
      };
    }
    return { stopReason: 'end_turn', content: [{ type: 'text', text: 'stopped' }] };
  },
};
const missingAgent = createAgent({
  llmProvider: missingProvider,
  sessionStore: new InMemorySessionStore(),
  deferredToolGroups: { mesh: ['mesh_run'] },
  revealTaskGroupOnIntent: false,
  domainPrompt: false,
  maxLLMRetries: 0,
});
registerBuiltinTools(missingAgent);
missingAgent.tools.register({
  name: 'mesh_run',
  description: 'Run the host mesh tool',
  inputSchema: { type: 'object', properties: {} },
  metadata: { sideEffectClass: 'readonly' },
  async execute() {
    throw new Error('a deferred tool executed before reveal');
  },
});
try {
  await missingAgent.chat('deferred-missing', 'run mesh', { maxTurns: 2 });
  const history = await missingAgent.config.sessionStore.loadMessages('deferred-missing');
  assert.match(
    JSON.stringify(history),
    /Call tool_search with \{\\?"group\\?":\\?"mesh\\?"\} first/
  );
  ok('calling a hidden host tool names its configured group');
} finally {
  await missingAgent.close();
}

// Each fresh run starts with the coding surface. A load must execute against
// the same registry as the next provider request, including lean windows.
const optional = {
  web: ['web_search', 'web_fetch'],
  media: ['read_image', 'read_pdf'],
  background: ['exec_logs', 'exec_wait', 'exec_input', 'exec_stop'],
  review: ['review_changes'],
  checklist: ['todo_write'],
  diagnostics: ['diagnostics'],
  move: ['move_file'],
};
for (const [group, members] of Object.entries(optional)) {
  const seen = [];
  let calls = 0;
  const target = members[0];
  const client = createAgent({
    sessionStore: new InMemorySessionStore(),
    ...(group === 'media'
      ? { deferredToolGroups: { ...DEFAULT_DEFERRED_TOOL_GROUPS, mesh: ['mesh_run'] } }
      : {}),
    contextTokens: 32_000,
    llmProvider: {
      ...provider,
      async complete({ tools }) {
        seen.push(tools);
        const call =
          seen.length === 1
            ? ['tool_search', { group }]
            : seen.length === 2
              ? [target, {}]
              : seen.length === 3 && target === 'move_file'
                ? ['run_tests', { command: 'node --test move.test.js' }]
                : undefined;
        return call
          ? {
              stopReason: 'tool_use',
              content: [
                { type: 'tool_use', id: 'step-' + seen.length, name: call[0], input: call[1] },
              ],
            }
          : { stopReason: 'end_turn', content: [{ type: 'text', text: 'ok' }] };
      },
    },
  });
  registerBuiltinTools(client);
  client.tools.replace({
    name: target,
    description: 'Offline fixture',
    inputSchema: { type: 'object', properties: {} },
    metadata: { sideEffectClass: 'readonly' },
    async execute() {
      calls++;
      return 'observed';
    },
  });
  // The move fixture is a mutation even when stubbed. Verify that it
  // reached the selected implementation before admitting a final reply.
  if (target === 'move_file') {
    client.tools.replace({
      name: 'run_tests',
      description: 'Check the simulated move',
      metadata: { sideEffectClass: 'local_write' },
      inputSchema: { type: 'object', properties: { command: { type: 'string' } } },
      async execute(_input, context) {
        assert.ok(calls > 0);
        context.reportVerification(undefined, 'passed');
        return 'Move handler observed.';
      },
    });
  }
  try {
    await client.chat('one', 'hello', { maxTurns: 4 });
    const names = (index) => seen[index].map((t) => t.name);
    assert.ok(names(0).includes('read_file') && names(0).includes('exec'));
    for (const name of Object.values(optional).flat()) {
      assert.ok(!names(0).includes(name), name + ' paid up front');
      assert.equal(names(1).includes(name), members.includes(name), name);
    }
    assert.equal(calls, 1);
    assert.ok(
      seen[0]
        .find((t) => t.name === 'tool_search')
        .input_schema.properties.group.enum.includes(group)
    );
    seen.length = 0;
    await client.chat('one', 'hello', { maxTurns: 4 });
    assert.ok(!names(0).includes(target), 'loads do not persist across runs in one session');
    assert.ok(names(1).includes(target), 'replaying old search output would omit the schema');
    await client.chat('two', 'hello', {
      taskFlow: false,
      toolFilter: (t) => !members.includes(t.name),
    });
    const search = seen.at(-1).find((t) => t.name === 'tool_search');
    assert.ok(!search.input_schema.properties.group.enum.includes(group));
    assert.ok(!search.input_schema.properties.group.enum.includes('task'));
    await client.chat('three', 'hello');
    assert.ok(
      !seen.at(-1).some((t) => t.name === target),
      'another session inherited an expanded group'
    );
    await client.chat('specific', 'hello', { toolFilter: (t) => t.name === target });
    assert.deepEqual(
      (seen.at(-1) ?? []).map((t) => t.name),
      [target],
      'explicit host scope must not strand the only allowed tool'
    );
    ok(group + ' can be discovered, executed, filtered and isolated');
  } finally {
    await client.close();
  }
}

const automatic = createAgent({
  llmProvider: provider,
  sessionStore: new InMemorySessionStore(),
  reviewMode: 'auto',
});
try {
  registerBuiltinTools(automatic);
  const names = automatic.offeredTools().map((t) => t.name);
  assert.ok(names.includes('review_changes'));
  assert.ok(!names.includes('todo_write'));
  ok('mandatory review never spends a round on discovery');
} finally {
  await automatic.close();
}

console.log(`[host-deferred-tools] PASS (${checks} checks)`);
