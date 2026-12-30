import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as sdk from '../../dist/index.js';

const change = (i, file = 'app.txt') => ({
  id: 'edit-' + i,
  name: 'edit_file',
  input: { path: file, old_string: 'old-' + i, new_string: 'new-' + i },
});
const five = Array.from({ length: 5 }, (_, i) => change(i));
const four = Array.from({ length: 4 }, (_, i) => change(i, 'test.txt'));
const fix = { ...change(0), input: { path: 'app.txt', old_string: 'new-0', new_string: 'fixed' } };
const source = (calls) => calls.map((c) => c.input.old_string).join('\n');
const initial = { 'app.txt': source(five), 'test.txt': source(four) };

async function run(batches, mode = 'review', files = initial) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'moss-edit-sequence-')));
  const fileReadScope = {};
  const sessionKey = 'isolated';
  const prompts = [],
    approvals = [],
    sequences = [];
  const wrapped = mode.startsWith('host');
  const reviewed = new Set();
  const dispatches = [];
  const skipped = [];
  const decisions = [];
  const signal = new AbortController();
  let turn = 0;
  const agent = new sdk.MossAgent({
    workspaceDir: root,
    fileReadScope,
    sessionStore: new sdk.InMemorySessionStore(),
    domainPrompt: false,
    verificationGate: false,
    taskIntent: false,
    onAgentLoopEvent(event) {
      if (event.type === 'tool_skipped') skipped.push(event.toolCallId);
      if (event.type === 'tool_approval_resolved')
        decisions.push([event.toolCallId, event.decision]);
    },
    maxLLMRetries: 0,
    hooks: {
      async onBeforeToolExec(request) {
        const { toolCallId, approvedEditSequence: prior } = request;
        const sequence =
          prior ?? (mode === 'legacy' ? undefined : await request.prepareEditSequence?.());
        approvals.push(toolCallId);
        if (!prior && !wrapped) prompts.push(mode === 'single' ? 1 : (sequence?.items.length ?? 1));
        if (!sequence || mode === 'single') return { approved: true };
        if (!prior) {
          assert.equal(await request.prepareEditSequence(), sequence);
          assert.equal(sequence.runId, 'run');
          assert.equal(sequence.sessionKey, sessionKey);
          assert.ok(Object.isFrozen(sequence) && Object.isFrozen(sequence.items));
          assert.equal(sequence.fileChanges.length, 1);
          const [combined] = sequence.fileChanges;
          assert.ok(combined.diff);
          let version = combined.beforeVersion;
          for (const item of sequence.items) {
            const [step] = item.fileChanges;
            assert.ok(Object.isFrozen(item.input) && Object.isFrozen(step));
            assert.ok(step.diff && step.path === combined.path);
            assert.equal(step.beforeVersion, version);
            version = step.afterVersion;
          }
          assert.equal(version, combined.afterVersion);
          sequences.push(sequence);
          if (mode === 'replay' && sequences.length > 1)
            return { approved: true, editSequence: sequences[0] };
          if (mode === 'deny')
            return {
              approved: false,
              editSequence: sequence,
              reason: 'declined',
              denialClass: 'user',
            };
          if (mode === 'copy') return { approved: true, editSequence: structuredClone(sequence) };
        } else {
          assert.equal(prior, sequences.at(-1));
          if (mode === 'cancel') signal.abort();
          if (mode === 'lost') return { approved: true };
          if (mode === 'error') throw new Error('fixture hook failed');
          if (mode === 'drift') await writeFile(path.join(root, 'app.txt'), 'unrelated');
          if (mode === 'deny-later')
            return { approved: false, reason: 'denied', denialClass: 'policy' };
          if (mode === 'rewrite')
            return { approved: true, editSequence: sequence, updatedInput: five[4].input };
        }
        const item = sequence.items.find((x) => x.toolCallId === toolCallId);
        assert.deepEqual(request.input, item.input);
        assert.deepEqual(request.fileChanges, item.fileChanges);
        return { approved: true, editSequence: sequence };
      },
    },
    llmProvider: {
      id: 'offline',
      capabilities: { streaming: false },
      async complete() {
        const calls = batches[turn++];
        if (!calls) return { stopReason: 'end_turn', content: [{ type: 'text', text: 'end' }] };
        return {
          stopReason: 'tool_use',
          content: structuredClone(calls).map(({ id, name, input }) => ({
            type: 'tool_use',
            id,
            name,
            input,
          })),
        };
      },
    },
  });
  try {
    for (const [file, content] of Object.entries(files)) {
      assert.equal(path.basename(file), file);
      await writeFile(path.join(root, file), content);
      await sdk.readWorkspaceFile(file, { workspaceDir: root, sessionKey, fileReadScope });
    }
    agent.tools.register(
      !wrapped
        ? sdk.editFileTool
        : {
            ...sdk.editFileTool,
            dispatchBoundary: 'host',
            async execute(input, ctx) {
              const sequence = ctx.approvedEditSequence;
              if (sequence) {
                assert.equal(sequence, sequences.at(-1));
                assert.equal(ctx.toolCallTurn, sequence.turn);
                const item = sequence.items.find((i) => i.toolCallId === ctx.toolCallId);
                assert.deepEqual(item.input, input);
                assert.deepEqual(ctx.approvedFileChanges, item.fileChanges);
                if (item === sequence.items[0]) {
                  prompts.push(sequence.items.length);
                  if (mode === 'host-deny') return 'Error: declined before dispatch';
                  reviewed.add(sequence);
                }
                assert.ok(reviewed.has(sequence));
              } else prompts.push(1);
              ctx.assertToolDispatchAllowed();
              ctx.beginToolDispatch();
              dispatches.push(ctx.toolCallId);
              if (mode === 'host-error' && dispatches.length === 2)
                throw new Error('fixture dispatch failed');
              if (mode === 'host-missing') return 'No version facts';
              return sdk.editFileTool.execute(input, ctx);
            },
          }
    );
    const result = await agent.chat(sessionKey, 'Apply the fixture edits.', {
      runId: 'run',
      maxTurns: batches.length + 2,
      abortSignal: signal.signal,
    });
    const receipts = result.toolResults.map((r) => r.receipt);
    const final = {};
    for (const file of Object.keys(files))
      final[file] = await readFile(path.join(root, file), 'utf8');
    assert.ok(!JSON.stringify(receipts).includes('editSequence'));
    return { prompts, approvals, sequences, receipts, final, dispatches, skipped, decisions };
  } finally {
    await agent.close();
    await rm(root, { recursive: true, force: true });
  }
}

