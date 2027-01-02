#!/usr/bin/env node
import assert from 'node:assert/strict';
import os from 'node:os';
import { mock } from 'node:test';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { distResolve } from './lib/dist-resolve.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const repoRoot = process.env.MOSS_VERIFY_DIST_ROOT
  ? path.resolve(process.env.MOSS_VERIFY_DIST_ROOT, '..')
  : root;
const load = (file) => import(pathToFileURL(distResolve(repoRoot, file)).href);
const [{ SessionInbox }, { TaskIntentCoordinator }, { TaskIntentTurn }] = await Promise.all([
  load('core/session/session-inbox.js'),
  load('core/session/task-intent-coordinator.js'),
  load('core/session/task-intent-turn.js'),
]);

const request = '做一个宠物机器人';
const goal = (quote = request, messageId) => ({
  field: 'goal',
  operation: 'set',
  value: request,
  quote,
  ...(messageId ? { messageId } : {}),
});
const execute = (changes = [goal()]) => ({
  disposition: 'execute',
  changes,
  plan: ['Inspect the selected device'],
});
const call = (input) => [{ id: 'decision', name: 'turn_decision', input }];
function fixture(entries = [], context, validateDecision) {
  const inbox = SessionInbox.fromEntries(entries);
  const coordinator = new TaskIntentCoordinator(
    { read: () => inbox, mutate: (operation) => operation(inbox) },
    os.tmpdir(),
    context
  );
  const turn = (allow = false) =>
    new TaskIntentTurn(coordinator, undefined, () => [], validateDecision, allow);
  return { inbox, coordinator, turn };
}

const offered = [{ name: 'turn_decision' }, { name: 'read' }];
const read = { id: 'real', name: 'read', input: {} };
const initial = fixture();
initial.coordinator.admit({ id: 'init', text: request });
const implicit = initial.turn(true);
await implicit.prepare();
const businessCalls = [read];
const accepted = await implicit.process(businessCalls, false, undefined, 'run', false, offered);
assert.equal(accepted.retry, undefined);
assert.deepEqual(accepted.results, [], 'no fabricated decision receipt');
assert.deepEqual(businessCalls, [read]);
assert.deepEqual(initial.coordinator.read().plan, ['read']);
initial.coordinator.admit({ id: 'revise', text: request });
await implicit.prepare();
assert.ok((await implicit.process([read], false, undefined, 'run', false, offered)).retry);
implicit.clearRepair();

for (const [label, actions] of [
  ['strict', [read]],
  ['interrupted', [read]],
  ['invalidate', [read]],
  ['steer', [read]],
  ['duplicate identity', [read, read]],
  ['correction', [...call({ disposition: 'execute', contextCorrections: [{}] }), read]],
  ['unavailable', [read, { ...read, id: 'other', name: 'unknown' }]],
  ['claims', [read, { ...read, id: 'claims', name: 'context_claims' }]],
  ['conflict', [...call({ disposition: 'cancel', changes: [] }), read]],
  [
    'missing quote',
    [
      ...call({
        disposition: 'execute',
        changes: [{ field: 'constraints', operation: 'set', value: request }],
      }),
      read,
    ],
  ],
  [
    'wrong quote',
    [...call({ disposition: 'execute', changes: [{ ...goal('wrong'), operation: 'add' }] }), read],
  ],
]) {
  const sample = fixture();
  sample.coordinator.admit(
    { id: 'first', text: request, invalidateTask: label === 'invalidate' },
    label === 'steer' ? { runId: 'run', producer: {} } : undefined
  );
  const candidate = sample.turn(label !== 'strict');
  await candidate.prepare();
  const tools = [...offered, { name: 'context_claims' }];
  assert.ok(
    (await candidate.process(actions, label === 'interrupted', undefined, 'run', false, tools))
      .retry,
    label
  );
  assert.deepEqual(actions, [], label);
  assert.ok(
    (await candidate.process([read], false, undefined, 'run', false, tools)).retry,
    'repair remains strict'
  );
  candidate.clearRepair();
}
const quoted = fixture();
quoted.coordinator.admit({ id: 'quoted', text: request });
const quotedTurn = quoted.turn(true);
await quotedTurn.prepare();
const quotedCalls = [
  ...call({
    disposition: 'execute',
    changes: [
      { ...goal(), operation: 'add' },
      { ...goal(), field: 'constraints' },
    ],
  }),
  read,
];
const checked = await quotedTurn.process(quotedCalls, false, undefined, 'run', false, offered);
assert.equal(checked.retry, undefined);
assert.deepEqual(quotedCalls, [read]);
assert.deepEqual(quoted.coordinator.read().state.constraints, [request]);
assert.equal(quoted.coordinator.read().state.goal, request);
console.log(
  'PASS initial offered calls can supply a plan without bypassing repair or source validation'
);

