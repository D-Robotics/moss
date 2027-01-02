#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { distResolve } from './lib/dist-resolve.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const repoRoot = process.env.MOSS_VERIFY_DIST_ROOT
  ? path.resolve(process.env.MOSS_VERIFY_DIST_ROOT, '..')
  : root;
const load = (file) => import(pathToFileURL(distResolve(repoRoot, file)).href);
const [
  { VersionedSessionStore },
  { TaskIntentCoordinator },
  { TaskIntentTurn },
  { MossAgent },
  { VersionedContextPipeline },
  { estimatePromptUnitsForContextWindow },
] = await Promise.all([
  load('core/session/versioned-session-store.js'),
  load('core/session/task-intent-coordinator.js'),
  load('core/session/task-intent-turn.js'),
  load('core/agent/moss-agent.js'),
  load('core/session/versioned-context.js'),
  load('context/tokens.js'),
]);
const call = (name, id, input = {}) => ({ name, id, input });
const claim = (sourceIds, dependsOn = [], text = 'Observed fixture fact') => ({
  text,
  sourceIds,
  dependsOn,
});
const claimCall = (drafts, id = 'claims') => call('context_claims', id, { claims: drafts });
const toolCall = (name, id, input = {}) => ({ type: 'tool_use', ...call(name, id, input) });
const response = (...content) => ({
  content,
  stopReason: content.some((block) => block.type === 'tool_use') ? 'tool_use' : 'end_turn',
});

async function fixture(workspace, key, disposition = 'execute', registerClaims) {
  const store = new VersionedSessionStore(path.join(workspace, `${key}.sqlite`));
  await store.appendMessage(key, { role: 'user', content: 'Inspect and report the fixture.' });
  await store.appendMessage(key, { role: 'assistant', content: 'An earlier fixture conclusion.' });
  const [user, assistant] = store.snapshot(key).messages;
  const coordinator = new TaskIntentCoordinator(
    {
      read: () => store.readInbox(key),
      mutate: (operation) => store.updateInbox(key, operation).result,
    },
    workspace,
    {
      correct: (correction) => store.correctInTransaction(key, correction),
      hasRecordedCorrection: (id, text) => store.hasRecordedCorrection(key, id, text),
      registerClaims:
        registerClaims ?? ((drafts) => store.registerClaimsInTransaction(key, drafts)),
      claimsActive: (ids) => store.assertClaimsActive(key, ids),
    }
  );
  coordinator.admit({ id: 'input', text: 'Inspect and report the fixture.' });
  const turn = new TaskIntentTurn(coordinator, undefined, () => []);
  await turn.prepare();
  const decided = await turn.process(
    [
      call('turn_decision', 'decision', {
        disposition,
        changes: [],
        plan: disposition === 'execute' ? ['Inspect the fixture'] : [],
      }),
    ],
    false
  );
  assert.equal(decided.retry, undefined);
  return { store, coordinator, turn, user, assistant, key };
}

