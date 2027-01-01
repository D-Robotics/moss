import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as sdk from '@rdk-moss/agent';
const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'moss-conclusion-')));
try {
  const criterion = { metric: 'quality', expected: '>=30' };
  const measure = (taskId, taskRevision, observed) => ({
    taskId,
    taskRevision,
    source: 'external',
    metric: 'quality',
    observed,
    result: 'pass',
    timestamp: 1,
    evidenceId: 'host-1',
  });
  const result = await sdk.runTask(
    {
      workspaceDir: root,
      maxTurns: 1,
      runTurn: async (_, __, { taskId }) => {
        await sdk.appendEvidenceRecord(root, measure(taskId, 0, 31));
        return 'draft';
      },
    },
    'Check quality',
    { acceptanceCriteria: [criterion] }
  );
  assert.equal(result.conclusion?.status, 'accepted');
  assert.deepEqual(result.conclusion.evidenceIds, ['host-1']);
  assert.deepEqual(sdk.taskConclusion(result.snapshot), result.conclusion);
  const sessionStore = new sdk.InMemorySessionStore();
  const agent = new sdk.MossAgent({
    workspaceDir: root,
    llmProvider: {
      id: 'fixture',
      displayName: 'fixture',
      capabilities: { streaming: false },
      async complete() {
        return { stopReason: 'end_turn', content: [{ type: 'text', text: 'all passed' }] };
      },
    },
    sessionStore,
  });
  try {
    const evaluate = async (revision, criteria, observations) =>
      (
        await agent.chat('demo', 'Check', {
          runId: 'sample',
          acceptance: { revision, criteria, collectEvidence: () => observations },
        })
      ).conclusion;
    assert.equal((await agent.chat('demo', 'hi')).conclusion.status, 'unverified');
    const evidence = measure('sample', 1, 31);
    assert.equal((await evaluate(1, [criterion], [evidence])).status, 'accepted');
    assert.equal((await evaluate(2, [criterion], [evidence])).status, 'incomplete');
    assert.equal(
      (await evaluate(1, [criterion], [{ ...evidence, observed: 29 }])).status,
      'failed'
    );
    const partial = await evaluate(
      1,
      [criterion, { metric: 'optional', expected: '==true', required: false }],
      [evidence]
    );
    assert.equal(partial.status, 'partial');
    assert.deepEqual(
      partial.unmet.map((r) => r.metric),
      ['optional']
    );
    assert.equal((await sdk.listTaskRecords(root)).length, 1);
  } finally {
    await agent.close();
  }
} finally {
  await fs.rm(root, { recursive: true, force: true });
}

const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'moss-state-')));
try {
  const workspaceDir = path.join(base, 'source');
  await fs.mkdir(workspaceDir);
  const owners = ['one', 'two'];
  const results = await Promise.all(
    owners.map((owner) =>
      sdk.withTaskStorage(workspaceDir, path.join(base, owner), async () => {
        const result = await sdk.runTask(
          {
            workspaceDir,
            maxTurns: 2,
            runTurn: async () => 'ready',
            acceptanceExecutor: async (spec) => {
              assert.equal(spec.workspaceDir, workspaceDir);
              return {
                exitCode: 0,
                passed: true,
                timedOut: false,
                endedAt: Date.now(),
                tail: 'observed',
              };
            },
          },
          owner,
          { acceptanceCommand: 'external' }
        );
        assert.equal(result.conclusion.status, 'accepted');
        assert.equal(result.conclusion.criteria[0].observed, 0);
        assert.equal(result.conclusion.evidenceIds.length, 1);
        assert.equal((await sdk.listTaskRecords(workspaceDir)).length, 1);
        return result.snapshot.taskId;
      })
    )
  );
  assert.notEqual(...results);
  assert.equal((await sdk.listTaskRecords(workspaceDir)).length, 0);
  assert.deepEqual(await fs.readdir(workspaceDir), []);
  for (const [i, owner] of owners.entries())
    assert.deepEqual(
      (await sdk.listTaskRecords(path.join(base, owner))).map((t) => t.taskId),
      [results[i]]
    );
} finally {
  await fs.rm(base, { recursive: true, force: true });
}

const testA = { name: 'run_tests', input: { file: 'a.js' }, ok: true };
const scope = { runId: 'check', sessionKey: 'chat' };
const receipt = (toolName, toolCallId) => ({
  ...scope,
  toolName,
  toolCallId,
  turn: 1,
  schemaVersion: 1,
  receiptId: toolCallId,
  dispatched: true,
  status: 'succeeded',
  mutating: false,
  durationMs: 0,
});
const local = async (...rows) =>
  sdk.evaluateChatConclusion(
    {
      response: 'pass',
      stopReason: 'end_turn',
      toolCalls: rows.map(({ name, input }, i) => ({ id: String(i), name, input })),
      toolResults: rows.map(({ ok, changes }, i) => ({
        toolUseId: String(i),
        content: '',
        isError: !ok,
        outcome: ok ? 'ok' : 'error',
        receipt: {
          ...receipt(rows[i].name, String(i)),
          turn: i + 1,
          status: ok ? 'succeeded' : 'failed',
          changes,
        },
      })),
    },
    {
      runId: 'check',
      sessionKey: 'chat',
      acceptance: { criteria: [{ metric: 'tests_pass', expected: '==true', scope: 'local' }] },
    }
  );
