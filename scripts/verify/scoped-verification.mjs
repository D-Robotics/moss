import assert from 'node:assert/strict';
import * as sdk from '@rdk-moss/agent';
import { evaluateVerificationCompletionGate } from '../../packages/core/dist/loop-hooks/verification-completion-gate.js';

const scope = { runId: 'run', sessionKey: 'session' };
const a = 'node test_a.cjs';
const b = 'node test_b.cjs';
const masked = a + ' 2>&1 | tail';
const red = { command: a, exit: 7 };
const ctest = 'ctest --output-on-failure';
const ctestPipeline = ctest + ' | tail -n 10';
const ctestFailure = '0% tests passed, 1 tests failed out of 1';

// A missing admission field must not permanently veto the same corrected command.
// The first failed execution remains failed; only the later real pass is evidence.
{
  const command = 'python3 -m unittest -v tests/test_sample.py';
  const input = { command, timeout_ms: 60000 };
  const retry = { ...input, effect: 'inspect' };
  const target = 'fixture:workspace';
  const tool = {
    ...sdk.execTool,
    metadata: { ...sdk.execTool.metadata, approvalOnlyParameters: ['effect'] },
    inputSchema: {
      ...sdk.execTool.inputSchema,
      required: ['command', 'effect'],
      properties: {
        ...sdk.execTool.inputSchema.properties,
        effect: { type: 'string', enum: ['inspect', 'change'] },
      },
    },
  };
  const steps = [input, retry, retry, retry];
  const exits = [1, 0, 0];
  const approvals = [];
  const records = [];
  const agent = sdk.createAgent({
    workspaceDir: process.cwd(),
    sessionStore: new sdk.InMemorySessionStore(),
    domainPrompt: false,
    hooks: {
      onBeforeToolExec(request) {
        approvals.push(request.input);
        return { approved: true };
      },
      onToolResult(call, result) {
        records.push({ call, result });
      },
    },
    llmProvider: {
      id: 'offline',
      displayName: 'offline',
      capabilities: { streaming: false },
      async complete() {
        const args = steps.shift();
        return args
          ? {
              stopReason: 'tool_use',
              content: [{ type: 'tool_use', id: 'reused', name: tool.name, input: args }],
            }
          : { stopReason: 'end_turn', content: [{ type: 'text', text: 'Checked.' }] };
      },
    },
    requireExecutionAdapter: true,
    executionAdapter: {
      target,
      async execute(spec) {
        assert.equal(spec.command, command);
        const exitCode = exits.shift();
        return {
          exitCode,
          timedOut: false,
          stdout: '',
          stderr: 'Ran 21 tests in 1s\n' + (exitCode ? 'FAILED (failures=1)' : 'OK'),
        };
      },
    },
  });
  agent.tools.register(tool);
  try {
    const run = await agent.chat(scope.sessionKey, 'Verify the suite', {
      runId: scope.runId,
      maxTurns: 7,
    });
    const { toolCalls, toolResults } = run;
    assert.equal(toolResults.length, 4);
    assert.deepEqual(
      toolResults.map((r) => r.receipt.exitCode),
      [undefined, 1, 0, 0]
    );
    assert.equal(toolResults[0].receipt.dispatched, false);
    assert.equal(toolResults[0].receipt.status, 'not_executed');
    assert.equal(toolResults[0].error.code, 'USER_INPUT_INVALID');
    assert.equal(approvals.length, 3);
    assert.deepEqual(exits, []);
    assert.equal(run.conclusion.status, 'accepted', JSON.stringify(run.conclusion));
    assert.deepEqual(run.conclusion.evidenceIds, [toolResults[3].receipt.receiptId]);
    const assess = (calls, results, options = scope) =>
      sdk.evaluateChatConclusion(
        { response: 'Checked.', toolCalls: calls, toolResults: results },
        options
      );
    const early = await assess(toolCalls.slice(0, 2), toolResults.slice(0, 2));
    assert.equal(early.status, 'blocked');
    assert.equal(early.criteria[0].result, 'fail');
    assert.equal((await assess(toolCalls.slice(0, 3), toolResults.slice(0, 3))).status, 'accepted');
    assert.equal((await assess(toolCalls, [...toolResults].reverse())).status, 'accepted');
    assert.equal(
      (
        await assess(
          records.map((r) => r.call),
          records.map((r) => r.result)
        )
      ).status,
      'accepted'
    );
    assert.equal(toolResults[0].outcome, 'blocked');
    const rejected = toolResults[0],
      success = toolResults[2];
    const original = toolCalls[0],
      corrected = toolCalls[2];
    assert.deepEqual(rejected.receipt.commandBinding.missing, ['effect']);
    assert.equal(rejected.receipt.target, undefined);
    assert.equal(rejected.receipt.commandBinding.target, target);
    assert.equal(
      success.receipt.commandBinding.workspaceRef,
      rejected.receipt.commandBinding.workspaceRef
    );
    assert.equal(JSON.stringify(rejected.receipt).includes(process.cwd()), false);
    const check = (edit, expected = 'blocked') => {
      const calls = structuredClone([original, corrected]);
      const results = JSON.parse(JSON.stringify([rejected, success]));
      results[0].error = { code: 'USER_INPUT_INVALID', message: 'localized' };
      edit(calls, results);
      return assess(calls, results).then((c) => assert.equal(c.status, expected, edit.toString()));
    };
    await check(() => {}, 'accepted');
    for (const input of [
      { command: command + ' --fast' },
      { command: 'node --test' },
      { cwd: 'elsewhere' },
      { env: { MODE: 'test' } },
      { timeout_ms: 61000 },
      { run_in_background: true },
      { effect: undefined },
    ])
      await check((c) => Object.assign(c[1].input, input));
    for (const data of [
      { commandBinding: undefined },
      { target: 'different' },
      { backgroundId: 'job' },
      { errorCode: 'OTHER' },
      { sessionKey: 'other' },
      { runId: 'other' },
      { taskId: 'other' },
      { taskRevision: 3 },
      { exitCode: null },
      { dispatched: false },
      { status: 'replayed' },
    ])
      await check((_, r) => Object.assign(r[1].receipt, data));
    await check((_, r) => {
      r[1].receipt.commandBinding.workspaceRef = 'other';
    });
    await check((_, r) => {
      r[0].receipt.commandBinding = undefined;
    });
    await check((_, r) => {
      r[0].receipt.dispatched = true;
    });
    await check((_, r) => {
      r[0].receipt.target = 'other';
    });
    await check((_, r) => {
      r[0].receipt.errorCode = 'OTHER';
    });
    await check((_, r) => {
      r[0].error.code = 'OTHER';
    });
    await check((_, r) => {
      r[1].outcome = 'replayed';
    });
    await check((_, r) => {
      r[1].execution = { timedOut: true, exitCode: 0 };
    });
    await check((c, r) => {
      c[1].id = r[1].toolUseId = r[1].receipt.toolCallId = 'parallel';
      c[1].turn = r[1].receipt.turn = c[0].turn;
    });
    await check((c, r) => {
      c[1].name = r[1].receipt.toolName = 'device_exec';
    });
    await check((_, r) => {
      r[1].receipt.status = 'denied';
      r[1].outcome = 'denied';
    }, 'denied');
    await check((_, r) => {
      r[1].aborted = { by: 'user' };
    }, 'cancelled');
    await check((_, r) => {
      r[1].receipt.mutationOutcome = 'unknown';
    }, 'unknown');
    await check((_, r) => {
      r[0].receipt.status = 'timed_out';
      r[0].receipt.dispatched = true;
    });
    assert.equal((await assess([corrected], [success])).status, 'accepted');
    console.log(
      'PASS only a later matching command repairs a missing admission field; original delivery facts and terminal states survive'
    );
  } finally {
    await agent.close();
  }
}

