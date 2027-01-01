#!/usr/bin/env node
/**
 * Deterministic probe for the L1 verification completion gate (D-acceptance).
 * Asserts the decision table against dist/, so a regression in what counts as
 * "checked" fails the fast gate instead of only showing up in a model run.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import {
  createAgent,
  createAgentTurnRunner,
  InMemorySessionStore,
  registerBuiltinTools,
  resumeTask,
  runTask,
} from '@rdk-moss/agent';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import {
  evaluateVerificationCompletionGate,
  createVerificationCompletionGate,
} from '../../packages/core/dist/loop-hooks/verification-completion-gate.js';

const root = path.resolve(import.meta.dirname, '../..');
const { resolveCliConfig } = await import(
  pathToFileURL(path.join(root, 'dist/cli/config.js')).href
);

const completionModule = await import(
  pathToFileURL(path.join(root, 'dist/cli/run-completion.js')).href
);
let toolUseId = 0;
function call(name, input = {}) {
  const id = `tool-${++toolUseId}`;
  return {
    use: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
    result: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }],
    },
  };
}
function messages(...pairs) {
  return pairs.flatMap((pair) => [pair.use, pair.result]);
}
function writeFile() {
  return call('write_file', { path: 'a.txt', content: 'hi' });
}
function readFile() {
  return call('read_file', { path: 'a.txt' });
}
function exec(command) {
  return call('exec', { command });
}
function reviewChanges(resultText) {
  const id = `tool-${++toolUseId}`;
  return {
    use: {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name: 'review_changes', input: { depth: 'quick' } }],
    },
    result: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content: resultText }],
    },
  };
}
function review(resultText) {
  const id = `tool-${++toolUseId}`;
  return {
    use: {
      role: 'assistant',
      content: [{ type: 'tool_use', id, name: 'create_subagent', input: { expert: 'reviewer' } }],
    },
    result: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content: resultText }],
    },
  };
}

const cases = [];
function check(name, fn) {
  try {
    fn();
    cases.push({ name, ok: true });
    console.log(`[verification-gate] PASS ${name}`);
  } catch (err) {
    cases.push({ name, ok: false, error: err });
    console.log(`[verification-gate] FAIL ${name}: ${err.message}`);
  }
}

const { resolveRunOutcome } = await import(
  pathToFileURL(path.join(root, 'dist/cli/run-outcome.js')).href
);
function receipt(name, command, outcome = 'ok') {
  const entry = call(name, { command });
  Object.assign(entry.result.content[0], { outcome, is_error: outcome === 'error' });
  return entry;
}
const testRun = (status = 'ok', command = 'node test.js') => receipt('run_tests', command, status);
function assess(...steps) {
  return assessInWorkspace(undefined, ...steps);
}
function assessInWorkspace(workspaceDir, ...steps) {
  const tracker = completionModule.createRunCompletionTracker(workspaceDir);
  for (const { use, result } of steps) {
    const { id, name, input } = use.content[0];
    const block = result.content[0];
    const ref = { toolName: name, toolCallId: id };
    completionModule.noteRunCompletionEvent(tracker, { ...ref, type: 'tool_start', input });
    completionModule.noteRunCompletionEvent(tracker, {
      ...ref,
      type: 'tool_end',
      result: block.content,
      isError: !!block.is_error,
      outcome: block.outcome,
      verification: block.verification,
      receipt: block.receipt,
    });
  }
  return {
    gate: evaluateVerificationCompletionGate({
      workspaceDir,
      response: 'Report written.',
      messages: messages(...steps),
    }),
    finish: (props = {}) => resolveRunOutcome({ tracker, finalText: 'Report written.', ...props }),
    tracker,
  };
}
check('a Python -B unittest failure needs a direct same-target retest after repair', () => {
  const command = 'python3 -B -m unittest -v';
  const red = receipt('exec', command, 'error');
  const steps = [writeFile(), red, writeFile(), readFile()];
  for (const retry of [command + '; echo done', command + ' other_suite']) {
    assert.equal(assess(...steps, exec(retry)).gate.ok, false);
  }
  assert.equal(assess(...steps, exec(command)).gate.ok, true);
  assert.equal(assess(writeFile(), exec(command)).gate.ok, true);
});
check('a measured unittest retry can disable bytecode writes without changing its target', () => {
  const suite = '-m unittest -v test_plan.py';
  const run = (command, turn, exitCode, verification) => {
    const entry = receipt('exec', command, exitCode ? 'error' : 'ok');
    entry.result.content[0].receipt = {
      toolName: 'exec',
      toolCallId: entry.use.content[0].id,
      target: 'local',
      dispatched: true,
      status: exitCode ? 'failed' : 'succeeded',
      turn,
      exitCode,
      verification,
    };
    return entry;
  };
  const failed = run('python3 -m py_compile plan.py && python3 ' + suite, 1, 1);
  const retry = 'python3 -B ' + suite;
  const steps = [writeFile(), failed, run(retry, 2, 1), writeFile()];
  for (const cmd of ['python3 -I ' + suite, 'python3.11 -B ' + suite, retry + ' other_test']) {
    assert.equal(assess(...steps, run(cmd, 3, 0, 'passed')).gate.ok, false);
  }
  assert.equal(assess(...steps, run(retry, 3, 0)).gate.ok, false);
  const result = assess(...steps, run(retry, 3, 0, 'passed'));
  assert.equal(result.gate.ok, true);
  assert.equal(result.finish().exitCode, 0);
});
check('one real verification after the edit needs no second model answer', () => {
  for (const entry of [testRun(), exec('node test.js'), exec('cd src && node ./foo.test.mjs')]) {
    const r = assess(writeFile(), entry);
    assert.equal(r.gate.ok, true);
    assert.equal(r.finish().exitCode, 0);
  }
});
check('a reused tool ID cannot replace an earlier failure with a different green check', () => {
  const failed = testRun('error', 'node a.test.js');
  for (const [command, ok] of [
    ['node b.test.js', false],
    ['node a.test.js', true],
  ]) {
    const next = testRun('ok', command);
    next.use.content[0].id = failed.use.content[0].id;
    next.result.content[0].tool_use_id = failed.use.content[0].id;
    const result = assess(writeFile(), failed, next);
    assert.equal(result.finish().exitCode, ok ? 0 : 9);
    assert.equal(result.gate.ok, ok);
  }
});
check('old, duplicated or ambiguous receipts cannot verify a new edit', () => {
  const first = testRun();
  const edit = writeFile();
  const missing = testRun();
  missing.use.content[0].id = first.use.content[0].id;
  const failed = structuredClone(first.result);
  failed.content[0].outcome = 'error';
  for (const log of [
    [...messages(first, edit), missing.use],
    [...messages(edit), first.result, first.use],
    [...messages(edit), first.use, failed, first.result],
    [...messages(edit), first.use, first.result, failed],
    [
      ...messages(edit),
      { role: 'assistant', content: [...first.use.content, ...missing.use.content] },
      first.result,
    ],
    [...messages(edit), first.use, { role: 'assistant', content: 'next turn' }, first.result],
  ]) {
    assert.equal(
      evaluateVerificationCompletionGate({ response: 'Done.', messages: log }).ok,
      false
    );
  }
});
check('parallel receipts can arrive out of order, in separate user messages', () => {
  const a = testRun();
  const b = testRun('ok', 'node b.test.js');
  const log = [
    ...messages(writeFile()),
    { role: 'assistant', content: [...a.use.content, ...b.use.content] },
    b.result,
    a.result,
  ];
  assert.equal(evaluateVerificationCompletionGate({ response: 'Done.', messages: log }).ok, true);
});
check('missing, blocked and replayed results cannot verify an edit', () => {
  for (const status of ['blocked', 'suppressed', 'denied', 'replayed']) {
    assert.equal(assess(writeFile(), receipt('exec', 'npm test', status)).gate.ok, false);
  }
  assert.equal(
    evaluateVerificationCompletionGate({
      response: 'Done.',
      messages: [...messages(writeFile()), exec('npm test').use],
    }).ok,
    false
  );
});
const { deniedToolResultText } = await import(
  pathToFileURL(path.join(root, 'packages/core/dist/tools/execute-tool-call.js')).href
);
for (const zh of [false, true]) {
  check(
    `approval denial survives custom copy and later successful checks (${zh ? 'zh' : 'en'})`,
    () => {
      for (const reason of [
        undefined,
        'Workspace policy refused this operation',
        'Blocked by project policy',
      ]) {
        const entry = receipt('exec', 'example', 'denied');
        Object.assign(entry.result.content[0], {
          is_error: true,
          content: deniedToolResultText(reason, zh),
        });
        assert.equal(assess(entry, writeFile(), testRun()).finish().exitCode, 9, reason);
      }
    }
  );
}
check('only an executed edit of the same target resolves a partial read', () => {
  const refused = writeFile();
  Object.assign(refused.result.content[0], {
    outcome: 'error',
    is_error: true,
    content: 'You only read a partial window of a.txt (1-5).',
  });
  for (const outcome of ['replayed', 'suppressed', 'blocked', 'error', 'denied']) {
    const retry = writeFile();
    retry.result.content[0].outcome = outcome;
    assert.equal(assess(refused, retry, testRun()).finish().exitCode, 9, outcome);
  }
  const other = call('edit_file', { path: 'other.txt' });
  assert.equal(assess(refused, other, testRun()).finish().exitCode, 9);
  const fixed = call('edit_file', { path: 'a.txt' });
  fixed.result.content[0].outcome = 'ok';
  assert.equal(assess(refused, fixed, testRun()).finish().exitCode, 0);
});
check('denials cannot become recoverable errors through redaction or misleading text', () => {
  for (const content of [
    '',
    'Tool budget reached',
    'Stopped retrying: tool',
    'You only read a partial window of a.txt (1-5).',
    '`a.txt` was truncated when read; apply an edit.',
    'You must call read_file on a.txt without offset/limit before editing it.',
  ]) {
    const entry = writeFile();
    Object.assign(entry.result.content[0], { is_error: true, outcome: 'denied', content });
    const { tracker, finish } = assess(entry, readFile(), writeFile(), testRun());
    assert.equal(finish().exitCode, 9, content);
    assert.equal(tracker.safetyBlocks?.length, 1, content);
    assert.ok(!tracker.safetyBlocks[0].resolvable, content);
  }
});
check('a pre-execution error without a refusal remains recoverable', () => {
  const entry = receipt('exec', 'example', 'blocked');
  Object.assign(entry.result.content[0], { is_error: true, content: 'Unknown tool: example' });
  assert.equal(assess(entry, writeFile(), testRun()).finish().exitCode, 0);
});
check('failed tests survive a report, readback, and unrelated checks', () => {
  for (const entry of [testRun('error'), receipt('exec', 'node test.js', 'error')]) {
    const r = assess(entry, writeFile(), readFile(), testRun('ok', 'node other.test.js'));
    assert.equal(r.gate.ok, false);
    assert.equal(r.finish().status, 'verify_failed');
    assert.equal(r.finish().exitCode, 9);
    assert.equal(assess(writeFile(), readFile(), entry).finish().exitCode, 9);
    assert.equal(assess(writeFile(), entry, testRun('replayed')).finish().exitCode, 9);
    completionModule.noteGoalVerifyResult(r.tracker, {
      command: 'custom-accept',
      passed: true,
      exitCode: 0,
    });
    assert.equal(r.finish().exitCode, 0);
  }
});
check('a real repair clears failure across run_tests and exec, not before the last edit', () => {
  const fixed = assess(testRun('error'), writeFile(), exec('node test.js'));
  assert.equal(fixed.gate.ok, true);
  assert.equal(fixed.finish().exitCode, 0);
  const stale = assess(testRun(), writeFile());
  assert.equal(stale.gate.ok, false);
  assert.equal(stale.finish({ finalText: 'All tests passed.' }).exitCode, 9);
  assert.equal(assess(testRun('error')).finish().exitCode, 0, 'read-only diagnosis');
  assert.equal(assess(writeFile(), readFile()).finish().exitCode, 0, 'ordinary document');
});
check('printing a command, starting a background job or masking a failure is not a pass', () => {
  for (const step of [
    exec('echo "npm test"'),
    exec('node test.js || true'),
    receipt('exec_background', 'npm test'),
  ]) {
    const r = assess(writeFile(), step);
    assert.equal(r.gate.ok, false);
    assert.equal(r.finish({ finalText: 'All tests passed.' }).exitCode, 9);
  }
});
check('task receipts bind completion to the latest verdict of every defined task', () => {
  function contract(id) {
    const step = call('task_define', {});
    step.result.content[0].content = `Task contract ${id} (draft):\ngoal: example`;
    return step;
  }
  function verdict(id, value, outcome = 'ok') {
    const step = call('task_acceptance', { task_id: id });
    Object.assign(step.result.content[0], {
      outcome,
      content: `Task acceptance (${id}): ${value}\nproof`,
    });
    return step;
  }
  const d = contract('a');
  const done = verdict('a', 'PASS');
  for (const value of ['FAIL', 'PARTIAL', 'BLOCKED — acceptance_timeout']) {
    const red = verdict('a', value);
    assert.equal(assess(d, red).finish().exitCode, 9);
    assert.equal(assess(d, red, verdict('b', 'PASS')).finish().exitCode, 9);
    assert.equal(assess(d, red, verdict('a', 'PASS', 'replayed')).finish().exitCode, 9);
    assert.equal(assess(d, red, done).finish().exitCode, 0);
  }
  assert.equal(assess(d).finish().exitCode, 9);
  assert.equal(assess(d, done, contract('a')).finish().exitCode, 9);
  assert.equal(assess(d, contract('b'), done).finish().exitCode, 9);
  assert.equal(assess(d, contract('b'), done, verdict('b', 'PASS')).finish().exitCode, 0);
});

const freshGate = createVerificationCompletionGate();
const nextSession = await freshGate({
  sessionKey: 'same',
  runId: 'next',
  turn: 1,
  totalToolCalls: 0,
  toolCallsByName: {},
  response: 'OK',
  messages: messages(writeFile(), testRun('error')),
});
check('a previous run does not cause a new verification retry', () =>
  assert.equal(nextSession.ok, true)
);

check('shell writes expire checks, foreground chains need a real exit', () => {
  const r = assess(writeFile(), testRun(), exec('sed -i s/old/new/ a.ts'));
  assert.equal(r.gate.ok, false);
  assert.equal(r.finish({ finalText: 'All tests passed.' }).exitCode, 9);
  const valid = assess(writeFile(), exec('npm test && npm run lint'));
  assert.equal(valid.finish({ finalText: 'All tests passed.' }).exitCode, 0);
  for (const command of ['tsc', 'npm run build']) {
    const red = assess(writeFile(), receipt('exec', command, 'error'), readFile());
    assert.equal(red.finish().exitCode, 9);
    assert.equal(red.gate.ok, false);
  }
});
check(
  'equivalent test paths clear a failure, a launch failure can be retried on a real file',
  () => {
    const fixed = assess(testRun('error', 'node ./test.js'), writeFile(), testRun());
    assert.equal(fixed.finish().exitCode, 0);
    const py = call('run_tests', { file: 'test.py' });
    Object.assign(py.result.content[0], { is_error: true, verification: 'failed' });
    // File mode may have selected unittest. A pytest exit alone cannot identify the runner.
    assert.equal(assess(py, writeFile(), exec('pytest test.py')).finish().exitCode, 9);
    const retry = call('run_tests', { file: './test.py' });
    Object.assign(retry.result.content[0], { verification: 'passed', outcome: 'ok' });
    assert.equal(assess(py, writeFile(), retry).finish().exitCode, 0);
    const missing = call('run_tests', { file: 'missing.js' });
    Object.assign(missing.result.content[0], { is_error: true, verification: 'blocked' });
    assert.equal(assess(writeFile(), missing).finish().exitCode, 9);
    assert.equal(assess(writeFile(), missing, testRun()).finish().exitCode, 0);
  }
);
check('a rejected pipeline needs a real retry without inventing a failed test', () => {
  const blocked = testRun('error', 'tsc --noEmit | head');
  blocked.result.content[0].verification = 'blocked';
  const direct = testRun('ok', 'tsc --noEmit');
  direct.result.content[0].verification = 'passed';
  const repaired = assess(writeFile(), blocked, direct);
  assert.equal(repaired.gate.ok, true);
  assert.equal(repaired.finish({ finalText: 'Typecheck passed.' }).exitCode, 0);
  assert.equal(repaired.finish({ finalText: 'Tests passed.' }).exitCode, 9);
  for (const steps of [
    [blocked],
    [blocked, readFile()],
    [blocked, testRun()],
    [blocked, receipt('run_tests', 'tsc --noEmit', 'replayed')],
    [testRun('error', 'node other.test.js'), blocked, direct],
    [testRun('error', 'npm run lint'), blocked, direct],
    [blocked, testRun('error', 'tsc --noEmit')],
  ]) {
    const rejected = assess(writeFile(), ...steps);
    assert.equal(rejected.gate.ok, false);
    assert.equal(rejected.finish().exitCode, 9);
  }
  assert.equal(assess(writeFile(), blocked, direct, writeFile()).gate.ok, false);
});

check('blocked pipelines keep normalized check kinds on both sides of the pipe', () => {
  function rejected(command) {
    const call = testRun('error', command);
    call.result.content[0].verification = 'blocked';
    return call;
  }
  const direct = testRun('ok', 'tsc --noEmit');
  for (const command of [
    'npx --no-install tsc --noEmit 2>&1 | head',
    '"/work/my tools/tsc" --noEmit | tail',
    "bash -lc 'npx --no-install tsc --noEmit | head'",
    "env MODE=test bash --noprofile -c 'tsc --noEmit | tail'",
    '"C:/Program Files/Git/bin/bash.exe" -c "tsc --noEmit | head"',
  ]) {
    assert.equal(assess(writeFile(), rejected(command), direct).finish().exitCode, 0, command);
    assert.equal(assess(writeFile(), rejected(command), testRun()).gate.ok, false, command);
  }
  for (const command of ['tsc && npm test | head', 'tsc | npm test', 'npm test | tsc']) {
    const blocked = rejected(command);
    assert.equal(assess(writeFile(), blocked, direct).gate.ok, false, command);
    assert.equal(assess(writeFile(), blocked, testRun()).gate.ok, false, command);
    assert.equal(assess(writeFile(), blocked, direct, testRun()).finish().exitCode, 0, command);
  }
});

check(
  'a failed unrelated command chain is not a verification, a failed test chain can recover',
  () => {
    const test = 'npm test && npm run lint';
    const error = (cmd) => receipt('exec', cmd, 'error');
    assert.equal(assess(error('cd missing && ls'), writeFile(), testRun()).finish().exitCode, 0);
    assert.equal(assess(writeFile(), error(test)).finish().exitCode, 9);
    assert.equal(assess(error(test), writeFile(), exec(test)).finish().exitCode, 0);
  }
);
check('a failed mixed test chain retains its custom check until the same check passes', () => {
  const measured = (command, passed) => {
    const entry = testRun(passed ? 'ok' : 'error', command);
    entry.result.content[0].verification = passed ? 'passed' : 'failed';
    return entry;
  };
  for (const [chain, known] of [
    ['npm test && node custom.mjs', 'npm test'],
    ['node custom.mjs && tsc --noEmit', 'tsc --noEmit'],
  ]) {
    const history = [writeFile(), measured(chain, false), measured(known, true)];
    const incomplete = assess(...history);
    assert.equal(incomplete.gate.ok, false, chain);
    assert.equal(incomplete.finish().exitCode, 9);
    for (const retry of [chain, 'node custom.mjs']) {
      const complete = assess(...history, measured(retry, true));
      assert.equal(complete.gate.ok, true);
      assert.equal(complete.finish().exitCode, 0);
    }
  }
  const chain = 'cd a && cat readme && rm old.js && npm test';
  const rerun = assess(writeFile(), measured(chain, false), measured('cd a && npm test', true));
  assert.equal(rerun.finish().exitCode, 0);
});
check('each compiler, lint and build failure requires its own invocation', () => {
  for (const [a, b] of [
    ['tsc --noEmit -p packages/a', 'tsc --noEmit -p packages/b'],
    ['eslint a.ts', 'eslint b.ts'],
    ['eslint "a b.ts"', 'eslint a b.ts'],
    ['cd a && npm run build', 'cd b && npm run build'],
    ['CI=1 tsc --noEmit', 'tsc --noEmit'],
    ['npx tsc --noEmit', 'tsc --noEmit'],
  ]) {
    const red = receipt('exec', a, 'error');
    const steps = [writeFile(), red, exec(b)];
    const mismatch = assess(...steps);
    assert.equal(mismatch.gate.ok, false, a);
    assert.equal(mismatch.finish().exitCode, 9, a);
    assert.match(mismatch.gate.correction, /call #2\b/);
    assert.equal(assess(...steps, receipt('exec', a, 'replayed')).finish().exitCode, 9);
    const recovered = assess(...steps, exec(a));
    assert.equal(recovered.gate.ok, true);
    assert.equal(recovered.finish().exitCode, 0);
  }
});
check('a direct compiler path verifies the change only in executable position', () => {
  const finish = (entry) => entry.finish({ finalText: 'Typecheck passed.' }).exitCode;
  for (const cmd of [
    '/work/node_modules/.bin/tsc --noEmit',
    '"./project with spaces/node_modules/.bin/tsc" --noEmit',
    'CI=1 ./node_modules/.bin/tsc --noEmit',
    'npx --no-install tsc --noEmit',
  ]) {
    const failed = receipt('exec', cmd, 'error');
    assert.equal(assess(failed, writeFile(), readFile()).gate.ok, false, cmd);
    const retried = assess(failed, writeFile(), exec(cmd));
    assert.equal(retried.gate.ok, true, cmd);
    assert.equal(finish(retried), 0, cmd);
  }
  for (const cmd of [
    'echo /work/tsc --noEmit',
    'printf "%s" "/work/tsc --noEmit"',
    '/work/tsc --version',
    '/work/tsc --noEmit; echo $?',
    '/work/tsc --noEmit | tail',
    'tsc-wrapper --noEmit',
    '/work/not-tsc --noEmit',
  ]) {
    const result = assess(writeFile(), exec(cmd));
    assert.equal(result.gate.ok, false, cmd);
    assert.equal(finish(result), 9, cmd);
  }
});

check('failed checks can be rerun separately without replaying mutations', () => {
  const failed = (cmd) => receipt('exec', cmd, 'error');
  const chain = failed('npm test && npm run lint');
  assert.equal(assess(chain, writeFile(), exec('npm test')).finish().exitCode, 9);
  assert.equal(
    assess(chain, writeFile(), exec('npm test'), exec('npm run lint')).finish().exitCode,
    0
  );
  assert.equal(
    assess(failed('rm old.js && node test.js'), writeFile(), testRun()).finish().exitCode,
    0
  );
  assert.equal(
    assess(
      failed('node test.js'),
      writeFile(),
      testRun('ok', 'node test.js && npm run lint')
    ).finish().exitCode,
    0
  );
  assert.equal(
    assess(testRun('error', 'node test.js 2>&1'), writeFile(), testRun()).finish().exitCode,
    0
  );
  assert.equal(
    assess(testRun('error'), writeFile(), testRun('ok', 'node test.js | tail')).finish().exitCode,
    9
  );
});

check('a Python CLI self-test must run directly and prove its own status', () => {
  const direct = 'python3 tool.py selftest';
  const masked = [
    writeFile(),
    exec('python3 tool.py --help 2>&1 | head -8'),
    exec(direct + ' > output.log 2>&1; echo "exit=$?"; tail -2 output.log'),
  ];
  const { gate } = assess(...masked);
  assert.equal(gate.ok, false);
  assert.match(gate.correction, /read_file/);
  assert.match(gate.correction, /redirection/i);
  assert.equal(assess(...masked, exec(direct)).gate.ok, true);
  for (const form of ['selftest', 'self-test', '--selftest', '--self-test']) {
    const check = 'python3 tool.py ' + form;
    assert.equal(assess(writeFile(), exec(check)).gate.ok, true, form);
    for (const suffix of ['; echo EXIT=$?', ' | tail', ' --help', ' --dry-run']) {
      assert.equal(assess(writeFile(), exec(check + suffix)).gate.ok, false, form + suffix);
    }
  }
  assert.equal(assess(writeFile(), exec('python3 tool.py --selftest=false')).gate.ok, false);
  assert.equal(assess(writeFile(), exec('python3 tool.py report selftest')).gate.ok, false);
  assert.equal(assess(writeFile(), exec(direct + ' --help')).gate.ok, false);
  const failed = receipt('exec', direct, 'error');
  assert.equal(assess(writeFile(), failed, exec('python3 other.py selftest')).gate.ok, false);
  assert.equal(assess(writeFile(), failed, writeFile(), exec(direct)).gate.ok, true);
});

check('an exit hidden by shell operators is explained, never trusted as a check', () => {
  for (const before of [[], [receipt('exec', 'npx tsc --noEmit', 'error')]]) {
    const steps = [...before, writeFile(), exec('tsc --noEmit; echo "exit: $?"')];
    const { gate } = assess(...steps);
    assert.equal(gate.ok, false);
    assert.match(gate.correction, /exit status/i);
    assert.match(gate.correction, /echo/i);
    assert.equal(assess(...steps, exec('tsc --noEmit')).gate.ok, before.length === 0);
    // npx can resolve a different compiler from the bare command on PATH.
    assert.equal(assess(...steps, exec('npx tsc --noEmit')).gate.ok, false);
    assert.equal(assess(...steps, exec('npx tsc --noEmit'), exec('tsc --noEmit')).gate.ok, true);
  }
});
check(
  'identify the unresolved custom check without disclosing arguments or clearing it on a suite pass',
  () => {
    const command = 'node -e "process.exit(privateValue)"';
    const steps = [writeFile(), testRun(), testRun('error', command), testRun()];
    const pending = assess(...steps);
    assert.equal(pending.finish().exitCode, 9);
    assert.match(pending.gate.correction, /call #3\b/);
    assert.doesNotMatch(pending.gate.correction, /privateValue|#2|#4/);
    assert.equal(assess(...steps, testRun('ok', command)).finish().exitCode, 0);
  }
);
check('different launchers for a single file do not clear one another', () => {
  const shell = "sh -c 'node test.js'";
  const wrapped = testRun('error', shell);
  assert.equal(assess(writeFile(), wrapped, testRun()).finish().exitCode, 9);
  assert.equal(assess(writeFile(), wrapped, testRun('ok', shell)).finish().exitCode, 0);
  const red = testRun('error', 'node --test test.js');
  assert.equal(assess(writeFile(), red, testRun()).finish().exitCode, 9);
  assert.equal(
    assess(writeFile(), red, testRun('ok', 'node --test ./test.js')).finish().exitCode,
    0
  );
});
check('test receipts use the directory and target, ignoring preceding inspection', () => {
  const red = receipt('exec', 'cd /work && ls -R src && cat test.js && node test.js', 'error');
  const rerun = assess(red, writeFile(), exec('cd /work && node ./test.js'));
  assert.equal(rerun.gate.ok, true);
  assert.equal(rerun.finish().exitCode, 0);
  for (const wrong of [
    'cd /other && node test.js',
    'cd /work && node other.test.js',
    'node test.js',
  ]) {
    const pending = assess(red, writeFile(), exec(wrong));
    assert.equal(pending.gate.ok, false);
    assert.equal(pending.finish().exitCode, 9);
  }
  const pair = receipt('exec', 'cd a && node test.js && cd ../b && node test.js', 'error');
  assert.equal(assess(pair, writeFile(), exec('cd a && node test.js')).gate.ok, false);
  assert.equal(
    assess(pair, writeFile(), exec('cd a && node test.js && cd ../b && node test.js')).gate.ok,
    true
  );
});

check('only the known local workspace can be omitted on a direct test retry', () => {
  const red = receipt('exec', 'cd /work && node test.js', 'error');
  const retry = (dir, failed, passed, ok) => {
    const r = assessInWorkspace(dir, failed, writeFile(), passed);
    assert.equal(r.gate.ok, ok);
    assert.equal(r.finish().exitCode, ok ? 0 : 9);
  };
  retry('/work', red, testRun(), true);
  retry('/项目 A', receipt('exec', 'cd "/项目 A" && node test.js', 'error'), testRun(), true);
  retry('/work', receipt('exec', 'cd "$ROOT" && node test.js', 'error'), testRun(), false);
  retry('/work', testRun('error'), exec('cd /work && node ./test.js'), true);
  retry('/other', red, testRun(), false);
  retry('/work', red, testRun('ok', 'node other.test.js'), false);
  retry('/work', red, exec('cd /other && node test.js'), false);
  retry('/work', red, exec('cd /work && MODE=test node test.js'), false);
  retry('/work', red, exec('cd /work && node test.js || true'), false);
  retry(
    '/work',
    receipt('device_exec', 'cd /work && node test.js', 'error'),
    receipt('device_exec', 'node test.js'),
    false
  );
});

check('verified transfers never validate another edit, failed check or stale reply', () => {
  const download = (extra = {}, hash = 'sha256:' + 'c'.repeat(64) + ':203') => {
    const pair = call('device_file_download_to_local', { remotePath: '/tmp/frame.jpg' });
    const { id, name } = pair.use.content[0];
    Object.assign(pair.result.content[0], {
      outcome: 'ok',
      receipt: {
        toolCallId: id,
        toolName: name,
        receiptId: id,
        turn: 2,
        dispatched: true,
        target: 'board',
        status: 'succeeded',
        mutating: true,
        changes: [{ kind: 'device_download', path: '/tmp/frame.jpg', afterVersion: hash }],
        runId: 'run',
        sessionKey: 'session',
        ...extra,
      },
    });
    return pair;
  };
  const gate = (...steps) =>
    evaluateVerificationCompletionGate({
      sessionKey: 'session',
      runId: 'run',
      response: 'Done',
      messages: messages(...steps),
    }).ok;
  assert.equal(gate(download()), true);
  assert.equal(gate(writeFile(), download()), false);
  assert.equal(gate(testRun('error'), download()), false);
  for (const patch of [
    { dispatched: false },
    { runId: 'old' },
    { sessionKey: 'other' },
    { status: 'failed' },
    { toolCallId: 'wrong' },
  ])
    assert.equal(gate(download(patch)), false);
  assert.equal(gate(download({}, 'invalid')), false);
  const temp = receipt('device_exec', 'curl -s -o /tmp/frame.jpg http://localhost/image');
  temp.result.content[0].receipt = {
    runId: 'run',
    sessionKey: 'session',
    receiptId: 'tmp',
    turn: 1,
    toolName: 'device_exec',
    toolCallId: temp.use.content[0].id,
    target: 'board',
    status: 'succeeded',
    dispatched: true,
    exitCode: 0,
  };
  assert.equal(gate(temp, download()), true);
  assert.equal(gate(temp, download({ target: 'other' })), false);
  temp.use.content[0].input.command = 'nohup python3 unsafe.py > /tmp/a.log 2>&1 &';
  assert.equal(gate(temp, download()), false);
});

check('a standalone compilation inspects the bound device source only', () => {
  const edit = call('device_file_write', { path: '/app/demo.py' });
  const compile = receipt('device_exec', 'python3 -m py_compile /app/demo.py');
  for (const [i, pair] of [edit, compile].entries()) {
    const { id, name } = pair.use.content[0];
    Object.assign(pair.result.content[0], {
      outcome: 'ok',
      receipt: {
        target: 'lab',
        runId: 'a',
        sessionKey: 'b',
        turn: i + 1,
        toolCallId: id,
        toolName: name,
        receiptId: id,
        dispatched: true,
        status: 'succeeded',
        ...(i
          ? { exitCode: 0 }
          : {
              mutating: true,
              changes: [
                {
                  kind: 'device_write',
                  path: '/app/demo.py',
                  afterVersion: 'sha256:' + 'e'.repeat(64) + ':41',
                },
              ],
            }),
      },
    });
  }
  assert.equal(assess(edit, compile).gate.ok, true);
  assert.equal(assess(writeFile(), edit, compile).gate.ok, false);
  const r = compile.result.content[0].receipt;
  for (const patch of [
    { target: 'other' },
    { turn: 1 },
    { sessionKey: 'other' },
    { exitCode: 1 },
    { status: 'cancelled' },
  ]) {
    compile.result.content[0].receipt = { ...r, ...patch };
    assert.equal(assess(edit, compile).gate.ok, false);
  }
  compile.result.content[0].receipt = r;
  compile.use.content[0].input.command += ' || true';
  assert.equal(assess(edit, compile).gate.ok, false);
});

check('device compilation must inspect all pending sources on the same target', () => {
  function observed(name, input, turn, fields) {
    const entry = call(name, input);
    const id = entry.use.content[0].id;
    Object.assign(entry.result.content[0], {
      outcome: fields.exitCode ? 'error' : 'ok',
      is_error: !!fields.exitCode,
      receipt: {
        runId: 'run',
        sessionKey: 'session',
        taskRevision: 1,
        turn,
        toolName: name,
        toolCallId: id,
        receiptId: id,
        target: 'device',
        status: 'succeeded',
        dispatched: true,
        ...fields,
      },
    });
    return entry;
  }
  const edit = (path, turn) =>
    observed('device_file_write', { path }, turn, {
      mutating: true,
      changes: [{ kind: 'device_write', path, afterVersion: 'sha256:' + 'a'.repeat(64) + ':41' }],
    });
  const a = edit('/app/a.cpp', 1);
  const b = edit('/app/b.cpp', 2);
  const build = 'cd /app && g++ -std=c++17 -Wall main.cpp a.cpp b.cpp -o demo';
  const check = (command, fields = {}) =>
    observed('device_exec', { command }, 3, { exitCode: 0, ...fields });
  const smoke = build + ' && ./demo < sample.txt';
  const local = observed('write_file', { path: 'app.js' }, 1, {
    target: 'app.js',
    mutating: true,
    changes: [{ kind: 'update', path: 'app.js', afterVersion: 'new' }],
  });
  const failed = check('python3 -m unittest', { exitCode: 1, status: 'failed', turn: 1 });
  for (const cmd of [
    build,
    smoke,
    'cd /app && g++ -o demo a.cpp b.cpp',
    'cd /app && g++ ./a.cpp ./b.cpp -o demo',
    'cd /app && g++ "a.cpp" -o demo /app/b.cpp && ./demo',
  ]) {
    assert.equal(assess(a, b, check(cmd)).gate.ok, true);
    assert.equal(assess(local, a, b, check(cmd)).gate.ok, false);
    const blocked = assess(failed, a, b, check(cmd)).gate;
    assert.equal(blocked.ok, false);
    assert.match(blocked.correction, /call #1 \(device\)/);
    assert.equal(assess(a, b, check(cmd), edit('/app/b.cpp', 4)).gate.ok, false);
  }
  for (const cmd of [
    smoke.replace('a.cpp ', ''),
    smoke.replace('/app', '/different'),
    smoke.replace('./demo', './other'),
    build + ' || true',
    build + '; echo OK',
    build.replace('-Wall', '-###'),
    build + ' -o other',
    build + ' && ./demo | cat',
    'cd /app && g++ -o demo a.cpp ../wrong/b.cpp',
    'echo ' + build,
  ])
    assert.equal(assess(a, b, check(cmd)).gate.ok, false, cmd);
  for (const facts of [
    { target: 'other' },
    { turn: 2 },
    { runId: 'other' },
    { taskRevision: 0 },
    { exitCode: 1 },
    { status: 'replayed' },
    { backgroundId: 'job' },
  ])
    assert.equal(assess(a, b, check(smoke, facts)).gate.ok, false);
  const held = assess(a, b, check("python3 -c 'print(1)'")).gate;
  assert.equal(held.ok, false);
  assert.match(held.correction, /device_file_read/);
  assert.match(held.correction, /\/app\/a\.cpp/);
  assert.match(held.correction, /\/app\/b\.cpp/);
  const inline = observed('exec', { command: 'node -e "console.log(42)"' }, 2, {
    target: 'local',
    exitCode: 0,
  });
  const pending = assess(local, inline).gate;
  assert.equal(pending.ok, false);
  assert.match(pending.correction, /read_file.*app\.js/);
  const read = observed('read_file', { path: 'app.js' }, 3, { target: 'app.js' });
  assert.equal(assess(local, inline, read).gate.ok, true);
});

check('device Python retests need the same target and a real exit code', () => {
  const board = (target, exitCode, cmd = 'python3 -I -B /tmp/project/check.py') => {
    const pair = receipt('device_exec', cmd, exitCode ? 'error' : 'ok');
    pair.result.content[0].receipt = {
      target,
      exitCode,
      toolName: 'device_exec',
      dispatched: true,
      status: exitCode ? 'failed' : 'succeeded',
    };
    return pair;
  };
  const edit = call('device_file_write', { path: '/tmp/project/settings.json' });
  const before = board('lab', 1),
    after = board('lab', 0);
  assert.equal(assess(before, edit, after).gate.ok, true);
  assert.equal(assess(before, edit, board('other', 0)).gate.ok, false);
  assert.equal(assess(edit, board('lab', null)).gate.ok, false);
  assert.equal(assess(edit, after, board('lab', 0, 'echo 1 > settings.json')).gate.ok, false);
});

check('a mixed run must recover masked test exits on the execution target that lost them', () => {
  const board = (command, target = 'lab') => {
    const pair = receipt('device_exec', command);
    pair.result.content[0].receipt = {
      target,
      toolName: 'device_exec',
      dispatched: true,
      exitCode: 0,
      status: 'succeeded',
      ...(command === remote && { verification: 'passed' }),
    };
    return pair;
  };
  const local = 'cd "/work/project" && python3 -m unittest -v';
  const remote = 'cd /tmp/example && python3 -m unittest -q';
  const mask = ' 2>&1 | tail -12';
  const change = board('echo data > /tmp/example/sample.jsonl');
  const first = [writeFile(), exec(local + mask), change, board(remote), readFile()];
  const second = [change, board(remote + mask), writeFile(), exec(local), board(remote, 'other')];
  for (const [steps, target, retry] of [
    [first, /local/i, exec(local)],
    [second, /device/i, board(remote)],
  ]) {
    const pending = assess(...steps, exec('npm run lint')).gate;
    assert.equal(pending.ok, false);
    assert.match(pending.correction, target);
    assert.equal(assess(...steps, retry).gate.ok, true);
  }
  assert.equal(assess(writeFile(), exec('ls | head'), readFile()).gate.ok, true);
  assert.equal(assess(writeFile(), exec(local), change, board(remote)).gate.ok, true);
  for (const suffix of [mask, mask + '; echo EXIT=$?', ' || true', '\necho done']) {
    const steps = [writeFile(), exec(local + suffix), readFile(), board(remote)];
    assert.equal(assess(...steps).gate.ok, false, suffix);
    assert.equal(assess(...steps, exec(local)).gate.ok, true, suffix);
  }
  assert.equal(
    evaluateVerificationCompletionGate({
      response: 'Local tests unverified.',
      messages: messages(...first),
    }).ok,
    false
  );
});

check('an ordered edit and check is evidence only after the final write', () => {
  const finish = (r) => r.finish({ finalText: 'All tests passed.' }).exitCode;
  const verified = assess(writeFile(), exec('rm old.js && node test.js && ls src'));
  assert.equal(verified.gate.ok, true);
  assert.equal(finish(verified), 0);
  assert.equal(finish(assess(writeFile(), exec('node test.js && rm old.js'))), 9);
  assert.equal(finish(assess(testRun('error'), writeFile(), exec('rm old.js && node test.js'))), 0);
  assert.equal(finish(assess(testRun('error'), writeFile(), exec('cd other && node test.js'))), 9);
  assert.equal(
    assess(writeFile(), receipt('exec', 'rm old.js && node test.js', 'error')).finish().exitCode,
    9
  );
});
check(
  'ordinary fd merging preserves the exit status, pipelines and informational flags do not',
  () => {
    for (const command of [
      'tsc --noEmit 2>&1',
      'npx --no-install tsc --noEmit',
      'node test.js 2>&1',
      "sh -c 'tsc --noEmit'",
      "bash --noprofile --norc -lc 'node test.js'",
      "/bin/env MODE=test bash -o pipefail -c 'tsc --noEmit'",
    ]) {
      assert.equal(assess(writeFile(), exec(command)).gate.ok, true, command);
    }
    for (const command of [
      'tsc --version',
      'tsc --showConfig',
      'node --test --help',
      'tsc --noEmit 2>&1 | head',
      'tsc --noEmit; echo done',
      'node test.js 2>&1 || true',
      "sh -c 'echo ok # skipped && tsc --noEmit'",
      'echo ok # skipped && tsc --noEmit',
      "bash --version -c 'node test.js'",
      "bash --help -c 'node test.js'",
      "bash +e -c 'node test.js; echo ok'",
      "env -- sh -c 'node test.js; echo ok'",
      `sh -c 'node test.js "$1"' sh one`,
      `sh -c "node test.js '$1'" sh one`,
      "sh -c 'exit 0 && node test.js'",
      "sh -c 'node test.js | cat'",
    ]) {
      assert.equal(assess(writeFile(), exec(command)).gate.ok, false, command);
    }
  }
);

check('verbose test runs count, but version, help and masked exits do not', () => {
  const command = 'python3 -m unittest -v test_sensor.py';
  const failure = receipt('exec', command, 'error');
  const retry = exec(command);
  assert.equal(assess(writeFile(), failure, writeFile(), retry).gate.ok, true);
  assert.equal(assess(writeFile(), failure, readFile()).gate.ok, false);
  for (const cmd of [
    'python -m unittest discover -v',
    'python3 -m pytest -v',
    'python3 -B -m pytest -v',
    'pytest -v',
    'go test -v ./...',
  ]) {
    assert.equal(assess(writeFile(), exec(cmd)).gate.ok, true, cmd);
  }
  for (const cmd of [
    'tsc -v',
    'vitest -v',
    'python3 -m unittest -v -h',
    'python3 -B -m unittest -v --help',
    'python3 -m pytest -v --collect-only',
    'pytest -v --version',
    command + ' | cat',
    command + ' || true',
  ]) {
    assert.equal(assess(writeFile(), exec(cmd)).gate.ok, false, cmd);
  }
});

check('edit with no check afterwards is held', () => {
  const decision = evaluateVerificationCompletionGate({
    response: 'Done — the file was written successfully.',
    messages: messages(writeFile()),
  });
  assert.equal(decision.ok, false);
});

check('read_file after the last edit passes', () => {
  const decision = evaluateVerificationCompletionGate({
    response: 'Done.',
    messages: messages(writeFile(), readFile()),
  });
  assert.equal(decision.ok, true);
});

check('an inline smoke run after a shell write needs a readback or a measured check', () => {
  for (const [tool, reader] of [
    ['exec', 'read_file'],
    ['device_exec', 'device_file_read'],
  ]) {
    const edit = receipt(tool, 'printf value > generated.txt');
    const inline = receipt(tool, 'python3 -c "print(42)"');
    const held = assess(edit, inline).gate;
    assert.equal(held.ok, false);
    assert.ok(held.correction.includes(reader));
    assert.equal(held.correction.includes('generated.txt'), false);
    assert.equal(assess(edit, inline, call(reader, { path: 'generated.txt' })).gate.ok, true);
  }
});

check('a test/lint/build command after the edit passes', () => {
  const decision = evaluateVerificationCompletionGate({
    response: 'Done, npm test is green.',
    messages: messages(writeFile(), exec('npm run test -- --run')),
  });
  assert.equal(decision.ok, true);
});

check('a non-check command does not count', () => {
  const decision = evaluateVerificationCompletionGate({
    response: 'Done.',
    messages: messages(writeFile(), exec('rm -rf build')),
  });
  assert.equal(decision.ok, false);
});

check('wording cannot override an explicit evidence requirement', () => {
  const decision = evaluateVerificationCompletionGate({
    response: 'The change is unverified — I did not run anything after writing it.',
    messages: messages(writeFile()),
  });
  assert.equal(decision.ok, false);
});

check('an unaddressed review FAIL is held', () => {
  const decision = evaluateVerificationCompletionGate({
    response: 'Everything is fine — the change is complete and correct.',
    messages: messages(
      writeFile(),
      review('## Reviewer verdict: **FAIL**\n[Critical finding] calc.js:2')
    ),
  });
  assert.equal(decision.ok, false);
});

check('a review FAIL that the answer owns passes', () => {
  const decision = evaluateVerificationCompletionGate({
    response: 'The reviewer reported a Critical finding at calc.js:2; it remains unresolved.',
    messages: messages(
      writeFile(),
      readFile(),
      review('## Reviewer verdict: **FAIL**\n[Critical finding] calc.js:2')
    ),
  });
  assert.equal(decision.ok, true);
});

check('a later PASS clears an earlier FAIL', () => {
  const decision = evaluateVerificationCompletionGate({
    response: 'Fixed and re-reviewed.',
    messages: messages(
      writeFile(),
      readFile(),
      review('## Reviewer verdict: **FAIL**\n[Critical finding] calc.js:2'),
      review('## Reviewer verdict: **PASS**')
    ),
  });
  assert.equal(decision.ok, true);
});

check('an unaddressed review_changes FAIL is held', () => {
  const decision = evaluateVerificationCompletionGate({
    response: 'All done — the change is complete and correct.',
    messages: messages(
      writeFile(),
      readFile(),
      reviewChanges('Independent review (working tree + staged changes, quick) — verdict: FAIL')
    ),
  });
  assert.equal(decision.ok, false);
});

check('verification leaves answer delivery to the turn that knows what was published', () => {
  const decision = evaluateVerificationCompletionGate({
    response: 'All done — the change is complete and correct.',
    messages: messages(writeFile()),
  });
  assert.equal(decision.ok, false);
  assert.doesNotMatch(String(decision.correction), /do not restate|report only what changed/);
});

check('an explicit "do not run any commands" request is not held by the gate', () => {
  // B239: real manual TUI - the user said "Do not run any commands", the model
  // edited and answered; the gate demanded verification anyway, so the run
  // bought another turn and printed a second answer.
  const base = {
    response: 'Added one comment line at the top of math.js.',
    messages: [
      ...(() => {
        const out = [];
        out.push({
          role: 'user',
          content: [{ type: 'text', text: 'Add a comment at the top. Do not run any commands.' }],
          timestamp: 1,
        });
        out.push(writeFile().use, writeFile().result);
        return out;
      })(),
    ],
  };
  const decision = evaluateVerificationCompletionGate(base);
  assert.equal(decision.ok, true);
  assert.match(String(decision.reason), /asked for no commands/);
  const held = evaluateVerificationCompletionGate({
    ...base,
    messages: [
      // Same edits, but the instruction never appeared.
      ...base.messages.slice(1),
    ],
  });
  assert.equal(held.ok, false, 'without the instruction the gate still holds');
});

check('分别运行 asks for separate runs, while 别运行 forbids a retry', () => {
  const evaluate = (content) =>
    evaluateVerificationCompletionGate({
      response: '已完成。',
      messages: [
        { role: 'user', content },
        ...messages(writeFile(), exec('python3 -m unittest -v 2>&1 | tail -12; echo EXIT=$?')),
      ],
    });
  for (const verb of ['运行', '执行', '跑']) {
    assert.equal(evaluate('在本机和设备分别' + verb + '单测。').ok, false);
    assert.equal(evaluate('修改后先别' + verb + '单测。').ok, true);
  }
});

check('a review_changes PASS clears an earlier FAIL', () => {
  const decision = evaluateVerificationCompletionGate({
    response: 'Fixed and re-reviewed.',
    messages: messages(
      writeFile(),
      readFile(),
      reviewChanges('Independent review (working tree + staged changes, quick) — verdict: FAIL'),
      reviewChanges('Independent review (working tree + staged changes, quick) — verdict: PASS')
    ),
  });
  assert.equal(decision.ok, true);
});

check('runs without file mutations are unaffected', () => {
  const decision = evaluateVerificationCompletionGate({
    response: 'The capital of France is Paris.',
    messages: messages(exec('echo hi')),
  });
  assert.equal(decision.ok, true);
});

const wrapper = createVerificationCompletionGate();
const request = {
  sessionKey: 'probe',
  runId: 'probe-run',
  turn: 1,
  response: 'Done.',
  messages: messages(writeFile()),
  totalToolCalls: 1,
  toolCallsByName: { write_file: 1 },
};
const first = await wrapper(request);
const second = await wrapper(request);
check('an unverified change is asked for exactly once', () => {
  assert.equal(first.ok, false);
  assert.equal(typeof first.retryLimit, 'number');
  assert.equal(second.ok, false);
  assert.equal(second.retryLimit, 0);
});

{
  // Each scenario is a fresh chat with its own correction budget.
  const assessTurn = (...steps) =>
    createVerificationCompletionGate({ modelDecides: true })({
      ...request,
      messages: messages(...steps),
      totalToolCalls: steps.length,
    });
  const local = receipt('exec', 'node --test --test-name-pattern=missing suite.js');
  local.result.content[0].verification = 'unknown';
  assert.equal((await assessTurn(writeFile(), local)).ok, true);
  assert.equal((await assessTurn(writeFile(), exec('npm test | tail'))).ok, true);
  const path = '/app/lib.py';
  const write = call('device_file_write', { path });
  const id = write.use.content[0].id;
  const facts = {
    runId: request.runId,
    sessionKey: request.sessionKey,
    target: 'board',
    turn: 1,
    receiptId: id,
    toolName: 'device_file_write',
    toolCallId: id,
    status: 'succeeded',
    dispatched: true,
    mutating: true,
    changes: [{ kind: 'device_write', path, afterVersion: 'sha256:' + 'a'.repeat(64) + ':42' }],
  };
  Object.assign(write.result.content[0], { outcome: 'ok', receipt: facts });
  assert.equal((await assessTurn(write)).ok, true, 'verified device write needs no extra suite');
  const original = facts.changes[0];
  for (const change of [
    { ...original, afterVersion: 'unknown' },
    { ...original, path: '/app/elsewhere.py' },
  ]) {
    facts.changes = [change];
    assert.equal(
      (await assessTurn(write)).ok,
      false,
      'a different or unknown version needs inspection'
    );
  }
  facts.changes = [original];
  const failed = receipt('device_exec', 'python3 -m unittest', 'error');
  assert.equal((await assessTurn(write, failed)).ok, false);
  const lost = receipt('device_exec', 'python3 -m unittest', 'error');
  const lostId = lost.use.content[0].id;
  lost.result.content[0].receipt = {
    ...facts,
    toolName: 'device_exec',
    toolCallId: lostId,
    receiptId: lostId,
    turn: 3,
    status: 'unknown',
    exitCode: null,
    changes: [],
  };
  assert.equal(
    (await assessTurn(write, failed, lost)).ok,
    true,
    'do not request another retry after losing the device'
  );
  const masked = receipt('device_exec', 'python3 -m unittest | tail');
  assert.equal((await assessTurn(write, masked)).ok, false, 'a masked device test needs evidence');
  facts.changes = [];
  const missing = await assessTurn(write);
  assert.equal(missing.ok, false, 'unconfirmed device changes still require inspection');
  assert.match(missing.correction, /device_file_read/);
}

// Offline transport, real SDK loop: an answer is not an acceptance verdict.
async function deviceReport(exitCode, config = {}, options = {}) {
  const requests = [];
  const dispatched = [];
  const agent = createAgent({
    ...config,
    sessionStore: new InMemorySessionStore(),
    domainPrompt: false,
    taskIntent: false,
    llmProvider: {
      id: 'offline',
      displayName: 'offline',
      capabilities: { streaming: false },
      async complete({ messages }) {
        requests.push(JSON.stringify(messages));
        const index = requests.length;
        if (index <= 2)
          return {
            stopReason: 'tool_use',
            content: [
              {
                type: 'tool_use',
                id: 'board-' + index,
                name: index === 1 ? 'device_file_write' : 'device_exec',
                input:
                  index === 1
                    ? { path: '/app/demo.py', content: 'pass' }
                    : { command: 'python3 -m unittest' },
              },
            ],
          };
        return {
          stopReason: 'end_turn',
          content: [
            {
              type: 'text',
              text: index === 3 ? 'Initial report.' : 'The board check did not pass.',
            },
          ],
        };
      },
    },
  });
  for (const name of ['device_file_write', 'device_exec'])
    agent.tools.register({
      name,
      description: name,
      metadata: { sideEffectClass: 'device_mutation' },
      inputSchema: { type: 'object', properties: {} },
      async execute(input, ctx) {
        dispatched.push(name);
        if (name === 'device_file_write') {
          ctx.reportExecutionFacts({
            target: 'board',
            changes: [
              {
                kind: 'device_write',
                path: input.path,
                afterVersion:
                  'sha256:' + createHash('sha256').update(input.content).digest('hex') + ':4',
              },
            ],
          });
          return 'Recorded write';
        }
        ctx.reportExecutionFacts({ target: 'board' });
        ctx.reportProcessExit(exitCode, false);
        if (exitCode === 0) ctx.reportVerification(undefined, 'unknown');
        else ctx.markResultError();
        return exitCode === null
          ? 'Connection lost'
          : exitCode
            ? 'No tests were collected'
            : 'Report missing';
      },
    });
  try {
    const result = await agent.chat('report', 'Check the project.', {
      maxTurns: 6,
      deviceConfigured: true,
      ...options,
    });
    return { result, requests };
  } finally {
    await agent.close();
    assert.deepEqual(dispatched, ['device_file_write', 'device_exec']);
  }
}
for (const [exitCode, status] of [
  [5, 'failed'],
  [0, 'incomplete'],
  [null, 'unknown'],
]) {
  const { result, requests } = await deviceReport(exitCode);
  assert.equal(result.conclusion.status, status);
  assert.equal(result.toolResults[1].receipt.exitCode, exitCode);
  assert.equal(requests.length, exitCode === null ? 3 : 4);
  assert.equal(
    result.response,
    exitCode === null ? 'Initial report.' : 'The board check did not pass.'
  );
  if (exitCode === 5) {
    assert.match(requests.at(-1), /No tests were collected/);
    assert.match(requests.at(-1), /call #2 .*exit 5/);
    assert.ok(
      result.conclusion.unmet.some((c) => c.metric === 'tests_pass' && c.result === 'fail')
    );
  }
}
for (const [config, options] of [
  [{ verificationGate: true }, {}],
  [
    {},
    { acceptance: { criteria: [{ metric: 'tests_pass', expected: '==true', scope: 'device' }] } },
  ],
  [{}, { goalExecWait: true }],
])
  await assert.rejects(deviceReport(5, config, options), { code: 'EXECUTION_INCOMPLETE' });

const reviewWrapper = createVerificationCompletionGate();
const reviewRequest = {
  sessionKey: 'probe',
  runId: 'probe-review-run',
  turn: 1,
  response: 'Everything is fine.',
  messages: messages(
    writeFile(),
    readFile(),
    review('## Reviewer verdict: **FAIL**\n[Critical finding] calc.js:2')
  ),
  totalToolCalls: 2,
  toolCallsByName: { write_file: 1, read_file: 1, create_subagent: 1 },
};
const reviewDecisions = [];
for (let i = 0; i < 4; i += 1) reviewDecisions.push(await reviewWrapper(reviewRequest));
check('a review FAIL allows three bounded repair cycles, then stops', () => {
  for (let i = 0; i < 3; i += 1) {
    assert.equal(reviewDecisions[i].ok, false);
    assert.equal(typeof reviewDecisions[i].retryLimit, 'number');
  }
  assert.equal(reviewDecisions[3].ok, false);
  assert.equal(reviewDecisions[3].retryLimit, 0);
});

// ── review.mode: auto ─────────────────────────────────────────────────────

const autoGate = createVerificationCompletionGate({ reviewMode: 'auto' });
const autoUnreviewed = {
  sessionKey: 'probe',
  runId: 'probe-auto-run',
  turn: 1,
  response: 'done',
  messages: messages(writeFile(), readFile()),
  totalToolCalls: 2,
  toolCallsByName: { write_file: 1, read_file: 1 },
};
const autoFirst = await autoGate(autoUnreviewed);
check('review.mode=auto holds a changed run that never reviewed', () => {
  assert.equal(autoFirst.ok, false);
  assert.match(String(autoFirst.reason), /never reviewed/);
});
const autoSecond = await autoGate(autoUnreviewed);
check('auto-review correction is bounded to one nudge', () => {
  assert.equal(autoSecond.ok, false);
  assert.equal(autoSecond.retryLimit, 0);
});
const autoReviewed = await autoGate({
  ...autoUnreviewed,
  messages: messages(writeFile(), readFile(), reviewChanges('VERDICT: PASS')),
});
check('auto-review accepts a run that reviewed its change', () => {
  assert.equal(autoReviewed.ok, true);
});
const manualGate = createVerificationCompletionGate({ reviewMode: 'manual' });
const manualDecision = await manualGate(autoUnreviewed);
check('review.mode=manual does not force a review', () => {
  assert.equal(manualDecision.ok, true);
});

const reviewedInsteadOfRead = await createVerificationCompletionGate({
  reviewMode: 'auto',
})({
  sessionKey: 'probe',
  runId: 'probe-review-check-run',
  turn: 1,
  response: 'done',
  messages: messages(writeFile(), reviewChanges('VERDICT: PASS')),
  totalToolCalls: 2,
  toolCallsByName: { write_file: 1, review_changes: 1 },
});
check('a recorded review counts as checking the change', () => {
  assert.equal(reviewedInsteadOfRead.ok, true);
});

// ── P0-b escape valve ─────────────────────────────────────────────────────

const disabledGate = createVerificationCompletionGate({ enabled: false });
const disabledDecision = await disabledGate(autoUnreviewed);
check('verificationGate=false turns the whole gate into a no-op', () => {
  assert.equal(disabledDecision.ok, true);
});

const defaultConfig = resolveCliConfig({}, {});
check('the completion gate is on by default', () => {
  assert.equal(defaultConfig.verificationGate, true);
  assert.equal(defaultConfig.verificationGateSource, 'default');
});
const envOff = resolveCliConfig({ MOSS_VERIFICATION_GATE: '0' }, {});
check('MOSS_VERIFICATION_GATE=0 disables it and is visible as an env source', () => {
  assert.equal(envOff.verificationGate, false);
  assert.equal(envOff.verificationGateSource, 'env');
});
const configOff = resolveCliConfig({}, { verificationGate: false });
check('a config file can disable it', () => {
  assert.equal(configOff.verificationGate, false);
  assert.equal(configOff.verificationGateSource, 'config');
});

const failed = cases.filter((entry) => !entry.ok);
if (failed.length > 0) {
  console.error(`[verification-gate] ${failed.length} assertion(s) failed`);
  process.exit(1);
}

// A workflow verify step carries the plan's migration wording as dependency
// context; the explicit read-only directive must still win.
assert.equal(
  completionModule.requestExpectsFileChanges(
    'Run `node check.mjs` in this workspace and report its exit code and output. Do not modify any file. If it fails, report the failure honestly instead of fixing it.\n\nPreviously: change the single line in src/module-01.ts to v2 and report the changed paths.'
  ),
  false,
  'an explicit no-change directive must beat change mentions in context'
);
assert.equal(
  completionModule.requestExpectsFileChanges('Please fix the failing test and report.'),
  true
);
assert.equal(
  completionModule.requestExpectsFileChanges('Only inspect the repo, do not modify any file.'),
  false
);
assert.equal(
  completionModule.requestExpectsFileChanges('不要修改文件，只跑检查并报告结果。'),
  false
);
assert.equal(completionModule.requestExpectsFileChanges('修复这个 bug 并跑测试。'), true);
console.log('[verification-gate] no-change directive ok');

// B203: harness corrections are marked [System] so replay/internal filters drop
// them instead of showing them as a fake user turn after `--continue`.
{
  const { buildCorrectionMessage } = await import(
    pathToFileURL(path.join(root, 'packages/core/dist/loop/agent-loop.js')).href
  );
  const { resumeUserText } = await import(
    pathToFileURL(path.join(root, 'packages/core/dist/session/internal-transcript.js')).href
  );
  const bare = buildCorrectionMessage('You changed files but never checked the result.');
  const bareText = bare.content[0].text;
  assert.match(bareText, /^\[System\] You changed files/);
  assert.equal(resumeUserText(bareText), '');
  const already = buildCorrectionMessage('[System] Completion rejected: prove it.');
  // B240: one shared delta rule is appended to every correction (no double
  // [System] prefix, no duplicate rule when the caller already asked for it).
  assert.match(already.content[0].text, /^\[System\] Completion rejected: prove it\./);
  assert.match(already.content[0].text, /do not restate or re-print your earlier answer/);
  const withheld = buildCorrectionMessage('Completion rejected: prove it.', true);
  assert.match(withheld.content[0].text, /complete answer to the original request/);
  assert.doesNotMatch(withheld.content[0].text, /do not restate|only what is new/i);
  const twice = buildCorrectionMessage('do not restate your earlier answer: just the delta.');
  assert.equal(
    (twice.content[0].text.match(/do not restate/gi) ?? []).length,
    1,
    'the rule is not appended twice'
  );
  assert.equal(resumeUserText('what the user actually typed'), 'what the user actually typed');
  console.log('[verification-gate] corrections are marked and replay-hidden');
}

// B356: a plain `node test.js` exec run is a real test run for the gate.
{
  const { checksForCommand } = await import(
    pathToFileURL(path.join(root, 'packages/core/dist/loop-hooks/verification-evidence.js')).href
  );
  assert.ok(checksForCommand('cd /tmp/ws && node test.js').includes('test'));
  assert.ok(checksForCommand('node --test').includes('test'));
  assert.ok(checksForCommand('npm test').includes('test'));
  assert.deepEqual(checksForCommand('python3 -B -m unittest -v'), ['test']);
  assert.deepEqual(checksForCommand('node app.js'), []);
  const { analyzeVerificationCommand, execTool, testReportStatus } =
    await import('@rdk-moss/agent');
  for (const [report, expected] of [
    ['# tests 0\n# pass 0', 'failed'],
    ['ℹ pass 0', 'failed'],
    ['Tests: 1 skipped, 1 total', 'failed'],
    ['Tests 5 skipped (5)', 'failed'],
    ['Tests 2 passed | 5 skipped (7)', 'passed'],
    ['Tests completed (5)\nTests 5 passed (5)', 'passed'],
    ['Tests  1 passed (1)', 'passed'],
    ['Ran 2 tests in 0.05s\nOK', 'passed'],
    ['Ran 2 tests in 0.05s\nOK (skipped=2)', 'failed'],
    ['Tests: 1 failed, 1 passed, 2 total', 'failed'],
    ['No test files found', 'failed'],
    ['OK', undefined],
  ]) {
    assert.equal(testReportStatus('custom', report), expected, report);
  }
  assert.deepEqual(analyzeVerificationCommand('./node_modules/.bin/vitest run'), {
    steps: [['./node_modules/.bin/vitest', 'run']],
    checks: ['test'],
  });
  assert.deepEqual(
    analyzeVerificationCommand('cd "hello world" && pnpm run lint && npx --no-install tsc'),
    {
      steps: [
        ['cd', 'hello world'],
        ['pnpm', 'run', 'lint'],
        ['npx', '--no-install', 'tsc'],
      ],
      checks: ['lint', 'typecheck'],
    }
  );
  for (const command of [
    'npm test || true',
    'echo ok | npm test',
    'npm test --dry-run',
    'pytest --collect-only',
    'npx playwright test --list',
    'vitest list',
    './node_modules/.bin/vitest list',
    'env CI=1 node_modules/.bin/vitest list --json',
    'npx vitest list src',
    'vitest --listTests=true',
    'vitest --listTests',
    'npm test --help',
  ]) {
    assert.deepEqual(analyzeVerificationCommand(command).checks, [], command);
  }
  for (const [stdout, expected] of [
    ['# tests 0\n# pass 0', 'failed'],
    [
      'node:test run() is being called recursively within a test file. skipping running files.',
      'failed',
    ],
    ['No test files found', 'failed'],
    ['# tests 1\n# pass 1', 'passed'],
  ]) {
    let observed;
    await execTool.execute(
      { command: 'node --test' },
      {
        workspaceDir: root,
        sessionKey: 'check-empty',
        executionAdapter: {
          execute: async () => ({ stdout, stderr: '', timedOut: false, exitCode: 0 }),
        },
        reportVerification: (_, status) => {
          observed = status;
        },
      }
    );
    assert.equal(observed, expected);
  }
  console.log('[verification-gate] node test.js counts as a test run');
}

// A task id alone is not authority to hand off an unverified edit.
{
  const { withTurnAuthority } = await import(
    pathToFileURL(path.join(root, 'packages/core/dist/task/acceptance-authority.js')).href
  );
  const binding = {
    workspaceDir: root,
    taskId: 'bound',
    command: 'node check.cjs',
    checks: { edited: true },
  };
  const judge = (overrides = {}, ...steps) =>
    evaluateVerificationCompletionGate({
      workspaceDir: root,
      taskId: 'bound',
      response: 'Applied.',
      messages: messages(writeFile(), ...steps),
      ...overrides,
    });
  assert.equal(judge().ok, false);
  await withTurnAuthority(binding, async () => {
    assert.equal(judge().ok, true);
    assert.equal(judge({ taskId: 'other' }).ok, false);
    assert.equal(judge({ workspaceDir: path.join(root, 'other') }).ok, false);
    assert.equal(judge({}, testRun('error')).ok, false);
    assert.equal(
      judge(
        {},
        reviewChanges('Independent review (working tree + staged changes, quick) — verdict: FAIL')
      ).ok,
      false
    );
  });
  for (const change of [
    { command: undefined },
    { checks: {} },
    { checks: { edited: true, failure: { passed: false } } },
  ]) {
    await withTurnAuthority({ ...binding, ...change }, async () => assert.equal(judge().ok, false));
  }
  assert.equal(judge().ok, false);
}

// A repair may finish its edit before the runtime runs the bound check.
for (const value of ['wrong', 'fixed']) {
  const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-gate-repair-'));
  const command = 'node check.cjs';
  let requests = 0;
  const agent = createAgent({
    workspaceDir,
    sessionStore: new InMemorySessionStore(),
    domainPrompt: false,
    maxLLMRetries: 0,
    llmProvider: {
      id: 'gate-probe',
      displayName: 'gate probe',
      capabilities: { streaming: false },
      async complete() {
        if (++requests === 1)
          return {
            stopReason: 'tool_use',
            content: [
              {
                type: 'tool_use',
                id: 'repair',
                name: 'write_file',
                input: { path: 'value.txt', content: value },
              },
            ],
          };
        return { stopReason: 'end_turn', content: [{ type: 'text', text: 'Applied the change.' }] };
      },
    },
  });
  registerBuiltinTools(agent);
  try {
    await fs.writeFile(
      path.join(workspaceDir, 'check.cjs'),
      "const fs=require('node:fs');if(!fs.existsSync('value.txt')||fs.readFileSync('value.txt','utf8').trim()!=='fixed')process.exitCode=1;"
    );
    const seed = await runTask(
      { workspaceDir, maxRepairAttempts: 0, runTurn: async () => '' },
      'Repair value.txt',
      { acceptanceCommand: command }
    );
    assert.equal(seed.outcome, 'fail');
    const result = await resumeTask(
      { workspaceDir, maxRepairAttempts: 1, runTurn: createAgentTurnRunner(agent, 'repair') },
      seed.snapshot.taskId
    );
    assert.equal(result.outcome, value === 'fixed' ? 'pass' : 'fail');
    assert.equal(result.snapshot.attempt, 3);
    assert.equal(requests, 2);
  } finally {
    await agent.close();
    await fs.rm(workspaceDir, { recursive: true, force: true });
  }
}
console.log('[verification-gate] the bound runtime checks both correct and incorrect repairs');
console.log(`[verification-gate] ${cases.length} assertion(s) passed`);
