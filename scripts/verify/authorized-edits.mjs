import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as sdk from '../../dist/index.js';
import { createCliToolApprovalHook } from '../../dist/cli/approval.js';
import { parsePermissionRuleSpec } from '../../packages/core/dist/agent/permission-rules.js';

const edit = (i, file = 'app.txt') => ({
  id: 'edit-' + i,
  name: 'edit_file',
  input: { path: file, old_string: 'old-' + i, new_string: 'new-' + i },
});
const five = Array.from({ length: 5 }, (_, i) => edit(i));
const four = Array.from({ length: 4 }, (_, i) => edit(i, 'test.txt'));
const fix = { ...edit(0), input: { path: 'app.txt', old_string: 'new-0', new_string: 'fixed' } };
const source = (calls) => calls.map((c) => c.input.old_string).join('\n');
const initial = { 'app.txt': source(five), 'test.txt': source(four) };

async function run(batches, mode = 'scoped', files = initial) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'moss-authorized-edits-')));
  const fileReadScope = {};
  const sessionKey = 'isolated';
  const requests = [],
    prompts = [],
    dispatches = [],
    skipped = [];
  const cancel = new AbortController();
  let turn = 0;
  const allowed = Object.keys(files).map((file) =>
    parsePermissionRuleSpec('edit_file(' + file + ')', 'session', 'allow')
  );
  // The same policy sees each original proposal. A previous "yes" is never a rule.
  const check = createCliToolApprovalHook(
    'workspace-write',
    { HOME: root },
    {
      workspaceDir: root,
      detailMode: 'quiet',
      interactionMode: () => 'manual',
      readOnlyCeiling: mode === 'readonly',
      permissionRules: () => ({
        rules:
          mode === 'manual' || (mode === 'revoked' && dispatches.length)
            ? []
            : mode === 'partial'
              ? allowed.slice(0, 1)
              : allowed,
        sources: {},
      }),
    }
  );
  check.setAsker(async () => {
    prompts.push(requests.at(-1).toolCallId);
    return mode === 'manual' && prompts.length === 1 ? 'y' : 'n';
  });
  const agent = new sdk.MossAgent({
    workspaceDir: root,
    fileReadScope,
    sessionStore: new sdk.InMemorySessionStore(),
    domainPrompt: false,
    verificationGate: false,
    taskIntent: false,
    maxLLMRetries: 0,
    onAgentLoopEvent(e) {
      if (e.type === 'tool_skipped') skipped.push(e.toolCallId);
    },
    hooks: {
      async onBeforeToolExec(req) {
        requests.push(req);
        const decision = await check(req);
        if (mode === 'cancel') cancel.abort();
        if (mode === 'drift') await writeFile(path.join(root, req.input.path), 'concurrent');
        if (mode === 'rewrite') return { ...decision, updatedInput: five[1].input };
        return decision;
      },
    },
    llmProvider: {
      id: 'offline',
      capabilities: { streaming: false },
      async complete() {
        const calls = batches[turn++];
        return calls
          ? {
              stopReason: 'tool_use',
              content: structuredClone(calls).map(({ id, name, input }) => ({
                type: 'tool_use',
                id,
                name,
                input,
              })),
            }
          : { stopReason: 'end_turn', content: [{ type: 'text', text: 'end' }] };
      },
    },
  });
  try {
    for (const [file, content] of Object.entries(files)) {
      assert.equal(path.basename(file), file);
      await writeFile(path.join(root, file), content);
      await sdk.readWorkspaceFile(file, { workspaceDir: root, sessionKey, fileReadScope });
    }
    agent.tools.register({
      ...sdk.editFileTool,
      dispatchBoundary: 'host',
      async execute(input, ctx) {
        const request = requests.at(-1);
        assert.equal(ctx.toolCallId, request.toolCallId);
        assert.deepEqual(ctx.approvedFileChanges, request.fileChanges);
        ctx.assertToolDispatchAllowed();
        if (mode === 'host-deny') return 'Error: refused before dispatch';
        ctx.beginToolDispatch();
        dispatches.push(ctx.toolCallId);
        if (mode === 'unknown') {
          ctx.reportUnknownMutation();
          return 'Error: interrupted';
        }
        if (mode === 'exception') throw new Error('fixture failure');
        return sdk.editFileTool.execute(input, ctx);
      },
    });
    const result = await agent.chat(sessionKey, 'Apply the fixture edits.', {
      runId: 'run',
      maxTurns: batches.length + 2,
      abortSignal: cancel.signal,
    });
    const receipts = result.toolResults.map((r) => r.receipt);
    const final = {};
    for (const file of Object.keys(files))
      final[file] = await readFile(path.join(root, file), 'utf8');
    return { requests, prompts, dispatches, skipped, receipts, final };
  } finally {
    await agent.close();
    await rm(root, { recursive: true, force: true });
  }
}

const batches = [five, four, [fix]];
const result = await run(batches);
assert.equal(result.prompts.length, 0);
assert.deepEqual(
  result.dispatches,
  batches.flat().map((c) => c.id)
);
assert.equal(result.requests.length, 10);
assert.equal(new Set(result.receipts.map((r) => r.receiptId)).size, 10);
for (const [i, receipt] of result.receipts.entries()) {
  const req = result.requests[i];
  assert.ok(receipt.dispatched && receipt.status === 'succeeded');
  assert.equal(receipt.toolCallId, req.toolCallId);
  assert.deepEqual(
    receipt.changes,
    req.fileChanges.map(({ diff: _diff, ...change }) => change)
  );
}
assert.equal(result.final['app.txt'], 'fixed\nnew-1\nnew-2\nnew-3\nnew-4');
assert.equal(result.final['test.txt'], 'new-0\nnew-1\nnew-2\nnew-3');
const manual = await run([five], 'manual');
assert.deepEqual(manual.prompts, ['edit-0', 'edit-1']);
assert.deepEqual(manual.dispatches, ['edit-0']);
assert.equal(manual.receipts[1].status, 'denied');
assert.deepEqual(
  manual.skipped,
  five.slice(2).map((c) => c.id)
);
for (const mode of ['partial', 'revoked']) {
  const test = await run([[five[0], mode === 'partial' ? four[1] : five[1]]], mode);
  assert.deepEqual(test.prompts, ['edit-1']);
  assert.deepEqual(test.dispatches, ['edit-0']);
  assert.equal(test.receipts[1].status, 'denied');
}
for (const mode of [
  'readonly',
  'cancel',
  'host-deny',
  'unknown',
  'drift',
  'exception',
  'rewrite',
]) {
  const test = await run([[five[0]]], mode);
  assert.deepEqual(test.prompts, []);
  assert.equal(test.final['app.txt'], mode === 'drift' ? 'concurrent' : source(five), mode);
  assert.ok(!test.receipts.some((r) => r.status === 'succeeded'), mode);
  if (['readonly', 'cancel', 'host-deny'].includes(mode))
    assert.deepEqual(test.dispatches, [], mode);
  if (mode === 'unknown') assert.equal(test.receipts[0].mutationOutcome, 'unknown');
}
assert.ok(
  result.requests.every((r) => !('prepareEditSequence' in r) && !('approvedEditSequence' in r)),
  'No cross-call grant or proposal should be exported'
);
console.log(
  '[authorized-edits] PASS 10 scoped calls, zero prompts, version and receipt parity; manual, partial, revoked, readonly, deny, cancel, drift, rewrite and unknown'
);
