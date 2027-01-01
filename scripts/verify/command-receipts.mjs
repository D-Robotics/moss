import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as sdk from '@rdk-moss/agent';
import { runTestsTool } from '@rdk-moss/tools/harness-tools.js';

const scope = { sessionKey: 'verification', runId: 'receipts' };
const workspaceDir = await mkdtemp(path.join(tmpdir(), 'moss-command-receipts-'));
const success = '100% tests passed out of 2';
const command = 'ctest -V';
const result = (stdout, truncated = false) => ({
  stdout,
  truncated,
  stderr: '',
  exitCode: 0,
  timedOut: false,
});

async function executeChecks(replies) {
  let turn = 0;
  const agent = sdk.createAgent({
    workspaceDir,
    sessionStore: new sdk.InMemorySessionStore(),
    domainPrompt: false,
    requireExecutionAdapter: true,
    executionAdapter: {
      target: 'fixture',
      async execute(spec) {
        const [expected, output] = replies[turn - 1];
        assert.equal(spec.command, expected);
        return output;
      },
    },
    llmProvider: {
      id: 'offline',
      displayName: 'offline',
      capabilities: { streaming: false },
      async complete() {
        const step = replies[turn++];
        return step
          ? {
              stopReason: 'tool_use',
              content: [
                {
                  type: 'tool_use',
                  id: 'step-' + turn,
                  name: step[2] ?? 'exec',
                  input: { command: step[0] },
                },
              ],
            }
          : { stopReason: 'end_turn', content: [{ type: 'text', text: 'Tests unverified.' }] };
      },
    },
  });
  agent.tools.register(sdk.execTool);
  agent.tools.register(runTestsTool);
  try {
    return await agent.chat(scope.sessionKey, 'Verify the suite', {
      runId: scope.runId,
      maxTurns: 8,
    });
  } finally {
    await agent.close();
  }
}