async function rejectedReferences(workspace) {
  for (const scenario of [
    'missing-source',
    'corrected-source',
    'unknown-dependency',
    'invalidated-dependency',
  ]) {
    const f = await fixture(workspace, scenario);
    try {
      let sourceIds = [f.user.id];
      let dependsOn = [];
      if (scenario === 'missing-source') sourceIds = ['missing-source-id'];
      if (scenario === 'unknown-dependency') dependsOn = ['missing-claim-id'];
      if (scenario === 'invalidated-dependency') {
        const existing = f.store.updateInbox(f.key, () =>
          f.store.registerClaimsInTransaction(f.key, [claim([f.assistant.id])])
        ).result;
        dependsOn = [existing[0].id];
      }
      if (scenario === 'corrected-source' || scenario === 'invalidated-dependency') {
        await f.store.correct(f.key, {
          id: 'correction',
          targetId: f.assistant.id,
          text: 'The old conclusion is obsolete.',
        });
        if (scenario === 'corrected-source') sourceIds = [f.assistant.id];
      }
      const before = f.store.snapshot(f.key).claims;
      // The first valid draft must also roll back when the second one is rejected.
      const calls = [
        claimCall([claim([f.user.id], [], 'Must roll back'), claim(sourceIds, dependsOn)]),
        call('write_fixture', 'blocked-action'),
      ];
      const result = await f.turn.process(calls, false);
      assert.equal(result.hold, false);
      assert.deepEqual(calls, [], 'a rejected declaration must suppress all accompanying actions');
      assert.deepEqual(f.store.snapshot(f.key).claims, before, 'claims are atomic');
      const rejected = result.results.find((item) => item.tool_use_id === 'claims');
      assert.equal(rejected.is_error, true);
      const diagnostic = JSON.parse(rejected.content);
      assert.equal(diagnostic.error, 'context_claim_rejected');
      assert.equal(
        diagnostic.reason,
        scenario === 'missing-source'
          ? 'missing_source'
          : scenario === 'corrected-source'
            ? 'invalidated_source'
            : 'inactive_dependency'
      );
      assert.deepEqual(diagnostic.ids, dependsOn.length ? dependsOn : sourceIds);
      const suppressed = result.results.find((item) => item.tool_use_id === 'blocked-action');
      assert.equal(suppressed.is_error, true);
      assert.equal(suppressed.outcome, 'suppressed');
      assert.equal(result.results.length, 2, 'every suppressed call gets exactly one receipt');
      const repaired = await f.turn.process([claimCall([claim([f.user.id])], 'repaired')], false);
      assert.equal(repaired.results[0].is_error, undefined);
      assert.equal(
        f.store.snapshot(f.key).claims.filter((item) => item.status === 'active').length,
        1
      );
      console.log(`PASS ${scenario}: reject atomically, suppress the business batch, then repair`);
    } finally {
      f.store.close();
    }
  }
}

async function correctedBatch(workspace) {
  const f = await fixture(workspace, 'corrected-batch');
  try {
    const correction = 'The old conclusion is obsolete.';
    f.coordinator.admit({ id: 'correction-input', text: correction + ' Inspect the fixture.' });
    await f.turn.prepare();
    const calls = [
      call('turn_decision', 'correct-and-execute', {
        disposition: 'execute',
        plan: ['Inspect the corrected fixture'],
        contextCorrections: [{ targetId: f.assistant.id, quote: correction }],
      }),
      claimCall([claim([f.user.id])]),
      call('write_fixture', 'blocked-after-correction'),
    ];
    const result = await f.turn.process(calls, false);
    assert.equal(result.hold, false);
    assert.deepEqual(calls, [], 'a correction rejection must also suppress same-batch actions');
    assert.equal(result.results.length, 3);
    assert.equal(result.results.find((item) => item.tool_use_id === 'claims').is_error, true);
    const suppressed = result.results.find(
      (item) => item.tool_use_id === 'blocked-after-correction'
    );
    assert.equal(suppressed.is_error, true);
    assert.equal(suppressed.outcome, 'suppressed');
    const committed = result.results.find((item) => item.tool_use_id === 'correct-and-execute');
    assert.equal(committed.is_error, undefined);
    assert.equal(JSON.parse(committed.content).committed, true);
    assert.equal(f.turn.needsDecision, false, 'the committed intent must not be replayed');
    assert.equal(f.store.snapshot(f.key).corrections.length, 1);
    assert.equal(f.store.snapshot(f.key).claims.length, 0);
    const repaired = await f.turn.process([claimCall([claim([f.user.id])], 'repaired')], false);
    assert.equal(repaired.results[0].is_error, undefined);
    assert.equal(f.store.snapshot(f.key).claims.length, 1);
    console.log(
      'PASS same-batch correction preserves its decision and suppresses actions until claims recover'
    );
  } finally {
    f.store.close();
  }
}

