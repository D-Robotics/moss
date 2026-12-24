#!/usr/bin/env node
import assert from 'node:assert/strict';
import {
  DeferredToolOffer,
  InMemorySessionStore,
  createAgent,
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

  // Repeat the same scripted calls after a successful sticky reveal. Model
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

console.log(`[host-deferred-tools] PASS (${checks} checks)`);