const first = fixture();
first.coordinator.admit({ id: 'first', text: request });
let turn = first.turn();
await turn.prepare();
const calls = call({
  disposition: 'clarify',
  plan: ['Ask about features'],
  changes: [{ field: 'constraints', operation: 'add', value: 'no_network' }],
});
calls.push({ id: 'business', name: 'device_probe', input: {} });
const rejected = await turn.process(calls, false);
assert.match(rejected.retry, /changes\[0\]\.quote/);
assert.match(rejected.retry, /plan/);
assert.match(rejected.retry, /clarify/);
assert.equal(calls.length, 0, 'invalid decisions must suppress the entire business batch');
assert.throws(() => first.coordinator.assertCurrent());
const failedRepair = await turn.process(
  call(execute([{ field: 'constraints', operation: 'add', value: 'no_network' }])),
  false
);
assert.ok(failedRepair.retry, 'protocol errors recover inside the current run');
assert.equal(failedRepair.halt, undefined, 'do not pause after two invalid decisions');
assert.equal(first.coordinator.receipt('first').status, 'pending');
console.log('PASS malformed clarification reports plan and citation errors; no actions escape');

const normalized = fixture();
normalized.coordinator.admit({ id: 'normalize', text: request });
turn = normalized.turn();
await turn.prepare();
const normalizedReply = await turn.process(
  call({
    disposition: 'clarify',
    answer: '你希望它具备哪些功能？',
    plan: ['Ask about features'],
    baseRevision: 999,
    inputSeq: 999,
    messageIds: ['model-invented-id'],
    changes: [{ field: 'goal', operation: 'set', value: request }],
  }),
  false
);
assert.equal(normalizedReply.retry, undefined);
assert.equal(normalizedReply.answer, '你希望它具备哪些功能？');
assert.deepEqual(normalized.coordinator.read().plan, []);
assert.equal(normalized.coordinator.read().state.sources.goal.at(-1).messageId, 'normalize');
assert.throws(() => normalized.coordinator.assertCurrent());
console.log(
  'PASS host metadata, redundant hold plans and exact whole-goal quotes normalize without a model retry'
);

// Restore the unchanged journal, then receive a second message with a distinct identity.
const restarted = fixture(JSON.parse(JSON.stringify(first.inbox.toEntries())));
restarted.coordinator.admit({ id: 'second', text: request });
turn = restarted.turn();
await turn.prepare();
const committed = await turn.process(call(execute()), false);
assert.ok(!committed.retry && !committed.halt, committed.retry);
const state = restarted.coordinator.read();
assert.equal(state.pending, false);
assert.equal(state.state.sources.goal.at(-1).messageId, 'second');
assert.equal(restarted.coordinator.receipt('first').status, 'committed');
assert.equal(restarted.coordinator.receipt('second').status, 'committed');
assert.equal(restarted.inbox.toEntries().length, 2, 'do not erase or coalesce user messages');
restarted.coordinator.assertCurrent(state);
console.log(
  'PASS identical resubmission after restart binds the latest source and consumes both receipts'
);

