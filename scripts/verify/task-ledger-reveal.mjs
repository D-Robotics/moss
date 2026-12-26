#!/usr/bin/env node
/**
 * Deterministic probe for task-ledger deferral (backlog B05, task group).
 *
 * The six Task OS tools define the vocabulary of a verifiable-task run, but a
 * plain fix never calls them; they used to occupy every headless prompt. They
 * are now a deferred group revealed by task commands, an existing ledger, or an
 * explicit host task flow.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { distResolve } from './lib/dist-resolve.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const load = (relative) => import(pathToFileURL(distResolve(root, relative)).href);
const deferred = await load('core/tools/deferred-tool-offer.js');

let checks = 0;
function ok(name) {
  checks += 1;
  console.log(`[task-ledger-reveal] ok ${name}`);
}

const TASK = [
  'task_define',
  'task_acceptance',
  'task_plan_update',
  'record_evidence',
  'record_failure',
  'record_repair',
];

// ── 1. Group registration ─────────────────────────────────────────────────

assert.deepEqual([...deferred.TASK_DEFERRED_TOOLS], TASK);
for (const name of TASK) {
  assert.equal(deferred.isDeferredToolName(name), true, `${name} is deferred`);
  assert.equal(deferred.deferredGroupFor(name), 'task');
}
assert.deepEqual([...deferred.deferredToolGroupNames()].sort(), [
  'background',
  'checklist',
  'diagnostics',
  'media',
  'move',
  'review',
  'subagent',
  'task',
  'web',
]);
ok('the six Task OS tools are one deferred group');

// ── 2. Offer state and reveal note ────────────────────────────────────────

const offer = new deferred.DeferredToolOffer();
for (const name of TASK) assert.equal(offer.isOffered(name), false);
assert.equal(offer.isOffered('read_file'), true);
const note = offer.reveal('task');
assert.match(note, /Loaded task tools: task_define, task_acceptance/);
assert.match(note, /machine-checkable acceptance criteria/);
assert.match(note, /no evidence means not done/);
for (const name of TASK) assert.equal(offer.isOffered(name), true);
assert.equal(offer.isRevealed('subagent'), false);
for (const [name, group] of [
  ['diagnostics', 'diagnostics'],
  ['move_file', 'move'],
]) {
  assert.equal(deferred.deferredGroupFor(name), group);
  assert.equal(offer.isOffered(name), false);
}
ok('revealing task does not reveal sub-agent tools, and the note teaches the contract');

const restricted = new deferred.DeferredToolOffer();
assert.doesNotMatch(
  restricted.reveal('subagent', (name) => name === 'subagent_status'),
  /create_subagent|fan_out_subagents/
);
assert.doesNotMatch(
  restricted.reveal('task', (name) => name === 'task_define'),
  /task_acceptance|record_evidence/
);
const unknown = new deferred.DeferredToolOffer().reveal('nope');
assert.match(unknown, /unknown tool group "nope"/);
assert.match(unknown, /subagent, task/);
ok('an unknown group lists the real groups');

// Wording alone must not change the first request or reveal a sticky group.
const { MossAgent, InMemorySessionStore, registerBuiltinTools } =
  await import('../../dist/index.js');
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-task-ledger-'));
const offers = [];
const agent = new MossAgent({
  workspaceDir: dir,
  sessionStore: new InMemorySessionStore(),
  llmProvider: {
    id: 'offline',
    displayName: 'Offline',
    capabilities: { streaming: false },
    async complete({ tools }) {
      offers.push(tools.map(({ name }) => name).sort());
      return { stopReason: 'end_turn', content: [{ type: 'text', text: 'ok' }] };
    },
  },
});
try {
  registerBuiltinTools(agent);
  const prompts = [
    'Review the UI',
    'Review the task evidence UI',
    '请分析目标识别和任务调度模块',
    'Describe the /goal command',
  ];
  for (const message of prompts) await agent.chat('task-probe', message);
  assert.ok(offers[0].includes('tool_search'));
  assert.ok(!offers[0].includes('task_define'));
  for (const offer of offers.slice(1)) assert.deepEqual(offer, offers[0]);
  for (const message of prompts) assert.equal(deferred.messageRequestsTaskLedger(message), false);
  for (const command of ['/goal test', '  /task status', '/task'])
    assert.equal(deferred.messageRequestsTaskLedger(command), true);
  await agent.chat('task-probe', '/goal verify');
  assert.ok(offers.at(-1).includes('task_define'));
  ok('ordinary wording keeps the same tools and explicit task commands reveal the group');

  assert.equal(deferred.workspaceHasTaskLedger(dir), false);
  await fs.mkdir(path.join(dir, '.moss'), { recursive: true });
  await fs.writeFile(path.join(dir, '.moss', 'tasks.jsonl'), '');
  assert.equal(deferred.workspaceHasTaskLedger(dir), false, 'an empty ledger is not intent');
  await fs.writeFile(path.join(dir, '.moss', 'tasks.jsonl'), '{"taskId":"t1"}\n');
  assert.equal(deferred.workspaceHasTaskLedger(dir), true);
  ok('an existing non-empty ledger reveals the group on the next run');
} finally {
  await agent.close();
  await fs.rm(dir, { recursive: true, force: true });
}

console.log(`[task-ledger-reveal] PASS (${checks} checks)`);
