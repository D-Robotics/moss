import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { MossAgent } from '../../packages/core/dist/agent/moss-agent.js';
import { VersionedSessionStore } from '../../packages/core/dist/session/versioned-session-store.js';
import { pendingToolInMessages } from '../../packages/core/dist/tools/tool-suspension.js';

const tool = (id) => ({
  role: 'assistant',
  content: [
    {
      type: 'tool_use',
      id,
      name: 'wait',
      input: {},
      continuation: { continuationId: 'resume-' + id, payload: { kind: 'check' } },
    },
  ],
});
const done = (id) => ({
  role: 'user',
  content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }],
});
const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'moss-pending-')));
const file = path.join(dir, 'projection.sqlite');
const imported = 'from-legacy';
const store = new VersionedSessionStore(file, {
  loadMessages: async (key) => (key === imported ? [tool('old')] : []),
});
const writer = new VersionedSessionStore(file);
const agent = new MossAgent({
  sessionStore: store,
  workspaceDir: dir,
  domainPrompt: false,
  taskIntent: false,
  llmProvider: {
    id: 'offline',
    displayName: 'offline',
    capabilities: { streaming: false },
    async complete() {
      assert.fail('a pending call must block model dispatch');
    },
  },
});
const key = 'main';
const ordinary = { role: 'user', content: 'Read file' };
const check = async (session, id) => {
  const actual = await agent.getPendingTool(session);
  assert.equal(actual?.toolCallId, id);
  assert.deepEqual(actual, pendingToolInMessages(await store.loadMessages(session)));
};
try {
  await check(imported, 'old');
  // Reopen a pre-index database containing a suspended call. Existing rows
  // must participate immediately, before a subsequent append or update.
  store.close();
  const previous = new DatabaseSync(file);
  try {
    previous.exec('DROP INDEX IF EXISTS suspended_candidates');
  } finally {
    previous.close();
  }
  await check(imported, 'old');
  await check(key, undefined);
  await writer.appendMessage(key, ordinary);
  const revision = store.revision(key);
  await writer.appendMessage(key, tool('one'));
  assert.equal(store.revision(key), revision);
  await check(key, 'one');
  await assert.rejects(agent.chat(key, 'new request'), /suspended tool/);
  await writer.appendMessage(key, tool('two'));
  await writer.appendMessage(key, done('one'));
  await check(key, 'two');
  await writer.appendMessage(key, done('two'));
  await check(key, undefined);
  await writer.rewind(key, 4);
  await check(key, 'two');
  const replacement = [{ role: 'user', content: 'Other root' }, tool('overlay')];
  await writer.replaceMessages(key, replacement, {
    messageIds: ['other', 'overlay'],
    parentMessageIds: [null, null],
  });
  await check(key, 'overlay');
  const replacedRevision = store.revision(key);
  await writer.appendMessageOnce(key, 'settled', done('overlay'));
  await check(key, undefined);
  await writer.appendMessageOnce(key, 'suffix', tool('suffix'));
  assert.equal(store.revision(key), replacedRevision);
  await check(key, 'suffix');
  const snapshot = await store.loadDeliverySnapshot(key);
  assert.deepEqual(snapshot.messages, [...replacement, done('overlay'), tool('suffix')]);
  assert.deepEqual(snapshot.messageIds, ['other', 'overlay', 'settled', 'suffix']);
  assert.deepEqual(snapshot.parentMessageIds, [null, null, 'overlay', 'settled']);
  assert.deepEqual(snapshot.deliveryIds.toSorted(), ['settled', 'suffix']);
  const clean = 'no-continuation';
  await writer.appendMessage(clean, ordinary);
  const settle = writer.registerInvocation(
    clean,
    'mutation',
    writer.revision(clean),
    'write_file',
    true,
    () => {}
  );
  const parse = JSON.parse;
  let decoded = 0;
  try {
    JSON.parse = (text, ...args) => {
      if (text === JSON.stringify(ordinary)) decoded++;
      return parse(text, ...args);
    };
    assert.equal(await agent.getPendingTool(clean), undefined);
    assert.equal(decoded, 0, 'checking for a continuation should skip ordinary message bodies');
    assert.equal((await agent.getPendingTool(key))?.toolCallId, 'suffix');
    assert.equal(decoded, 0, 'an overlay must skip decoding the source messages it covers');
  } finally {
    JSON.parse = parse;
  }
  assert.equal(writer.unsettledInvocations(clean)[0].id, 'mutation');
  settle();
  assert.deepEqual((await store.sourceMessages(key))[0].message, ordinary);
  await writer.replaceMessages(key, []);
  await writer.appendMessage(key, tool('after-empty'));
  assert.deepEqual((await store.loadDeliverySnapshot(key)).parentMessageIds, [null]);
  await check(key, 'after-empty');
  await writer.enterContextScope(key, 'fresh', { boundaryMessage: 'Fresh context' });
  await writer.appendMessage(key, tool('stale'), 'runtime', replacedRevision);
  await check(key, undefined);
  await check(imported, 'old');
  console.log(
    '[pending-projection] import, append, blocked chat, settlement, rewind, overlay, scope and pending mutations passed'
  );
} finally {
  await agent.close();
  writer.close();
  store.close();
  await fs.rm(dir, { recursive: true, force: true });
}