const ambiguous = fixture();
ambiguous.coordinator.admit({ id: 'restricted', text: request + '，只读检查' });
ambiguous.coordinator.admit({ id: 'editing', text: request + '，修改程序' });
turn = ambiguous.turn();
await turn.prepare();
const conflict = await turn.process(call(execute()), false);
assert.match(conflict.retry, /messageId/);
assert.doesNotMatch(conflict.retry, /restricted|editing/);
assert.throws(() => ambiguous.coordinator.assertCurrent());
const explicit = await turn.process(call(execute([goal(request, 'editing')])), false);
assert.ok(!explicit.retry && !explicit.halt, explicit.retry);
assert.equal(ambiguous.coordinator.read().state.sources.goal.at(-1).messageId, 'editing');
console.log(
  'PASS shared substrings remain ambiguous; repair must cite an explicit pending message'
);

const prior = fixture();
prior.coordinator.admit({ id: 'restriction', text: '只读检查' });
turn = prior.turn();
await turn.prepare();
const restricted = await turn.process(
  call(
    execute([
      {
        field: 'constraints',
        operation: 'add',
        value: 'read_only',
        quote: '只读检查',
      },
    ])
  ),
  false
);
assert.ok(!restricted.retry && !restricted.halt);
const oldGuard = turn.executionGuard();
for (const id of ['repeat-first', 'repeat-second']) prior.coordinator.admit({ id, text: request });
turn = prior.turn();
await turn.prepare();
const kept = await turn.process(call(execute()), false);
assert.ok(!kept.retry && !kept.halt, kept.retry);
assert.deepEqual(prior.coordinator.read().state.constraints, ['read_only']);
assert.equal(prior.coordinator.read().state.constraintSources.read_only.messageId, 'restriction');
assert.throws(oldGuard, 'source binding must not revive the previous execution plan');
console.log('PASS repeated input preserves existing restrictions and fences the old plan');

const changedBinding = fixture();
changedBinding.coordinator.admit({ id: 'ordinary', text: request });
changedBinding.coordinator.admit({ id: 'invalidating', text: request, invalidateTask: true });
turn = changedBinding.turn();
await turn.prepare();
assert.match((await turn.process(call(execute()), false)).retry, /messageId/);
console.log('PASS identical text with different task invalidation meaning remains ambiguous');

const corrections = [];
const corrected = fixture([], {
  correct: (correction) => corrections.push(correction),
  hasRecordedCorrection: () => false,
  registerClaims: () => [],
  claimsActive: () => true,
});
for (const id of ['correction-first', 'correction-second'])
  corrected.coordinator.admit({ id, text: '验收还没完成' });
turn = corrected.turn();
await turn.prepare();
const correction = await turn.process(
  call({
    disposition: 'answer',
    answer: '验收尚未完成。',
    contextCorrections: [{ targetId: 'old-conclusion', quote: '验收还没完成' }],
  }),
  false
);
assert.ok(!correction.retry && !correction.halt, correction.retry);
assert.equal(corrections[0].id, 'intent:correction-second:old-conclusion');
console.log('PASS repeated context corrections use the same exact-source binding rule');

{
  const { MossError, ErrorCode } = await load('index.js');
  const failure = new MossError({
    code: ErrorCode.SESSION_PERSIST_FAILED,
    message: 'Storage failure',
  });
  const broken = fixture([], {
    correct() {
      throw failure;
    },
  });
  broken.coordinator.admit({ id: 'write', text: 'wrong conclusion' });
  const attempt = broken.turn();
  await attempt.prepare();
  await assert.rejects(
    attempt.process(
      call({
        disposition: 'answer',
        contextCorrections: [{ targetId: 'source', quote: 'wrong conclusion' }],
      }),
      false
    ),
    (err) => err === failure
  );
  console.log('PASS a correction storage failure does not consume the model repair budget');
}

const clarification = fixture();
clarification.coordinator.admit({ id: 'question', text: request });
turn = clarification.turn();
await turn.prepare();
const badPlan = await turn.process(
  call({ disposition: 'clarify', plan: ['Inspect hardware'] }),
  false
);
assert.match(badPlan.retry, /plan/);
const question = await turn.process(
  call({ disposition: 'clarify', answer: '你希望它具备哪些功能？' }),
  false
);
assert.equal(question.answer, '你希望它具备哪些功能？');
assert.equal(question.hold, true);
assert.equal(clarification.coordinator.receipt('question').status, 'needs_clarification');
assert.equal(clarification.coordinator.read().plan.length, 0);
assert.throws(() => clarification.coordinator.assertCurrent());
console.log('PASS repaired clarification asks the actual question and never authorizes execution');

