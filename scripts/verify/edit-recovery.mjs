#!/usr/bin/env node
/**
 * Real file/tool/agent-loop regression for the tool-loop-guard defaults.
 *
 * No limit is on by default: a wrong patch reaches the tool on every attempt
 * and the valid one applies in the same run. A host that sets the limits gets
 * the edit-thrash lock back. The read-scope lock is on in both modes.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { distResolve } from './lib/dist-resolve.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const load = (file) =>
  import(
    pathToFileURL(
      file.startsWith('contracts/')
        ? path.join(root, 'packages', 'contracts', 'dist', file.slice('contracts/'.length))
        : distResolve(root, file)
    ).href
  );
const { MossAgent } = await load('core/agent/moss-agent.js');
const { InMemorySessionStore } = await load('core/session/session.js');
const { registerBuiltinTools } = await load('tools/builtin.js');
const { readFileTool, editFileTool, applyPreciseEditToContent } = await load('tools/file-tools.js');
const {
  createToolLoopGuardState,
  recordToolLoopOutcome,
  recordPartialReadRefusal,
  shouldShortCircuitToolCall,
} = await load('core/tools/tool-loop-guard.js');
const { FILE_UNCHANGED_TRUNCATED_STUB } = await load('contracts/file-read-observation.js');
const workspaceDir = await fs.realpath(
  await fs.mkdtemp(path.join(os.tmpdir(), 'moss-edit-recovery-'))
);
const file = 'isp_node.py';
const fullPath = path.join(workspaceDir, file);
const patch = (line) => ({
  patch: `*** Begin Patch\n*** Update File: ${file}\n@@\n def main():\n-${line}\n+    return 2\n*** End Patch`,
});
const correct = patch('    return 1');
const ORIGINAL = 'def main():\n    return 1\n';
const PATCHED = 'def main():\n    return 2\n';

for (const name of ['MOSS_TOOL_LOOP_IDENTICAL_LIMIT', 'MOSS_TOOL_LOOP_EDIT_PATH_FAILURE_LIMIT']) {
  assert.equal(process.env[name], undefined, `${name} must not be set in the probe environment`);
}

const scriptProvider = (id, calls) => {
  let turn = 0;
  return {
    id,
    displayName: id,
    capabilities: { streaming: false },
    async complete() {
      const call = calls[turn++];
      return call
        ? {
            stopReason: 'tool_use',
            content: [{ type: 'tool_use', id: `${id}-${turn}`, name: call[0], input: call[1] }],
          }
        : {
            stopReason: 'end_turn',
            content: [{ type: 'text', text: 'The tool sequence is finished.' }],
          };
    },
  };
};

const runPatches = async (key, calls) => {
  const agent = new MossAgent({
    llmProvider: scriptProvider(key, calls),
    sessionStore: new InMemorySessionStore(),
    workspaceDir,
    baseSystemPrompt: 'Perform the provided local editing sequence.',
    domainPrompt: false,
  });
  registerBuiltinTools(agent);
  try {
    return (await agent.chat(key, 'Update the local function.', { maxTurns: 12 })).toolResults;
  } finally {
    await agent.close();
  }
};

try {
  // A small hunk often starts with a repeated line. Validate all its deletions.
  const { applyUpdateHunk, parsePatch } = await load('utils/apply-patch-core.js');
  const update = (before, diff, expected) => {
    const { hunks, errors } = parsePatch(
      `*** Begin Patch\n*** Update File: ${file}\n@@\n${diff}\n*** End Patch`
    );
    assert.deepEqual(errors, []);
    const { error, result } = applyUpdateHunk(before, hunks[0]);
    assert.equal(Boolean(error), expected === undefined, error);
    assert.equal(result, expected ?? before);
  };
  update('a\nb\na\nc\n', '-a\n-c\n+d', 'a\nb\nd\n');
  update('a\n}\nb\n}\n', '-a\n+A\n }\n+next', 'A\n}\nnext\nb\n}\n');
  update('a\nb\na\nc\n', '-a\n+A\n c', 'a\nb\nA\nc\n');
  update('a\nb\n', '-a\n+A\n missing');
  update('  a\n  b  \n  c\n', '-a\n+A\n b\n-c\n+C', '  A\n  b  \n  C\n');
  update('a\nb\na\nb\n', '-a\n-b\n+d');
  update('a\nb', '-b\n-c\n+d');
  update('  a\n  b\n', '-a\n-b\n+d', '  d\n');
  update('a\nb\n', '-a\n+x\n@@\n-x\n+y');
  update('a\nb\nc\n', '-a\n+x\n@@\n-c\n+z', 'x\nb\nz\n');

  update(
    'if x:\n    if y:\n        f()\n    g()\n',
    '-    if y:\n-        f()\n-        g()\n+    pass'
  );
  update('  a\n    b\n', '-a\n-  b\n+c\n+  d', '  c\n    d\n');
  update('  a\n    b\n', '-a\n-b\n+c');
  update('a\nb\n  a\n  c\n', '-a\n-c\n+d');

  // A leading number and tab can be real data, even in a replacement.
  const row = (source, oldString, newString) =>
    applyPreciseEditToContent(source, { oldString, newString, replaceAll: true });
  assert.equal(row('1\tred\n2\tred\n', '2\tred', '3\tblue').content, '1\tred\n3\tblue\n');
  assert.equal(row('red\n', 'red', '1\tblue').content, '1\tblue\n');
  assert.equal(row('red\n', '2\tred', 'blue').ok, false, 'never drop a missing key');
  assert.equal(row('red\n', '2\t', 'blue').ok, false, 'never search for an empty string');

  // --- Default: every attempt reaches the tool, the valid patch applies ---
  const page = { path: file, offset: 1, limit: 1 };
  const pastEnd = { path: file, offset: 99 };
  const editReturn = { path: file, old_string: 'return 1', new_string: 'return 2' };
  await fs.writeFile(fullPath, ORIGINAL);
  const reread = await runPatches('edit-after-page', [
    ['read_file', { path: file }],
    ['read_file', page],
    ['edit_file', editReturn],
    ['read_file', { path: file }],
  ]);
  assert.equal(reread[2].isError, false, reread[2].content);
  assert.equal(reread[3].content, `[full file]\n${PATCHED}`);
  assert.equal(await fs.readFile(fullPath, 'utf8'), PATCHED);
  const scope = { workspaceDir, sessionKey: 'page-version', fileReadScope: {} };
  await readFileTool.execute({ path: file }, scope);
  for (let i = 0; i < 2; i++)
    assert.match(await readFileTool.execute(pastEnd, scope), /^Error: offset/);
  const undo = { path: file, old_string: 'return 2', new_string: 'return 1' };
  assert.doesNotMatch(await editFileTool.execute(undo, scope), /^Error:/);
  assert.equal(await fs.readFile(fullPath, 'utf8'), ORIGINAL);
  await fs.writeFile(fullPath, PATCHED);
  await readFileTool.execute(page, scope);
  assert.match(await editFileTool.execute(undo, scope), /partial window/);
  assert.equal(await fs.readFile(fullPath, 'utf8'), PATCHED);
  console.log('[edit-recovery] ok only same-version pages preserve full read credit');

  await fs.writeFile(fullPath, ORIGINAL);
  const wrong = patch('    return 101');
  const recovery = await runPatches('edit-retry', [
    ['read_file', { path: file }],
    ['apply_patch', wrong],
    ['read_file', { path: file }],
    [
      'edit_file',
      {
        edits: [
          { path: file, old_string: 'main', new_string: 'staged' },
          { path: file, old_string: 'def staged():\n    return 99', new_string: 'oops' },
        ],
      },
    ],
    ['read_file', { path: file }],
    ['apply_patch', correct],
    ['read_file', { path: file }],
  ]);
  for (const index of [1, 3]) {
    assert.equal(recovery[index].isError, true);
    assert.equal(recovery[index + 1].content, `[full file]\n${ORIGINAL}`);
  }
  assert.doesNotMatch(recovery[3].content, /def staged/);
  assert.equal(recovery[5].isError, false);
  assert.equal(await fs.readFile(fullPath, 'utf8'), PATCHED);
  await fs.writeFile(fullPath, ORIGINAL);
  const results = await runPatches('edit-defaults', [
    ['read_file', { path: file }],
    ...Array.from({ length: 4 }, () => ['apply_patch', wrong]),
    ['apply_patch', correct],
    ['read_file', { path: fullPath }],
  ]);
  assert.equal(results.length, 7);
  assert.equal(
    results[0].content,
    `[full file]\n${ORIGINAL}`,
    'full reads expose source without artificial prefixes'
  );
  for (const result of results.slice(1, 5)) {
    assert.equal(result.isError, true, 'a wrong patch fails in the tool');
    assert.doesNotMatch(
      result.content,
      /loop guard|edit thrash|identical input/,
      'the failure is the tool result, not a guard stop'
    );
  }
  assert.equal(
    results[5].isError,
    false,
    'the valid patch applies on the fifth attempt at the path'
  );
  assert.equal(results[6].isError, false);
  assert.equal(await fs.readFile(fullPath, 'utf8'), PATCHED);
  console.log('[edit-recovery] ok default: 4 wrong patches reach the tool, the 5th applies');

  // --- Default: the read-scope lock still stops a shell write around it ---
  {
    const state = createToolLoopGuardState({ workspaceDir });
    recordToolLoopOutcome(
      state,
      { toolName: 'edit_file', status: 'failed' },
      { path: file, old_string: 'a', new_string: 'b' },
      'Error: descriptive text quoting You only read a partial window of a different file.'
    );
    assert.equal(state.readScopeLockedPaths.size, 0, 'error prose cannot create a path lock');
    const editCtx = {
      workspaceDir,
      sessionKey: 'window',
      fileReadScope: {},
      reportPartialReadRefusal: (path) => recordPartialReadRefusal(state, path),
    };
    await readFileTool.execute({ path: file, limit: 1 }, editCtx);
    await editFileTool.execute(undo, editCtx);
    assert.equal(state.readScopeLockedPaths.size, 1);
    assert.match(
      shouldShortCircuitToolCall(state, 'exec', { command: `echo x > ${file}` }) ?? '',
      /^shell write to edit-locked file /,
      'a shell write to a read-scope-locked path is stopped by default'
    );
    recordToolLoopOutcome(
      state,
      { toolName: 'read_file', status: 'succeeded' },
      { path: file },
      'full current content'
    );
    assert.equal(
      shouldShortCircuitToolCall(state, 'exec', { command: `echo x > ${file}` }),
      null,
      'a complete read releases the lock'
    );
  }
  console.log(
    '[edit-recovery] ok default: read-scope lock stops the shell detour until a full read'
  );

  // A partial-read refusal can happen in prepareFileChanges, before dispatch.
  {
    const state = createToolLoopGuardState({ workspaceDir });
    recordPartialReadRefusal(state, file);
    recordToolLoopOutcome(
      state,
      { toolName: 'edit_file', status: 'not_executed' },
      { path: file },
      '请先完整读取。'
    );
    recordToolLoopOutcome(
      state,
      { toolName: 'read_file', status: 'replayed' },
      { path: file },
      ORIGINAL
    );
    assert.match(
      shouldShortCircuitToolCall(state, 'exec', { command: `echo x > ${file}` }) ?? '',
      /^shell write to edit-locked file /
    );
  }

  process.env.MOSS_TOOL_LOOP_IDENTICAL_LIMIT = '3';
  process.env.MOSS_TOOL_LOOP_EDIT_PATH_FAILURE_LIMIT = '3';
  try {
    // Hosts with approval perform the edit preflight before dispatch. An opted-in
    // per-path retry budget must work there too, without charging denials as edits.
    {
      const state = createToolLoopGuardState({ workspaceDir });
      const record = (errorCode) =>
        recordToolLoopOutcome(
          state,
          { toolName: 'apply_patch', status: 'not_executed', errorCode },
          wrong,
          'localized detail'
        );
      const blocked = () => shouldShortCircuitToolCall(state, 'apply_patch', correct);
      for (let i = 0; i < 3; i++) record('TOOL_NOT_ALLOWED');
      assert.equal(blocked(), null);
      for (let i = 0; i < 3; i++) record('USER_INPUT_INVALID');
      assert.match(blocked() ?? '', /^edit thrash/);
      assert.equal(state.byToolFailure.has('apply_patch'), false);
      recordToolLoopOutcome(
        state,
        { toolName: 'read_file', status: 'succeeded' },
        { path: file },
        ORIGINAL
      );
      assert.equal(blocked(), null);
    }
    // --- Opt-in: the edit-thrash lock, unlocked by a complete read ---
    await fs.writeFile(fullPath, ORIGINAL);
    const locked = await runPatches('edit-recovery', [
      ['read_file', { path: file }],
      ...[101, 102, 103].map((n) => ['apply_patch', patch(`    return ${n}`)]),
      ['apply_patch', correct],
      ['read_file', { path: fullPath }],
      ['apply_patch', correct],
      ['read_file', { path: file }],
    ]);
    assert.equal(locked.length, 8);
    assert.equal(locked[7].isError, false);
    assert.ok(locked.slice(1, 4).every((r) => r.isError));
    assert.match(locked[4].content, /edit thrash on .*3 failed surgical edit/);
    assert.equal(locked[5].isError, false, 'absolute-path full re-read must execute');
    assert.equal(locked[6].isError, false, 'valid patch must recover in the same agent run');
    assert.equal(await fs.readFile(fullPath, 'utf8'), PATCHED);
    console.log(
      '[edit-recovery] ok opt-in: 3 failures -> blocked patch -> full read -> same patch applied'
    );

    // --- Opt-in: host-declared aliases go through the same guard ---
    await fs.writeFile(fullPath, ORIGINAL);
    const aliasCalls = [
      ['host_read', { file_path: file }],
      ...[101, 102, 103, 1].map((n) => [
        'host_edit',
        {
          file_path: file,
          old_string: `    return ${n}`,
          new_string: '    return 2',
        },
      ]),
      ['host_read', { file_path: fullPath }],
      ['host_edit', { file_path: file, old_string: '    return 1', new_string: '    return 2' }],
      ['host_read', { file_path: file }],
    ];
    const aliasAgent = new MossAgent({
      llmProvider: scriptProvider('offline-host-alias', aliasCalls),
      sessionStore: new InMemorySessionStore(),
      workspaceDir,
      domainPrompt: false,
    });
    const aliasSchema = {
      type: 'object',
      properties: {
        file_path: { type: 'string' },
        old_string: { type: 'string' },
        new_string: { type: 'string' },
      },
      required: ['file_path'],
    };
    aliasAgent.tools.register({
      ...readFileTool,
      name: 'host_read',
      inputSchema: aliasSchema,
      metadata: {
        ...readFileTool.metadata,
        classification: { ...readFileTool.metadata.classification, fileRead: true },
      },
      execute: (input, ctx) => readFileTool.execute({ path: input.file_path }, ctx),
    });
    aliasAgent.tools.register({
      ...editFileTool,
      name: 'host_edit',
      inputSchema: aliasSchema,
      execute: (input, ctx) => editFileTool.execute({ ...input, path: input.file_path }, ctx),
    });
    try {
      const aliased = await aliasAgent.chat('host-alias-recovery', 'Update the local file.', {
        maxTurns: 12,
      });
      assert.match(aliased.toolResults[4].content, /edit thrash/);
      assert.equal(aliased.toolResults[6].isError, false, aliased.toolResults[6].content);
      assert.equal(await fs.readFile(fullPath, 'utf8'), PATCHED);
      console.log(
        '[edit-recovery] ok host-declared aliases and file_path recover through normal tool registration'
      );
    } finally {
      await aliasAgent.close();
    }

    // --- Opt-in: only a complete read unlocks ---
    const state = createToolLoopGuardState({ workspaceDir });
    const fail = () => {
      for (let i = 0; i < 3; i++)
        recordToolLoopOutcome(
          state,
          { toolName: 'apply_patch', status: 'failed' },
          correct,
          'Patch rejected'
        );
    };
    const blocked = () => shouldShortCircuitToolCall(state, 'apply_patch', correct);
    fail();
    for (const [input, isError, text, outputTruncated] of [
      [{ path: file, offset: 1, limit: 1 }, false, '1\tdef main():', false],
      [{ path: file }, true, 'Error: read failed', false],
      [{ path: 'other.py' }, false, 'unrelated file', false],
      [{ path: file }, false, FILE_UNCHANGED_TRUNCATED_STUB, false],
      [{ path: file }, false, '1\tdef main():\n\n[... truncated, total 200000 chars]', false],
      [{ path: file }, false, 'full raw text', true],
    ]) {
      recordToolLoopOutcome(
        state,
        { toolName: 'read_file', status: isError ? 'failed' : 'succeeded' },
        input,
        text,
        outputTruncated
      );
      assert.match(
        blocked(),
        /^edit thrash/,
        'partial, failed, unrelated or truncated reads must not unlock edits'
      );
    }
    const source = '[full file]\nexample:\n[... truncated example]\n';
    const read = { toolName: 'read_file', status: 'succeeded' };
    recordToolLoopOutcome(state, read, { path: fullPath }, source, true);
    assert.match(blocked(), /^edit thrash/, 'a clipped source cannot release the lock');
    recordToolLoopOutcome(state, read, { path: fullPath }, source);
    assert.equal(blocked(), null, 'a complete read unlocks matching relative-path edits');
    fail();
    assert.match(blocked(), /^edit thrash/, 'new failed edits must re-arm the protection');
    console.log(
      '[edit-recovery] ok opt-in: partial/failed/unrelated/truncated reads stay locked; full read recovers; protection re-arms'
    );
  } finally {
    delete process.env.MOSS_TOOL_LOOP_IDENTICAL_LIMIT;
    delete process.env.MOSS_TOOL_LOOP_EDIT_PATH_FAILURE_LIMIT;
  }
} finally {
  await fs.rm(workspaceDir, { recursive: true, force: true });
}