function fixture(steps) {
  const toolCalls = [];
  const toolResults = [];
  const messages = [];
  for (const [i, step] of steps.entries()) {
    const {
      command,
      id = String(i),
      turn = i + 1,
      device,
      cwd,
      exit = 0,
      facts,
      name = device ? 'device_exec' : 'exec',
      outcome = exit ? 'error' : 'ok',
    } = typeof step === 'string' ? { command: step } : step;
    const call = { id, name, turn, input: { command, cwd } };
    const receipt = {
      ...scope,
      schemaVersion: 1,
      toolName: name,
      toolCallId: id,
      receiptId: 'r' + (i + 1),
      target: device ?? 'local',
      turn,
      dispatched: true,
      mutating: name === 'device_file_write',
      status: exit ? 'failed' : 'succeeded',
      exitCode: exit,
      ...facts,
    };
    const result = {
      toolUseId: id,
      content: 'warning on stderr',
      outcome,
      isError: !!exit,
      receipt,
    };
    toolCalls.push(call);
    toolResults.push(result);
    messages.push(
      { role: 'assistant', content: [{ type: 'tool_use', ...call }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, ...result }] }
    );
  }
  return { toolCalls, toolResults, messages, response: 'Checks passed.' };
}
const run = (steps, options = {}) =>
  sdk.evaluateChatConclusion(fixture(steps), { ...scope, ...options });