const forged = fixture();
forged.coordinator.admit({ id: 'author', text: request });
turn = forged.turn();
await turn.prepare();
const invented = await turn.process(call(execute([goal('用户没有说过的授权', 'author')])), false);
assert.ok(invented.retry);
assert.throws(() => forged.coordinator.assertCurrent());
console.log('PASS missing or fabricated author quotes still fail closed');

const typed = fixture([], undefined, ({ disposition }) => {
  if (disposition === 'answer') throw new Error('HOST_EXCEPTION_SENTINEL');
});
typed.coordinator.admit({ id: 'typed', text: 'Read the fixture first.' });
turn = typed.turn();
await turn.prepare();
const verifyRejection = async (code, calls, truncated = false) => {
  const result = await turn.process(calls, truncated);
  assert.match(result.retry, new RegExp(`rejected \\(${code}\\)`));
  assert.doesNotMatch(result.retry, /HOST_EXCEPTION_SENTINEL|RAW_ARGUMENT_SENTINEL/);
  assert.equal(calls.length, 0);
  assert.equal(typed.coordinator.receipt('typed').status, 'pending');
  assert.equal(turn.prompt().match(/turn_decision rejected/g).length, 1);
  assert.ok(turn.prompt().includes(result.retry));
};
await verifyRejection('truncated', [], true);
await verifyRejection('missing', []);
await verifyRejection('duplicate', [...call({}), ...call({})]);
await verifyRejection('invalid_field', call({ disposition: 'RAW_ARGUMENT_SENTINEL' }));
assert.match(turn.prompt(), /Invalid field: disposition\./);
await verifyRejection(
  'invalid_field',
  call({ disposition: ['execute'], plan: ['Read the fixture'] })
);
assert.match(turn.prompt(), /Invalid field: disposition\./);
for (const [change, path] of [
  [{ ...goal(), field: ['goal'], quote: 'Read' }, 'changes[0].field'],
  [{ ...goal(), field: 'constraints', operation: ['add'], quote: 'Read' }, 'changes[0].operation'],
  [{ ...goal(), field: 'RAW_ARGUMENT_SENTINEL', quote: 'Read' }, 'changes[0].field'],
  [{ ...goal(), operation: 'remove', quote: 'Read' }, 'changes[0].operation'],
  [{ ...goal(), messageId: 'wrong', quote: 'Read' }, 'changes[0].messageId'],
  [goal('RAW_ARGUMENT_SENTINEL'), 'changes[0].quote'],
]) {
  await verifyRejection('invalid_field', call(execute([change])));
  assert.ok(turn.prompt().includes(`Invalid field: ${path}.`));
}
await verifyRejection(
  'invalid_field',
  call({ disposition: 'answer', contextCorrections: [{ quote: 'Read' }] })
);
assert.ok(turn.prompt().includes('Invalid field: contextCorrections[0].targetId.'));
await verifyRejection('invalid_plan', call({ disposition: 'execute' }));
await verifyRejection('action_conflict', [
  ...call({ disposition: 'execute', plan: ['Read the fixture'] }),
  { id: 'rogue', name: 'write_file', input: { body: 'RAW_ARGUMENT_SENTINEL' } },
]);
await verifyRejection('precondition_unmet', call({ disposition: 'answer', answer: 'fabricated' }));
await verifyRejection(
  'unknown',
  call(
    new Proxy(
      {},
      {
        get: () => {
          throw new Error('RAW_ARGUMENT_SENTINEL');
        },
      }
    )
  )
);
assert.equal((await turn.process(call({ disposition: 'cancel' }), false)).hold, true);
assert.equal(typed.coordinator.read().disposition, 'cancel');
console.log('PASS safe, current feedback for every rejection and a valid cancel following repair');

