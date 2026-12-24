#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createAgent, InMemorySessionStore, registerBuiltinTools } from '@rdk-moss/agent';

const requests = [];
const provider = {
  id: 'scripted-tool-prompts',
  displayName: 'Scripted tool prompts',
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
    return { stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] };
  },
};

const agent = createAgent({
  llmProvider: provider,
  sessionStore: new InMemorySessionStore(),
  deferredToolGroups: { mesh: ['mesh_run', 'create_subagent', 'fan_out_subagents'] },
  revealTaskGroupOnIntent: false,
  baseSystemPrompt: 'BASE',
  domainPrompt: false,
  includeAgentBehaviorPrompt: false,
  includeLanguagePolicyPrompt: false,
  maxLLMRetries: 0,
});
registerBuiltinTools(agent);
const execute = async () => 'ok';
const inputSchema = { type: 'object', properties: {} };
agent.tools.register({
  name: 'host_direct',
  description: 'Direct host tool',
  inputSchema,
  metadata: {
    promptSnippet: 'Use host_direct for direct host work',
    promptGuidelines: ['Direct host calls are audited.'],
  },
  execute,
});
agent.tools.register({
  name: 'mesh_run',
  description: 'Deferred mesh tool',
  inputSchema,
  metadata: {
    promptSnippet: 'Use mesh_run for mesh work',
    promptGuidelines: ['Mesh calls are audited.'],
  },
  execute,
});
agent.tools.register({
  name: 'host_hidden',
  description: 'Hidden host tool',
  inputSchema,
  metadata: {
    hiddenFromModel: true,
    promptSnippet: 'HIDDEN_PROMPT_MARKER',
  },
  execute,
});

try {
  let offers = 0;
  await agent.chat('prompt-contributions', 'hello', {
    maxTurns: 3,
    toolFilter(tool) {
      if (tool.name === 'host_direct') offers++;
      return true;
    },
  });
  assert.equal(requests.length, 2);
  const first = requests[0].systemPrompt;
  assert.doesNotMatch(
    first,
    /Available sub-agent experts/,
    'do not advertise absent subagent tools'
  );
  assert.match(first, /Use host_direct for direct host work/);
  assert.match(first, /Direct host calls are audited\./);
  assert.equal(first.includes('Use mesh_run for mesh work'), false);
  assert.equal(first.includes('Mesh calls are audited.'), false);
  assert.equal(first.includes('HIDDEN_PROMPT_MARKER'), false);
  assert.match(first, /Before finishing, stop jobs you started/);
  assert.equal(first.split('After a successful file write or edit').length - 1, 1);
  const second = requests[1].systemPrompt;
  assert.match(second, /Available sub-agent experts/, 'discovery also reveals the expert catalog');
  assert.match(second, /Use mesh_run for mesh work/);
  assert.match(second, /Mesh calls are audited\./);
  assert.equal(second.includes('HIDDEN_PROMPT_MARKER'), false);
  assert.equal(
    offers,
    2 + requests.length,
    'setup, one offer per request, then revalidate for dispatch'
  );
  console.log('[tool-prompt-contributions] PASS direct, hidden, and reveal-on-next-call prompts');
} finally {
  await agent.close();
}
