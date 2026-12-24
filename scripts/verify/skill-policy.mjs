#!/usr/bin/env node
/**
 * D11 inline skill policy probe — `model:` / `effort:` frontmatter is parsed,
 * recorded per run, and reported to the model. Uses an offline scripted provider.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { distResolve } from './lib/dist-resolve.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const load = (relative) => import(pathToFileURL(distResolve(root, relative)).href);
const { createSkillTool } = await load('core/skills/skill-tool.js');
const { loadSkillCatalog } = await load('core/skills/skill-registry.js');
const { SkillRun } = await load('core/skills/skill-run-policy.js');

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-policy-'));
const skillDir = path.join(workspace, '.moss/skills');
const writeSkill = (name, lines) => {
  fs.mkdirSync(path.join(skillDir, name), { recursive: true });
  fs.writeFileSync(path.join(skillDir, name, 'SKILL.md'), lines.join('\n'));
};
writeSkill('switched', [
  '---',
  'name: switched',
  'description: Switches model and effort',
  'model: cheap-model',
  'effort: low',
  '---',
  '',
  'SWITCHED-BODY',
  '',
]);
writeSkill('plain', ['---', 'name: plain', 'description: No policy', '---', '', 'PLAIN-BODY', '']);
writeSkill('badeffort', [
  '---',
  'name: badeffort',
  'description: Invalid effort',
  'effort: turbo',
  '---',
  '',
  'BAD-BODY',
  '',
]);

const skills = loadSkillCatalog([{ dir: skillDir, scope: 'workspace' }]);
const byName = Object.fromEntries(skills.map((skill) => [skill.name, skill]));
const tool = createSkillTool(() => skills);
const ctx = { workspaceDir: workspace, sessionKey: 'policy-run', runId: 'policy-run' };

const checks = [];
const check = async (name, fn) => {
  try {
    await fn();
    checks.push(`PASS ${name}`);
  } catch (err) {
    checks.push(`FAIL ${name}: ${err instanceof Error ? err.message : String(err)}`);
  }
};

await check('model and effort frontmatter are parsed', () => {
  assert.equal(byName.switched.model, 'cheap-model');
  assert.equal(byName.switched.effort, 'low');
});

await check('an invalid effort warns and is ignored', () => {
  assert.equal(byName.badeffort.effort, undefined);
  assert.ok(byName.badeffort.issues.some((issue) => issue.code === 'unknown-effort'));
});

await check('a policy stays local and plain skills leave it unchanged', async () => {
  const run = new SkillRun();
  const local = run.context(ctx);
  const output = await tool.execute({ name: 'switched' }, local);
  assert.match(
    output,
    /Skill policy active for the rest of this run: model cheap-model, effort low/
  );
  await tool.execute({ name: 'plain' }, local);
  assert.deepEqual(run.policy, { model: 'cheap-model', effort: 'low' });
  const other = new SkillRun();
  await tool.execute({ name: 'plain' }, other.context(ctx));
  assert.equal(other.policy, undefined);
});

await check('successive tool restrictions only narrow the run', () => {
  const run = new SkillRun();
  run.apply({ ...byName.plain, allowedTools: ['read_*'], disallowedTools: ['read_secrets'] });
  run.apply({ ...byName.switched, allowedTools: ['*'] });
  assert.ok(run.allows('read_file'));
  assert.ok(!run.allows('read_secrets'));
  assert.ok(!run.allows('write_file'));
  run.apply({ ...byName.plain, allowedTools: ['write_file'] });
  assert.ok(!run.allows('read_file'));
  assert.ok(!run.allows('write_file'));
  assert.ok(new SkillRun().allows('write_file'));
});

const { MossAgent, InMemorySessionStore } = await import('@rdk-moss/agent');
const catalog = (...manifests) => ({ manifests: () => manifests });
function makeAgent(
  complete = async () => {
    throw new Error('unexpected request');
  }
) {
  return new MossAgent({
    workspaceDir: workspace,
    sessionStore: new InMemorySessionStore(),
    model: 'host-model',
    domainPrompt: false,
    skills: catalog(byName.plain),
    llmProvider: {
      id: 'offline',
      displayName: 'offline',
      capabilities: { streaming: false },
      complete,
    },
  });
}

await check('replacement and removal affect the prompt, the tool and the last stats', async () => {
  const agent = makeAgent();
  try {
    const registered = agent.tools.get('skill');
    assert.match(agent.composeSystemPrompt().dynamic, /No policy/);
    agent.setSkillCatalog(catalog(byName.switched));
    assert.match(agent.composeSystemPrompt().dynamic, /Switches model/);
    assert.doesNotMatch(agent.composeSystemPrompt().dynamic, /No policy/);
    assert.match(await registered.execute({ name: 'switched' }, ctx), /SWITCHED-BODY/);
    assert.match(await registered.execute({ name: 'plain' }, ctx), /Unknown skill/);
    agent.setSkillCatalog(undefined);
    assert.equal(agent.tools.get('skill'), undefined);
    assert.equal(agent.skillCatalogStats(), undefined);
    assert.match(await registered.execute({ name: 'switched' }, ctx), /Unknown skill/);
  } finally {
    await agent.close();
  }
});

await check('removing a catalog leaves a host replacement in place', async () => {
  const agent = makeAgent();
  try {
    const host = { ...agent.tools.get('skill'), execute: async () => 'host' };
    agent.tools.replace(host);
    agent.setSkillCatalog(catalog(byName.switched));
    agent.setSkillCatalog(undefined);
    assert.equal(agent.tools.get('skill'), host);
  } finally {
    await agent.close();
  }
});

await check('one load per argument and run, with isolated overlapping runs', async () => {
  const fresh = createSkillTool(skills);
  const other = { ...ctx, runId: 'other' };
  const load = (context, args) => fresh.execute({ name: 'plain', args }, context);
  assert.match(await load(ctx, 'a'), /PLAIN-BODY/);
  assert.match(await load(other, 'a'), /PLAIN-BODY/);
  assert.match(await load(ctx, 'a'), /already loaded/);
  assert.match(await load(ctx, 'b'), /PLAIN-BODY/);
  assert.match(await load(ctx, 'a'), /already loaded/);
  assert.match(await load(other, 'a'), /already loaded/);
});

await check(
  'one fork is started for concurrent identical calls and failures can retry',
  async () => {
    const fork = createSkillTool([{ ...byName.plain, context: 'fork' }]);
    let starts = 0;
    const local = {
      ...ctx,
      spawnSubagent: async () => {
        starts++;
        if (starts === 1) throw new Error('start refused');
        return { runId: 'child', success: true, summary: 'done' };
      },
    };
    const activate = () => fork.execute({ name: 'plain' }, local);
    await assert.rejects(activate(), /start refused/);
    const [first, repeated] = await Promise.all([activate(), activate()]);
    assert.equal(starts, 2);
    assert.match(first, /forked sub-agent/);
    assert.match(repeated, /already loaded/);
  }
);

await check(
  'chats on one agent each load, deduplicate and apply policy independently',
  async () => {
    const requests = [];
    const agent = makeAgent(async (request) => {
      requests.push(structuredClone(request));
      if (requests.length % 3 === 0)
        return { stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] };
      return {
        stopReason: 'tool_use',
        content: [
          {
            type: 'tool_use',
            id: 'load-' + requests.length,
            name: 'skill',
            input: { name: 'switched' },
          },
        ],
      };
    });
    try {
      agent.setSkillCatalog(catalog({ ...byName.switched, allowedTools: ['skill'] }));
      agent.tools.register({
        name: 'other',
        description: 'other',
        inputSchema: { type: 'object', properties: {} },
        execute: async () => 'unused',
      });
      for (const session of ['first', 'second', 'first']) {
        const start = requests.length;
        await agent.chat(session, 'load twice', { maxTurns: 3 });
        const [initial, next, repeated] = requests.slice(start);
        assert.ok(initial.tools.some((t) => t.name === 'other'));
        assert.equal(initial.model, 'host-model');
        assert.match(JSON.stringify(next.messages.at(-1)), /SWITCHED-BODY/);
        assert.equal(next.model, 'cheap-model');
        assert.equal(
          next.tools.some((t) => t.name === 'other'),
          false
        );
        assert.match(JSON.stringify(repeated.messages.at(-1)), /already loaded/);
      }
    } finally {
      await agent.close();
    }
  }
);

await check('a tool removed by a skill stays unavailable later in the same batch', async () => {
  let next = false;
  let calls = 0;
  let receipt;
  const agent = makeAgent(async (request) => {
    if (next) {
      receipt = JSON.stringify(request.messages.at(-1));
      return { stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] };
    }
    next = true;
    return {
      stopReason: 'tool_use',
      content: [
        { type: 'tool_use', id: 'restrict', name: 'skill', input: { name: 'plain' } },
        { type: 'tool_use', id: 'denied', name: 'other', input: { action: 'test' } },
      ],
    };
  });
  try {
    agent.setSkillCatalog(catalog({ ...byName.plain, disallowedTools: ['other'] }));
    agent.tools.register({
      name: 'other',
      description: 'other',
      metadata: { sideEffectClass: 'runtime_state' },
      inputSchema: { type: 'object', properties: { action: { type: 'string' } } },
      execute: async () => {
        calls++;
        return 'done';
      },
    });
    await agent.chat('restricted', 'apply skill', { maxTurns: 2 });
    assert.equal(calls, 0);
    assert.match(receipt, /blocked by a skill/);
  } finally {
    await agent.close();
  }
});

for (const line of checks) console.log(`[skill-policy] ${line}`);
fs.rmSync(workspace, { recursive: true, force: true });
const failed = checks.filter((line) => line.startsWith('FAIL'));
if (failed.length > 0) {
  console.error(`[skill-policy] ${failed.length}/${checks.length} checks failed`);
  process.exit(1);
}
console.log(`[skill-policy] ${checks.length} checks passed`);