{
  const original = fixture();
  original.coordinator.admit({ id: 'first', text: request });
  const pending = original.turn();
  await pending.prepare();
  const batch = [...call({ disposition: 'answer', answer: 'discard' }), ...call(execute())];
  assert.match((await pending.process(batch, false, undefined, 'run', true)).retry, /duplicate/);
  assert.deepEqual(batch, []);
  assert.equal(original.coordinator.receipt('first').status, 'pending');
  const signal = new AbortController().signal;
  assert.equal(pending.repair.forRequest('run', signal).envelopeOnly, true);
  assert.ok((await pending.process([], false, undefined, 'run', true)).retry);
  assert.equal(pending.repair.forRequest('run', signal).envelopeOnly, true);
  original.coordinator.admit({ id: 'newer', text: 'Stop.' });
  await pending.prepare();
  assert.equal(pending.repair, undefined);
  assert.ok((await pending.process([], false)).retry);
  assert.ok(!pending.repair.forRequest('run', signal).envelopeOnly);
  pending.clearRepair();
  console.log('PASS duplicate recovery never settles rejected text or leaks to a newer user input');
}

const { TaskDecisionRepair } = await load('core/session/task-decision-repair.js');
const { MossAgent } = await load('core/agent/moss-agent.js');
const { InMemorySessionStore } = await load('core/session/session.js');
const nextTick = () => new Promise((resolve) => setImmediate(resolve));
const modelResponse = (...content) => ({ stopReason: 'end_turn', content });
const pendingDecision = (input, id = 'decision') =>
  modelResponse({
    type: 'tool_use',
    name: 'turn_decision',
    id,
    input,
  });
const model = (stream) => ({
  id: 'repair-fixture',
  displayName: 'repair fixture',
  stream,
  complete: stream,
});
const makeAgent = (stream, onAgentLoopEvent) =>
  new MossAgent({
    onAgentLoopEvent,
    llmProvider: model(stream),
    sessionStore: new InMemorySessionStore(),
    baseSystemPrompt: 'Use the per-turn decision.',
    domainPrompt: false,
    taskIntent: true,
    verificationGate: false,
  });
const answer = pendingDecision({ disposition: 'answer', answer: 'repaired answer' });
const noDecision = modelResponse({ type: 'text', text: '{"turn_decision":null}' });
const hold = () => {
  let release;
  const result = new Promise((resolve) => {
    release = resolve;
  });
  return { result, release };
};

{
  let clock = 0;
  const now = mock.method(performance, 'now', () => clock);
  const repair = new TaskDecisionRepair(1, () => 1);
  const request = repair.forRequest('boundary', new AbortController().signal);
  try {
    clock = 59_999;
    request.dispatch(false);
    repair.assertCurrent();
    clock = 60_000;
    assert.throws(() => request.dispatch(true), /timed out/);
    assert.equal(repair.roundCount, 1);
  } finally {
    repair.dispose();
    now.mock.restore();
  }
}

{
  const oldLimit = process.env.MOSS_LLM_FIRST_CHUNK_TIMEOUT_MS;
  process.env.MOSS_LLM_FIRST_CHUNK_TIMEOUT_MS = '0';
  let clock = 0;
  const now = mock.method(performance, 'now', () => clock);
  mock.timers.enable({ apis: ['setTimeout'] });
  const entered = hold();
  const inFlight = hold();
  let requests = 0;
  let settled = false;
  let repairSignal;
  const session = 'hung-repair';
  const transitions = [];
  const agent = makeAgent(
    (request) => {
      if (++requests === 1) return Promise.resolve(noDecision);
      repairSignal = request.abortSignal;
      entered.release();
      return inFlight.result;
    },
    (event) => {
      if (event.type === 'turn_transition') transitions.push(event);
    }
  );
  try {
    const result = agent
      .chat(session, 'Read the file', {
        userInput: { id: 'hung' },
        taskFlow: false,
        maxTurns: 8,
      })
      .finally(() => {
        settled = true;
      });
    await entered.result;
    clock = 59_999;
    mock.timers.tick(59_999);
    await nextTick();
    assert.equal(settled, false);
    clock = 60_000;
    mock.timers.tick(1);
    assert.equal((await result).stopReason, 'task_intent_unresolved');
    assert.equal(repairSignal.aborted, true);
    assert.deepEqual(
      transitions.map((event) => event.decisionRepair),
      [{ outcome: 'repair_timeout', rejection: 'missing', windowMs: 60_000 }]
    );
    inFlight.release(answer);
    await nextTick();
    assert.equal(agent.getTaskIntentReceipt(session, 'hung').status, 'pending');
    assert.equal(requests, 2);
  } finally {
    inFlight.release(answer);
    mock.timers.reset();
    now.mock.restore();
    if (oldLimit === undefined) delete process.env.MOSS_LLM_FIRST_CHUNK_TIMEOUT_MS;
    else process.env.MOSS_LLM_FIRST_CHUNK_TIMEOUT_MS = oldLimit;
    await agent.close();
  }
  console.log(
    'PASS 60-second deadline aborts an uncooperative provider and fences its late decision'
  );
}