const batches = [five, four, [fix]];
const reviewed = await run(batches);
assert.deepEqual(reviewed.prompts, [5, 4, 1]);
assert.deepEqual(
  reviewed.approvals,
  batches.flat().map((c) => c.id)
);
assert.equal(reviewed.receipts.length, 10);
assert.equal(new Set(reviewed.receipts.map((r) => r.receiptId)).size, 10);
assert.ok(reviewed.receipts.every((r) => r.status === 'succeeded' && r.dispatched));
for (const seq of reviewed.sequences)
  for (const item of seq.items) {
    const r = reviewed.receipts.find(
      (r) => r.turn === seq.turn && r.toolCallId === item.toolCallId
    );
    assert.deepEqual(
      r.changes,
      item.fileChanges.map(({ diff: _diff, ...change }) => change)
    );
  }
const ordinary = await run(batches, 'single');
assert.deepEqual(ordinary.prompts, Array(10).fill(1));
assert.deepEqual(reviewed.final, ordinary.final);
assert.equal(reviewed.final['app.txt'], 'fixed\nnew-1\nnew-2\nnew-3\nnew-4');
const wrapped = await run(batches, 'host');
assert.deepEqual(wrapped.prompts, [5, 4, 1]);
assert.deepEqual(wrapped.dispatches, reviewed.approvals);
assert.deepEqual(wrapped.final, ordinary.final);
assert.deepEqual(wrapped.decisions, [], 'Binding a preview does not decide for the user.');
for (const [mode, count] of [
  ['host-deny', 0],
  ['host-error', 2],
  ['host-missing', 1],
]) {
  const stopped = await run([five], mode);
  assert.deepEqual(
    stopped.skipped,
    [],
    'A stopped sequence already reports each undispatched outcome.'
  );
  assert.equal(stopped.dispatches.length, count);
  assert.equal(stopped.prompts.length, 1);
  assert.equal(stopped.receipts.length, 5);
  assert.ok(stopped.receipts.slice(count).every((r) => !r.dispatched));
  assert.equal(
    stopped.final['app.txt'],
    count === 2 ? source(five).replace('old-0', 'new-0') : source(five)
  );
}
const replay = await run([five, four], 'replay');
assert.deepEqual(replay.decisions, [[four[0].id, 'deny']]);
assert.equal(replay.final['test.txt'], source(four));
assert.ok(replay.receipts.slice(5).every((r) => !r.dispatched));
for (const mode of ['deny', 'copy', 'lost', 'error', 'drift', 'deny-later', 'rewrite', 'cancel']) {
  const { receipts, final, skipped, decisions } = await run([five], mode);
  if (['copy', 'lost', 'rewrite'].includes(mode))
    assert.deepEqual(decisions, [[five[mode === 'copy' ? 0 : 1].id, 'deny']], mode);
  assert.deepEqual(skipped, mode === 'deny' ? five.slice(1).map((c) => c.id) : [], mode);
  const first = mode === 'deny' || mode === 'copy' ? 0 : 1;
  assert.equal(receipts.filter((r) => r.status === 'succeeded').length, first, mode);
  assert.ok(
    receipts.slice(first + 1).every((r) => !r.dispatched),
    mode
  );
  assert.equal(
    final['app.txt'],
    mode === 'drift' ? 'unrelated' : first ? source(five).replace('old-0', 'new-0') : source(five),
    mode
  );
}
for (const candidates of [
  [[five[0], four[1]]],
  [[five[0]], [five[1]]],
  [[five[0], { ...fix, id: 'dependent' }]],
  [[five[0], { ...five[1], input: { ...five[1].input, new_string: 'old-0' } }]],
  [[five[0], { ...five[1], id: five[0].id }]],
  [[five[0], { ...five[1], input: { ...five[1].input, old_string: 'old-0\nold-1' } }]],
  [[five[0], { ...five[1], input: { ...five[1].input, replace_all: true } }]],
  [[five[0], four[1], five[2]]],
]) {
  const result = await run(candidates);
  assert.equal(result.sequences.length, 0);
}
console.log(
  '[edit-sequence] PASS 5+4+1, individual receipts, fallback, rejection, cancellation and drift'
);