async function guardBoundaries(workspace) {
  const readonly = await fixture(workspace, 'readonly', 'answer');
  try {
    const result = await readonly.turn.process([claimCall([claim(['missing'])])], false);
    assert.equal(result.hold, true);
    assert.equal(result.results[0].is_error, true);
  } finally {
    readonly.store.close();
  }
  const failure = new Error('fixture database write failure');
  const broken = await fixture(workspace, 'store-failure', 'execute', () => {
    throw failure;
  });
  try {
    await assert.rejects(
      broken.turn.process([claimCall([claim([broken.user.id])])], false),
      (error) => error === failure
    );
  } finally {
    broken.store.close();
  }
  const superseded = await fixture(workspace, 'superseded');
  try {
    superseded.coordinator.admit({ id: 'new-input', text: 'Stop the old action.' });
    const calls = [claimCall([claim(['missing'])]), call('write_fixture', 'old-action')];
    const result = await superseded.turn.process(calls, false);
    assert.equal(result.superseded, true);
    assert.equal(calls.length, 0);
    assert.equal(superseded.store.snapshot(superseded.key).claims.length, 0);
  } finally {
    superseded.store.close();
  }
  console.log(
    'PASS read-only claims stay optional; store failures and superseding inputs retain their semantics'
  );
}