for (const cancel of [false, true]) {
  const entered = hold();
  const inFlight = hold();
  const caller = new AbortController();
  const session = cancel ? 'user-cancel' : 'replacement';
  const prompts = [];
  const agent = makeAgent(async ({ systemPrompt }) => {
    prompts.push(systemPrompt);
    if (prompts.length === 1) return noDecision;
    if (prompts.length === 2) {
      entered.release();
      return inFlight.result;
    }
    return noDecision;
  });
  try {
    const result = agent.chat(session, 'Old request', {
      userInput: { id: 'old' },
      taskFlow: false,
      maxTurns: 3,
      abortSignal: caller.signal,
    });
    await entered.result;
    if (cancel) caller.abort();
    else assert.ok(agent.steer(session, 'New request', { id: 'new' }));
    const completed = await result;
    inFlight.release(answer);
    await nextTick();
    assert.equal(completed.stopReason, cancel ? 'aborted_by_user' : 'max_turns_reached');
    assert.equal(prompts.length, cancel ? 2 : 3);
    assert.match(prompts[1], /rejected \(missing\)/);
    if (!cancel) {
      assert.doesNotMatch(prompts[2], /turn_decision rejected/);
      assert.equal(agent.getTaskIntentReceipt(session, 'new').status, 'pending');
    }
    assert.equal(agent.getTaskIntentReceipt(session, 'old').status, 'pending');
  } finally {
    inFlight.release(answer);
    await agent.close();
  }
}
console.log(
  'PASS steering supersedes a hanging repair and user cancellation does not open another request'
);

{
  const session = 'plain-reply';
  const prompts = [];
  const agent = makeAgent(async ({ systemPrompt }) => {
    prompts.push(systemPrompt);
    return modelResponse({
      type: 'text',
      text: prompts.length === 1 ? '有内置示例图。' : '可以继续。',
    });
  });
  try {
    const initial = await agent.chat(session, '你不是内置了示例图吗？', {
      userInput: { id: 'example' },
      taskFlow: false,
    });
    assert.equal(initial.response, '有内置示例图。');
    assert.equal(initial.stopReason, 'end_turn');
    assert.equal(prompts.length, 1);
    assert.equal(agent.getTaskIntentReceipt(session, 'example').status, 'replied');
    const snapshot = agent.getTaskIntent(session);
    assert.equal(snapshot.processedSeq, snapshot.inputSeq);
    assert.equal(snapshot.revision, 0);
    assert.equal(snapshot.state.goal, '');
    const next = await agent.chat(session, '继续', {
      userInput: { id: 'follow-up' },
      taskFlow: false,
    });
    assert.equal(next.response, '可以继续。');
    assert.equal(prompts.length, 2);
    assert.doesNotMatch(prompts[1], /"id":"example"|turn_decision rejected/);
  } finally {
    await agent.close();
  }
}

