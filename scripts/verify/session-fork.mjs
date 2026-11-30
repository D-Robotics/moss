#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createAgent,
  forkSession,
  InMemorySessionStore,
  JsonlSessionStore,
  listSessionMessages,
  VersionedSessionStore,
} from '@rdk-moss/agent';

let checks = 0;
function ok(name) {
  checks += 1;
  console.log(`[session-fork] ok ${name}`);
}

const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-session-fork-'));

async function collect(stream) {
  const events = [];
  for await (const event of stream) events.push(event);
  return events;
}

function messageText(message) {
  return typeof message.content === 'string'
    ? message.content
    : message.content
        .filter((block) => block.type === 'text')
        .map((block) => block.text)
        .join('');
}

async function exerciseStore(kind, makeStore) {
  const workspace = path.join(temporary, kind);
  await fs.mkdir(workspace, { recursive: true });
  const store = makeStore(workspace);
  let modelCalls = 0;
  const agent = createAgent({
    llmProvider: {
      id: `scripted-fork-${kind}`,
      displayName: `Scripted fork ${kind}`,
      capabilities: { streaming: false },
      async complete() {
        modelCalls += 1;
        return {
          stopReason: 'end_turn',
          content: [{ type: 'text', text: `answer ${modelCalls}` }],
        };
      },
    },
    sessionStore: store,
    workspaceDir: workspace,
    baseSystemPrompt: 'Session fork probe',
    domainPrompt: false,
    maxLLMRetries: 0,
  });

  try {
    await collect(agent.streamChatRecorded('source', 'first question'));
    await collect(agent.streamChatRecorded('source', 'second question'));
    const entries = await agent.listSessionMessages('source');
    assert.equal(entries.length, 4);
    assert.equal(new Set(entries.map((entry) => entry.id)).size, 4);
    const firstAnswer = entries.find(
      (entry) => entry.message.role === 'assistant' && messageText(entry.message) === 'answer 1'
    );
    assert.ok(firstAnswer, 'the first assistant message has a stable public ID');

    if (kind !== 'memory') {
      const restarted = makeStore(workspace);
      try {
        assert.deepEqual(
          (await listSessionMessages(restarted, 'source')).map((entry) => entry.id),
          entries.map((entry) => entry.id)
        );
      } finally {
        restarted.close?.();
      }
    }

    const sourceEvents = agent.sessionEvents('source');
    const firstTurnEventCount = sourceEvents.find((event) => event.type === 'step.ended').seq;
    const epoch = agent.reconcileSessionContext(
      'source',
      { BRANCH_CONTEXT: 'original' },
      sourceEvents.length
    );
    assert.match(epoch.baseline, /BRANCH_CONTEXT: original/);
    const fork = await agent.forkSession({
      sessionKey: 'source',
      atMessageId: firstAnswer.id,
      newSessionKey: `${kind}-branch`,
    });
    assert.equal(fork.sessionKey, `${kind}-branch`);
    const copied = await store.loadMessages(fork.sessionKey);
    assert.deepEqual(copied.map(messageText), ['first question', 'answer 1']);
    assert.equal(agent.sessionEvents(fork.sessionKey).length, firstTurnEventCount);
    assert.deepEqual(
      agent.projectedConversation(fork.sessionKey).map((message) => message.text),
      ['first question', 'answer 1']
    );
    const copiedEpoch = JSON.parse(
      await fs.readFile(
        path.join(
          workspace,
          '.moss',
          'context-epoch',
          `${encodeURIComponent(fork.sessionKey)}.json`
        ),
        'utf8'
      )
    );
    assert.equal(copiedEpoch.baselineSeq, firstTurnEventCount);

    await store.appendMessage(fork.sessionKey, { role: 'assistant', content: 'branch only' });
    await store.appendMessage('source', { role: 'assistant', content: 'source only' });
    assert.equal((await store.loadMessages('source')).length, 5);
    assert.equal((await store.loadMessages(fork.sessionKey)).length, 3);
    assert.equal(
      (await store.loadMessages('source')).some((message) => message.content === 'branch only'),
      false
    );
    assert.equal(
      (await store.loadMessages(fork.sessionKey)).some(
        (message) => message.content === 'source only'
      ),
      false
    );

    const branchEpoch = agent.reconcileSessionContext(fork.sessionKey, {
      BRANCH_CONTEXT: 'changed',
    });
    assert.match(branchEpoch.update ?? '', /BRANCH_CONTEXT is now: changed/);
    assert.equal(
      agent.reconcileSessionContext('source', { BRANCH_CONTEXT: 'original' }).update,
      undefined
    );
    assert.equal(agent.sessionEvents('source').length, sourceEvents.length);
    assert.equal(agent.sessionEvents(fork.sessionKey).length, firstTurnEventCount);

    await assert.rejects(
      agent.forkSession({ sessionKey: 'source', newSessionKey: fork.sessionKey }),
      /already exists/
    );
    await assert.rejects(
      agent.forkSession({ sessionKey: 'source', atMessageId: 'missing-message' }),
      /not found/
    );
    const firstUser = entries[0];
    const promptFork = await agent.forkSession({
      sessionKey: 'source',
      atMessageId: firstUser.id,
      newSessionKey: `${kind}-prompt-branch`,
    });
    assert.deepEqual(
      (await store.loadMessages(promptFork.sessionKey)).map((message) => message.content),
      ['first question']
    );
    assert.deepEqual(
      agent.projectedConversation(promptFork.sessionKey).map((message) => message.text),
      ['first question']
    );

    const beforeInvalid = await agent.listSessionMessages('source');
    await store.replaceMessages(
      'source',
      [
        beforeInvalid[0].message,
        { role: 'assistant', content: 'assistant without a recorded event' },
        ...beforeInvalid.slice(1).map((entry) => entry.message),
      ],
      {
        messageIds: [
          beforeInvalid[0].id,
          'unrecorded-assistant',
          ...beforeInvalid.slice(1).map((entry) => entry.id),
        ],
      }
    );
    await assert.rejects(
      agent.forkSession({
        sessionKey: 'source',
        atMessageId: 'unrecorded-assistant',
        newSessionKey: `${kind}-invalid`,
      }),
      /cannot be aligned/
    );
    assert.equal(await store.exists(`${kind}-invalid`), false);
  } finally {
    await agent.close();
    store.close?.();
  }
}

