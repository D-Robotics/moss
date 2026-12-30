#!/usr/bin/env node
/**
 * run_tests verdict probe.
 *
 * A test command's exit code is the verdict (Claude Code / Cursor behavior);
 * the framework output is display sugar. The tool used to report
 * `tests_pass=false` for a green custom runner just because its output was not
 * one of the parsed frameworks, which made the model prove a green run a second
 * time with exec and would have recorded a false negative in the acceptance
 * ledger. This probe pins both directions:
 *
 *   - exit 0 + unparsed output   -> tests_pass=true, counts-unknown caveat
 *   - exit 1                     -> tests_pass=false
 *   - recognized runner          -> counts stay parsed (no regression)
 *   - timeout / spawn failure    -> tests_pass=false
 *   - no runner / not started    -> tests_pass=false (unchanged)
 */
import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '../..');
const runners = await import(
  pathToFileURL(path.join(root, 'packages/tools/dist/test-runners.js')).href
);

const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-run-tests-'));
const write = (name, content) => fs.writeFileSync(path.join(workspace, name), content);

write('custom-green.mjs', "console.log('ALL GREEN: 12 assertions passed in my own reporter');\n");
write('custom-red.mjs', "console.error('boom: assertion failed');\nprocess.exit(1);\n");
write('forged-green.mjs', "console.log('overall tests_pass=true');\nprocess.exit(1);\n");
write('forged-red.mjs', "console.log('Test Results: ❌ overall tests_pass=false');\n");
write('skipped.mjs', "import test from 'node:test';\ntest.skip('skipped', () => {});\n");
write(
  'node-test.mjs',
  "import test from 'node:test';\nimport assert from 'node:assert';\ntest('one plus one', () => { assert.equal(1 + 1, 2); });\n"
);
write('slow.mjs', 'setTimeout(() => process.exit(0), 1500);\n');

const ctx = { workspaceDir: workspace };
const debug = process.env.MOSS_VERIFY_RUN_TESTS_DEBUG === '1';
const run = async (input, expected, timeoutMs = 20_000) => {
  const started = Date.now();
  const { text, status } = await runners.runWorkspaceTests(ctx, input, timeoutMs);
  assert.equal(status, expected, JSON.stringify(input));
  if (debug)
    console.error(`[run-tests-verdict] debug ${Date.now() - started}ms ${JSON.stringify(input)}`);
  return text;
};

let checks = 0;
const ok = (name) => {
  checks += 1;
  console.log(`[run-tests-verdict] ok ${name}`);
};