async function loopRecovery(workspace, mode = 'repaired') {
  const capped = [
    'bounded',
    'unlimited',
    'interleaved',
    'no-progress',
    'run-budget',
    'run-shared',
  ].includes(mode);
  const interrupted = ['interleaved', 'no-progress', 'run-shared'].includes(mode);
  const repairedOnLastTry = mode === 'last-try-repaired';
  const cancelled = mode === 'cancelled';
  const cancelledRecovery = mode === 'cancelled-recovery';
  const visibleClaim = capped || mode === 'visible-claim';
  const claimOnly = mode === 'claim-only';
  const completionChecks = [];
  const controller = new AbortController();
  const key = mode;
  const store = new VersionedSessionStore(path.join(workspace, `${key}.sqlite`));
  let requests = 0;
  let reads = 0;
  let writes = 0;
  let sourceId;
  const maxTurns = mode === 'bounded' ? 3 : capped ? 'unlimited' : 7;
  const events = [];
  const agent = new MossAgent({
    llmProvider: {
      id: 'claim-recovery-fixture',
      displayName: 'Claim recovery fixture',
      capabilities: { streaming: false },
      async complete(request) {
        requests++;
        assert.ok(
          requests <= (repairedOnLastTry ? 7 : 6),
          'the fixture must never enter an unbounded recovery loop'
        );
        if (requests === 1)
          return response(
            toolCall('turn_decision', 'decide', {
              disposition: 'execute',
              plan: ['Read fixture, record evidence, then act'],
            })
          );
        if (requests === 2) return response(toolCall('read_fixture', 'read-once'));
        if (
          requests === 3 ||
          (capped && !interrupted) ||
          (mode === 'run-shared' && requests >= 5)
        ) {
          if (cancelled) controller.abort();
          return response(
            ...(visibleClaim ? [{ type: 'text', text: 'claim fixture narration' }] : []),
            toolCall('context_claims', `invalid-${requests}`, {
              claims: [claim(mode === 'empty-sources' ? [] : ['not-a-source'])],
            }),
            ...(!claimOnly ? [toolCall('write_fixture', `blocked-${requests}`)] : [])
          );
        }
        if (requests === 4) {
          assert.equal(reads, 1);
          assert.equal(writes, 0, 'invalid evidence must prevent same-batch execution');
          const results = request.messages
            .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
            .filter((block) => block.type === 'tool_result');
          assert.ok(
            results.some((block) => block.tool_use_id === 'invalid-3'),
            'the next model request must receive the rejected claim receipt'
          );
          assert.equal(results.find((block) => block.tool_use_id === 'invalid-3').is_error, true);
          assert.deepEqual(
            request.messages
              .flatMap((message) => (Array.isArray(message.content) ? message.content : []))
              .find((block) => block.type === 'tool_use' && block.id === 'invalid-3').input,
            { claims: [] },
            'the provider sees pairing data, not the rejected declaration'
          );
          if (mode === 'empty-sources') {
            const rejected = results.find((block) => block.tool_use_id === 'invalid-3');
            assert.equal(JSON.parse(rejected.content).reason, 'invalid_draft');
            assert.equal(store.snapshot(key).claims.length, 0);
            assert.match(JSON.stringify(request.messages), /AssertionError: 3 != 2/);
            sourceId = store
              .snapshot(key)
              .messages.find(
                (item) =>
                  item.origin === 'tool' &&
                  JSON.stringify(item.message).includes('AssertionError: 3 != 2')
              ).id;
            return response(
              toolCall('context_claims', 'repaired', {
                claims: [claim([sourceId], [], 'AssertionError: 3 != 2')],
              })
            );
          }
          if (cancelledRecovery) {
            controller.abort();
            return response(toolCall('write_fixture', 'cancelled-action'));
          }
          if (mode === 'steered') {
            assert.ok(agent.steer(key, 'Answer this new request only.', { id: 'replacement' }));
            return response(toolCall('write_fixture', 'stale-action'));
          }
          if (mode === 'no-progress')
            return response(
              { type: 'text', text: 'claim fixture narration' },
              toolCall('context_claims', 'empty-repair', { claims: [] })
            );
          if (mode === 'interleaved' || repairedOnLastTry)
            return response(toolCall('read_more', 'interleaved-read'));
          if (!claimOnly)
            assert.equal(results.find((block) => block.tool_use_id === 'blocked-3').is_error, true);
          sourceId = store
            .snapshot(key)
            .messages.find(
              (item) =>
                item.origin === 'tool' &&
                JSON.stringify(item.message).includes('fixture-observation')
            ).id;
          return response(
            toolCall('context_claims', 'valid-claim', { claims: [claim([sourceId])] })
          );
        }
        if (requests === 5) {
          if (mode === 'steered') {
            assert.doesNotMatch(JSON.stringify(request.messages), /context_claim_rejected/);
            return response(
              toolCall('turn_decision', 'replaced', {
                disposition: 'answer',
                answer: 'Answered the new request.',
              })
            );
          }
          if (repairedOnLastTry) {
            assert.match(JSON.stringify(request.messages), /interleaved-read/);
            sourceId = store
              .snapshot(key)
              .messages.find(
                (item) =>
                  item.origin === 'tool' &&
                  JSON.stringify(item.message).includes('interleaved-read')
              ).id;
            return response(
              toolCall('context_claims', 'valid-claim', { claims: [claim([sourceId])] })
            );
          }
          if (mode === 'interleaved') {
            assert.match(JSON.stringify(request.messages), /interleaved-read/);
            assert.match(JSON.stringify(request.messages), /context_claim_rejected/);
            return response(
              { type: 'text', text: 'claim fixture narration' },
              toolCall('write_fixture', 'blocked-at-limit')
            );
          }
          if (mode === 'no-progress')
            return response({ type: 'text', text: 'claim fixture narration' });
          assert.doesNotMatch(
            JSON.stringify(request.messages),
            /context_claim_rejected/,
            'resolved claim errors must leave the provider context'
          );
          assert.equal(store.snapshot(key).claims.length, 1);
          if (mode === 'empty-sources')
            return response({ type: 'text', text: 'AssertionError: 3 != 2' });
          return response(toolCall('write_fixture', 'authorized-action'));
        }
        if (repairedOnLastTry && requests === 6)
          return response(toolCall('write_fixture', 'authorized-action'));
        assert.equal(requests, repairedOnLastTry ? 7 : 6);
        return response({
          type: 'text',
          text: 'Recorded the evidence and completed the fixture action.',
        });
      },
    },
    sessionStore: store,
    workspaceDir: workspace,
    sessionInboxDir: path.join(workspace, 'inbox'),
    baseSystemPrompt: 'Use the available evidence and tools.',
    domainPrompt: false,
    taskIntent: true,
    contextTokens: 131_072,
    maxLLMRetries: 0,
    ...(mode === 'run-budget' ? { budget: { maxTurns: 3 } } : {}),
    ...(visibleClaim
      ? {
          completionGate: async ({ response: answer }) => {
            completionChecks.push(answer);
            return answer.includes('claim fixture narration')
              ? { ok: false, reason: 'fixture strict gate', retryLimit: 0 }
              : { ok: true };
          },
        }
      : {}),
  });
  for (const name of ['read_fixture', 'read_more', 'write_fixture'])
    agent.tools.register({
      name,
      description: name,
      inputSchema: { type: 'object', properties: {} },
      metadata: {
        sideEffectClass: name === 'write_fixture' ? 'local_write' : 'readonly',
        requiresApproval: false,
      },
      async execute() {
        if (name !== 'write_fixture') {
          reads++;
          if (mode === 'empty-sources') return 'AssertionError: 3 != 2';
          return 'fixture-observation';
        }
        writes++;
        return 'fixture action completed';
      },
    });
  try {
    for await (const event of agent.streamChat(
      key,
      'Read the fixture and act on current evidence.',
      {
        taskFlow: false,
        userInput: { id: key },
        maxTurns,
        abortSignal: controller.signal,
        streamVersionedDrafts: capped,
      }
    ))
      events.push(event);
    if (cancelled || cancelledRecovery) {
      const failure = events.findLast((event) => event.type === 'error');
      // The streamed SDK exposes USER_ABORTED for a default DOM abort, not host DOM text.
      assert.equal(controller.signal.aborted, true);
      assert.equal(failure?.errorDetails?.code, 'USER_ABORTED');
      assert.equal(failure?.errorDetails?.message, 'Operation aborted');
      assert.equal(requests, cancelledRecovery ? 4 : 3, 'no model calls may follow cancellation');
      assert.equal(reads, 1);
      assert.equal(writes, 0);
      assert.equal(store.snapshot(key).claims.length, 0);
      console.log('PASS cancellation propagates before declaration or tool execution');
      return;
    }
    assert.equal(
      events.some((event) => event.type === 'error'),
      false,
      JSON.stringify(events.filter((event) => event.type === 'error'))
    );
    const result = events.findLast((event) => event.type === 'done')?.result;
    assert.ok(result, 'the original run must settle');
    assert.equal(
      reads,
      mode === 'interleaved' || repairedOnLastTry ? 2 : 1,
      'completed tools must not replay'
    );
    if (mode === 'empty-sources') {
      assert.equal(requests, 5);
      assert.equal(writes, 0);
      assert.equal(result.response, 'AssertionError: 3 != 2');
      assert.equal(result.stopReason, 'end_turn');
      assert.deepEqual(store.snapshot(key).claims[0].sourceIds, [sourceId]);
      console.log('PASS malformed claims preserve prior evidence and suppress all paired actions');
      return;
    }
    if (mode === 'steered') {
      assert.equal(requests, 5);
      assert.equal(writes, 0);
      assert.equal(result.response, 'Answered the new request.');
      console.log('PASS new input supersedes pending claim recovery');
      return;
    }
    assert.equal(writes, capped ? 0 : 1);
    if (capped) {
      const budgetStop = mode === 'bounded' || mode === 'run-budget';
      assert.equal(requests, budgetStop ? 3 : mode === 'run-shared' ? 6 : 5);
      assert.equal(
        result.stopReason,
        mode === 'bounded'
          ? 'max_turns_reached'
          : mode === 'run-budget'
            ? 'budget_turns_reached'
            : 'budget_context_claim_recovery_reached'
      );
      assert.match(result.response, /could not verify the evidence|没能确认完成任务所需的依据/);
      assert.doesNotMatch(
        JSON.stringify(result),
        /claim fixture narration|context_claim_rejected|blocked-at-limit/
      );
      assert.doesNotMatch(
        JSON.stringify(events.filter((event) => event.type !== 'text_draft_delta')),
        /claim fixture narration|context_claim_rejected/
      );
      assert.ok(!events.some((event) => event.type === 'text_draft_end' && event.accepted));
      assert.deepEqual(completionChecks, []);
      assert.equal(store.snapshot(key).claims.length, mode === 'run-shared' ? 1 : 0);
      assert.doesNotMatch(JSON.stringify(store.snapshot(key).messages), /claim fixture narration/);
      if (mode === 'interleaved')
        assert.match(JSON.stringify(store.snapshot(key).messages), /blocked-at-limit/);
    } else {
      assert.equal(result.response, 'Recorded the evidence and completed the fixture action.');
      assert.equal(result.stopReason, 'end_turn');
      assert.deepEqual(store.snapshot(key).claims[0].sourceIds, [sourceId]);
      if (visibleClaim) {
        assert.ok(
          completionChecks.length > 0,
          'the final answer must still pass completion validation'
        );
        assert.ok(
          completionChecks.every((answer) => !answer.includes('claim fixture narration')),
          'rejected declaration narration is not a completion candidate'
        );
        assert.ok(completionChecks.includes(result.response));
      }
    }
    console.log(
      capped
        ? `PASS ${mode}: recovery stops with a verified empty draft and a runtime failure message`
        : `PASS ${mode}: same run repairs evidence, preserves tool receipts and executes once`
    );
  } finally {
    await agent.close();
    store.close();
  }
}