try {
  await exerciseStore('memory', () => new InMemorySessionStore());
  await exerciseStore(
    'jsonl',
    (workspace) => new JsonlSessionStore({ dir: path.join(workspace, 'sessions') })
  );
  await exerciseStore(
    'versioned',
    (workspace) => new VersionedSessionStore(path.join(workspace, 'context.sqlite'))
  );
  ok('all built-in stores copy inclusive prefixes and isolate branch state');

  const customInner = new InMemorySessionStore();
  const customStore = {
    loadMessages: (key) => customInner.loadMessages(key),
    appendMessage: (key, message) => customInner.appendMessage(key, message),
    replaceMessages: (key, messages, options) =>
      customInner.replaceMessages(key, messages, options),
    listSessions: () => customInner.listSessions(),
    deleteSession: (key) => customInner.deleteSession(key),
    exists: (key) => customInner.exists(key),
  };
  await customStore.appendMessage('custom', { role: 'user', content: 'one' });
  await customStore.appendMessage('custom', { role: 'assistant', content: 'two' });
  const customEntries = await listSessionMessages(customStore, 'custom');
  assert.equal(customEntries[0].id, 'message-1');
  const customFork = await forkSession({
    sessionStore: customStore,
    sessionKey: 'custom',
    atMessageId: customEntries[0].id,
  });
  assert.deepEqual(
    (await customStore.loadMessages(customFork.sessionKey)).map((message) => message.content),
    ['one']
  );
  ok('custom stores retain an explicit current-array compatibility path');

  const deliveryStore = new InMemorySessionStore();
  await deliveryStore.appendMessageOnce('deliveries', 'delivery-1', {
    role: 'user',
    content: 'first delivery',
  });
  await deliveryStore.appendMessageOnce('deliveries', 'delivery-2', {
    role: 'user',
    content: 'second delivery',
  });
  const deliveryFork = await forkSession({
    sessionStore: deliveryStore,
    sessionKey: 'deliveries',
    atMessageId: 'delivery-1',
  });
  assert.equal(
    await deliveryStore.appendMessageOnce(deliveryFork.sessionKey, 'delivery-2', {
      role: 'user',
      content: 'branch retry of the suffix',
    }),
    true
  );
  assert.equal(
    await deliveryStore.appendMessageOnce(deliveryFork.sessionKey, 'delivery-1', {
      role: 'user',
      content: 'duplicate prefix',
    }),
    false
  );
  assert.equal(
    await deliveryStore.appendMessageOnce('deliveries', 'delivery-2', {
      role: 'user',
      content: 'source duplicate',
    }),
    false
  );
  ok('delivery receipts follow the prefix without blocking suffix retries');

  const legacyWorkspace = path.join(temporary, 'legacy');
  const legacyDir = path.join(legacyWorkspace, 'sessions');
  await fs.mkdir(legacyDir, { recursive: true });
  const legacyPath = path.join(legacyDir, `${encodeURIComponent('legacy')}.jsonl`);
  await fs.writeFile(
    legacyPath,
    `${JSON.stringify({ type: 'message', message: { role: 'user', content: 'old' } })}\n`
  );
  const legacy = new JsonlSessionStore({ dir: legacyDir });
  const legacyIds = (await listSessionMessages(legacy, 'legacy')).map((entry) => entry.id);
  assert.deepEqual(
    (await listSessionMessages(legacy, 'legacy')).map((entry) => entry.id),
    legacyIds
  );
  ok('legacy JSONL rows receive deterministic readable IDs');

  let releaseRun;
  let announceStart;
  const started = new Promise((resolve) => {
    announceStart = resolve;
  });
  const activeAgent = createAgent({
    llmProvider: {
      id: 'scripted-active-fork',
      displayName: 'Scripted active fork',
      capabilities: { streaming: false },
      async complete() {
        announceStart();
        await new Promise((resolve) => {
          releaseRun = resolve;
        });
        return { stopReason: 'end_turn', content: [{ type: 'text', text: 'finished' }] };
      },
    },
    sessionStore: new InMemorySessionStore(),
    domainPrompt: false,
  });
  try {
    const running = activeAgent.chat('active', 'hold this run');
    await started;
    await assert.rejects(
      activeAgent.forkSession({ sessionKey: 'active' }),
      /Stop the source run before forking/
    );
    releaseRun();
    await running;
    ok('an active source run cannot fork a partially written turn');
  } finally {
    await activeAgent.close();
  }

  console.log(`[session-fork] PASS (${checks} checks)`);
} finally {
  await fs.rm(temporary, { recursive: true, force: true });
}
