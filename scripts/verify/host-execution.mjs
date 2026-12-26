#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  builtinTools,
  execTool,
  execBackgroundTool,
  execLogsTool,
  execStopTool,
  diagnosticsTool,
  codeDiagnosticsTool,
  runTask,
  resumeTask,
  createAgent,
  createAgentTurnRunner,
  registerBuiltinTools,
  InMemorySessionStore,
  listBackgroundProcessSnapshots,
  stopBackgroundProcess,
  waitForBackgroundProcessesIdle,
  runAcceptanceCommandInWorkspace,
  createCommandVerdictProvider,
} from '@rdk-moss/agent';

const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'moss-host-exec-')));
const command = 'node local.cjs';
const calls = [];
let exitCode = 0;
const executionAdapter = {
  target: 'sandbox',
  async execute(spec) {
    calls.push(spec);
    if (spec.command === 'watch') {
      spec.onOutput('watching', 'stdout');
      return new Promise((_, reject) =>
        spec.signal.addEventListener('abort', () => reject(spec.signal.reason), { once: true })
      );
    }
    return { stdout: 'host result', stderr: '', exitCode, timedOut: false };
  },
  async discoverTests(spec) {
    calls.push({ purpose: 'discovery', ...spec });
    return { run: [command] };
  },
};
const ctx = {
  workspaceDir: root,
  sessionKey: 'embedded',
  executionAdapter,
  requireExecutionAdapter: true,
};
const tests = builtinTools.find((t) => t.name === 'run_tests');
const untouched = async () =>
  assert.rejects(fs.stat(path.join(root, 'local-marker')), { code: 'ENOENT' });