assert.equal(
  (
    await local(testA, {
      name: 'custom',
      input: {},
      ok: true,
      changes: [{ path: 'src.js', kind: 'update' }],
    })
  ).status,
  'incomplete'
);
assert.equal(
  (await local({ name: 'device_exec', input: { command: 'npm test' }, ok: true })).status,
  'incomplete'
);
const outstanding = await local({ ...testA, ok: false }, { ...testA, input: { file: 'b.js' } });
assert.equal(outstanding.status, 'failed');
assert.deepEqual(
  outstanding.unmet.map((c) => c.evidenceId),
  ['0']
);
assert.equal((await local({ ...testA, ok: false }, testA)).status, 'accepted');

const call = { id: 'check-test', name: 'exec', input: { command: 'npm test' } };
const facts = {
  ...receipt(call.name, call.id),
  exitCode: 0,
  verification: 'passed',
  evidenceIds: ['test-result'],
};
const successful = { toolUseId: call.id, outcome: 'ok', receipt: facts, content: 'FAIL example' };
const assess = (results, calls = [call]) =>
  sdk.evaluateChatConclusion({ toolCalls: calls, toolResults: results }, scope);
{
  // An unstarted plan has no test result, and only a later direct execution
  // in its own scope can replace it. A real failing test keeps its own identity.
  const step = (id, turn, command, changes = {}) => {
    const refused = id === 'plan';
    const result = refused ? 'blocked' : 'passed';
    const r = {
      ...receipt('run_tests', id),
      turn,
      target: 'host-a',
      verification: result,
      ...(refused
        ? { status: 'failed', errorCode: 'TOOL_EXECUTION_FAILED', checkPlanRejected: true }
        : { exitCode: 0 }),
      ...changes,
    };
    return {
      call: { id, name: 'run_tests', turn, input: { command } },
      result: {
        toolUseId: id,
        isError: refused,
        outcome: refused ? 'error' : 'ok',
        verification: result,
        receipt: r,
        content: 'opaque',
      },
    };
  };
  const run = (...pairs) =>
    sdk.evaluateChatConclusion(
      {
        response: 'Report',
        stopReason: 'end_turn',
        toolCalls: pairs.map((p) => p.call),
        toolResults: pairs.map((p) => p.result),
      },
      scope
    );
  const plan = step('plan', 2, 'node --test a.js | head');
  const direct = step('direct', 3, 'node --test a.js');
  const absent = await run(plan);
  assert.equal(absent.status, 'blocked');
  assert.deepEqual(absent.evidenceIds, []);
  assert.equal((await run(plan, direct)).status, 'accepted');
  for (const row of [
    step('elsewhere', 3, 'node --test b.js'),
    step('same', 2, 'node --test a.js'),
    step('other', 3, 'node --test a.js', { target: 'host-b' }),
    step('other', 3, 'node --test a.js', { taskId: 'another' }),
    step('other', 3, 'node --test a.js', { sessionKey: 'elsewhere' }),
    step('other', 3, 'node --test a.js', { runId: 'another' }),
    step('other', 3, 'node --test a.js', { exitCode: undefined }),
    step('other', 3, 'node --test a.js', { errorCode: 'TOOL_EXECUTION_FAILED' }),
    step('other', 3, 'node --test a.js', { backgroundId: 'job' }),
  ])
    assert.notEqual((await run(plan, row)).status, 'accepted');
  direct.call.input.cwd = 'other';
  assert.equal((await run(plan, direct)).status, 'blocked');
  delete direct.call.input.cwd;
  for (const patch of [
    { exitCode: 1 },
    { checkPlanRejected: undefined },
    { target: undefined },
    { mutationOutcome: 'unknown' },
  ]) {
    assert.notEqual(
      (await run(step('plan', 2, 'node --test a.js | head', patch), direct)).status,
      'accepted'
    );
  }
  const failing = step('real-failure', 2, 'node --test a.js', {
    status: 'failed',
    exitCode: 1,
    verification: 'failed',
    checkPlanRejected: true,
  });
  Object.assign(failing.result, { verification: 'failed', outcome: 'error', isError: true });
  assert.equal((await run(failing, step('other', 3, 'node --test b.js'))).status, 'failed');
  for (const patch of [
    { exitCode: undefined },
    { exitCode: undefined, verification: undefined },
    { errorCode: 'TOOL_EXECUTION_FAILED' },
    { checkPlanRejected: true },
  ]) {
    const invalid = step('invalid', 4, 'node --test a.js', patch);
    assert.notEqual((await run(invalid)).status, 'accepted');
    assert.equal((await run(failing, invalid)).status, 'failed');
    assert.ok(!(await run(plan, invalid)).criteria.some((row) => row.result === 'pass'));
  }
  const conflict = step('conflict', 3, 'node --test a.js');
  conflict.result.error = { code: 'TOOL_EXECUTION_FAILED' };
  assert.notEqual((await run(plan, conflict)).status, 'accepted');
  const second = step('other-plan', 3, 'node --test b.js', {
    status: 'failed',
    verification: 'blocked',
    exitCode: undefined,
    checkPlanRejected: true,
  });
  Object.assign(second.result, { outcome: 'error', isError: true, verification: 'blocked' });
  assert.equal((await run(plan, second, step('retry', 4, 'node --test a.js'))).status, 'blocked');
  const unnamed = step('plan', 2, 'node - | head');
  assert.equal((await run(unnamed, direct)).status, 'accepted');
  assert.equal((await run(unnamed, step('check', 3, 'tsc --noEmit'))).status, 'blocked');
}
{
  const proposal = (id, turn) => ({
    toolUseId: id,
    outcome: 'blocked',
    isError: true,
    content: 'Not permitted',
    error: { code: 'TOOL_NOT_ALLOWED' },
    receipt: {
      ...receipt('exec', id),
      turn,
      status: 'not_executed',
      dispatched: false,
      mutating: true,
      errorCode: 'TOOL_NOT_ALLOWED',
    },
  });
  const blocked = proposal('proposal', 1);
  const read = {
    toolUseId: 'read',
    outcome: 'ok',
    content: 'file',
    receipt: { ...receipt('read_file', 'read'), turn: 3 },
  };
  const evaluate = (toolResults, options = {}, stopReason = 'end_turn') =>
    sdk.evaluateChatConclusion(
      {
        response: 'Report',
        stopReason,
        toolResults,
        toolCalls: toolResults.map(({ receipt: r }) => ({
          id: r.toolCallId,
          name: r.toolName,
          turn: r.turn,
          input: r.toolName === 'exec' ? call.input : {},
        })),
      },
      { ...scope, ...options }
    );
  const resumed = await evaluate([blocked, proposal('other', 2), read]);
  assert.equal(resumed.status, 'unverified');
  assert.deepEqual(resumed.recovery.supersededProposalIds, ['proposal', 'other']);
  assert.deepEqual(resumed.evidenceIds, []);
  assert.equal(blocked.receipt.status, 'not_executed');
  assert.equal((await evaluate([blocked])).status, 'blocked');
  const unsettled = {
    ...blocked,
    error: { ...blocked.error, context: { unsettledMutation: true } },
  };
  const unresolved = await evaluate([unsettled, read]);
  assert.equal(unresolved.status, 'blocked');
  assert.equal(unresolved.recovery.supersededProposalIds, undefined);
  const nativeTask = [blocked, read].map((row) => ({
    ...row,
    receipt: { ...row.receipt, taskId: 'native' },
  }));
  assert.equal((await evaluate(nativeTask)).status, 'blocked');
  assert.equal((await evaluate([blocked, read], {}, 'max_tokens')).status, 'blocked');
  assert.equal(
    (
      await evaluate([blocked, read], {
        acceptance: { criteria: [{ metric: 'tests_pass', expected: '==true' }] },
      })
    ).status,
    'blocked'
  );
  for (const patch of [
    { dispatched: true },
    { denial: { denialClass: 'user' } },
    { errorCode: 'TOOL_LOOP_GUARD' },
    { exitCode: 1 },
    { backgroundId: 'job' },
    { changes: [{ path: 'file', kind: 'update' }] },
  ])
    assert.notEqual(
      (await evaluate([{ ...blocked, receipt: { ...blocked.receipt, ...patch } }, read])).status,
      'unverified'
    );
  for (const patch of [
    { turn: 1 },
    { sessionKey: 'other' },
    { taskRevision: 2 },
    { taskId: 'other' },
    { backgroundId: 'job' },
    { dispatched: false },
    { status: 'replayed' },
  ])
    assert.equal(
      (await evaluate([blocked, { ...read, receipt: { ...read.receipt, ...patch } }])).status,
      'blocked'
    );
  const check = { ...successful, receipt: { ...facts, turn: 4 } };
  assert.equal((await evaluate([blocked, read, check])).status, 'unverified');
  const failed = {
    ...check,
    outcome: 'error',
    isError: true,
    receipt: {
      ...check.receipt,
      status: 'failed',
      exitCode: 1,
      verification: 'failed',
    },
  };
  assert.equal((await evaluate([blocked, failed, read])).status, 'failed');
  assert.equal((await evaluate([blocked, failed])).status, 'failed');
  assert.equal(
    (await evaluate([blocked, { ...read, receipt: { ...read.receipt, status: 'unknown' } }]))
      .status,
    'unknown'
  );
  assert.equal((await evaluate([{ ...blocked, outcome: 'denied' }, read])).status, 'denied');
}
{
  const edit = (id, turn, path, rejected = false) => [
    { id, turn, name: 'edit_file', input: { edits: [{ path }] } },
    {
      toolUseId: id,
      outcome: rejected ? 'blocked' : 'ok',
      isError: rejected,
      ...(rejected && { error: { code: 'USER_INPUT_INVALID', context: { filePreflight: true } } }),
      receipt: {
        ...receipt('edit_file', id),
        turn,
        mutating: true,
        dispatched: !rejected,
        ...(rejected
          ? { status: 'not_executed', errorCode: 'USER_INPUT_INVALID' }
          : { changes: [{ path, kind: 'update', beforeVersion: 'v1', afterVersion: 'v2' }] }),
      },
    },
  ];
  const rejected = edit('proposal', 1, 'a.py', true);
  const repaired = edit('repair', 2, 'a.py');
  const check = [call, { ...successful, receipt: { ...facts, turn: 3 } }];
  const evaluate = (...steps) =>
    assess(
      steps.map((step) => step[1]),
      steps.map((step) => step[0])
    );
  const ordinary = await evaluate(repaired);
  assert.equal(ordinary.status, 'unverified');
  assert.equal(ordinary.reason, undefined);
  assert.deepEqual(ordinary.criteria, []);
  assert.deepEqual(ordinary.evidenceIds, []);
  const requested = await sdk.evaluateChatConclusion(
    { toolCalls: [repaired[0]], toolResults: [repaired[1]] },
    { ...scope, acceptance: { criteria: [{ metric: 'tests_pass', expected: '==true' }] } }
  );
  assert.equal(requested.status, 'incomplete');
  assert.equal(requested.unmet[0].result, 'no-evidence');
  assert.equal((await evaluate(rejected, repaired, check)).status, 'accepted');
  const batch = structuredClone(rejected);
  batch[0].input.edits.push({ file_path: 'b.py' });
  const other = edit('other', 2, 'b.py');
  assert.equal((await evaluate(batch, repaired, other, check)).status, 'accepted');
  const mixed = structuredClone(rejected);
  mixed[0].input = {
    path: 'a.py',
    old_string: 'original',
    new_string: 'corrected',
    edits: [{ path: 'b.py', old_string: 'before', new_string: 'after' }],
  };
  assert.equal((await evaluate(mixed, other, check)).status, 'blocked');
  assert.equal((await evaluate(mixed, repaired, other, check)).status, 'accepted');
  const older = structuredClone(rejected);
  const newer = structuredClone(repaired);
  older[1].receipt.taskRevision = 1;
  newer[1].receipt.taskRevision = 2;
  assert.equal((await evaluate(older, newer, check)).status, 'blocked');
  const replay = structuredClone(repaired);
  replay[1].receipt.status = 'replayed';
  const denied = structuredClone(rejected);
  denied[1].outcome = denied[1].receipt.status = 'denied';
  const unrelated = structuredClone(rejected);
  delete unrelated[1].error.context;
  const foreign = structuredClone(repaired);
  foreign[1].receipt.sessionKey = 'other';
  const remote = structuredClone(repaired);
  remote[0].name = remote[1].receipt.toolName = 'device_file_write';
  const write = structuredClone(rejected);
  write[0].name = write[1].receipt.toolName = 'write_file';
  write[0].input.path = 'other.py';
  const staleCheck = [call, { ...successful, receipt: { ...facts, turn: 1 } }];
  const rewritten = structuredClone(rejected);
  rewritten[1].error.context.filePreflight = false;
  const wrongVersion = structuredClone(repaired);
  wrongVersion[1].receipt.version = 'v3';
  const otherTask = structuredClone(repaired);
  otherTask[1].receipt.taskId = 'other';
  const patch = edit('patch', 1, 'a.py', true);
  patch[0].name = patch[1].receipt.toolName = 'apply_patch';
  patch[0].input = {
    patch: [
      '*** Begin Patch',
      '*** Update File: a.py',
      '@@',
      '-old',
      '+new',
      '*** Add File: b.py',
      '+new',
      '*** End Patch',
    ].join('\n'),
  };
  const overwrite = structuredClone(other);
  overwrite[0].name = overwrite[1].receipt.toolName = 'write_file';
  overwrite[0].input = { path: 'b.py', content: 'new' };
  const fixed = await evaluate(patch, repaired, overwrite, check);
  assert.equal(fixed.status, 'accepted');
  assert.deepEqual(fixed.evidenceIds, ['test-result']);
  const proposal = (...operations) => {
    const step = structuredClone(patch);
    step[0].input.patch = ['*** Begin Patch', ...operations, '*** End Patch'].join('\n');
    return step;
  };
  const removeA = '*** Delete File: a.py';
  const removeB = '*** Delete File: b.py';
  const addA = '*** Add File: a.py\n+new';
  const addB = '*** Add File: b.py\n+new';
  const deletion = proposal(removeA);
  assert.equal((await evaluate(proposal(removeA, addA), repaired, check)).status, 'accepted');
  const replacement = proposal(removeA, removeB, addA, addB);
  assert.equal((await evaluate(replacement, repaired, overwrite, check)).status, 'accepted');
  assert.equal((await evaluate(replacement, repaired, overwrite)).status, 'unverified');
  assert.equal((await evaluate(replacement, repaired, check)).status, 'blocked');
  assert.equal((await evaluate(replacement, overwrite, check)).status, 'blocked');
  for (const invalid of [
    proposal(removeA, addB),
    proposal(addA, removeA),
    proposal(removeA, removeA, addA),
    proposal(removeA, '*** Update File: a.py\n@@\n-old\n+new', addA),
    proposal(removeA, addA, removeB),
  ])
    assert.equal((await evaluate(invalid, repaired, overwrite, check)).status, 'blocked');
  const policy = structuredClone(patch);
  policy[1].receipt.errorCode = 'TOOL_NOT_ALLOWED';
  const failedCheck = structuredClone(check);
  Object.assign(failedCheck[1].receipt, { status: 'failed', verification: 'failed', exitCode: 1 });
  failedCheck[1].outcome = 'error';
  assert.equal((await evaluate(patch, repaired, overwrite, failedCheck)).status, 'failed');
  const unchanged = structuredClone(repaired);
  unchanged[1].receipt.changes[0].afterVersion = 'v1';
  assert.equal((await evaluate(replacement, unchanged, overwrite, check)).status, 'blocked');
  const attempted = structuredClone(patch);
  attempted[1].receipt.dispatched = true;
  const unknown = structuredClone(repaired);
  unknown[1].receipt.mutationOutcome = 'unknown';
  assert.equal((await evaluate(patch, unknown, overwrite, check)).status, 'unknown');
  assert.equal((await evaluate(patch, denied, repaired, overwrite, check)).status, 'denied');
  for (const steps of [
    [patch, repaired, check],
    [patch, overwrite, check],
    [patch, repaired, overwrite],
    [patch, foreign, overwrite, check],
    [patch, newer, overwrite, check],
    [patch, replay, overwrite, check],
    [patch, wrongVersion, overwrite, check],
    [patch, unchanged, overwrite, check],
    [patch, repaired, overwrite, staleCheck],
    [attempted, repaired, overwrite, check],
    [policy, repaired, overwrite, check],
    [deletion, repaired, check],
    [rejected, check],
    [rejected, other, check],
    [batch, repaired, check],
    [rejected, staleCheck, repaired],
    [rejected, repaired, staleCheck],
    [write, repaired, check],
    [rewritten, repaired, check],
    [rejected, wrongVersion, check],
    [rejected, otherTask, check],
    [rejected, replay, check],
    [rejected, foreign, check],
    [rejected, remote, check],
    [denied, repaired, check],
    [unrelated, repaired, check],
    [rejected, edit('concurrent', 1, 'a.py'), check],
  ])
    assert.notEqual((await evaluate(...steps)).status, 'accepted');
}
{
  const command = 'python3 -I -B /tmp/project/check.py';
  const board = (id, name, exitCode, target = 'lab', cmd = command) => [
    {
      id,
      name,
      input: name === 'device_exec' ? { command: cmd } : { path: '/tmp/project/settings.json' },
    },
    {
      toolUseId: id,
      content: '',
      outcome: exitCode ? 'error' : 'ok',
      isError: !!exitCode,
      receipt: {
        ...receipt(name, id),
        target,
        exitCode,
        status: exitCode ? 'failed' : 'succeeded',
      },
    },
  ];
  const before = board('first', 'device_exec', 1);
  const edit = board('repair', 'device_file_write');
  const after = board('retest', 'device_exec', 0);
  const run = (...steps) =>
    assess(
      steps.map((s, i) => ({ ...s[1], receipt: { ...s[1].receipt, turn: i + 1 } })),
      steps.map((s) => s[0])
    );
  const fixed = await run(before, edit, after);
  assert.equal((await run(before)).status, 'failed');
  assert.notEqual((await run(before, after)).status, 'failed');
  assert.equal(fixed.status, 'accepted');
  assert.equal(fixed.criteria[0].scope, 'device');
  assert.deepEqual(fixed.evidenceIds, ['retest']);
  const other = board('elsewhere', 'device_exec', 0, 'other');
  const different = board('different', 'device_exec', 0, 'lab', 'python3 verify_other.py');
  const stale = board('newer', 'device_file_write');
  const failedEdit = board('bad-write', 'device_file_write', 1);
  assert.equal((await run(failedEdit, edit, after)).status, 'accepted');
  const retry = board('retry', 'device_file_write');
  const dropped = board('dropped', 'device_file_write', 1);
  for (const [request, result] of [retry, dropped]) {
    request.input.content = 'data';
    result.receipt.mutating = true;
    delete result.receipt.exitCode;
  }
  Object.assign(dropped[1].receipt, {
    dispatched: false,
    status: 'not_executed',
    errorCode: 'TOOL_EXECUTION_FAILED',
  });
  const proof = {
    kind: 'device_write',
    path: retry[0].input.path,
    afterVersion: 'sha256:3a6eb0790f39ac87c94f3856b2dd2c5d110e6811602261a9a923d3bb23adc8b7:4',
  };
  retry[1].receipt.changes = [proof];
  for (const sequence of [[retry], [dropped, retry]]) {
    const transfer = await run(...sequence);
    assert.equal(transfer.status, 'unverified');
    assert.deepEqual(transfer.evidenceIds, []);
    assert.deepEqual(transfer.criteria, []);
  }
  const required = await sdk.evaluateChatConclusion(
    { toolCalls: [retry[0]], toolResults: [retry[1]] },
    {
      ...scope,
      acceptance: { targetDeviceId: 'lab', criteria: [{ metric: 'booted', expected: '==true' }] },
    }
  );
  assert.equal(required.status, 'incomplete');
  assert.equal(required.unmet[0].metric, 'booted');
  assert.equal(
    (await run(retry, board('exec', 'device_exec', 0, 'lab', 'true'))).status,
    'incomplete'
  );
  assert.equal((await run(retry, stale)).status, 'incomplete');
  assert.equal((await run(retry, board('local', 'write_file'))).status, 'incomplete');
  const second = structuredClone(retry);
  second[0].id =
    second[1].toolUseId =
    second[1].receipt.toolCallId =
    second[1].receipt.receiptId =
      'second';
  second[0].input.path = second[1].receipt.changes[0].path = '/tmp/project/other.json';
  assert.equal((await run(retry, second)).status, 'unverified');
  second[1].receipt.target = 'other';
  assert.equal((await run(retry, second)).status, 'incomplete');
  const recovered = await run(dropped, retry, after);
  assert.equal(recovered.status, 'accepted');
  assert.deepEqual(recovered.evidenceIds, ['retest']);
  // A host task id is optional and distinct from the run id. Once present,
  // every receipt used for this device write and its check must agree.
  const tagged = structuredClone([dropped, retry, after]);
  for (const [, result] of tagged) {
    result.receipt.taskId = 'task-A';
    result.receipt.taskRevision = 1;
  }
  assert.equal((await run(...tagged)).status, 'accepted');
  for (const taskId of ['task-B', undefined]) {
    const otherCheck = structuredClone(tagged);
    otherCheck[2][1].receipt.taskId = taskId;
    const conflict = await run(...otherCheck);
    assert.equal(conflict.status, 'incomplete');
    assert.deepEqual(conflict.evidenceIds, []);
  }
  const resolved = (first) =>
    sdk.recoveredDeviceWrites(
      sdk.pairToolResults(
        [first[0], retry[0]],
        [first[1], { ...retry[1], receipt: { ...retry[1].receipt, turn: 2 } }],
        scope
      )
    );
  assert.deepEqual([...resolved(dropped)], ['dropped']);
  for (const change of [
    { _synthetic: 'missing_tool_result' },
    ...[0, 1, null].map((exitCode) => ({ receipt: { ...dropped[1].receipt, exitCode } })),
  ]) {
    const conflict = structuredClone(dropped);
    Object.assign(conflict[1], change);
    assert.equal(resolved(conflict).size, 0);
    assert.equal((await run(conflict, retry, after)).status, 'incomplete');
  }
  for (const change of [
    { target: 'other' },
    { sessionKey: 'other' },
    { taskRevision: 9 },
    { dispatched: true, status: 'unknown' },
    { status: 'denied' },
    { errorCode: 'TOOL_NOT_ALLOWED' },
  ]) {
    const rejected = structuredClone(dropped);
    Object.assign(rejected[1].receipt, change);
    assert.notEqual((await run(rejected, retry, after)).status, 'accepted');
  }
  for (const change of [{ path: '/other' }, { afterVersion: 'unconfirmed' }]) {
    const wrong = structuredClone(retry);
    Object.assign(wrong[1].receipt.changes[0], change);
    assert.equal((await run(wrong)).status, 'incomplete');
    assert.equal((await run(dropped, wrong)).status, 'incomplete');
    assert.notEqual((await run(dropped, wrong, after)).status, 'accepted');
  }
  const differentPayload = structuredClone(dropped);
  differentPayload[0].input.content = 'other';
  assert.equal((await run(differentPayload, retry)).status, 'incomplete');
  assert.notEqual((await run(differentPayload, retry, after)).status, 'accepted');
  assert.notEqual((await run(retry, dropped, after)).status, 'accepted');
  assert.notEqual((await run(dropped, retry)).status, 'accepted');
  assert.equal((await run(edit)).reason, 'missing_evidence');
  for (const seq of [
    [failedEdit, after],
    [edit, after, board('overwrite', 'device_exec', 0, 'lab', 'printf bad > settings.json')],
    [edit, other],
    [before, edit, different],
    [edit, after, stale],
    [edit, board('noop', 'device_exec', 0, 'lab', 'true')],
    [edit, board('lost', 'device_exec', null)],
    [edit, board('elsewhere', 'device_file_write', undefined, 'other'), after],
    [edit, board('host', 'write_file'), after],
  ])
    assert.notEqual((await run(...seq)).status, 'accepted');
  const withHost = await sdk.evaluateChatConclusion(
    { toolCalls: [edit[0], after[0]], toolResults: [edit[1], after[1]] },
    { ...scope, acceptance: { criteria: [{ metric: 'quality', expected: '>=30' }] } }
  );
  assert.notEqual(withHost.status, 'accepted');
}
{
  const diag = (id, ok, target = 'sandbox') => [
    {
      name: 'diagnostics',
      id,
      input: {},
    },
    {
      toolUseId: id,
      content: '',
      outcome: ok ? 'ok' : 'error',
      receipt: {
        ...receipt('diagnostics', id),
        turn: id === 'first' ? 1 : 2,
        status: ok ? 'succeeded' : 'failed',
        target,
        exitCode: ok ? 0 : 2,
        verification: ok ? 'passed' : 'failed',
        diagnosticChecks: [
          { kind: 'typecheck', status: ok ? 'passed' : 'failed', exitCode: ok ? 0 : 2 },
        ],
      },
    },
  ];
  const [a, b] = diag('first', false);
  const [c, d] = diag('last', true);
  assert.equal(
    (await assess([b, successful], [a, { ...call, input: { command: 'tsc --noEmit other.ts' } }]))
      .status,
    'failed'
  );
  assert.equal((await assess([b, diag('last', true, 'other')[1]], [a, c])).status, 'failed');
  assert.equal((await assess([b, d], [a, c])).status, 'accepted');
}
for (const mismatch of [
  { sessionKey: 'another' },
  { runId: 'another' },
  { toolCallId: 'another' },
  { toolName: 'read_file' },
  { dispatched: false },
  { exitCode: undefined },
  { exitCode: 1 },
  { exitCode: null },
  { verification: 'failed' },
]) {
  assert.notEqual(
    (await assess([{ ...successful, receipt: { ...facts, ...mismatch } }])).status,
    'accepted',
    JSON.stringify(mismatch)
  );
}
for (const [calls, results] of [
  [[call, call], [successful]],
  [[call], [successful, successful]],
  [[call, { id: 'edit', name: 'edit_file', input: {} }], [successful]],
]) {
  assert.notEqual((await assess(results, calls)).status, 'accepted');
}
const accepted = await assess([successful]);
assert.equal(accepted.status, 'accepted');
assert.deepEqual(accepted.evidenceIds, ['test-result']);
const paired = sdk.pairToolResults([call], [successful], scope);
assert.equal(paired[0].result, successful);
assert.equal(
  sdk.pairToolResults([call], [successful], { ...scope, runId: 'wrong' })[0].result,
  undefined
);
assert.equal(
  sdk.pairToolResults([call], [{ tool_use_id: call.id, receipt: facts }], scope)[0].result.receipt,
  facts
);
assert.equal(sdk.pairToolResults([call], [successful, successful])[0].result, undefined);
assert.deepEqual(
  sdk.pairToolResults([call, call], [successful]).map((r) => r.result),
  [undefined, undefined]
);
assert.equal(sdk.hasSuccessfulToolOutcome(successful), true);
for (const override of [
  { outcome: 'replayed' },
  { is_error: true },
  { aborted: { by: 'timeout' } },
  { execution: 'hook-blocked' },
]) {
  assert.equal(sdk.hasSuccessfulToolOutcome({ ...successful, ...override }), false);
}
assert.equal(sdk.verificationMetrics.test, 'tests_pass');
assert.deepEqual(sdk.verifiedToolEvidence(accepted, paired), [
  {
    metric: 'tests_pass',
    id: call.id,
    name: call.name,
    turn: 1,
    receiptId: call.id,
    evidenceId: 'test-result',
  },
]);
for (const mismatch of [
  { runId: 'other' },
  { sessionKey: 'other' },
  { status: 'replayed' },
  { exitCode: 1 },
]) {
  const rows = sdk.pairToolResults([call], [{ ...successful, receipt: { ...facts, ...mismatch } }]);
  assert.deepEqual(sdk.verifiedToolEvidence(accepted, rows), []);
}