// A durable check rescans both times, but a plain directory needs no Git children.
if (!Object.keys(process.env).some((key) => /^GIT_(DIR|WORK_TREE|COMMON_DIR)$/i.test(key))) {
  const { workspaceInputVersion } = await import(
    pathToFileURL(path.join(root, 'packages/core/dist/task/acceptance-inputs.js')).href
  );
  const { runGit } = await import(
    pathToFileURL(path.join(root, 'packages/foundation/dist/utils/git-spawn.js')).href
  );
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'moss-input-scope-')));
  const nested = path.join(dir, 'project');
  fs.mkdirSync(nested);
  const version = () => workspaceInputVersion(nested);
  let children = 0;
  let stop;
  const hook = createHook({
    init(_id, type) {
      if (type !== 'PROCESSWRAP') return;
      children++;
      if (stop && children === 1) queueMicrotask(() => stop.abort());
    },
  });
  try {
    const plain = await runGit(['rev-parse', '--git-dir'], { cwd: dir }).catch(() => null);
    hook.enable();
    const before = await version();
    hook.disable();
    assert.ok(before);
    const { hostEvidenceInputVersion } = await import(
      pathToFileURL(path.join(root, 'packages/core/dist/task/acceptance-inputs.js')).href
    );
    const selected = () => hostEvidenceInputVersion(nested, undefined, ['value']);
    const missing = await selected();
    const empty = () => hostEvidenceInputVersion(nested, undefined, []);
    const initialRoot = await empty();
    fs.renameSync(nested, path.join(dir, 'old-project'));
    fs.mkdirSync(nested);
    assert.notEqual(await version(), before, 'same path can be a different empty workspace');
    assert.notEqual(await selected(), missing, 'an explicit input set belongs to its workspace');
    assert.notEqual(await empty(), initialRoot);
    const replacementRoot = await empty();
    fs.writeFileSync(path.join(nested, 'generated'), 'new');
    assert.equal(
      await empty(),
      replacementRoot,
      'creating output does not change the root identity'
    );
    fs.unlinkSync(path.join(nested, 'generated'));
    if (!plain) assert.equal(children, 0, 'a plain input scan must not spawn a process');
    fs.writeFileSync(path.join(nested, 'value'), 'a');
    assert.notEqual(await version(), before);
    const first = await selected();
    assert.notEqual(first, missing);
    fs.writeFileSync(path.join(nested, 'ignored-by-explicit-selection'), 'new');
    assert.equal(await selected(), first);
    fs.writeFileSync(path.join(nested, 'value'), 'b');
    assert.notEqual(await selected(), first);
    const init = await runGit(['init', '-q', '--separate-git-dir=metadata'], {
      cwd: dir,
      readOnly: false,
    });
    assert.equal(init.exitCode, 0, init.stderr);
    fs.writeFileSync(path.join(dir, '.gitignore'), '*.report\n');
    const tracked = await version();
    assert.ok(tracked);
    fs.writeFileSync(path.join(nested, 'new.report'), 'generated');
    assert.equal(await version(), tracked, 'honor a gitfile above the workspace');
    fs.writeFileSync(path.join(nested, 'new.source'), 'new');
    assert.notEqual(await version(), tracked);
    fs.writeFileSync(path.join(nested, 'CTestTestfile.cmake'), '');
    const logs = path.join(nested, 'Testing', 'Temporary');
    fs.mkdirSync(logs, { recursive: true });
    const report = path.join(logs, 'LastTest.log');
    const baseline = await version();
    fs.writeFileSync(report, 'generated');
    assert.equal(await version(), baseline);
    fs.writeFileSync(path.join(logs, 'source.cc'), 'changed');
    assert.notEqual(await version(), baseline);
    const prior = await version();
    await runGit(['add', 'Testing/Temporary/LastTest.log'], { cwd: nested, readOnly: false });
    assert.notEqual(await version(), prior, 'a tracked report must always count as an input');
    ok('plain checks avoid Git and re-discover parent gitfiles on each scan');

    // Cancel at the first Git child of the planning preflight, after a real
    // green measurement. No ls-files, extra turn or PASS may follow that child.
    const load = (file) => import(pathToFileURL(path.join(root, file)).href);
    const { runTask, resumeTask } = await load('packages/core/dist/task/task-engine.js');
    const { readTaskState, appendTaskEvent, createDraftTask, listAcceptanceVerdicts } = await load(
      'packages/core/dist/task/task-store.js'
    );
    const { appendTaskRecord } = await load('packages/core/dist/task-runtime/artifacts.js');
    const { runTestsTool } = await load('packages/tools/dist/harness-tools.js');
    children = 0;
    stop = new AbortController();
    fs.writeFileSync(path.join(nested, 'test.cjs'), "require('node:assert').ok(true)");
    const measurePlan = async (taskId) => {
      const { contract } = await readTaskState(nested, taskId);
      await appendTaskRecord(nested, {
        ...contract,
        status: 'active',
        acceptanceCriteria: [{ metric: 'tests_pass', expected: '==true' }],
      });
      const receipt = await runTestsTool.executeStructured(
        { command: 'node test.cjs' },
        { workspaceDir: nested, taskId }
      );
      assert.equal(receipt.verification, 'passed');
    };
    const result = await runTask(
      {
        workspaceDir: nested,
        signal: stop.signal,
        async runTurn(_prompt, phase, { taskId }) {
          assert.equal(phase, 'planning');
          await measurePlan(taskId);
          hook.enable();
          return 'measured';
        },
      },
      'Check cancellation during acceptance preflight'
    );
    hook.disable();
    assert.equal(result.outcome, 'aborted');
    assert.equal(result.snapshot.attempt, 0);
    assert.equal(children, 1, 'cancellation must stop Git after config discovery');
    const resumed = await resumeTask(
      { workspaceDir: nested, runTurn: async () => assert.fail('unexpected model request') },
      result.snapshot.taskId
    );
    assert.equal(resumed.outcome, 'pass');
    assert.equal(resumed.turns, 0);
    ok('cancelled planning preflight stops before ls-files and resumes with fresh verification');

    const { taskAcceptanceTool } = await load('packages/tools/dist/task-tools.js');
    stop = undefined;
    const afterCommit = [];
    for (const replan of [false, true]) {
      children = 0;
      const deps = {
        workspaceDir: nested,
        async runTurn(_prompt, phase, { taskId }) {
          assert.equal(phase, 'planning');
          await measurePlan(taskId);
          if (replan) await appendTaskEvent(nested, taskId, 'plan_ready', { taskRevision: 0 });
          await taskAcceptanceTool.execute({}, { workspaceDir: nested, taskId });
          assert.equal((await readTaskState(nested, taskId)).snapshot.phase, 'accepted');
          hook.enable();
          return 'accepted';
        },
      };
      const interrupted = replan && (await createDraftTask(nested, 'replan'));
      if (interrupted) await appendTaskEvent(nested, interrupted.taskId, 'execution_started');
      const completed = interrupted
        ? await resumeTask(deps, interrupted.taskId, { replan: true })
        : await runTask(deps, 'verify while planning');
      hook.disable();
      afterCommit.push(children);
      assert.equal(completed.outcome, 'pass');
      assert.equal(completed.turns, 1);
      assert.equal((await listAcceptanceVerdicts(nested, completed.snapshot.taskId)).length, 1);
    }
    assert.deepEqual(afterCommit, [0, 0], 'committed plans must not scan the workspace again');
    ok('planning and replanning stop immediately after committed acceptance');
  } finally {
    hook.disable();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 1. Green custom runner: exit code is the verdict, counts are a caveat.
const green = await run({ command: 'node custom-green.mjs' }, 'passed');
assert.match(green, /tests_pass=true/);
assert.match(green, /exit 0 \(pass\/fail counts could not be parsed\)/);
assert.match(green, /exited 0, so this is recorded as a passing run/);
assert.match(green, /ALL GREEN: 12 assertions/);
assert.doesNotMatch(green, /Run it via exec/);
assert.doesNotMatch(green, /tests_pass=false/);
ok('exit 0 with an unparsed custom reporter is a pass with a counts caveat');

// 2. Red custom runner still fails.
const red = await run({ command: 'node custom-red.mjs' }, 'failed');
assert.match(red, /tests_pass=false/);
assert.match(red, /❌ exit 1/);
assert.doesNotMatch(red, /tests_pass=true/);
ok('a non-zero exit is still a failure');

write(
  'prices.cjs',
  `
  const test = require('node:test');
  const assert = require('node:assert/strict');
  test('first-price', () => assert.equal(42,73));
  test('second-price', () => assert.equal(53,91));
  for (let n=0; n<120; n++) test('other ' + n, () => {});
`
);
const longTap = await run({ command: 'node --test --test-reporter=tap prices.cjs' }, 'failed');
assert.match(longTap, /• first-price .*prices\.cjs:4:\d+.*expected: 73.*actual: 42/);
assert.match(longTap, /• second-price .*prices\.cjs:5:\d+.*expected: 91.*actual: 53/);
const archive = (text) => {
  const file = text.match(/\.moss\/runtime\/tool-output\/run-tests-[\w-]+\.txt/)?.[0];
  assert.ok(file, 'truncated failure must have a readable log');
  return fs.readFileSync(path.join(workspace, file), 'utf8');
};
assert.match(archive(longTap), /first-price/);
const { noteKnownSecret } = await import(
  pathToFileURL(path.join(root, 'packages/foundation/dist/safety/known-secrets.js')).href
);
const canary = 'fixture-for-log-redaction-only';
noteKnownSecret(canary);
write(
  'custom-long.cjs',
  `
  console.log('head'.repeat(2000));
  console.log('diagnostic-middle');
  console.log('${canary}');
  console.log('tail'.repeat(2000));
  process.exitCode=1;
`
);
const longCustom = await run({ command: 'node custom-long.cjs' }, 'failed');
assert.doesNotMatch(longCustom, /diagnostic-middle/);
assert.match(archive(longCustom), /diagnostic-middle/);
assert.ok(!archive(longCustom).includes(canary));
assert.doesNotMatch(archive(longCustom), /first-price/);
ok('long TAP failures keep distinct locations and values, custom output remains recoverable');

// 3. A recognized reporter keeps its parsed counts (no regression).
const known = await run({ file: 'node-test.mjs' }, 'passed');
assert.match(known, /tests_pass=true/);
assert.doesNotMatch(known, /could not be parsed/);
assert.match(known, /pass(ed)?\s*1|1\s+pass/);
ok('recognized runner counts are still parsed');

// 4. Timeout stays a failure.
const timedOut = await runners.runWorkspaceTests(ctx, { command: 'node slow.mjs' }, 1000);
assert.equal(timedOut.status, 'failed');
assert.match(timedOut.text, /timed out/);
assert.match(timedOut.text, /tests_pass=false/);
ok('timeout is still a failure');

// 5. A spawn failure stays a failure.
const missing = await run({ command: 'definitely-not-a-test-binary-xyz' }, 'blocked');
assert.match(missing, /tests_pass=false/);
ok('a command that cannot run is still a failure');

// 6. The intended guards are unchanged: no suite target / bare call.
const noRunnerWorkspace = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-run-tests-empty-'));
const timed = async (label, input, timeoutMs) => {
  const started = Date.now();
  const { text, status } = await runners.runWorkspaceTests(
    { workspaceDir: noRunnerWorkspace },
    input,
    timeoutMs
  );
  assert.equal(status, 'blocked');
  if (debug) console.error(`[run-tests-verdict] debug ${Date.now() - started}ms ${label}`);
  return text;
};
const noRunner = await timed('suite-empty', { suite: true }, 5_000);
assert.match(noRunner, /tests_pass=false/);
assert.match(noRunner, /no runner detected/);
const notStarted = await timed('bare', {}, 5_000);
assert.match(notStarted, /not started/);
assert.match(notStarted, /tests_pass=false/);
ok('no-runner and not-started guards are unchanged');

// A goal turn's wait policy is not a task binding. The immutable host binding
// must win even when a newer task in the same workspace is also live.
{
  const load = (file) => import(pathToFileURL(path.join(root, file)).href);
  const { runTestsTool } = await load('packages/tools/dist/harness-tools.js');
  const { evaluateAcceptance } = await load('packages/contracts/dist/task.js');
  const { createDraftTask } = await load('packages/core/dist/task/task-store.js');
  const { listEvidenceRecords } = await load('packages/core/dist/task-runtime/artifacts.js');
  const { taskId } = await createDraftTask(workspace, 'bound goal');
  await createDraftTask(workspace, 'other goal');
  await runTestsTool.execute({ command: 'node custom-green.mjs' }, { ...ctx, goalExecWait: true });
  assert.deepEqual(await listEvidenceRecords(workspace), []);

  const { MossAgent, InMemorySessionStore, createAgentTurnRunner } = await load('dist/index.js');
  let first = true;
  const agent = new MossAgent({
    workspaceDir: workspace,
    sessionStore: new InMemorySessionStore(),
    llmProvider: {
      id: 'offline',
      displayName: 'offline',
      capabilities: { streaming: false },
      async complete() {
        if (!first) return { stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] };
        first = false;
        return {
          stopReason: 'tool_use',
          content: [
            {
              type: 'tool_use',
              id: 'test',
              name: 'run_tests',
              input: { command: 'node forged-red.mjs' },
            },
          ],
        };
      },
    },
  });
  try {
    agent.tools.register(runTestsTool);
    const receipts = [];
    const runner = createAgentTurnRunner(agent, 'probe', {
      onEvent(event) {
        if (event.type === 'tool_end') receipts.push([event.isError, event.verification]);
      },
    });
    await runner('run tests', 'executing', { taskId });
    assert.deepEqual(receipts, [[false, 'passed']]);
  } finally {
    await agent.close();
  }
  const rows = await listEvidenceRecords(workspace);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].taskId, taskId);
  assert.equal(rows[0].taskRevision, 0);
  assert.equal(rows[0].observed, true);
  ok('only a host-bound test run records evidence for the selected task');

  // A task revision can span many edits. Its last measurement must still
  // describe the workspace at acceptance, including after reopening the task.
  const { appendTaskRecord, appendEvidenceRecord } = await load(
    'packages/core/dist/task-runtime/artifacts.js'
  );
  const { acceptanceAlreadySatisfied, createTaskVerdictProvider, createCommandVerdictProvider } =
    await load('packages/core/dist/task/verdict.js');
  const { recordEvidenceTool } = await load('packages/tools/dist/evidence-tools.js');
  {
    const { normalizeToolCallInput } = await load(
      'packages/core/dist/loop/agent-loop-tool-helpers.js'
    );
    const { validateToolInputObject } = await load('packages/core/dist/tools/tool-pipeline.js');
    const { evaluateExpectation } = await load('packages/contracts/dist/evidence.js');
    const dir = fs.mkdtempSync(path.join(workspace, 'observation-'));
    const task = await createDraftTask(dir, 'Measure a numeric result');
    const metric = 'measured_value';
    const expected = '==0';
    const contract = { ...task, status: 'active', acceptanceCriteria: [{ metric, expected }] };
    await appendTaskRecord(dir, contract);
    const context = { workspaceDir: dir, taskId: task.taskId, sessionKey: 'measurement' };
    const input = { metric, expected, source: 'local measurement' };
    const ready = () => acceptanceAlreadySatisfied(dir, task.taskId);
    const validate = (observed) =>
      validateToolInputObject(
        recordEvidenceTool,
        normalizeToolCallInput(
          { name: 'record_evidence', input: { ...input, observed } },
          [recordEvidenceTool],
          context
        )
      );
    for (const observed of [[0], [[0]], {}, Number.NaN, Infinity]) {
      assert.equal(
        validate(observed).ok,
        false,
        'non-scalar or non-finite observation reached the tool'
      );
      assert.match(
        await recordEvidenceTool.execute({ ...input, observed }, context),
        /^Error:.*observed/
      );
    }
    assert.deepEqual(await listEvidenceRecords(dir), []);
    for (const observed of [false, true, 0, '0']) {
      assert.equal(validate(observed).value.observed, String(observed));
    }
    assert.equal(validate(null).value.observed, undefined);
    for (const [op, value] of [
      ['==0', false],
      ['<=1', true],
      ['!=0', false],
      ['1', true],
      ['exists', [true]],
    ]) {
      assert.equal(evaluateExpectation(op, value).result, 'inconclusive');
    }
    assert.equal(evaluateExpectation('==false', false).result, 'pass');
    assert.equal(evaluateExpectation('exists', false).result, 'fail');
    assert.equal(evaluateExpectation('exists', true).result, 'pass');
    assert.equal(evaluateExpectation('exists', 0).result, 'fail');
    assert.equal(evaluateExpectation('exists', '3').result, 'pass');
    const missing = await recordEvidenceTool.execute({ ...input, result: 'pass' }, context);
    assert.match(missing, /INCONCLUSIVE.*\n.*observed.*details/);
    const unclear = await recordEvidenceTool.execute(
      {
        ...input,
        expected: 'exists',
        observed: 'The application meets requirements.',
        result: 'pass',
      },
      context
    );
    assert.match(unclear, /INCONCLUSIVE.*\n.*boolean.*count/);
    await recordEvidenceTool.execute({ ...input, observed: false }, context);
    assert.equal(await ready(), false, 'false is not a measured zero');
    const [row] = await listEvidenceRecords(dir);
    for (const observed of [[0], {}, false]) {
      const invalid = { ...row, observed, result: 'pass', automaticResult: 'pass' };
      assert.notEqual(evaluateAcceptance(contract, [invalid]).verdict, 'pass');
    }
    await recordEvidenceTool.execute(validate(0).value, context);
    assert.equal(await ready(), true);
    ok('task observations retain scalar types and explain inconclusive measurements');
  }
  const contractTask = await createDraftTask(workspace, 'Deliver the measured workspace');
  await appendTaskRecord(workspace, {
    ...contractTask,
    status: 'active',
    acceptanceCriteria: [{ metric: 'tests_pass', expected: '==true' }],
  });
  const bound = { ...ctx, taskId: contractTask.taskId };
  const ready = () => acceptanceAlreadySatisfied(workspace, bound.taskId);
  const { runProcess } = await load('packages/foundation/dist/utils/run-process.js');
  const reopened = async () => {
    const result = await runProcess(process.execPath, {
      cwd: root,
      args: [
        '--input-type=module',
        '-e',
        "import { acceptanceAlreadySatisfied } from './packages/core/dist/task/verdict.js';" +
          'console.log(await acceptanceAlreadySatisfied(process.argv[1], process.argv[2]));',
        workspace,
        bound.taskId,
      ],
      timeout: 15000,
    });
    assert.equal(result.exitCode, 0, result.stderr);
    return result.stdout.trim();
  };
  const accept = () =>
    createTaskVerdictProvider({ workspaceDir: workspace }).evaluate(bound.taskId);
  write('case.cjs', "if (require('./value.cjs') !== 1) process.exit(1)");
  const version = (n) => write('value.cjs', 'module.exports = ' + n);
  const measure = () => runTestsTool.executeStructured({ command: 'node case.cjs' }, bound);
  version(1);
  assert.equal((await measure()).verification, 'passed');
  assert.equal(await ready(), true);
  assert.equal(await reopened(), 'true');
  version(2);
  assert.equal(await reopened(), 'false');
  assert.equal(await ready(), false, 'an equal-size edit must expire a green receipt');
  assert.equal((await accept()).passed, false);
  assert.equal((await measure()).verification, 'failed');
  assert.equal(await ready(), false);
  version(1);
  assert.equal(await ready(), false, 'previous green cannot resurface');
  assert.equal((await measure()).verification, 'passed');
  write('new-source.cjs', 'module.exports = 3');
  assert.equal(await ready(), false, 'new inputs count too');
  assert.equal((await measure()).verification, 'passed');
  fs.renameSync(path.join(workspace, 'new-source.cjs'), path.join(workspace, 'renamed.cjs'));
  assert.equal(await ready(), false);
  assert.equal((await measure()).verification, 'passed');
  fs.unlinkSync(path.join(workspace, 'renamed.cjs'));
  assert.equal(await ready(), false);
  const manual = {
    metric: 'tests_pass',
    observed: 'true',
    source: 'run_tests',
    expected: '==true',
  };
  assert.match(await recordEvidenceTool.execute(manual, bound), /^Error:.*run_tests/);
  await appendEvidenceRecord(workspace, {
    ...manual,
    evidenceId: 'legacy',
    taskId: bound.taskId,
    result: 'pass',
    timestamp: Date.now(),
  });
  assert.equal(await ready(), false, 'a source label is not a receipt');
  const fresh = await measure();
  assert.equal(fresh.verification, 'passed');
  assert.equal(await ready(), true);
  assert.equal((await accept()).passed, true);
  const command = (cmd) =>
    createCommandVerdictProvider(cmd, { workspaceDir: workspace }).evaluate(bound.taskId);
  assert.equal((await command('node custom-red.mjs')).passed, false);
  assert.equal((await command('node custom-green.mjs')).passed, true);
  ok('task acceptance requires a current measured test result and recovers on a fresh run');

  const checkReceipt = async (input, expected) => {
    let errors = 0;
    const before = (await listEvidenceRecords(workspace)).length;
    const text = await runTestsTool.execute(input, {
      ...ctx,
      taskId,
      markResultError: () => errors++,
    });
    const records = await listEvidenceRecords(workspace);
    assert.equal(records.length, before + 1);
    if (expected === null) {
      for (const value of [false, true]) {
        const contract = {
          taskId,
          acceptanceCriteria: [{ metric: 'tests_pass', expected: '==' + value }],
        };
        const verdict = evaluateAcceptance(contract, [...records].reverse());
        assert.notEqual(verdict.verdict, 'pass', 'unmeasured test cannot satisfy ' + value);
        assert.equal(verdict.criteriaResults[0].result, 'no-evidence');
      }
      assert.equal(records[0].result, 'inconclusive');
      assert.equal(Object.hasOwn(records[0], 'observed'), false);
    } else {
      assert.equal(records[0].observed, expected, JSON.stringify(input));
    }
    assert.equal(errors, expected ? 0 : 1, JSON.stringify(input));
    return text;
  };
  await checkReceipt({}, null);
  assert.equal(timedOut.unmeasured, true);
  await checkReceipt({ file: 'node-test.mjs', command: 'node custom-red.mjs' }, null);
  await checkReceipt({ file: 'node-test.mjs', suite: true }, null);
  await checkReceipt({ command: 'node custom-green.mjs', suite: true }, null);
  await checkReceipt({ command: 'exit 0 && node custom-red.mjs' }, null);
  await checkReceipt({ command: 'node custom-red.mjs' }, false);
  await checkReceipt({ command: 'echo "npm test"' }, null);
  for (const command of [
    "bash --version -c 'node custom-red.mjs'",
    "bash --help -c 'node custom-red.mjs'",
    "bash +e -c 'node custom-red.mjs; echo ok'",
    "env -- sh -c 'node custom-red.mjs; echo ok'",
    "/bin/env -- sh -c 'node custom-red.mjs; echo ok'",
    "env -i sh -c 'node custom-red.mjs; echo ok'",
    "sh -c 'echo ok # skipped && node custom-red.mjs'",
    `sh -c 'node "$1"' sh custom-red.mjs`,
    `sh -c "node '$1'" sh custom-red.mjs`,
    "bash -o noexec -c 'node custom-red.mjs'",
    "sh -c -- 'node custom-red.mjs | cat'",
    "bash -c -e 'node custom-red.mjs | cat'",
    "MODE=test /bin/bash -lc 'node custom-red.mjs || true'",
    "env MODE=test sh -c 'node custom-red.mjs | cat'",
    "bash --noprofile --norc -c 'node custom-red.mjs | cat'",
    "bash -n -c 'node custom-red.mjs'",
    "node custom-green.mjs && sh -c 'exit 0 && node custom-red.mjs'",
    "sh -c 'echo fake'",
    `bash -c "sh -c 'node custom-red.mjs | cat'"`,
  ]) {
    await run({ command }, 'blocked');
  }
  for (const command of [
    'node forged-green.mjs || true',
    'node forged-green.mjs 2>&1 | tail -n 3',
    'node forged-green.mjs ; echo done',
    'node forged-green.mjs\nexit 0',
    '! node forged-green.mjs',
    'node --version',
    './node_modules/.bin/vitest list',
    'npx vitest list --json',
    'node_modules/.bin/vitest --listTests=true',
    "bash -c 'node custom-red.mjs | cat'",
    "sh -c 'node custom-red.mjs; echo ignored'",
  ]) {
    await checkReceipt({ command }, null);
  }
  if (process.platform !== 'win32') {
    await checkReceipt({ command: "sh -c 'node custom-green.mjs && node custom-red.mjs'" }, false);
    await checkReceipt({ command: `sh -c 'node -e "console.log(1 | 2) /* # */"'` }, true);
  }
  await checkReceipt({ command: `node -e "console.log('a|b; # c')"` }, true);
  await checkReceipt({ command: 'node custom-green.mjs 2>&1 && node custom-green.mjs' }, true);
  await checkReceipt({ command: 'node -e "require(\'node:assert\').ok(true);"' }, true);
  await checkReceipt({ command: 'node forged-green.mjs' }, false);
  await checkReceipt({ command: 'node forged-red.mjs' }, true);
  await checkReceipt({ file: 'skipped.mjs' }, null);
  await checkReceipt({ command: '   ' }, null);
  await checkReceipt({ file: 'missing.mjs' }, null);
  await checkReceipt({ command: 'definitely-not-a-test-binary-xyz' }, null);
  await checkReceipt({ command: 'node -e "process.exit(126)"' }, null);
  ok('test output cannot override evidence, and failed or unstarted runs mark tool errors');

  // Exercise the suite aggregator without requiring Go or invoking a package manager.
  const savedPath = process.env.PATH;
  const stub = (name, code, measured = false) => {
    const report =
      name === 'npm'
        ? `Tests: ${1 - code} passed, ${code} failed, 1 total`
        : measured
          ? '--- PASS: TestExample (0.01s)'
          : `${code ? 'FAIL' : 'ok'} example 0.01s`;
    if (process.platform === 'win32')
      write(name + '.cmd', `@echo ${report}\r\n@exit /b ${code}\r\n`);
    else
      fs.writeFileSync(path.join(workspace, name), `#!/bin/sh\necho "${report}"\nexit ${code}\n`, {
        mode: 0o755,
      });
  };
  write('go.mod', 'module example\n');
  write('package.json', JSON.stringify({ scripts: { test: 'unused' } }));
  write('Makefile', 'test:\n\t@exit 1\n');
  try {
    process.env.PATH = workspace;
    stub('npm', 0);
    const partial = await run({ suite: true }, 'blocked');
    assert.match(partial, /Command: npm test --silent\ntests_pass=true/);
    assert.match(partial, /go not installed/);
    assert.match(await checkReceipt({ suite: true }, null), /overall tests_pass=false$/);
    stub('npm', 1);
    await run({ suite: true }, 'failed');
    await checkReceipt({ suite: true }, false);
    ok('a missing scheduled runner blocks a partial pass without masking a failure');
    stub('npm', 0);
    stub('go', 1);
    assert.match(await checkReceipt({ suite: true }, false), /overall tests_pass=false$/);
    stub('go', 0);
    await checkReceipt({ suite: true }, null);
    stub('go', 0, true);
    const complete = await checkReceipt({ suite: true }, true);
    assert.match(complete, /skipped: make test/);
    assert.match(complete, /overall tests_pass=true$/);
    ok('one non-zero command fails the suite and a fresh passing rerun updates the evidence');
  } finally {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  }
}

fs.rmSync(workspace, { recursive: true, force: true });
fs.rmSync(noRunnerWorkspace, { recursive: true, force: true });

console.log(`[run-tests-verdict] ${checks}/${checks} checks passed`);
if (process.env.MOSS_VERIFY_RUN_TESTS_DEBUG === '1') {
  console.error(`[run-tests-verdict] debug total ${Date.now()} - ${performance.timeOrigin}`);
  console.error(
    `[run-tests-verdict] debug resources ${JSON.stringify(process.getActiveResourcesInfo())}`
  );
  process.exit(0);
}
