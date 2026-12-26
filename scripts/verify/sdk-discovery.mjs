import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as sdk from '@rdk-moss/agent';

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'moss-discovery-')));
try {
  for (const name of ['checkout', 'private-check', 'release']) {
    const dir = path.join(root, name);
    await fs.mkdir(dir);
    await fs.writeFile(
      path.join(dir, 'SKILL.md'),
      `---
name: ${name}
description: Checkout payment testing
${name === 'release' ? 'disable-model-invocation: true' : ''}
---
BODY-${name}`
    );
  }
  const skills = sdk.loadSkillCatalog([{ dir: root, scope: 'workspace' }]);
  assert.equal(skills.length, 3);
  assert.doesNotMatch(sdk.renderModelCatalog(skills).text, /release/);
  const guide = {
    name: 'build-report',
    description: 'render tables',
    alias: 'publish',
    triggers: ['简报'],
  };
  const alias = { name: 'legacy', description: 'render tables', alias: 'build_report' };
  const hidden = { ...guide, modelInvocable: false };
  const entries = [alias, hidden, guide];
  assert.equal(sdk.resolveSkillReference('BUILD report', entries), guide);
  assert.equal(sdk.resolveSkillReference('publish', entries), guide);
  assert.equal(sdk.resolveSkillReference('publish', [hidden]), undefined);
  assert.equal(sdk.resolveSkillReference('build_report', [...entries, { ...guide }]), undefined);
  assert.equal(
    sdk.resolveSkillReference('publish', [guide, { ...alias, alias: 'publish' }]),
    undefined
  );
  assert.equal(sdk.resolveSkillReference('render tables', entries), undefined);
  assert.deepEqual(sdk.searchSkillCatalog('BUILD report', entries).slice(0, 2), [guide, alias]);
  assert.deepEqual(sdk.searchSkillCatalog('生成简报', entries), [guide]);
  assert.deepEqual(sdk.searchSkillCatalog('publish', entries), [guide]);
  assert.deepEqual(sdk.searchSkillCatalog('build-missing', entries), []);
  const noisy = {
    name: 'noisy',
    description: 'build',
    triggers: ['build', 'report', 'build report'],
  };
  assert.deepEqual(sdk.searchSkillCatalog('BUILD report', [noisy, ...entries]), [
    guide,
    alias,
    noisy,
  ]);
  assert.equal(sdk.searchSkillCatalog('please use build-report', [noisy, guide])[0], guide);
  const coding = { name: 'debug', description: 'constructor' };
  assert.deepEqual(sdk.searchSkillCatalog('constructor', [coding]), [coding]);
  assert.deepEqual(sdk.searchSkillCatalog('running', [{ name: 'test', description: 'run' }]), []);
  assert.deepEqual(
    sdk.searchSkillCatalog('computers', [{ name: 'compute', description: 'computation' }]),
    []
  );
  assert.deepEqual(sdk.searchSkillCatalog('部署', [{ name: 'deploy', description: 'deploy' }]), []);
  const bilingual = { name: 'capture', description: 'camera exposure' };
  assert.deepEqual(sdk.searchSkillCatalog('相机 曝光', [bilingual]), [bilingual]);
  assert.deepEqual(sdk.searchSkillCatalog('  ', entries), []);
  const many = Array.from({ length: 10 }, (_, i) => ({
    name: `build-${i}`,
    description: 'render tables',
  }));
  const matched = sdk.searchSkillCatalog('render tables', many);
  assert.deepEqual(matched, many);
  assert.deepEqual(
    sdk
      .matchTaskCapabilities('render tables', { skills: [...many, hidden] })
      .candidates.map((c) => c.name),
    matched.slice(0, 6).map((skill) => skill.name)
  );
  assert.deepEqual(sdk.matchTaskCapabilities('render tables', { skills: [hidden] }).candidates, []);
  assert.deepEqual(
    sdk.searchSkillCatalog('checkout', skills).map((skill) => skill.name),
    ['checkout', 'private-check']
  );
  const index = Array.from({ length: 12 }, (_, i) => ({
    name: `task-${String(i).padStart(2, '0')}`,
    description: 'D'.repeat(180),
    scope: 'user',
  }));
  index.push({ name: 'priority', scope: 'workspace', description: '' });
  index.push({ name: 'invisible', scope: 'bundled', description: 'SECRET', modelInvocable: false });
  const host = { loaderToolName: 'open_procedure', searchToolName: 'find_procedures' };
  const compact = sdk.renderModelCatalog(index, { ...host, budgetChars: 1200, detail: 'auto' });
  assert.ok(compact.text.includes('`open_procedure`'));
  assert.match(compact.text, /\n- priority\n- task-00: D{59}…/);
  assert.doesNotMatch(compact.text, /invisible|SECRET|D{60}/);
  assert.equal(compact.stats.skills, 13);
  assert.equal(compact.stats.omitted, 0);
  assert.equal(compact.text, sdk.renderModelCatalog(index, { ...host, detail: 'short' }).text);
  const names = sdk.renderModelCatalog(index, { ...host, detail: 'names' });
  assert.equal(names.stats.strategy, 'name-only');
  assert.doesNotMatch(names.text, /D{2}/);
  const tiny = sdk.renderModelCatalog(index, { ...host, budgetChars: 200, detail: 'names' });
  assert.ok(tiny.stats.renderedChars <= 200);
  assert.ok(tiny.stats.omitted > 0);
  assert.ok(tiny.text.includes('`find_procedures`'));
  assert.equal(
    tiny.stats.omitted + tiny.text.split('\n').filter((s) => s.startsWith('- ')).length,
    13
  );
  const requests = [];
  const calls = [];
  const provider = {
    id: 'catalog',
    displayName: 'catalog',
    capabilities: { streaming: false },
    async complete(request) {
      requests.push(request);
      const next = calls.shift();
      if (!next) return { stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] };
      return {
        stopReason: 'tool_use',
        content: [
          { type: 'tool_use', id: 'call-' + requests.length, name: next[0], input: next[1] },
        ],
      };
    },
  };
  const agent = new sdk.MossAgent({
    workspaceDir: root,
    sessionStore: new sdk.InMemorySessionStore(),
    llmProvider: provider,
    skills: { manifests: () => skills },
    skillFilter: (skill) => skill.name !== 'private-check',
    deferredToolGroups: { payment: ['checkout_total', 'checkout_secret'] },
    hooks: {
      async onBeforeToolExec({ sessionKey }) {
        return sessionKey === 'deny'
          ? { approved: false, reason: 'not enabled', denialClass: 'policy' }
          : { approved: true };
      },
    },
  });
  try {
    sdk.registerBuiltinTools(agent);
    for (const name of ['checkout_total', 'checkout_secret'])
      agent.tools.register({
        name,
        description: name,
        inputSchema: { type: 'object', properties: {} },
        metadata: { sideEffectClass: 'readonly' },
        async execute() {
          throw new Error('discovery must not execute tools');
        },
      });
    const toolFilter = ({ name }) => ['checkout_total', 'skill', 'tool_search'].includes(name);
    const discover = () => agent.discoverCapabilities('Checkout payment testing', { toolFilter });
    assert.deepEqual(discover().skills, ['checkout']);
    assert.deepEqual(
      discover().match.candidates.map((c) => c.name),
      ['checkout']
    );
    assert.deepEqual(discover().deferredGroups, { payment: ['checkout_total'] });
    assert.deepEqual(discover().offeredTools.sort(), ['skill', 'tool_search']);
    assert.deepEqual(
      agent.discoverCapabilities('checkout', { toolFilter: () => false }).skills,
      []
    );
    assert.doesNotMatch(agent.composeSystemPrompt().full, /private-check|BODY-release/);
    const sequence = [
      ['tool_search', { group: 'payment' }],
      ['skill', { name: 'checkout' }],
    ];
    const events = [];
    calls.push(...sequence);
    const denied = await agent.chat('deny', 'checkout', {
      toolFilter,
      onCapabilityExpansion: (event) => events.push(event),
    });
    assert.equal(denied.capabilityExpansions?.length ?? 0, 0);
    assert.deepEqual(events, []);
    calls.push(...sequence, ['skill', { name: 'private-check' }], ['skill', { name: 'release' }]);
    const loaded = await agent.chat('ok', 'checkout', {
      toolFilter,
      onCapabilityExpansion: (event) => events.push(event),
    });
    assert.deepEqual(
      events.map((e) => [e.kind, e.name]),
      [
        ['tool_group', 'payment'],
        ['skill', 'checkout'],
      ]
    );
    assert.deepEqual(events, loaded.capabilityExpansions);
    assert.deepEqual(events[0].tools, ['checkout_total']);
    assert.equal(events[1].mode, 'inline');
    assert(loaded.toolResults.some((r) => r.content.includes('BODY-checkout')));
    assert(loaded.toolResults.slice(-2).every((r) => r.isError));
    assert.doesNotMatch(
      JSON.stringify(requests),
      /BODY-private-check|BODY-release|checkout_secret/
    );
    assert(requests.at(-1).tools.some((t) => t.name === 'checkout_total'));
    assert.deepEqual(discover().deferredGroups, { payment: ['checkout_total'] });
    await agent.chat('no-catalog', 'hello', { toolFilter: () => false });
    assert.doesNotMatch(JSON.stringify(requests.at(-1)), /Checkout payment testing/);
    console.log('SDK discovery, host authorization, actual expansion and run isolation verified');
  } finally {
    await agent.close();
  }
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