const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'moss-owner-')));
const host = {
  workspaceDir: dir,
  requireExecutionAdapter: true,
  llmProvider: {
    id: 'offline',
    displayName: 'offline',
    capabilities: { streaming: false },
    async complete() {
      return { stopReason: 'end_turn', content: [{ type: 'text', text: 'draft' }] };
    },
  },
};
{
  const plan = ['node --test', 'node --test'];
  const callbackTurns = [];
  const agent = sdk.createAgent({
    workspaceDir: dir,
    sessionStore: new sdk.InMemorySessionStore(),
    hooks: { onToolResult: (call) => callbackTurns.push(call.turn) },
    llmProvider: {
      ...host.llmProvider,
      async complete() {
        const command = plan.shift();
        if (!command) return host.llmProvider.complete();
        return {
          stopReason: 'tool_use',
          content: [{ type: 'tool_use', id: 'same', name: 'exec', input: { command } }],
        };
      },
    },
    executionAdapter: {
      async execute() {
        return {
          exitCode: plan.length,
          stdout: '# tests 1\n# pass ' + (1 - plan.length) + '\n# fail ' + plan.length,
          stderr: '',
          timedOut: false,
        };
      },
    },
    requireExecutionAdapter: true,
  });
  sdk.registerBuiltinTools(agent);
  try {
    const run = await agent.chat('multi', 'Verify', { runId: 'turns', maxTurns: 5 });
    assert.equal(run.conclusion.status, 'accepted', JSON.stringify(run.conclusion));
    const turns = run.toolResults.map((row) => row.receipt.turn);
    assert.equal(new Set(turns).size, 2);
    assert.deepEqual(
      run.toolCalls.map((call) => call.turn),
      turns
    );
    assert.deepEqual(callbackTurns, turns);
    const reversed = sdk.pairToolResults(run.toolCalls, [...run.toolResults].reverse());
    assert.deepEqual(
      reversed.map((pair) => pair.result?.receipt.turn),
      turns
    );
    const repeated = sdk.pairToolResults([run.toolCalls[0], run.toolCalls[0]], run.toolResults);
    assert.ok(repeated.every((pair) => !pair.result));
  } finally {
    await agent.close();
  }
}
const ready = Promise.withResolvers();
const done = Promise.withResolvers();
const owner = sdk.createMossRuntime({
  ...host,
  sessionKey: 'owner',
  executionAdapter: {
    async execute(spec) {
      ready.resolve(spec.purpose);
      await done.promise;
      return { exitCode: 0, timedOut: false, stdout: 'ok', stderr: '' };
    },
  },
});
const other = sdk.createMossRuntime({ ...host, sessionKey: 'visitor' });
try {
  const run = owner.runTask('verify project', { acceptanceCommand: 'check' });
  assert.equal(await Promise.race([ready.promise, run]), 'acceptance');
  const [task] = await owner.listTasks();
  const before = await owner.events(task.taskId);
  const blocked = await other.resumeTask(task.taskId);
  assert.equal(blocked.resume.blocked, 'session_unavailable');
  assert.deepEqual(await owner.events(task.taskId), before);
  done.resolve();
  assert.equal((await run).conclusion.status, 'accepted');
  let checks = 0;
  const refused = await sdk.runTask(
    {
      workspaceDir: dir,
      runTurn: sdk.createAgentTurnRunner(
        {
          async chat() {
            return { response: 'draft', conclusion: { status: 'denied' } };
          },
        },
        'chat'
      ),
      acceptanceExecutor: async () => {
        checks++;
        return { exitCode: 0, timedOut: false, passed: true, tail: '', endedAt: Date.now() };
      },
    },
    'decline',
    { acceptanceCommand: 'check' }
  );
  assert.equal(checks, 0);
  assert.equal(refused.conclusion.status, 'denied');

  // A replayed write cannot shortcut execution and go straight to verification.
  let turns = 0;
  const runner = sdk.createAgentTurnRunner(
    {
      async *streamChat(key, prompt, options) {
        turns++;
        assert.equal(key, 'issued');
        assert.ok(prompt && options.userInput.id === 'goal:' + options.taskId);
        const edit = { ...receipt('edit_file', 'write'), dispatched: false, status: 'replayed' };
        yield { type: 'tool_end', toolName: 'edit_file', outcome: 'ok', receipt: edit };
        yield { type: 'done', result: { response: 'draft' } };
      },
    },
    'issued'
  );
  const repeated = await sdk.runTask(
    {
      workspaceDir: dir,
      runTurn: runner,
      acceptanceExecutor: async () => ({
        exitCode: 0,
        timedOut: false,
        passed: true,
        tail: '',
        endedAt: Date.now(),
      }),
    },
    'repeat',
    { acceptanceCommand: 'check' }
  );
  assert.equal(repeated.conclusion.status, 'accepted');
  assert.equal(turns, 2);
} finally {
  done.resolve();
  await Promise.all([owner.close(), other.close()]);
  await fs.rm(dir, { recursive: true, force: true });
}