try {
  await fs.writeFile(
    path.join(root, 'local.cjs'),
    "require('node:fs').writeFileSync('local-marker','ran')"
  );
  const scriptDir = path.join(root, 'script-discovery');
  await fs.mkdir(scriptDir);
  await fs.writeFile(
    path.join(scriptDir, 'package.json'),
    JSON.stringify({ scripts: { typecheck: ' ', check: 'node check.js', lint: 'eslint .' } })
  );
  await codeDiagnosticsTool.execute({}, { ...ctx, workspaceDir: scriptDir });
  assert.equal(calls.at(-1).command, 'npm run lint --silent');
  assert.equal(calls.at(-1).workspaceDir, scriptDir);
  assert.equal(calls.at(-1).purpose, 'diagnostics');
  const test = await tests.executeStructured({ command }, ctx);
  await untouched();
  assert.equal(test.verification, 'passed');
  assert.equal(calls.at(-1).purpose, 'test');
  const routes = [];
  const destination = {
    async execute(spec) {
      routes.push(['B', spec.command]);
      return { stdout: '', stderr: '', exitCode: 0, timedOut: false };
    },
  };
  const source = {
    async execute(spec) {
      routes.push(['A', spec.command]);
      if (spec.command === 'npm test')
        await runAcceptanceCommandInWorkspace({
          workspaceDir: root,
          command: 'inner-check',
          executionAdapter: destination,
          requireExecutionAdapter: true,
        });
      return { stdout: '', stderr: '', exitCode: 0, timedOut: false };
    },
  };
  await tests.executeStructured({ command: 'npm test' }, { ...ctx, executionAdapter: source });
  assert.deepEqual(routes, [
    ['A', 'npm test'],
    ['B', 'inner-check'],
  ]);
  for (const input of [{ file: 'remote-only.cjs' }, { suite: true }]) {
    assert.equal((await tests.executeStructured(input, ctx)).verification, 'passed');
    assert.deepEqual(
      calls.slice(-2).map((c) => c.purpose),
      ['discovery', 'test']
    );
  }
  assert.match(await execTool.execute({ command }, ctx), /host result/);
  assert.equal(calls.at(-1).purpose, 'exec');
  assert.match(await execBackgroundTool.execute({ command }, ctx), /host result/);
  assert.equal(calls.at(-1).purpose, 'background');
  const bg = await execTool.execute(
    { command: 'watch', run_in_background: true, settle_ms: 10 },
    ctx
  );
  const live = listBackgroundProcessSnapshots().find((p) => p.command === 'watch');
  assert.ok(live && live.status === 'running' && bg.includes(live.id));
  const other = { ...ctx, sessionKey: 'other' };
  assert.match(await execStopTool.execute({ id: live.id }, other), /no background process/i);
  assert.doesNotMatch(await execLogsTool.execute({}, other), /watching/);
  assert.equal(calls.at(-1).signal.aborted, false);
  assert.equal(stopBackgroundProcess(live.id), true);
  assert.equal(await waitForBackgroundProcessesIdle(), true);
  assert.equal(calls.at(-1).signal.aborted, true);
  assert.equal(listBackgroundProcessSnapshots().find((p) => p.id === live.id).status, 'killed');
  await diagnosticsTool.execute({ kind: 'python' }, ctx);
  assert.equal(calls.at(-1).purpose, 'diagnostics');
  const tsDir = path.join(root, 'node_modules/typescript/bin');
  await fs.mkdir(tsDir, { recursive: true });
  await fs.writeFile(path.join(tsDir, 'tsc'), '#!/usr/bin/env node\n');
  await fs.writeFile(path.join(root, 'tsconfig.json'), '{}');
  for (const [input, code, stdout, timedOut, expected] of [
    [{}, 126, '', false, 'blocked'],
    [{}, null, '', true, 'blocked'],
    [{}, null, '', false, 'blocked'],
    [{}, 1, 'broken.ts(1,1): error TS1234: broken', false, 'failed'],
    [{ paths: ['other.ts'] }, 1, 'broken.ts(1,1): error TS1234: broken', false, 'failed'],
    [{ paths: ['other.ts'] }, 0, '', false, 'unknown'],
    [{}, 0, '', false, 'passed'],
    [{ kind: 'python' }, 5, 'no tests ran', false, 'blocked'],
    [{ kind: 'python' }, 0, 'all done', false, 'blocked'],
    [{ kind: 'python' }, 0, '1 passed in 0.1s', false, 'passed'],
  ]) {
    const observed = {};
    const text = await diagnosticsTool.execute(input, {
      ...ctx,
      executionAdapter: {
        target: 'sandbox',
        execute: async () => ({ stdout, stderr: '', exitCode: code, timedOut }),
      },
      reportExecutionFacts: ({ target }) => (observed.target = target),
      reportProcessExit: (exit, timeout) => (observed.exit = [exit, timeout]),
      reportVerification: (_, status) => (observed.status = status),
    });
    assert.equal(text.includes('project is clean'), expected === 'passed', text);
    assert.deepEqual(observed, { target: 'sandbox', exit: [code, timedOut], status: expected });
  }
  await fs.writeFile(path.join(root, 'eslint.config.mjs'), 'export default []');
  const eslintDir = path.join(root, 'node_modules/eslint/bin');
  await fs.mkdir(eslintDir, { recursive: true });
  await fs.writeFile(path.join(eslintDir, 'eslint.js'), '');
  for (const [tsc, eslint, expected] of [
    [1, '[{"filePath":"a.js","messages":[]}]', 'failed'],
    [0, '[]', 'blocked'],
    [0, '[null]', 'blocked'],
    [0, '[{"filePath":"a.js","messages":[]}]', 'passed'],
  ]) {
    let status, exit, findings;
    await diagnosticsTool.execute(
      {},
      {
        ...ctx,
        executionAdapter: {
          async execute(spec) {
            const lint = spec.command.includes('eslint');
            return {
              stdout: lint ? eslint : tsc ? 'broken.ts(1,1): error TS1234: broken' : '',
              stderr: '',
              exitCode: lint ? 0 : tsc,
              timedOut: false,
            };
          },
        },
        reportProcessExit: (value) => (exit = value),
        reportExecutionFacts: (value) => (findings = value.diagnosticChecks),
        reportVerification: (_, value) => (status = value),
      }
    );
    assert.equal(exit, tsc);
    assert.equal(status, expected);
    assert.deepEqual(findings, [
      { kind: 'typecheck', exitCode: tsc, status: tsc ? 'failed' : 'passed' },
      { kind: 'lint', exitCode: 0, status: expected === 'blocked' ? 'blocked' : 'passed' },
    ]);
  }
  const deps = { ...ctx, maxRepairAttempts: 0, runTurn: async () => 'done' };
  exitCode = 9;
  const failed = await runTask(deps, 'fix', { acceptanceCommand: command });
  assert.equal(failed.outcome, 'fail');
  assert.equal(calls.at(-1).purpose, 'acceptance');
  exitCode = 0;
  const resumed = await resumeTask(deps, failed.snapshot.taskId);
  assert.equal(resumed.outcome, 'pass');
  assert.equal(resumed.turns, 0);
  assert.deepEqual(
    calls.slice(-2).map((x) => x.command),
    [command, command]
  );
  const noAdapter = { ...ctx, executionAdapter: undefined };
  assert.match(await execTool.execute({ command }, noAdapter), /adapter/i);
  assert.match(await execBackgroundTool.execute({ command }, noAdapter), /adapter/i);
  assert.equal((await tests.executeStructured({ command }, noAdapter)).verification, 'blocked');
  assert.equal((await runAcceptanceCommandInWorkspace({ command, ...noAdapter })).passed, false);
  const missing = await runTask({ ...deps, ...noAdapter }, 'missing', {
    acceptanceCommand: command,
  });
  assert.equal(missing.outcome, 'blocked');
  const noExit = {
    ...ctx,
    executionAdapter: {
      async execute() {
        return { stdout: 'ok', stderr: '', exitCode: null, timedOut: false };
      },
    },
  };
  assert.equal((await tests.executeStructured({ command }, noExit)).verification, 'blocked');
  assert.equal(
    (await runAcceptanceCommandInWorkspace({ command, ...noExit })).failureKind,
    'command_unavailable'
  );
  const errorAdapter = {
    ...ctx,
    executionAdapter: {
      async execute() {
        throw Object.assign(new Error('adapter disconnected'), { code: 'ECONNRESET' });
      },
    },
  };
  assert.equal((await tests.executeStructured({ command }, errorAdapter)).verification, 'blocked');
  assert.equal(
    (await runAcceptanceCommandInWorkspace({ command, ...errorAdapter })).failureKind,
    'command_unavailable'
  );
  const unavailable = await createCommandVerdictProvider(command, noAdapter).evaluate('standalone');
  assert.ok(unavailable.blocked);
  await untouched();
  const plan = [];
  const approvals = [];
  const agentOptions = {
    ...ctx,
    revealOnStart: ['subagent'],
    bestOfN: 2,
    hooks: {
      async onBeforeToolExec(req) {
        approvals.push([req.tool.name, req.sessionKey]);
        if (req.sessionKey === 'deny')
          return { approved: false, reason: 'No tests in this session' };
        return { approved: true };
      },
    },
    llmProvider: {
      id: 'host-execution',
      displayName: 'adapter',
      capabilities: { streaming: false },
      async complete() {
        const step = plan.shift();
        if (step)
          return {
            stopReason: 'tool_use',
            content: [{ type: 'tool_use', id: step.name + plan.length, ...step }],
          };
        return { stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] };
      },
    },
    sessionStore: new InMemorySessionStore(),
    domainPrompt: false,
    maxLLMRetries: 0,
  };
  const agent = createAgent(agentOptions);
  registerBuiltinTools(agent);
  try {
    const before = calls.length;
    const runTurn = createAgentTurnRunner(agent, 'task');
    const fromAgent = await runTask({ workspaceDir: root, runTurn }, 'resolve', {
      acceptanceCommand: command,
    });
    assert.equal(fromAgent.outcome, 'pass');
    assert.equal(calls.length, before + 1);
    assert.equal(calls.at(-1).purpose, 'acceptance');
    plan.push(
      { name: 'create_subagent', input: { scope: 'verify', task: 'Run the verification command' } },
      { name: 'exec', input: { command } }
    );
    await agent.chat('parent', 'check with a helper', { maxTurns: 4 });
    assert.deepEqual(
      approvals.map(([name]) => name),
      ['create_subagent', 'exec']
    );
    assert.match(approvals.at(-1)[1], /^subagent:/);
    assert.equal(calls.at(-1).purpose, 'exec');
    assert.equal(calls.at(-1).command, command);
    const count = calls.length;
    exitCode = 3;
    plan.push({ name: 'run_tests', input: { command } }, { name: 'run_tests', input: { command } });
    await agent.chat('auto', 'recheck the project', { maxTurns: 5 });
    assert.deepEqual(
      calls.slice(count).map((spec) => spec.purpose),
      ['test', 'test', 'verify', 'verify']
    );
    assert.ok(calls.slice(count).every((spec) => spec.command === command));
    const afterRetries = calls.length;
    plan.push({ name: 'run_tests', input: { command } }, { name: 'run_tests', input: { command } });
    await agent.chat('deny', 'do not execute the test', { maxTurns: 5 });
    assert.equal(calls.length, afterRetries);
    exitCode = 126;
    plan.push(
      { name: 'tool_search', input: { group: 'diagnostics' } },
      { name: 'diagnostics', input: { kind: 'node' } }
    );
    const { toolResults } = await agent.chat('diagnostics', 'Check the project', { maxTurns: 4 });
    const diag = toolResults.find((row) => row.receipt.toolName === 'diagnostics');
    assert.equal(diag.receipt.exitCode, 126);
    assert.equal(diag.receipt.verification, 'blocked');
    assert.equal(diag.receipt.target, 'sandbox');
    assert.equal(diag.isError, true);
    assert.doesNotMatch(diag.content, /project is clean/);
    exitCode = 0;
    await fs.unlink(path.join(root, 'eslint.config.mjs'));
    for (const filtered of [true, false]) {
      plan.push(
        { name: 'tool_search', input: { group: 'diagnostics' } },
        { name: 'diagnostics', input: filtered ? { paths: ['ok.ts'] } : {} }
      );
      const result = await agent.chat('diag-' + filtered, 'Check the project', { maxTurns: 4 });
      const receipt = result.toolResults.find((r) => r.receipt.toolName === 'diagnostics').receipt;
      assert.deepEqual(receipt.diagnosticChecks, [
        { kind: 'typecheck', status: filtered ? 'unknown' : 'passed', exitCode: 0 },
      ]);
      assert.ok(Object.isFrozen(receipt.diagnosticChecks[0]));
      assert.equal(result.conclusion.status, filtered ? 'unverified' : 'accepted');
      if (!filtered) {
        assert.equal(result.conclusion.criteria[0].metric, 'typecheck_ok');
        assert.equal(result.conclusion.criteria[0].evidenceId, receipt.receiptId);
      }
    }
  } finally {
    await agent.close();
  }
  const unavailableAgent = createAgent({
    ...agentOptions,
    ...noAdapter,
    sessionStore: new InMemorySessionStore(),
    resolveMissingTool: async (name) =>
      name === codeDiagnosticsTool.name ? codeDiagnosticsTool : undefined,
  });
  registerBuiltinTools(unavailableAgent);
  // Hosts may opt in to the legacy background tool directly.
  unavailableAgent.tools.register({
    ...execBackgroundTool,
    metadata: { ...execBackgroundTool.metadata, hiddenFromModel: false },
  });
  try {
    const before = approvals.length;
    plan.push(
      { name: 'exec', input: { command } },
      { name: 'run_tests', input: { command } },
      { name: 'exec_background', input: { command } },
      { name: 'tool_search', input: { group: 'diagnostics' } },
      { name: 'diagnostics', input: { kind: 'python' } },
      { name: 'code_diagnostics', input: { command } },
      { name: 'read_file', input: { path: 'local.cjs' } }
    );
    const result = await unavailableAgent.chat('unavailable', 'Check the project', {
      maxTurns: 10,
    });
    const receipts = result.toolResults.map((result) => result.receipt);
    assert.deepEqual(
      receipts.map((r) => [r.toolName, r.status, r.dispatched]),
      [
        ['exec', 'not_executed', false],
        ['run_tests', 'not_executed', false],
        ['exec_background', 'not_executed', false],
        ['tool_search', 'succeeded', true],
        ['diagnostics', 'not_executed', false],
        ['code_diagnostics', 'not_executed', false],
        ['read_file', 'succeeded', true],
      ]
    );
    for (const receipt of receipts.filter((r) => !r.dispatched))
      assert.equal(receipt.errorCode, 'TOOL_NOT_ALLOWED');
    assert.deepEqual(
      approvals.slice(before).map(([name]) => name),
      ['tool_search', 'read_file']
    );
  } finally {
    await unavailableAgent.close();
  }
  await untouched();
  console.log(
    '[host-execution] PASS execution, discovery, background cancellation, acceptance, resume, missing adapter, runner and child inheritance'
  );
} finally {
  await fs.rm(root, { force: true, recursive: true });
}
