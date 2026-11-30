#!/usr/bin/env node
/**
 * Session tree read-model probe.
 *
 * Parentage is recorded at the storage boundary, so a reload or a branch copy
 * must keep the real tree instead of re-deriving it from array order. Covers
 * the in-memory store, JSONL restart, SQLite (versioned) restart, multiple
 * forks from one message, and branch write isolation.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '../..');
const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);
const sdk = await load('dist/index.js');
const {
  buildSessionTree,
  forkSession,
  InMemorySessionStore,
  JsonlSessionStore,
  loadSessionTree,
  VersionedSessionStore,
} = sdk;

let checks = 0;
function ok(name) {
  checks += 1;
  console.log(`[session-tree] ok ${name}`);
}

const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-session-tree-'));
const user = (text) => ({ role: 'user', content: text });
const assistant = (text) => ({ role: 'assistant', content: text });

async function appendAll(store, key, messages) {
  for (const message of messages) await store.appendMessage(key, message);
}

try {
  // ── in-memory parentage comes from the storage boundary, not array order ──
  const memory = new InMemorySessionStore();
  await appendAll(memory, 'linear', [user('u1'), assistant('a1'), user('u2')]);
  const linear = await loadSessionTree(memory, 'linear');
  const ids = (await memory.loadMessageEntries('linear')).map((entry) => entry.id);
  assert.equal(linear.nodes.length, 3);
  assert.deepEqual([...linear.roots], [ids[0]]);
  assert.deepEqual([...linear.pathTo(ids[2])], ids);
  assert.deepEqual([...linear.descendantsOf(ids[0])], [ids[1], ids[2]]);
  assert.deepEqual([...linear.descendantsOf(ids[2])], []);
  const entries = await memory.loadMessageEntries('linear');
  assert.deepEqual(
    entries.map((entry) => entry.parentMessageId),
    [null, ids[0], ids[1]]
  );
  ok('in-memory appends record a linear tree');

  // ── legacy sessions without parentage fall back to array order ──
  const legacy = buildSessionTree([
    { id: 'm1', message: user('one') },
    { id: 'm2', message: assistant('two') },
    { id: 'm3', message: user('three') },
  ]);
  assert.deepEqual([...legacy.roots], ['m1']);
  assert.deepEqual([...legacy.pathTo('m3')], ['m1', 'm2', 'm3']);
  assert.deepEqual([...legacy.descendantsOf('m1')], ['m2', 'm3']);
  ok('legacy sessions keep a linear tree');

  // ── explicit parentage can describe a real branch ──
  const branched = buildSessionTree([
    { id: 'a', parentMessageId: null, message: user('root') },
    { id: 'b', parentMessageId: 'a', message: assistant('one') },
    { id: 'c', parentMessageId: 'a', message: assistant('two') },
  ]);
  assert.deepEqual([...branched.roots], ['a']);
  assert.deepEqual([...branched.pathTo('b')], ['a', 'b']);
  assert.deepEqual([...branched.pathTo('c')], ['a', 'c']);
  assert.deepEqual([...branched.descendantsOf('a')], ['b', 'c']);
  ok('recorded parentage keeps two children of one message');

  // ── JSONL: parentage survives a restart ──
  const jsonlDir = path.join(workspace, 'jsonl');
  const jsonl = new JsonlSessionStore({ dir: jsonlDir });
  await appendAll(jsonl, 'restart', [user('u1'), assistant('a1'), user('u2')]);
  const jsonlIds = (await jsonl.loadMessageEntries('restart')).map((entry) => entry.id);
  const reopened = new JsonlSessionStore({ dir: jsonlDir });
  const jsonlTree = await loadSessionTree(reopened, 'restart');
  assert.deepEqual([...jsonlTree.pathTo(jsonlIds[2])], jsonlIds);
  assert.equal(reopened.loadMessageEntries !== undefined, true);
  ok('JSONL parentage survives a restart');

  // ── forks from one message: same prefix, isolated branch writes ──
  const source = new JsonlSessionStore({ dir: path.join(workspace, 'forks') });
  await appendAll(source, 'source', [user('u1'), assistant('a1'), user('u2')]);
  const sourceEntries = await source.loadMessageEntries('source');
  const forkPoint = sourceEntries[1].id;
  const branchA = (
    await forkSession({ sessionStore: source, sessionKey: 'source', atMessageId: forkPoint })
  ).sessionKey;
  const branchB = (
    await forkSession({ sessionStore: source, sessionKey: 'source', atMessageId: forkPoint })
  ).sessionKey;
  const treeA = await loadSessionTree(source, branchA);
  const treeB = await loadSessionTree(source, branchB);
  assert.deepEqual([...treeA.pathTo(forkPoint)], [sourceEntries[0].id, forkPoint]);
  assert.deepEqual([...treeA.pathTo(forkPoint)], [...treeB.pathTo(forkPoint)]);
  await source.appendMessage(branchA, assistant('branch-a'));
  await source.appendMessage(branchB, assistant('branch-b'));
  const branchAEntries = await source.loadMessageEntries(branchA);
  const branchBEntries = await source.loadMessageEntries(branchB);
  assert.equal(branchAEntries.length, 3);
  assert.equal(branchBEntries.length, 3);
  assert.equal((await source.loadMessageEntries('source')).length, 3);
  assert.equal(branchAEntries[2].parentMessageId, forkPoint);
  assert.notEqual(branchAEntries[2].message.content, branchBEntries[2].message.content);
  ok('multiple forks from one message stay independent');

  // ── SQLite (versioned): parentage survives a restart and a fork ──
  const databasePath = path.join(workspace, 'versioned.sqlite');
  const versioned = new VersionedSessionStore(databasePath);
  await appendAll(versioned, 'v1', [user('u1'), assistant('a1'), user('u2')]);
  const versionedIds = (await versioned.loadMessageEntries('v1')).map((entry) => entry.id);
  versioned.close();
  const reopenedVersioned = new VersionedSessionStore(databasePath);
  const versionedTree = await loadSessionTree(reopenedVersioned, 'v1');
  assert.deepEqual([...versionedTree.pathTo(versionedIds[2])], versionedIds);
  const versionedForkPoint = versionedIds[1];
  const versionedBranch = (
    await forkSession({
      sessionStore: reopenedVersioned,
      sessionKey: 'v1',
      atMessageId: versionedForkPoint,
    })
  ).sessionKey;
  await reopenedVersioned.appendMessage(versionedBranch, assistant('branch'));
  const versionedBranchEntries = await reopenedVersioned.loadMessageEntries(versionedBranch);
  assert.equal(versionedBranchEntries[2].parentMessageId, versionedForkPoint);
  reopenedVersioned.close();
  const reopenedAgain = new VersionedSessionStore(databasePath);
  const branchTree = await loadSessionTree(reopenedAgain, versionedBranch);
  assert.deepEqual(
    [...branchTree.pathTo(versionedBranchEntries[2].id)],
    [versionedIds[0], versionedForkPoint, versionedBranchEntries[2].id]
  );
  reopenedAgain.close();
  ok('SQLite parentage survives a restart and a fork');

  // ── a custom store without message identity still yields a linear tree ──
  const bareStore = {
    messages: [user('u1'), assistant('a1')],
    async loadMessages() {
      return [...this.messages];
    },
    async appendMessage() {},
    async replaceMessages() {},
    async listSessions() {
      return [];
    },
    async deleteSession() {},
    async exists() {
      return true;
    },
  };
  const bareTree = await loadSessionTree(bareStore, 'bare');
  assert.deepEqual([...bareTree.roots], ['message-1']);
  assert.deepEqual([...bareTree.descendantsOf('message-1')], ['message-2']);
  ok('custom stores without identity get compatibility IDs');

  // ── invalid IDs are rejected instead of silently resolving ──
  assert.throws(
    () =>
      buildSessionTree([
        { id: 'a', message: user('x') },
        { id: 'a', message: user('y') },
      ]),
    (error) => error.code === 'SESSION_PERSIST_FAILED'
  );
  assert.throws(
    () => buildSessionTree([{ id: 'a', parentMessageId: null, message: user('x') }]).pathTo('nope'),
    (error) => error.code === 'USER_INPUT_INVALID'
  );
  ok('duplicate and unknown IDs are rejected');
} finally {
  await fs.rm(workspace, { recursive: true, force: true });
}

console.log(`[session-tree] PASS (${checks} checks)`);