{
  const session = 'independent-text';
  let requests = 0;
  const agent = makeAgent(async () => {
    requests++;
    return modelResponse(
      { type: 'text', text: '已看到。' },
      {
        type: 'tool_use',
        name: 'turn_decision',
        id: 'invalid',
        input: {
          disposition: 'answer',
          answer: '未验证的载荷',
          contextCorrections: [{ targetId: 'unknown' }],
        },
      }
    );
  });
  try {
    const result = await agent.chat(session, '更正上一条', {
      userInput: { id: 'correction' },
      taskFlow: false,
    });
    assert.equal(result.response, '已看到。');
    assert.equal(result.stopReason, 'end_turn');
    assert.equal(requests, 1);
    assert.equal(agent.getTaskIntentReceipt(session, 'correction').status, 'replied');
    assert.equal(agent.getTaskIntent(session).revision, 0);
    assert.deepEqual(result.toolCalls, []);
  } finally {
    await agent.close();
  }
}

{
  const session = 'plain-steer';
  const entered = hold();
  const oldResponse = hold();
  let requests = 0;
  const agent = makeAgent(async () => {
    if (++requests === 1) {
      entered.release();
      return oldResponse.result;
    }
    return modelResponse({ type: 'text', text: '收到，只看日志。' });
  });
  try {
    const running = agent.chat(session, '重启设备', {
      userInput: { id: 'restart' },
      taskFlow: false,
    });
    await entered.result;
    assert.ok(agent.steer(session, '别重启，只看日志', { id: 'logs' }));
    oldResponse.release(
      modelResponse(
        { type: 'text', text: '这条旧回复不应展示' },
        { type: 'tool_use', name: 'device_restart', input: {}, id: 'old-tool' }
      )
    );
    const result = await running;
    assert.equal(result.response, '收到，只看日志。');
    assert.equal(result.stopReason, 'task_intent_hold');
    assert.equal(result.conclusion.status, 'incomplete');
    assert.equal(requests, 2);
    assert.deepEqual(result.toolCalls, []);
    assert.equal(agent.getTaskIntentReceipt(session, 'restart').status, 'pending');
    assert.equal(agent.getTaskIntentReceipt(session, 'logs').status, 'pending');
    assert.equal(agent.getTaskIntent(session).processedSeq, 0);
  } finally {
    oldResponse.release(noDecision);
    await agent.close();
  }
}
console.log('PASS plain chat, rejected payload, settled same-session follow-up and mixed steer');

{
  const { coordinator } = fixture();
  const current = new TaskIntentTurn(
    coordinator,
    undefined,
    () => [],
    undefined,
    true,
    true,
    (inputs) => (inputs.at(-1)?.id === 'inspect' ? 'read_file' : undefined)
  );
  coordinator.admit({ id: 'history', text: 'explain' });
  await current.prepare();
  assert.equal(
    (await current.process([], false, undefined, 'previous', true)).plainReply,
    'answered'
  );
  current.settlePlainReply('answered');
  coordinator.admit({ id: 'inspect', text: 'inspect now' });
  await current.prepare();
  assert.equal(current.isDecisionOnly, true);
  const stale = await current.process([], false, undefined, 'new', true);
  assert.equal(stale.plainReply, undefined);
  assert.ok(stale.retry);
  assert.match(current.prompt(), /read_file/);
  assert.equal(coordinator.read().pending, true);
  assert.ok(
    (
      await current.process(
        call({ disposition: 'answer', answer: 'old result' }),
        false,
        undefined,
        'new',
        true
      )
    ).retry
  );
  const req = current.repair.forRequest('new', new AbortController().signal);
  assert.ok(req.remainingMs() <= 60_000 && req.remainingMs() > 0);
  const result = await current.process(call(execute([])), false, undefined, 'new');
  assert.equal(result.hold, false);
  assert.equal(coordinator.read().disposition, 'execute');
  assert.equal(current.repair, undefined);
  coordinator.admit({ id: 'next', text: 'What happened?' });
  await current.prepare();
  assert.equal((await current.process([], false, undefined, 'why', true)).plainReply, 'answered');
  console.log(
    'PASS a fresh evidence request cannot settle from a direct reply or an answer decision'
  );
}