async function nearFullWindow(workspace) {
  const store = new VersionedSessionStore(path.join(workspace, 'near-full.sqlite'));
  try {
    const key = 'near-full';
    const pipeline = new VersionedContextPipeline(store);
    await store.appendMessage(key, { role: 'user', content: 'Check test record. '.repeat(300) });
    await store.appendMessage(key, {
      role: 'assistant',
      content: [
        toolCall('context_claims', 'large-claim', {
          claims: Array.from({ length: 4 }, (_, i) =>
            claim(['missing'], [], `Fixture record ${i} `.repeat(80))
          ),
        }),
      ],
    });
    const receipt = {
      type: 'tool_result',
      tool_use_id: 'large-claim',
      content: '{"error":"context_claim_rejected","reason":"missing_source","ids":["missing"]}',
      is_error: true,
    };
    await store.appendMessage(key, { role: 'user', content: [receipt] });
    const ephemeral = [
      {
        role: 'assistant',
        timestamp: 0,
        content: [toolCall('context_claims', 'large-claim', { claims: [] })],
      },
      { role: 'user', timestamp: 0, content: [receipt] },
    ];
    const projection = await pipeline.prepare({
      sessionKey: key,
      window: 4096,
      output: 2048,
      minOutput: 2048,
      force: true,
      signal: new AbortController().signal,
      policyKey: 'claim-recovery-fixture',
      summarize: async () => '[]',
      ephemeral,
      measure: (messages) =>
        estimatePromptUnitsForContextWindow({
          messages,
          systemPrompt: 'Use available evidence.',
          charsPerTokenUnit: 4,
        }),
    });
    assert.equal(projection.output, 2048);
    assert.deepEqual(projection.messages.slice(-2), ephemeral);
    assert.doesNotMatch(JSON.stringify(projection.messages), /Fixture record/);
    console.log('PASS near-full 4K window retains the compact error pair and 2K output');
  } finally {
    store.close();
  }
}

