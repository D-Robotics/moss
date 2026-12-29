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
  const requests = [];
  const receipts = [];
  let decision = async () => ({ approved: true });
  const preflightFailures = [];
  let next;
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
        if (!next) return { stopReason: 'end_turn', content: [{ type: 'text', text: 'Stop.' }] };
        const call = next;
        next = undefined;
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
    next = { type: 'tool_use', id: 'id-' + ++id, name, input };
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
  await attempt();
  assert.equal(requests.length, 1);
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
  assert.equal(requests.length, 2);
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
  const long = 'line\n'.repeat(1000) + 'old\n';
  await writeFile(file, long);
  assert.equal((await sdk.readWorkspaceFile('app.txt', scope)).content, long);
  const [large] = await edit.prepareFileChanges(change, scope);
  assert.match(large.diff, /- old\n\+ new/);
  await agent.close();
  console.log(
    '[file-preflight] PASS isolation, preflight, denial, concurrent edits, retry and readback'
  );
} finally {
  await rm(root, { recursive: true, force: true });
}
