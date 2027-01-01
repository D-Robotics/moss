#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from '@rdk-moss/foundation/utils/run-process.js';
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
  ProcessError,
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
    if (spec.command.startsWith('watch')) {
      spec.onOutput('watching', 'stdout');
      return new Promise((resolve, reject) =>
        spec.signal.addEventListener(
          'abort',
          () => {
            if (spec.command === 'watch unconfirmed') reject(spec.signal.reason);
            else if (spec.command === 'watch missing')
              resolve({ stdout: '', stderr: '', timedOut: false });
            else if (spec.command === 'watch unknown')
              resolve({ stdout: '', stderr: '', exitCode: null, timedOut: false });
            else reject(new ProcessError(null, '', '', false, undefined, 'SIGTERM'));
          },
          { once: true }
        )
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
  let dispatches = 0;
  const tracked = { ...ctx, beginToolDispatch: () => dispatches++ };
  for (const source of [
    "python3 - <<'END'\n# IO & scheduling\nprint(10 & 3)\nEND",
    'node - <<"SCRIPT"\n// left & right\nconsole.log(2 & 3)\nSCRIPT',
    "set -eu\npython3 - arg <<'END'\nprint(1 & 2)\nEND\necho done",
    "printf '%s' 'input & output'",
  ]) {
    const before = calls.length;
    assert.match(await execTool.execute({ command: source }, tracked), /host result/);
    assert.equal(calls.length, before + 1);
    assert.equal(calls.at(-1).command, source);
  }
  assert.equal(dispatches, 4);
  for (const source of [
    'echo task &',
    "sh <<'SHELL'\necho task &\nSHELL",
    "node <<'END'\n// x & y\nEND\necho task &",
    "echo task &\npython3 - <<'END'\nprint(1)\nEND",
    "python3 - <<'END'\necho unfinished &",
    "printf 'sample' && nohup echo still-tracked",
  ]) {
    const before = calls.length;
    assert.match(await execTool.execute({ command: source }, tracked), /Command blocked/);
    assert.equal(calls.length, before);
  }
  assert.equal(dispatches, 4, 'preflight refusals cannot claim a dispatch');
  for (const background of [false, true]) {
    const requests = [];
    const controller = new AbortController();
    const prepared = {
      ...ctx,
      abortSignal: controller.signal,
      beginToolDispatch: () => requests.push('dispatch'),
      executionAdapter: {
        ...executionAdapter,
        async prepareCommand(spec) {
          requests.push('prepare');
          assert.equal(spec.purpose, background ? 'background' : 'exec');
          if (spec.command === 'pause') controller.abort();
          return async () => {
            requests.push('launch');
            return { exitCode: 0, stdout: 'ready', stderr: '', timedOut: false };
          };
        },
      },
    };
    const request = { command: 'inline', run_in_background: background };
    await execTool.execute(request, prepared);
    assert.deepEqual(requests, ['prepare', 'dispatch', 'launch']);
    const jobs = listBackgroundProcessSnapshots().length;
    await assert.rejects(execTool.execute({ ...request, command: 'pause' }, prepared), {
      name: 'AbortError',
    });
    assert.deepEqual(requests, ['prepare', 'dispatch', 'launch', 'prepare']);
    assert.equal(listBackgroundProcessSnapshots().length, jobs);
  }
  const script =
    "node - <<'SOURCE'\nconst n = [1, 2].map(v => v + 1);\nif (n[0] !== 2) throw Error();\nSOURCE";
  const seen = calls.length;
  const planFacts = {};
  const invalidPlan = await tests.executeStructured(
    { command: 'node --test a.js | head' },
    {
      ...ctx,
      reportExecutionFacts(data) {
        Object.assign(planFacts, data);
      },
    }
  );
  assert.deepEqual(planFacts, { checkPlanRejected: true, target: 'sandbox' });
  assert.equal(invalidPlan.verification, 'blocked');
  assert.equal(calls.length, seen);
  const stdinCheck = await tests.executeStructured({ command: script }, ctx);
  assert.equal(stdinCheck.verification, 'passed');
  assert.equal(calls.at(-1).command, script);
  for (const invalid of [
    script + '\necho done',
    script + '\ntrue',
    script.slice(0, -1),
    script.replace('node -', 'node - | head'),
    script.replace('node -', 'node --check'),
    script.replace('node -', 'python3.11 -c "print(42)"'),
  ]) {
    assert.equal(
      (await tests.executeStructured({ command: invalid }, ctx)).verification,
      'blocked'
    );
  }
  assert.equal(calls.length, seen + 1);
  // A stale stop button for the first job before a host restart must be harmless.
  const prior = await runProcess(process.execPath, {
    cwd: path.resolve(import.meta.dirname, '../..'),
    args: [
      '--input-type=module',
      '-e',
      "import { nextBackgroundId } from '@rdk-moss/core/tools/background-process-registry.js'; console.log(nextBackgroundId())",
    ],
    timeout: 5000,
  });
  const bg = await execTool.execute(
    { command: 'watch', run_in_background: true, settle_ms: 10 },
    ctx
  );
  const live = listBackgroundProcessSnapshots().find((p) => p.command === 'watch');
  assert.ok(live && live.status === 'running' && bg.includes(live.id));
  assert.match(prior.stdout.trim(), /^bg_[\w-]+$/);
  assert.notEqual(live.id, prior.stdout.trim());
  assert.equal(stopBackgroundProcess(prior.stdout.trim()), false);
  assert.equal(calls.at(-1).signal.aborted, false);
  let replies = 0;
  const followup = createAgent({
    workspaceDir: root,
    sessionStore: new InMemorySessionStore(),
    executionAdapter,
    requireExecutionAdapter: true,
    domainPrompt: false,
    llmProvider: {
      id: 'offline',
      displayName: 'offline',
      capabilities: { streaming: false },
      async complete() {
        replies++;
        return { stopReason: 'end_turn', content: [{ type: 'text', text: 'A pure explanation.' }] };
      },
    },
  });
  try {
    const answer = await followup.chat(ctx.sessionKey, 'Explain a directory structure.', {
      maxTurns: 3,
    });
    assert.equal(replies, 1, 'a service from an earlier turn cannot require another model call');
    assert.equal(answer.toolCalls.length, 0);
    assert.equal(answer.response, 'A pure explanation.');
  } finally {
    await followup.close();
  }
  assert.equal(listBackgroundProcessSnapshots().find((p) => p.id === live.id)?.status, 'running');
  const other = { ...ctx, sessionKey: 'other' };
  assert.match(await execStopTool.execute({ id: live.id }, other), /no background process/i);
  assert.doesNotMatch(await execLogsTool.execute({}, other), /watching/);
  assert.equal(calls.at(-1).signal.aborted, false);
  assert.equal(stopBackgroundProcess(live.id), true);
  assert.equal(await waitForBackgroundProcessesIdle(), true);
  assert.equal(calls.at(-1).signal.aborted, true);
  assert.equal(listBackgroundProcessSnapshots().find((p) => p.id === live.id).status, 'killed');
  assert.match(await execBackgroundTool.execute({ command }, ctx), /host result/);
  assert.equal(calls.at(-1).purpose, 'background');
  for (const command of ['watch unconfirmed', 'watch missing', 'watch unknown']) {
    await execBackgroundTool.execute({ command, settle_ms: 10 }, ctx);
    const proc = listBackgroundProcessSnapshots().find((p) => p.command === command);
    let failed = false;
    const message = await execStopTool.execute(
      { id: proc.id },
      {
        ...ctx,
        markResultError: () => {
          failed = true;
        },
      }
    );
    assert.equal(failed, true, message);
    assert.match(message, /unconfirmed/i);
    assert.equal(listBackgroundProcessSnapshots().find((p) => p.id === proc.id).status, 'error');
  }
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
  const {
    createRunCompletionTracker,
    noteRunCompletionEvent,
    resolveRunOutcome,
    formatOutcomeLine,
  } = await import('../../dist/cli/run-outcome.js');
  const { createHeadlessPrintState, formatHeadlessStreamEvent } =
    await import('../../dist/cli/print.js');
  {
    const tracker = createRunCompletionTracker(root);
    const token = 'EXAMPLE_TEST_ONLY_' + 'x'.repeat(22);
    const ref = { toolCallId: 'denied', toolName: 'exec' };
    noteRunCompletionEvent(tracker, {
      ...ref,
      type: 'tool_start',
      input: { command: 'Authorization: Bearer ' + token },
    });
    noteRunCompletionEvent(tracker, {
      ...ref,
      type: 'tool_end',
      outcome: 'denied',
      isError: true,
      result: 'Tool execution denied',
    });
    const outcome = resolveRunOutcome({ tracker });
    assert.equal(outcome.exitCode, 9);
    for (const lang of ['zh', 'en']) {
      const line = formatOutcomeLine(outcome, lang);
      assert.ok(!line.includes(token));
      const state = createHeadlessPrintState({ sessionId: 'denied' });
      state.safetyBlockConclusion = () => line;
      const result = formatHeadlessStreamEvent(state, {
        type: 'done',
        result: { response: 'Access denied.', stopReason: 'end_turn' },
      }).at(-1);
      assert.equal(result.result, 'Access denied.');
      assert.equal(result.is_error, true);
      assert.ok(!JSON.stringify(result).includes(token));
    }
  }
  for (const retry of [false, true]) {
    const isolated = createAgent({
      ...agentOptions,
      execWriteRoots: [root],
      hooks: {
        async onBeforeToolExec() {
          return { approved: true };
        },
      },
    });
    registerBuiltinTools(isolated);
    try {
      const tracker = createRunCompletionTracker(root);
      const state = createHeadlessPrintState({ sessionId: 'repair' });
      state.safetyBlockConclusion = () =>
        resolveRunOutcome({ tracker }).exitCode ? 'The requested action was blocked.' : undefined;
      const seen = calls.length;
      plan.push({ name: 'exec', input: { command: 'echo data > ../not-in-project.txt' } });
      if (retry) plan.push({ name: 'exec', input: { command } });
      let summary, result;
      for await (const event of isolated.streamChat('repair', 'Check the project', {
        maxTurns: 4,
      })) {
        noteRunCompletionEvent(tracker, event);
        for (const item of formatHeadlessStreamEvent(state, event))
          if (item.type === 'result') summary = item;
        if (event.type === 'done') result = event.result;
      }
      const refused = result.toolResults[0].receipt;
      assert.equal(refused.dispatched, false);
      assert.equal(refused.status, 'not_executed');
      assert.equal(refused.errorCode, 'TOOL_NOT_ALLOWED');
      assert.equal(calls.length, seen + Number(retry));
      assert.equal(result.conclusion.status, retry ? 'unverified' : 'blocked');
      assert.equal(resolveRunOutcome({ tracker }).exitCode, retry ? 0 : 9);
      assert.equal(summary.is_error, !retry);
      assert.ok(result.response);
      assert.equal(summary.result, result.response);
      if (!retry) assert.ok(summary.error);
      else
        for (const status of ['unknown', 'blocked', 'denied', 'cancelled', 'incomplete']) {
          const done = {
            type: 'done',
            result: { ...result, conclusion: { ...result.conclusion, status } },
          };
          noteRunCompletionEvent(tracker, done);
          const terminal = resolveRunOutcome({ tracker });
          assert.notEqual(terminal.exitCode, 0, status);
          assert.doesNotMatch(terminal.reason, /write outside|safety check refused/);
          const next = createHeadlessPrintState({ sessionId: 'repair' });
          next.safetyBlockConclusion = () => terminal.reason;
          const output = formatHeadlessStreamEvent(next, done).at(-1);
          assert.equal(output.is_error, true);
          assert.equal(output.result, result.response);
        }
    } finally {
      await isolated.close();
    }
  }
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
    plan.push({ name: 'exec', input: { command: 'echo held &' } });
    const held = await agent.chat('foreground-only', 'Inspect the worker', { maxTurns: 3 });
    const hold = held.toolResults[0].receipt;
    assert.equal(hold.status, 'not_executed');
    assert.equal(hold.dispatched, false);
    assert.equal(hold.exitCode, undefined);
    assert.equal(calls.length, count);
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

  const startWorker = async (sessionKey, command, child = false) => {
    const steps = [
      ...(child
        ? [{ name: 'create_subagent', input: { scope: 'full', task: 'Run a watcher' } }]
        : []),
      { name: 'exec', input: { command, run_in_background: true, settle_ms: 10 } },
    ];
    const worker = createAgent({
      ...agentOptions,
      sessionStore: new InMemorySessionStore(),
      llmProvider: {
        ...agentOptions.llmProvider,
        async complete() {
          const step = steps.shift();
          return step
            ? { stopReason: 'tool_use', content: [{ type: 'tool_use', id: step.name, ...step }] }
            : { stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] };
        },
      },
    });
    registerBuiltinTools(worker);
    await worker.chat(sessionKey, 'Start a watcher', { maxTurns: 4 });
    const snapshot = () => listBackgroundProcessSnapshots().find((p) => p.command === command);
    assert.equal(snapshot()?.status, 'running');
    if (child) assert.match(snapshot().sessionKey, /^subagent:/);
    return { worker, snapshot };
  };
  const [first, second, third] = await Promise.all([
    startWorker('shared', 'watch alpha'),
    startWorker('shared', 'watch beta'),
    startWorker('different', 'watch gamma', true),
  ]);
  await createAgent(agentOptions).close();
  for (const job of [first, second, third]) assert.equal(job.snapshot().status, 'running');
  await first.worker.close();
  assert.equal(first.snapshot().status, 'killed');
  assert.equal(first.snapshot().signal, 'SIGTERM');
  assert.equal(second.snapshot().status, 'running');
  assert.equal(third.snapshot().status, 'running');
  await second.worker.close({ stopBackgroundProcesses: false });
  await second.worker.close();
  await third.worker.close();
  assert.equal(third.snapshot().status, 'killed');
  assert.equal(second.snapshot().status, 'running');
  assert.equal(stopBackgroundProcess(second.snapshot().id), true);
  assert.ok(await waitForBackgroundProcessesIdle());
  assert.equal(second.snapshot().status, 'killed');
  await untouched();
  console.log(
    '[host-execution] PASS execution, discovery, background cancellation, acceptance, resume, missing adapter, runner and child inheritance'
  );
} finally {
  await fs.rm(root, { force: true, recursive: true });
}