const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-claim-recovery-'));
try {
  await rejectedReferences(workspace);
  await correctedBatch(workspace);
  for (const disposition of ['answer', 'execute']) {
    const f = await fixture(workspace, 'multi-quote-' + disposition);
    try {
      const first = 'The last packet belongs to arm-6.';
      const second = 'Do not use it for arm-7.';
      f.coordinator.admit({ id: 'new-input', text: first + ' ' + second });
      await f.turn.prepare();
      const decision = (quotes) =>
        call('turn_decision', 'fix-' + quotes.length, {
          disposition,
          ...(disposition === 'execute' ? { plan: ['Review earlier data'] } : {}),
          contextCorrections: quotes.map((quote) => ({ targetId: f.assistant.id, quote })),
        });
      const invalid = await f.turn.process([decision([first, 'not in the input'])], false);
      assert.ok(invalid.retry);
      assert.equal(f.store.snapshot(f.key).corrections.length, 0);
      const result = await f.turn.process([decision([second, first, second])], false);
      assert.equal(result.results[0].is_error, undefined);
      const saved = f.store.snapshot(f.key).corrections;
      assert.equal(saved.length, 1);
      assert.equal(saved[0].text, [first, second].join('\n'));
      for (const quote of [first, second])
        assert.equal(f.coordinator.hasRecordedCorrection(f.assistant.id, quote), true);
    } finally {
      f.store.close();
    }
  }
  await guardBoundaries(workspace);
  await loopRecovery(workspace);
  await loopRecovery(workspace, 'empty-sources');
  await loopRecovery(workspace, 'visible-claim');
  await loopRecovery(workspace, 'claim-only');
  for (const mode of [
    'bounded',
    'unlimited',
    'interleaved',
    'last-try-repaired',
    'no-progress',
    'run-shared',
    'run-budget',
    'cancelled',
    'cancelled-recovery',
    'steered',
  ])
    await loopRecovery(workspace, mode);
  await nearFullWindow(workspace);
} finally {
  await fs.rm(workspace, { recursive: true, force: true });
}