try {
  for (const [cmd, output] of [
    ['ctest -Q -R other', result('')],
    [command, result('1/2 Test #2: B ...***Skipped 0.1 sec\n' + success, true)],
    ['pytest -q', result('')],
    ['python3 -m unittest', result('warning on stderr')],
    ['ctest -Q -R missing && ctest -R smoke', result(success)],
    ['ctest -R smoke && ctest -Q -R missing', result(success)],
    ['ctest -R smoke && python3 -B -m unittest', result(success)],
    ['npm test', result('')],
    ['npm run test:unit --if-present', result('')],
    ['npm run --if-present test:unit', result('')],
    ['pnpm run test -- --test-name-pattern=missing', result('.')],
    ['node --test', result('')],
    ['go test -run Missing ./...', result('ok  example.com/module 0.2s [no tests to run]')],
    ['go test -json -run Missing ./...', result('{"Action":"pass","Package":"example"}')],
  ]) {
    const receipt = { exitCode: 0, output: output.stdout, truncated: output.truncated };
    const profile = JSON.parse(JSON.stringify(sdk.describeCommandVerification(cmd)));
    assert.equal(sdk.assessCommandReceipt({ profile, ...receipt }).status, 'no-evidence', cmd);
    const run = await executeChecks([[cmd, output]]);
    assert.equal(run.toolResults[0].receipt.exitCode, 0);
    assert.equal(run.toolResults[0].receipt.verification, 'unknown', cmd);
    assert.equal(run.conclusion.status, 'unverified', JSON.stringify(run.conclusion));
    const requested = await sdk.evaluateChatConclusion(run, {
      ...scope,
      acceptance: { criteria: [{ metric: 'tests_pass', expected: '==true' }] },
    });
    assert.equal(requested.status, 'incomplete', cmd);
    assert.equal(run.conclusion.verificationGaps[0].reason, 'missing_report');
    assert.deepEqual(run.conclusion.evidenceIds, []);
    const measured = await runTestsTool.executeStructured(
      { command: cmd },
      {
        workspaceDir,
        executionAdapter: { execute: async () => output },
      }
    );
    assert.equal(measured.verification, 'unknown', cmd);
    assert.doesNotMatch(measured.content[0].text, /tests_pass=true/);
  }
  for (const cmd of [
    "/usr/bin/python3 -B -m unittest discover -s . -p 'no-such-*.py'",
    'python3 -I -B -m unittest',
    '"/path with spaces/python3.12" -W ignore -X dev -m unittest',
  ]) {
    for (const [n, expected] of [
      [0, 'failed'],
      [2, 'passed'],
    ]) {
      const output = 'Ran ' + n + ' tests in 0.02s\nOK';
      const assessment = sdk.assessCommandVerification({ command: cmd, exitCode: 0, output });
      assert.equal(assessment.status, expected, cmd);
      const run = await executeChecks([[cmd, result(output)]]);
      assert.equal(run.toolResults[0].receipt.verification, expected, cmd);
    }
  }
  for (const cmd of ["python3 -c 'print(0)' -m unittest", 'python3 script.py -m unittest']) {
    assert.equal(sdk.describeCommandVerification(cmd).kind, 'assertion', cmd);
  }
  const truncated = [command, result(success, true)];
  for (const tool of ['exec', 'run_tests']) {
    for (const initial of [result(success, true), result('No tests were found!!!')]) {
      const rerun = await executeChecks([
        [command, initial, 'run_tests'],
        [command, result(success), tool],
      ]);
      assert.equal(rerun.toolResults[0].receipt.target, 'fixture');
      assert.equal(rerun.conclusion.status, 'accepted', JSON.stringify(rerun.conclusion));
    }
  }
  const crash = ['node check.mjs', { ...result(''), exitCode: 1 }];
  const retry = await executeChecks([crash, ['node check.mjs', result('ok')]]);
  assert.equal(retry.conclusion.status, 'unverified');
  const optionalLint = 'npm run lint --if-present';
  const failedLint = await executeChecks([
    [optionalLint, { ...result(''), exitCode: 2 }],
    [command, result(success)],
  ]);
  assert.equal(failedLint.conclusion.status, 'failed');
  assert.equal(
    sdk.assessCommandVerification({ command: optionalLint, exitCode: 2, output: '' }).status,
    'failed'
  );
  const retriedLint = await executeChecks([
    [optionalLint, result('')],
    ['npm run lint', result('')],
  ]);
  assert.equal(retriedLint.toolResults[0].receipt.verification, 'unknown');
  assert.equal(retriedLint.conclusion.status, 'accepted');
  const filter = 'node --test --test-name-pattern=smoke main.cjs';
  const summary = '1..1\n# tests 1\n# pass 1\n# fail 0';
  const fileOnly = '1..0\n# Subtest: main.cjs\nok 1 - main.cjs\n' + summary;
  const selected = '# Subtest: smoke\nok 1 - smoke\n' + summary;
  for (const [output, expected] of [
    ['✔ main.test.cjs (1.1ms)\nℹ tests 1\nℹ pass 1\nℹ fail 0', 'unknown'],
    ['✔ smoke (1.1ms)\nℹ tests 1\nℹ pass 1\nℹ fail 0', 'passed'],
    ['100% tests passed out of 1', 'passed'],
    ['Ran 1 test in 0.01s\nOK', 'passed'],
    ['0% tests passed, 1 tests failed out of 1\nexit_code=8', 'failed'],
    ['exit_code=1', 'failed'],
    ['ok no-results', 'unknown'],
  ]) {
    const cmd = 'npm test --silent';
    const assessment = sdk.assessCommandVerification({ command: cmd, output, exitCode: 0 });
    assert.equal(assessment.status, expected === 'unknown' ? 'no-evidence' : expected, output);
    const reply = await runTestsTool.executeStructured(
      { command: cmd },
      {
        workspaceDir,
        executionAdapter: { execute: async () => result(output) },
      }
    );
    assert.equal(reply.verification, expected, output);
    assert.equal(reply.isError, expected !== 'passed');
  }
  for (const [cmd, output, expected] of [
    [filter, fileOnly, 'failed'],
    ['npm test', fileOnly, 'failed'],
    ['npm run', '', 'passed'],
    ['npm test -- --test-name-pattern=missing', fileOnly, 'failed'],
    ['npm run test:unit -- --test-name-pattern=smoke', selected, 'passed'],
    [
      'npm test -- --test-name-pattern=missing',
      '✔ main.test.cjs (1.1ms)\nℹ tests 1\nℹ pass 1\nℹ fail 0',
      'no-evidence',
    ],
    ['ctest -N', 'Total Tests: 2', 'no-evidence'],
    ['pytest --collect-only', '1 test collected', 'no-evidence'],
    ['npm run test -- --listTests', 'foo.spec.ts', 'no-evidence'],
    ['npm test', 'Tests: 1 passed, 1 total', 'passed'],
    // Both a passing suite and a suite where every test skipped can print this line.
    ['go test ./...', 'ok example.com/app 0.1s', 'no-evidence'],
    ['npm test', 'ok example.com/app (cached)', 'no-evidence'],
    ['go test -json ./...', '{"Action":"pass","Test":"TestOne"}', 'passed'],
    [
      'go test -json ./...',
      '{"Action":"skip","Test":"TestOne"}\n{"Action":"pass","Package":"app"}',
      'failed',
    ],
    ['go test -v', '--- SKIP: First (0.0s)\nPASS\nok module 0.1s', 'failed'],
    ['go test -v', '--- PASS: First (0.0s)\nPASS\nok module 0.1s', 'passed'],
    ['npm run --if-present check', '', 'no-evidence'],
    ['npm run check --if-present', '', 'no-evidence'],
    ['npm run lint --if-present', '', 'no-evidence'],
    ['npm run build --if-present', '', 'no-evidence'],
    ['npm run typecheck --if-present', '', 'no-evidence'],
    ['npm run build -- --if-present', '', 'passed'],
    ['npm run --if-present test', selected, 'passed'],
    ['npm test', '[test] passed 1 file', 'no-evidence'],
    ['node -e "require(\'node:assert\').ok(true)"', '', 'passed'],
    [filter, selected, 'passed'],
    [filter, summary, 'no-evidence'],
    [filter, 'ok 1 - smoke\n# pass 1', 'no-evidence'],
    [filter, 'ok 1 - smoke\n1..0\nok 2 - second.cjs\n# tests 2\n# pass 2\n# fail 0', 'passed'],
    [filter, '✔ main.cjs (1.1ms)\nℹ tests 1\nℹ pass 1\nℹ fail 0', 'no-evidence'],
    [filter, '✔ smoke (1.1ms)\nℹ tests 1\nℹ pass 1\nℹ fail 0', 'passed'],
    ['node --import tsx --test --test-only main.ts', fileOnly, 'failed'],
    ['node --test --test-skip-pattern smoke main.cjs', fileOnly, 'failed'],
    ['/bin/node --test --test-name-pattern smoke main.cjs', '.', 'no-evidence'],
    ['node custom.cjs --test --test-name-pattern smoke', '.', 'passed'],
  ]) {
    const profile = JSON.parse(JSON.stringify(sdk.describeCommandVerification(cmd)));
    const measured = sdk.assessCommandReceipt({ profile, exitCode: 0, output });
    assert.equal(measured.status, expected, cmd);
  }
  await writeFile(path.join(workspaceDir, 'main.cjs'), "require('node:test')('smoke', () => {});");
  for (const [pattern, format, expected] of [
    ['missing', 'tap', 'failed'],
    ['missing', 'dot', 'unknown'],
    ['smoke', 'tap', 'passed'],
  ]) {
    const args = [
      '--test',
      '--test-name-pattern=' + pattern,
      '--test-reporter=' + format,
      'main.cjs',
    ];
    const cmd = ['node', ...args].join(' ');
    const output = execFileSync(process.execPath, args, { cwd: workspaceDir, encoding: 'utf8' });
    const reply = await executeChecks([[cmd, result(output)]]);
    assert.equal(reply.toolResults[0].receipt.verification, expected, output);
    const suite = await runTestsTool.executeStructured(
      { command: cmd },
      {
        workspaceDir,
        executionAdapter: { execute: async () => result(output) },
      }
    );
    assert.equal(suite.verification, expected, output);
    assert.equal(reply.conclusion.status === 'accepted', expected === 'passed');
  }
  const pair = ['ctest -R first', 'ctest -R second'];
  const partial = await executeChecks([
    [pair.join(' && '), result(success)],
    [pair[0], result(success)],
  ]);
  assert.equal(partial.conclusion.status, 'unverified');
  assert.equal(partial.conclusion.verificationGaps[0].reason, 'missing_report');
  const separated = await executeChecks([
    [pair.join(' && '), result(success)],
    ...pair.map((cmd) => [cmd, result(success)]),
  ]);
  assert.equal(separated.conclusion.status, 'accepted');
  const repaired = await executeChecks([
    truncated,
    ['ctest -R other', result(success)],
    [command, result(success)],
  ]);
  assert.equal(repaired.conclusion.status, 'accepted');
  const wrong = await sdk.evaluateChatConclusion(
    {
      ...repaired,
      toolCalls: repaired.toolCalls.slice(0, 2),
      toolResults: repaired.toolResults.slice(0, 2),
    },
    scope
  );
  assert.equal(wrong.status, 'unverified');
  assert.deepEqual(wrong.evidenceIds, []);
  const prior = structuredClone(repaired.toolResults[2]);
  delete prior.receipt.verification;
  delete prior.verification;
  const legacy = await sdk.evaluateChatConclusion(
    { ...repaired, toolCalls: [repaired.toolCalls[2]], toolResults: [prior] },
    scope
  );
  assert.equal(legacy.status, 'unverified');
  assert.deepEqual(legacy.evidenceIds, []);
  for (const prefix of [
    'time',
    'cmake -E env FOO=1',
    'cmake -E time',
    'timeout 3 env MODE=ci',
    'nice -n 1',
  ]) {
    const cmd = prefix + ' ctest | tail -n 10';
    assert.equal(
      sdk.assessCommandVerification({ command: cmd, exitCode: 0, output: '' }).status,
      'no-evidence',
      cmd
    );
    assert.deepEqual(sdk.analyzeVerificationCommand(cmd).maskedChecks, ['test'], cmd);
  }
  const temporary = path.join(workspaceDir, 'Testing', 'Temporary');
  await mkdir(temporary, { recursive: true });
  await writeFile(path.join(workspaceDir, 'CTestTestfile.cmake'), '');
  let index = 0;
  const test = (file) =>
    runTestsTool.executeStructured(
      { command },
      {
        workspaceDir,
        taskId: 'unit',
        executionAdapter: {
          execute: async () => {
            await writeFile(file, String(++index));
            return result(success);
          },
        },
      }
    );
  for (let i = 0; i < 2; i++)
    assert.equal((await test(path.join(temporary, 'LastTest.log'))).verification, 'passed');
  assert.equal((await test(path.join(workspaceDir, 'source.cc'))).verification, 'blocked');
  console.log('PASS reports survive capture, task settlement, retries and generated output');
} finally {
  await rm(workspaceDir, { recursive: true, force: true });
}