const gate = (steps) => evaluateVerificationCompletionGate(fixture(steps)).ok;
const project = 'python3 "check project.py"';
const same = "python3 'check project.py'";
const checkReport = (command, output, exitCode = 0) =>
  sdk.assessCommandVerification({ command, output, exitCode });
for (const output of [
  '42/43 checks passed',
  '1 failed\nRESULT: PASS',
  '0 checks executed, 0 failures',
  '1 checks passed, 1 skipped',
  'FAIL',
  'Pass: 0 of 0',
  'VERDICT: PARTIAL\n2 checks passed',
  '43/43 checks passed\n[exit code: 7]',
  'Checks passed: 3 of 5',
  '0 failures',
  '1 error\n2 checks passed',
]) {
  assert.deepEqual(
    checkReport(project, output),
    { status: 'failed', verification: 'failed' },
    output
  );
  assert.equal(sdk.testReportStatus(project, output), 'failed', output);
  assert.equal(checkReport('echo example', output).status, 'passed');
}
for (const output of [
  '43/43 checks passed',
  'RESULT: PASS',
  '2 checks run, 0 failures',
  'Pass: 5 of 5',
  '43 checks passed, 0 failed',
  'Ran 3 checks, 0 errors',
  '1,200/1,200 checks passed',
]) {
  assert.deepEqual(
    checkReport(project, output),
    { status: 'passed', verification: 'passed' },
    output
  );
  assert.equal(sdk.testReportStatus(project, output), 'passed');
  assert.equal(checkReport(project, output, null).status, 'no-evidence');
  assert.equal(checkReport(project, output, 7).status, 'failed');
}
assert.deepEqual(sdk.analyzeVerificationCommand(project).checks, ['check']);
assert.equal(sdk.analyzeVerificationCommand(project).selfCheck, true);
assert.deepEqual(
  sdk.analyzeVerificationCommand(project).steps,
  sdk.analyzeVerificationCommand(same).steps
);
assert.equal(sdk.testReportStatus(project, 'warning on stderr'), undefined);
assert.equal(checkReport(project, '').status, 'no-evidence');
assert.equal(checkReport(project + ' | tail', 'RESULT: PASS').status, 'no-evidence');
for (const cmd of [
  'python3 -c "print(1)" check.py',
  'python3 app.py check.py',
  'node app.js',
  'echo "RESULT: PASS"',
  'node check.mjs --help',
  'printf "FAIL" | grep -q FAIL',
]) {
  assert.equal(sdk.analyzeVerificationCommand(cmd).selfCheck, undefined, cmd);
  assert.equal(checkReport(cmd, '1 failed\nRESULT: PASS').verification, undefined);
  assert.equal(sdk.testReportStatus(cmd, '42/43 checks passed'), undefined);
}
for (const cmd of [
  'node check.mjs',
  'python3 -B verify.py',
  'bash -e self-check.sh',
  './audit.sh',
]) {
  assert.equal(checkReport(cmd, '42/43 checks passed').status, 'failed', cmd);
}
assert.equal(
  sdk.testReportStatus('python3 -m unittest', 'Ran 3 tests in 1s\nOK\n[exit code: 1]'),
  'failed'
);
assert.equal(
  checkReport('python3 -m unittest', 'Ran 3 tests in 1s\nOK (skipped=1)').status,
  'passed'
);
const scriptResult = (command, output) => {
  const { verification } = checkReport(command, output);
  const failed = verification === 'failed';
  return {
    command,
    outcome: failed ? 'error' : 'ok',
    facts: { verification, status: failed ? 'failed' : 'succeeded' },
  };
};
const suite = 'python3 -m unittest';
for (const output of [
  'Ran 3 tests in 1s\nOK\nFAILED',
  'Ran 3 tests in 1s\nFAILED\nOK',
  'Ran 3 tests in 1s\nOK\nFAILED (errors=1)',
]) {
  assert.equal(sdk.testReportStatus(suite, output), 'failed');
  assert.equal(checkReport(suite, output).status, 'failed');
}
assert.equal(
  checkReport(suite, 'warning: FAILED appears in a sample\nRan 3 tests in 1s\nOK').status,
  'passed'
);
assert.equal(checkReport('echo FAILED', 'Ran 3 tests in 1s\nOK\nFAILED').status, 'passed');
const localCheck = 'node check.mjs';
const processAttempt = (output, exit) => {
  const { verification } = checkReport(localCheck, output, exit);
  const failed = exit !== 0 || verification === 'failed';
  return {
    command: localCheck,
    exit,
    outcome: failed ? 'error' : 'ok',
    facts: { status: failed ? 'failed' : 'succeeded', verification },
  };
};
const quiet = processAttempt('ok', 0);
const crash = processAttempt('failed', 1);
assert.equal(sdk.testReportStatus(localCheck, 'failed'), undefined);
assert.equal(sdk.testReportStatus(localCheck, 'ok'), undefined);
assert.equal((await run([crash])).status, 'failed');
assert.equal((await run([crash, quiet])).status, 'unverified');
assert.equal((await run([crash, { ...quiet, turn: 1 }])).status, 'failed');
assert.equal((await run([crash, { ...quiet, command: localCheck + ' --fast' }])).status, 'failed');
assert.equal((await run([crash, { ...quiet, command: 'node --version' }])).status, 'failed');
const saved = { name: 'write_file' };
const read = { name: 'read_file' };
const progress = await run([saved, crash, read, quiet]);
assert.equal(progress.status, 'unverified');
assert.deepEqual(progress.criteria, []);
assert.deepEqual(progress.evidenceIds, []);
assert.equal(gate([saved, crash, read, quiet]), true);
for (const report of [
  '42/43 checks passed',
  'FAIL',
  'FAILED',
  '1 failed',
  '0 checks executed, 0 failures',
  '1 passed, 1 skipped',
]) {
  const failed = processAttempt(report, 1);
  assert.equal(sdk.testReportStatus(localCheck, report), 'failed', report);
  assert.equal((await run([saved, failed, read, quiet])).status, 'failed', report);
  assert.equal((await run([failed, crash, quiet])).status, 'failed', report);
  assert.equal((await run([failed, processAttempt('RESULT: PASS', 0)])).status, 'accepted', report);
}
for (const retry of [
  same,
  project + ' other',
  'python3 "Check project.py"',
  'cd elsewhere && ' + project,
]) {
  const steps = [
    scriptResult(project, '1 failed\nRESULT: PASS'),
    scriptResult(retry, '2 checks passed'),
  ];
  const c = await run(steps);
  assert.equal(c.status, retry === same ? 'accepted' : 'failed', retry);
  assert.deepEqual(c.evidenceIds, [retry === same ? 'r2' : 'r1']);
}
assert.notEqual(
  (await run([project])).status,
  'accepted',
  'an old zero exit is not a self-check report'
);
for (const seq of [
  [a, masked],
  [masked, b],
  [a, masked, b],
  [a, masked, a + ' && ' + b],
  [a, masked, 'cd elsewhere && ' + a],
  [a, masked, { command: a, cwd: '/elsewhere' }],
  [a, masked, { command: a, turn: 2, id: 'other' }],
  [a, masked, { command: a, device: 'board' }],
  [a, masked, { command: a, outcome: 'replayed', facts: { status: 'replayed' } }],
  [a, masked, { command: a, facts: { backgroundId: 'bg' } }],
  [a, { command: masked, exit: 1 }],
  [a, 'env CI=true ' + masked, a],
  ['npm test > result.log 2>&1; tail result.log', b],
  ['python3 -m unittest -v; echo "exit=$?"', b],
  [ctestPipeline, 'ctest -R different'],
  ["bash -lc 'npm test | tail'", 'npm test'],
]) {
  const c = await run(seq);
  assert.equal(c.status, 'unverified', JSON.stringify(seq));
  assert.equal(c.reason, undefined);
  const requested = await run(seq, {
    acceptance: { criteria: [{ metric: 'tests_pass', scope: 'local', expected: '==true' }] },
  });
  assert.equal(requested.status, 'incomplete', JSON.stringify(seq));
  assert.equal(requested.reason, 'missing_evidence');
  assert.equal(c.unmet[0].result, 'no-evidence');
  assert.deepEqual(c.evidenceIds, []);
  assert.equal(c.verificationGaps[0].metric, 'tests_pass');
  assert.equal(c.verificationGaps[0].scope, 'local');
  assert.equal(c.verificationGaps[0].reason, 'masked_exit');
  assert.equal(gate(seq), false, JSON.stringify(seq));
}
for (const seq of [
  [a, masked, a],
  [masked, b, a],
  [ctestPipeline, { command: ctest, facts: { verification: 'passed' } }],
  [
    'npm test > result.log; tail result.log',
    { command: 'npm test', facts: { verification: 'passed' } },
  ],
  [
    "bash -lc 'npm test | tail'",
    { command: "bash -lc 'npm test'", facts: { verification: 'passed' } },
  ],
  [a, 'printf "ready" | grep -q ready'],
]) {
  assert.equal((await run(seq)).status, 'accepted', JSON.stringify(seq));
  assert.equal(gate(seq), true);
}
assert.equal(
  (await run(['cd /work && ' + masked, a], { workspaceDir: '/work' })).status,
  'accepted'
);
const board = [
  { name: 'device_file_write', device: 'A' },
  { command: a, device: 'A' },
  { command: masked, device: 'A' },
];
for (const retry of [
  { command: a, device: 'B' },
  { command: b, device: 'A' },
  { command: a, device: 'A', turn: 3 },
]) {
  const c = await run([...board, retry]);
  assert.equal(c.status, 'incomplete');
  assert.equal(c.verificationGaps[0].scope, 'device');
  assert.equal(c.verificationGaps[0].receiptId, 'r3');
}
assert.equal((await run([...board, { command: a, device: 'A' }])).status, 'accepted');
const boardAcceptance = {
  targetDeviceId: 'A',
  criteria: [{ metric: 'tests_pass', scope: 'device', expected: '==true' }],
  collectEvidence: ({ taskId, revision }) => [
    {
      taskId,
      taskRevision: revision,
      deviceId: 'A',
      metric: 'tests_pass',
      observed: true,
      evidenceId: 'other-suite',
      timestamp: 100,
      result: 'pass',
      source: 'device_exec',
      deviceExecution: { deploymentId: null, exitCode: 0, timedOut: false },
    },
  ],
};
// An explicit check needs a measurement bound to the chosen board and revision.
// Its passing receipt must be sufficient without a second verdict from a host.
const requested = {
  acceptance: { targetDeviceId: 'A', criteria: boardAcceptance.criteria, revision: 3 },
};
const onBoard = {
  device: 'A',
  command: 'npm test',
  facts: { taskRevision: 3, verification: 'passed' },
};
const measured = await run([onBoard], requested);
assert.equal(measured.status, 'accepted');
assert.deepEqual(measured.evidenceIds, ['r1']);
for (const [device, acceptance] of [
  ['A', requested.acceptance],
  [undefined, { revision: 3, criteria: [{ ...boardAcceptance.criteria[0], scope: 'local' }] }],
]) {
  const step = { ...onBoard, device };
  assert.equal((await run([step], { acceptance })).status, 'accepted');
  for (const receiptId of [undefined, '', '   ', 1]) {
    const facts = { ...step.facts, receiptId, evidenceIds: ['unbound'] };
    const invalid = await run([{ ...step, facts }], { acceptance });
    assert.notEqual(invalid.status, 'accepted', String(receiptId));
    assert.deepEqual(invalid.evidenceIds, []);
  }
  const duplicate = { ...step, facts: { ...step.facts, receiptId: 'r1' } };
  assert.notEqual((await run([step, duplicate], { acceptance })).status, 'accepted');
}
async function observed(step, extra = {}) {
  const trial = fixture([step]);
  Object.assign(trial.toolResults[0], extra);
  const observed = [];
  await sdk.evaluateChatConclusion(trial, {
    ...scope,
    acceptance: {
      ...requested.acceptance,
      collectEvidence: ({ receipts }) => {
        observed.push(...receipts.map((r) => r.status));
        return [];
      },
    },
  });
  return observed;
}
assert.deepEqual(await observed(onBoard), ['succeeded']);
assert.deepEqual(await observed({ ...onBoard, exit: 1, facts: { taskRevision: 3 } }), ['failed']);
for (const conflict of [
  { isError: true, outcome: 'error', execution: { exitCode: 1 } },
  { execution: { exitCode: 1 } },
  { _synthetic: true },
  { verification: 'failed' },
  { outcome: 'replayed' },
  { error: { code: 'FAILED' } },
]) {
  assert.deepEqual(await observed(onBoard, conflict), [], JSON.stringify(conflict));
}
for (const unsupported of [
  { ...onBoard, device: 'B' },
  { ...onBoard, device: undefined },
  { ...onBoard, facts: { taskRevision: 3 } },
  { ...onBoard, facts: { taskRevision: 2, verification: 'passed' } },
  { ...onBoard, facts: { verification: 'passed' } },
  { ...onBoard, facts: { ...onBoard.facts, backgroundId: 'pending' } },
  { ...onBoard, outcome: 'replayed', facts: { ...onBoard.facts, status: 'replayed' } },
]) {
  assert.notEqual((await run([unsupported], requested)).status, 'accepted');
}
assert.equal((await run([{ ...onBoard, exit: 2 }], requested)).status, 'failed');
assert.notEqual(
  (
    await run([onBoard], {
      acceptance: {
        ...requested.acceptance,
        criteria: [{ ...boardAcceptance.criteria[0], hostOnly: true }],
      },
    })
  ).status,
  'accepted'
);
assert.equal((await run(board, { acceptance: boardAcceptance })).status, 'incomplete');
assert.equal(
  (await run([{ ...red, device: 'A' }], { acceptance: boardAcceptance })).status,
  'failed'
);
assert.equal(
  (await run([...board, { command: a, device: 'A' }], { acceptance: boardAcceptance })).status,
  'accepted'
);
for (const seq of [
  [red, b],
  [red, masked],
  [red, { command: a, turn: 1 }],
]) {
  const chat = fixture(seq);
  for (const toolResults of [chat.toolResults, [...chat.toolResults].reverse()])
    assert.equal(
      (await sdk.evaluateChatConclusion({ ...chat, toolResults }, scope)).status,
      'failed'
    );
}
for (const status of ['denied', 'cancelled', 'unknown']) {
  const c = await run([
    a,
    masked,
    { command: 'upload', facts: { status, dispatched: status === 'unknown' } },
  ]);
  assert.equal(c.status, status);
  assert.deepEqual(c.evidenceIds, []);
}
const current = {
  acceptance: {
    revision: 2,
    criteria: [{ scope: 'local', metric: 'tests_pass', expected: '==true' }],
  },
};
const old = { command: a, facts: { taskRevision: 1 } };
const stale = fixture([{ command: masked, facts: { taskRevision: 1 } }]);
assert.equal(
  evaluateVerificationCompletionGate({ ...stale, taskIntentBinding: { revision: 2 } }).ok,
  true
);
assert.equal(
  evaluateVerificationCompletionGate({ ...stale, taskIntentBinding: { revision: 1 } }).ok,
  false
);
assert.equal((await run([a], current)).status, 'incomplete');
assert.equal((await run([{ command: a, facts: { taskRevision: 2 } }], current)).status, 'accepted');
assert.equal((await run([old, a], current)).status, 'incomplete');
assert.equal((await run([old], current)).status, 'incomplete');
assert.equal(
  (await run([{ command: masked, facts: { taskRevision: 2 } }, old], current)).status,
  'incomplete'
);
assert.equal(
  (
    await run(
      [
        { command: masked, facts: { taskRevision: 1 } },
        { command: a, facts: { taskRevision: 2 } },
      ],
      current
    )
  ).status,
  'accepted'
);
const chat = fixture([
  { ...red, id: 'dup' },
  { command: a, id: 'dup', facts: { evidenceIds: ['proof'] } },
]);
const verified = await sdk.evaluateChatConclusion(chat, scope);
assert.equal(verified.status, 'accepted');
const pairs = sdk.pairToolResults(chat.toolCalls, [...chat.toolResults].reverse(), scope);
assert.deepEqual(sdk.verifiedToolEvidence(verified, pairs), [
  { metric: 'tests_pass', id: 'dup', name: 'exec', turn: 2, receiptId: 'r2', evidenceId: 'proof' },
]);
assert.deepEqual(sdk.analyzeVerificationCommand(masked).maskedChecks, ['test']);
const duplicated = structuredClone(pairs);
duplicated[0].result.receipt.receiptId = duplicated[1].result.receipt.receiptId;
assert.deepEqual(sdk.verifiedToolEvidence(verified, duplicated), []);
const conflict = fixture([red, { command: a, facts: { receiptId: 'r1' } }]);
assert.equal((await sdk.evaluateChatConclusion(conflict, scope)).status, 'incomplete');
assert.ok(
  sdk.pairToolResults(conflict.toolCalls, conflict.toolResults, scope).every((row) => !row.result)
);
const boardTool = sdk.deviceTools.find((t) => t.name === 'device_exec');
const target = { deviceId: 'fixture', host: 'board.invalid', port: 22, user: 'tester' };
const reports = [];
await boardTool.execute(
  { command: 'node --test' },
  {
    deviceTargetResolver: () => target,
    deviceConnectionFactory: () => ({
      target,
      exec: async () => ({
        stdout: '# tests 1\n# pass 0\n# fail 1',
        stderr: '',
        exitCode: 0,
        timedOut: false,
      }),
    }),
    reportVerification: (_, status) => reports.push(status),
  }
);
assert.deepEqual(reports, ['failed']);
for (const [command, output, exitCode, status] of [
  [a, 'warning on stderr', 0, 'passed'],
  [a, '', 7, 'failed'],
  [masked, '', 0, 'no-evidence'],
  [masked, '', 1, 'no-evidence'],
  ['printf "ready" | grep -q ready', '', 0, 'passed'],
  ['printf "No tests found"', 'No tests found', 0, 'passed'],
  ['node --test', '# tests 1\n# pass 0\n# fail 1', 0, 'failed'],
  ['npm test', '', null, 'no-evidence'],
  [ctestPipeline, ctestFailure, 0, 'no-evidence'],
  [ctestPipeline + '; exit 0', ctestFailure, 0, 'no-evidence'],
  [ctestPipeline + ' # excerpt', '', 0, 'no-evidence'],
  ['npm test; exit 0', '', 0, 'no-evidence'],
  ['printf ready; exit 0', '', 0, 'passed'],
  ['ctest -V 2>&1 | tee log', '', 0, 'no-evidence'],
  ['cd build && /usr/bin/ctest || true', '', 0, 'no-evidence'],
  ["bash -lc 'ctest --test-dir build; echo done'", '', 0, 'no-evidence'],
  [ctest, ctestFailure, 0, 'failed'],
  ['ctest -R pytest', ctestFailure, 0, 'failed'],
  ['npm test -- ctest', '# tests 1\n# pass 0\n# fail 1', 0, 'failed'],
  [ctest, 'No tests were found!!!', 0, 'failed'],
  [ctest, '1/1 Test #1: example ...***Skipped   0.01 sec\n100% tests passed out of 1', 0, 'failed'],
  [ctest, '100% tests passed, 0 tests failed out of 1', 8, 'failed'],
  ['printf "ctest" | grep -q ctest', ctestFailure, 0, 'passed'],
  ['/opt/tools/ctest -R private_suite', ctestFailure, 0, 'failed'],
  ['python3 -m pytest', 'No module named pytest', 0, 'no-evidence'],
  ['python3 "check project.py"', '42/43 checks passed', 0, 'failed'],
  ['node check.mjs', '', 0, 'no-evidence'],
  ['cargo test', 'test result: ok. 1 passed; 0 failed; 0 ignored', 0, 'passed'],
  ['go test ./...', 'FAIL example.org/suite', 0, 'failed'],
  ['python3 -m unittest', 'Ran 1 test in 0.1s\nOK', 0, 'passed'],
  ['', '', 0, 'no-evidence'],
]) {
  const direct = sdk.assessCommandVerification({ command, output, exitCode });
  assert.equal(direct.status, status, command);
  const profile = JSON.parse(JSON.stringify(sdk.describeCommandVerification(command)));
  assert.deepEqual(sdk.assessCommandReceipt({ profile, output, exitCode }), direct, command);
}
const stored = sdk.describeCommandVerification('/opt/private/ctest -R private_suite');
for (const [command, output, exitCode, expected] of [
  [ctest, '100% tests passed out of 1', 0, 'no-evidence'],
  [ctest, ctestFailure, 0, 'failed'],
  [ctest, '', 8, 'failed'],
  ['node --test', 'unrecognized tail', 0, 'no-evidence'],
  ['node check.mjs', 'RESULT: PASS', 0, 'no-evidence'],
  ['printf ready | grep -q ready', '', 0, 'passed'],
]) {
  const profile = sdk.describeCommandVerification(command);
  const observation = { output, exitCode, truncated: true };
  const result = sdk.assessCommandReceipt({ profile, ...observation });
  assert.equal(result.status, expected, command);
  assert.deepEqual(sdk.assessCommandVerification({ command, ...observation }), result);
}
assert.deepEqual(stored, sdk.describeCommandVerification('ctest'));
assert.deepEqual(
  sdk.describeCommandVerification('node /opt/private/check-internal.mjs --key private_value'),
  sdk.describeCommandVerification('node check.mjs')
);
for (const profile of [
  undefined,
  null,
  {},
  { ...stored, version: 99 },
  { ...stored, reporter: 'unknown' },
  { ...stored, reporter: 'constructor' },
])
  assert.deepEqual(sdk.assessCommandReceipt({ profile, output: '', exitCode: 0 }), {
    status: 'no-evidence',
  });
assert.deepEqual(
  sdk.assessCommandReceipt({ profile: stored, output: '', exitCode: 0, timedOut: true }),
  { status: 'no-evidence' }
);
for (const command of [
  'ctest -N',
  'ctest --show-only=json-v1',
  'ctest --list-presets',
  'ctest --print-labels',
])
  assert.deepEqual(sdk.analyzeVerificationCommand(command).checks, [], command);
assert.deepEqual(sdk.analyzeVerificationCommand('ctest -V').checks, ['test']);
assert.deepEqual(sdk.analyzeVerificationCommand(ctestPipeline).maskedChecks, ['test']);
assert.equal(sdk.testReportStatus(ctest, '100% tests passed out of 2'), 'passed');
assert.equal(sdk.testReportStatus(ctest, '100% tests passed, 0 tests failed out of 2'), 'passed');
assert.equal(sdk.testReportStatus(ctest, '50% tests passed, 1 tests failed out of 2'), 'failed');
assert.equal(
  sdk.assessCommandVerification({ command: a, output: '', exitCode: 0, timedOut: true }).status,
  'no-evidence'
);
