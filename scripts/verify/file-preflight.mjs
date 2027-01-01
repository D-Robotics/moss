import assert from 'node:assert/strict';
import { mkdtemp, writeFile, stat, utimes, rm, readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as sdk from '../../dist/index.js';

const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'moss-preflight-')));
const key = 'a';
const owner = {};
const scope = { workspaceDir: root, sessionKey: key, fileReadScope: owner };
const file = path.join(root, 'app.txt');
const change = { path: 'app.txt', old_string: 'old', new_string: 'new' };
const edit = sdk.editFileTool;
const original = 'old\ntail\n';
try {
  {
    const smallWindow = { ...scope, contextWindowTokens: 4096 };
    const large = { path: 'large.txt', content: 'short' };
    await writeFile(path.join(root, large.path), 'sample test '.repeat(640));
    const body = await sdk.readFileTool.execute({ path: large.path }, smallWindow);
    assert.notEqual(sdk.truncateToolOutput('read_file', body, smallWindow), body);
    assert.match(await sdk.writeFileTool.prepareFileChanges(large, smallWindow), /truncated/);
  }
  await writeFile(file, original);
  assert.match(await sdk.readFileTool.execute({ path: 'app.txt' }, scope), /old/);
  for (const other of [
    { sessionKey: 'b' },
    { fileReadScope: {} },
    { workspaceDir: path.dirname(root), fileWriteRoots: [root] },
  ]) {
    const ctx = { ...scope, ...other };
    assert.match(
      await edit.execute({ ...change, path: file }, ctx),
      /read_file/,
      'a read never authorizes another scope'
    );
    assert.match(await sdk.readFileTool.execute({ path: file }, ctx), /old/);
  }
  const snapshot = await sdk.readWorkspaceFile('app.txt', scope);
  await assert.rejects(sdk.readWorkspaceFile('app.txt', scope, undefined, 1));
  await assert.rejects(sdk.readWorkspaceFile('app.txt', scope, undefined, Number.NaN));
  assert.equal(
    (await sdk.readWorkspaceFile('app.txt', scope, snapshot.version, Buffer.byteLength(original)))
      .content,
    original
  );
  assert.equal(snapshot.content, original);
  assert.equal((await sdk.readWorkspaceFile('app.txt', scope)).content, original);
  const tail = { ...change, old_string: 'tail', new_string: 'end' };
  const batch = { path: change.path, edits: [change, tail] };
  const mixed = [
    { ...change, edits: [tail] },
    { ...change, edits: [change, tail] },
    { ...change, new_string: '', edits: [tail] },
    { ...batch, old_string: ' ' },
    { ...batch, old_string: null, new_string: null },
    { ...batch, new_string: 'extra' },
    { ...batch, replace_all: true },
    { ...batch, old_str: 'old', new_str: 'new' },
    { ...batch, oldString: 'old', newString: 'new' },
  ];
  const batchPreview = await edit.prepareFileChanges(batch, scope);
  assert.match(batchPreview[0].diff, /\+ new/);
  assert.match(batchPreview[0].diff, /\+ end/);
  for (const input of mixed) {
    const refusal = await edit.prepareFileChanges(input, scope);
    assert.equal(typeof refusal, 'string', 'a mixed call must not preview a subset');
    assert.match(refusal, /old_string.*new_string.*edits\[\]/);
    assert.equal(await edit.execute(input, scope), refusal);
    assert.equal(await readFile(file, 'utf8'), original);
  }
  const placeholders = { ...batch, old_string: '', new_string: '', replace_all: false };
  assert.deepEqual(await edit.prepareFileChanges(placeholders, scope), batchPreview);
  assert.match(await edit.prepareFileChanges({ ...change, edits: [] }, scope), /empty/);
  const requests = [];
  const receipts = [];
  let decision = async () => ({ approved: true });
  const preflightFailures = [];
  const proposals = [];
  let id = 0;
  const agent = new sdk.MossAgent({
    workspaceDir: root,
    fileReadScope: owner,
    sessionStore: new sdk.InMemorySessionStore(),
    verificationGate: false,
    hooks: {
      onToolResult: (call, result) => {
        receipts.push(result.receipt);
        if (result.error?.context?.filePreflight) preflightFailures.push(call.name);
      },
      onBeforeToolExec: async (req) => {
        requests.push(req);
        return decision(req);
      },
    },
    llmProvider: {
      id: 'scripted',
      capabilities: { streaming: false },
      async complete() {
        const call = proposals.shift();
        if (!call) return { stopReason: 'end_turn', content: [{ type: 'text', text: 'Stop.' }] };
        return { stopReason: 'tool_use', content: [call] };
      },
    },
  });
  for (const tool of [
    edit,
    sdk.writeFileTool,
    sdk.applyPatchTool,
    sdk.moveFileTool,
    sdk.readFileTool,
  ])
    agent.tools.register(tool);
  async function attempt(input = change, name = 'edit_file', session = key) {
    proposals.push({ type: 'tool_use', id: 'id-' + ++id, name, input });
    for await (const event of agent.streamChat(session, 'Check change ' + id, {
      taskFlow: false,
    })) {
      if (event.type === 'error') assert.equal(event.errorDetails?.code, 'EXECUTION_INCOMPLETE');
    }
  }
  await attempt(change, 'edit_file', 'unknown');
  await attempt({ ...change, old_string: 'missing' });
  await attempt({ edits: [change, { ...change, old_string: 'missing' }] });
  await attempt(
    { patch: '*** Begin Patch\n*** Update File: app.txt\n@@\n-missing\n+new\n*** End Patch' },
    'apply_patch'
  );
  assert.equal(requests.length, 0);
  assert.deepEqual(
    receipts.map((r) => r.status),
    Array(4).fill('not_executed')
  );
  decision = async () => ({ approved: false, reason: 'Not now.' });
  for (const input of mixed) {
    await attempt(input);
    const last = receipts.at(-1);
    assert.equal(last.status, 'not_executed');
    assert.equal(last.dispatched, false);
    assert.equal(last.errorCode, 'USER_INPUT_INVALID');
  }
  assert.equal(requests.length, 0);
  assert.equal(preflightFailures.length, 4 + mixed.length);
  await attempt(placeholders);
  assert.deepEqual(requests.at(-1).input, batch);
  assert.deepEqual(requests.at(-1).fileChanges, batchPreview);
  assert.equal(receipts.at(-1).status, 'denied');
  assert.equal(await readFile(file, 'utf8'), original);
  await attempt({ file_path: change.path, old_str: change.old_string, new_str: change.new_string });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests.at(-1).input, change);
  assert.equal(receipts.at(-1).status, 'denied');
  const [preview] = requests.at(-1).fileChanges;
  assert.equal(preview.beforeVersion, snapshot.version);
  assert.match(preview.diff, /- old\n\+ new/);
  assert.equal(await readFile(file, 'utf8'), original);
  decision = async () => {
    const stamp = await stat(file);
    await writeFile(file, 'old\nrace\n');
    await utimes(file, stamp.atime, stamp.mtime);
    return { approved: true };
  };
  await attempt();
  assert.equal(await readFile(file, 'utf8'), 'old\nrace\n');
  await attempt();
  assert.equal(requests.length, 3);
  await assert.rejects(sdk.readWorkspaceFile('app.txt', scope, snapshot.version));
  await sdk.readWorkspaceFile('app.txt', scope);
  decision = async () => ({ approved: true });
  await attempt();
  const version = requests.at(-1).fileChanges[0].afterVersion;
  assert.equal(receipts.at(-1).status, 'succeeded');
  assert.equal(receipts.at(-1).changes[0].afterVersion, version);
  assert.equal(receipts.at(-1).changes[0].diff, undefined);
  assert.ok(preflightFailures.includes('edit_file'));
  await attempt({ path: 'app.txt' }, 'read_file');
  assert.equal(receipts.at(-1).target, 'app.txt');
  assert.equal(receipts.at(-1).version, version);
  assert.equal((await sdk.readWorkspaceFile('app.txt', scope, version)).content, 'new\nrace\n');
  await attempt({ path: 'copy.txt', content: 'copy' }, 'write_file');
  await attempt({ source: 'copy.txt', destination: 'copy2.txt' }, 'move_file');
  await attempt(
    { patch: '*** Begin Patch\n*** Delete File: copy2.txt\n*** End Patch' },
    'apply_patch'
  );
  assert.deepEqual(
    requests.slice(-3).map((r) => r.fileChanges[0].kind),
    ['create', 'move', 'delete']
  );
  await assert.rejects(readFile(path.join(root, 'copy2.txt')), { code: 'ENOENT' });
  decision = async () => ({
    approved: true,
    updatedInput: { path: 'unexpected.txt', content: 'rewrite' },
  });
  await attempt({ path: 'seed.txt', content: 'seed' }, 'write_file');
  await assert.rejects(readFile(path.join(root, 'unexpected.txt')), { code: 'ENOENT' });
  decision = async (req) => {
    const updatedInput = { path: 'expected.txt', content: 'rewrite' };
    const proposal = await req.prepareFileChanges(updatedInput);
    assert.equal(proposal[0].path, 'expected.txt');
    return { approved: true, updatedInput };
  };
  await attempt({ path: 'seed.txt', content: 'seed' }, 'write_file');
  assert.equal(await readFile(path.join(root, 'expected.txt'), 'utf8'), 'rewrite');
  // Re-propose a complete, reviewed edit in a later turn of the same run.
  await writeFile(file, original);
  await sdk.readWorkspaceFile(change.path, scope);
  const prior = requests.length;
  decision = async (req) => {
    assert.deepEqual(req.input, batch);
    assert.deepEqual(req.fileChanges, batchPreview);
    return { approved: true };
  };
  for (const input of [mixed[0], batch]) {
    proposals.push({ type: 'tool_use', id: 'id-' + ++id, name: 'edit_file', input });
  }
  const corrected = await agent.chat(key, 'Review both replacements.', {
    taskFlow: false,
    acceptance: {
      criteria: [{ metric: 'readback', expected: '==true' }],
      collectEvidence: async ({ taskId, revision }) => [
        {
          taskId,
          taskRevision: revision,
          source: 'external',
          metric: 'readback',
          observed: (await readFile(file, 'utf8')) === 'new\nend\n',
          timestamp: Date.now(),
          evidenceId: 'both-replacements',
        },
      ],
    },
  });
  assert.equal(requests.length, prior + 1);
  assert.deepEqual(
    corrected.toolResults.map((r) => [r.receipt.status, r.receipt.dispatched]),
    [
      ['not_executed', false],
      ['succeeded', true],
    ]
  );
  assert.deepEqual(corrected.toolCalls[0].input, mixed[0]);
  assert.equal(corrected.toolResults[0].error.context.filePreflight, true);
  assert.equal(await readFile(file, 'utf8'), 'new\nend\n');
  assert.equal(corrected.conclusion.status, 'accepted');
  assert.deepEqual(corrected.conclusion.evidenceIds, ['both-replacements']);
  decision = async () => ({ approved: true });
  for (const name of ['write_file', 'apply_patch']) {
    const target = name + '.txt';
    const targetPath = path.join(root, target);
    await writeFile(targetPath, 'before\n');
    const input =
      name === 'write_file'
        ? { path: target, content: 'after\n' }
        : {
            patch: `*** Begin Patch\n*** Update File: ${target}\n@@\n-before\n+after\n*** End Patch`,
          };
    const write = { type: 'tool_use', name, input };
    const priorRequests = requests.length;
    proposals.push(
      { ...write, id: 'id-' + ++id },
      { type: 'tool_use', id: 'id-' + ++id, name: 'read_file', input: { path: target } },
      { ...write, id: 'id-' + ++id }
    );
    const retry = await agent.chat(key, 'Read and retry ' + name, {
      taskFlow: false,
      acceptance: {
        criteria: [{ metric: 'readback', expected: '==true' }],
        collectEvidence: async ({ taskId, revision }) => [
          {
            taskId,
            taskRevision: revision,
            source: 'external',
            metric: 'readback',
            observed: (await readFile(targetPath, 'utf8')) === 'after\n',
            timestamp: Date.now(),
            evidenceId: 'retry-' + name,
          },
        ],
      },
    });
    assert.deepEqual(
      retry.toolResults.map(({ receipt }) => receipt.status),
      ['not_executed', 'succeeded', 'succeeded']
    );
    assert.equal(retry.toolResults[0].receipt.dispatched, false);
    assert.equal(retry.toolResults[0].error.context.filePreflight, true);
    assert.equal(requests.slice(priorRequests).filter((req) => req.fileChanges).length, 1);
    assert.equal(await readFile(targetPath, 'utf8'), 'after\n');
    assert.equal(retry.conclusion.status, 'accepted', name);
    assert.deepEqual(retry.conclusion.evidenceIds, ['retry-' + name]);
  }
  // A refused delete can be corrected only by a subsequent confirmed delete
  // of all its targets. Never reinterpret a write or a missing file as proof.
  {
    const files = ['draft.log', 'data.tmp'];
    for (const name of files) await writeFile(path.join(root, name), 'temporary');
    const batch = {
      type: 'tool_use',
      name: 'apply_patch',
      input: {
        patch: [
          '*** Begin Patch',
          ...files.map((f) => '*** Delete File: ' + f),
          '*** End Patch',
        ].join('\n'),
      },
    };
    proposals.push(
      { ...batch, id: 'id-' + ++id },
      ...files.map((path) => ({
        type: 'tool_use',
        name: 'read_file',
        id: 'id-' + ++id,
        input: { path },
      })),
      { ...batch, id: 'id-' + ++id }
    );
    const retry = await agent.chat(key, 'Remove both temporary files.', { taskFlow: false });
    assert.deepEqual(
      retry.toolResults.map((r) => r.receipt.status),
      ['not_executed', 'succeeded', 'succeeded', 'succeeded']
    );
    const last = retry.toolResults.at(-1).receipt;
    for (const name of files) await assert.rejects(stat(path.join(root, name)), { code: 'ENOENT' });
    assert.equal(last.changes.length, 2);
    assert.ok(last.changes.every((c) => c.kind === 'delete' && c.beforeVersion && !c.afterVersion));
    assert.equal(retry.conclusion.status, 'unverified');
    const assess = async (edit) => {
      const { toolCalls, toolResults } = structuredClone({
        toolCalls: retry.toolCalls,
        toolResults: retry.toolResults,
      });
      edit(toolResults.at(-1).receipt, toolCalls);
      return sdk.evaluateChatConclusion(
        { response: '', stopReason: 'end_turn', toolCalls, toolResults },
        { runId: last.runId, sessionKey: last.sessionKey, workspaceDir: root }
      );
    };
    for (const edit of [
      (r) => r.changes.pop(),
      (r) => {
        r.changes[0].beforeVersion = undefined;
      },
      (r) => {
        r.changes[1].afterVersion = 'still-there';
      },
      (r) => {
        r.changes[1].path = 'other.tmp';
      },
      (r) => {
        Object.assign(r.changes[0], { kind: 'create', afterVersion: 'different' });
      },
      (r) => {
        r.taskId = 'other';
      },
      (r) => {
        r.taskRevision = 12;
      },
      (r) => {
        r.status = 'replayed';
      },
      (r) => {
        r.dispatched = false;
      },
    ])
      assert.equal((await assess(edit)).status, 'blocked', edit.toString());
  }
  decision = async () => ({ approved: false });
  await attempt(
    { patch: '*** Begin Patch\n*** Add File: ../forbidden.txt\n+blocked\n*** End Patch' },
    'apply_patch'
  );
  assert.equal(receipts.at(-1).dispatched, false);
  assert.equal(receipts.at(-1).errorCode, 'TOOL_NOT_ALLOWED');
  // Two related files from one model proposal. No cached decision is involved.
  const paths = ['program.txt', 'checks.txt'];
  const lines = paths.map((_, i) => Array.from({ length: i ? 3 : 5 }, (_, n) => 'original-' + n));
  const patchOf = (create) => ({
    patch: [
      '*** Begin Patch',
      ...paths.flatMap((p, i) => [
        `*** ${create ? 'Add' : 'Update'} File: ${p}`,
        ...lines[i].flatMap((line) =>
          create ? ['+' + line] : ['@@', '-' + line, '+updated-' + line]
        ),
      ]),
      '*** End Patch',
    ].join('\n'),
  });
  const contents = () => Promise.all(paths.map((p) => readFile(path.join(root, p), 'utf8')));
  const review = async (create, allow) => {
    const proposal = patchOf(create);
    const count = requests.length;
    decision = async (req) => {
      assert.deepEqual(req.input, proposal);
      assert.deepEqual(
        req.fileChanges.map((c) => c.path),
        paths
      );
      for (const [i, c] of req.fileChanges.entries()) {
        assert.equal(c.kind, create ? 'create' : 'update');
        assert.equal(!!c.beforeVersion, !create);
        assert.ok(c.afterVersion && c.afterVersion !== c.beforeVersion);
        for (const line of lines[i])
          assert.ok(c.diff.includes('+ ' + (create ? '' : 'updated-') + line));
      }
      return allow
        ? { approved: true }
        : { approved: false, reason: 'declined', denialClass: 'user' };
    };
    await attempt(proposal, 'apply_patch');
    const receipt = receipts.at(-1);
    assert.equal(requests.length, count + 1);
    assert.equal(receipt.dispatched, allow);
    if (!allow) {
      assert.equal(receipt.status, 'denied');
      assert.equal(receipt.changes, undefined);
      return;
    }
    assert.equal(receipt.status, 'succeeded');
    assert.deepEqual(
      receipt.changes,
      requests.at(-1).fileChanges.map(({ diff: _diff, ...c }) => c)
    );
    for (const c of receipt.changes) await sdk.readWorkspaceFile(c.path, scope, c.afterVersion);
  };
  await review(true, true);
  const before = await contents();
  await review(false, false);
  assert.deepEqual(await contents(), before);
  await review(false, true);
  const after = await contents();
  assert.deepEqual(
    after,
    lines.map((group) => group.map((s) => 'updated-' + s).join('\n'))
  );
  const drift = { patch: patchOf(false).patch.replaceAll('original-', 'updated-original-') };
  const changes = await sdk.applyPatchTool.prepareFileChanges(drift, scope);
  assert.equal(changes.length, 2);
  await writeFile(path.join(root, paths[1]), 'independent edit');
  assert.match(
    await sdk.applyPatchTool.execute(drift, { ...scope, approvedFileChanges: changes }),
    /rejected|no longer matches/i
  );
  assert.deepEqual(await contents(), [after[0], 'independent edit']);
  console.log(
    '[file-preflight] one patch per decision, all file versions covered, refusal and drift leave both files untouched'
  );
  const long = 'line\n'.repeat(1000) + 'old\n';
  await writeFile(file, long);
  assert.equal((await sdk.readWorkspaceFile('app.txt', scope)).content, long);
  const [large] = await edit.prepareFileChanges(change, scope);
  assert.match(large.diff, /- old\n\+ new/);
  await agent.close();
  console.log(
    '[file-preflight] PASS isolation, mixed-form refusal, reviewed retry, denial, concurrent edits and readback'
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