// A standalone run of the edited program is a smoke check, not a test suite.
{
  const { evaluateVerificationCompletionGate } =
    await import('../../packages/core/dist/loop-hooks/verification-completion-gate.js');
  const script = async ({
    command = 'python calc.py',
    write = {},
    exec = {},
    input = {},
    acceptance,
    later = false,
  } = {}) => {
    const calls = [
      { id: 'w', name: 'write_file', input: { path: 'calc.py' } },
      { id: 'e', name: 'exec', input: { command, ...input } },
    ];
    if (later) calls.push({ ...calls[0], id: 'w2' });
    const results = calls.map(({ name, id }, i) => ({
      toolUseId: id,
      content: i === 1 ? '5' : 'saved',
      outcome: 'ok',
      receipt: {
        ...receipt(name, id),
        turn: i + 1,
        mutating: true,
        ...(i === 1
          ? { target: 'local', exitCode: 0, ...exec }
          : { changes: [{ kind: 'update', path: 'calc.py', afterVersion: 'v2' }], ...write }),
      },
    }));
    const messages = calls.flatMap((call, i) => [
      { role: 'assistant', content: [{ type: 'tool_use', ...call }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, ...results[i] }] },
    ]);
    const gate = evaluateVerificationCompletionGate({
      messages,
      response: '5',
      totalToolCalls: calls.length,
    });
    const verdict = await sdk.evaluateChatConclusion(
      { response: '5', toolCalls: calls, toolResults: results },
      { ...scope, acceptance }
    );
    return { gate, verdict };
  };
  const ok = await script();
  assert.equal(ok.gate.ok, true, ok.gate.reason);
  assert.equal(ok.verdict.status, 'accepted');
  assert.equal(ok.verdict.criteria[0].metric, 'edited_script_exit_ok');
  assert.deepEqual(ok.verdict.evidenceIds, ['e']);
  const scoped = await script({ write: { taskRevision: 3 }, exec: { taskRevision: 3 } });
  assert.equal(scoped.verdict.criteria[0].metric, 'edited_script_exit_ok');
  const stale = await script({ write: { taskRevision: 2 }, exec: { taskRevision: 3 } });
  assert.ok(!stale.verdict.criteria?.some((c) => c.metric === 'edited_script_exit_ok'));
  assert.notEqual(
    (
      await script({
        acceptance: { criteria: [{ metric: 'tests_pass', expected: '==true', scope: 'local' }] },
      })
    ).verdict.status,
    'accepted'
  );
  for (const bad of [
    { command: 'python other.py' },
    { exec: { toolCallId: 'wrong-id' } },
    { write: { toolCallId: 'wrong-id' } },
    { write: { changes: [{ kind: 'update', path: 'else.py', afterVersion: 'v2' }] } },
    {
      write: {
        changes: [
          { kind: 'update', path: 'calc.py', afterVersion: 'v2' },
          { kind: 'create', path: 'unrelated.py', afterVersion: 'v1' },
        ],
      },
    },
    { command: 'python calc.py | cat' },
    { command: 'python calc.py && echo ok' },
    { command: 'python -c "print(5)"' },
    { input: { cwd: 'different' } },
    { input: { run_in_background: true } },
    { exec: { exitCode: null } },
    { exec: { exitCode: 1 } },
    { exec: { dispatched: false } },
    { exec: { status: 'replayed' } },
    { exec: { backgroundId: 'bg' } },
    { exec: { target: 'device' } },
    { exec: { runId: 'stale' } },
    { exec: { turn: 1 } },
    { exec: { sessionKey: 'other' } },
    { write: { changes: [] } },
    { write: { status: 'failed' } },
    { later: true },
  ]) {
    const { gate, verdict } = await script(bad);
    assert.equal(gate.ok, false, JSON.stringify(bad));
    assert.notEqual(verdict.status, 'accepted', JSON.stringify(bad));
  }
}
