#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { estimateTokensForText } from '@rdk-moss/context/tokens.js';
import {
  createAcceptanceCompletionGate,
  createAgent,
  createAgentTurnRunner,
  createCommandVerdictProvider,
  createDraftTask,
  createTaskVerdictProvider,
  InMemorySessionStore,
  listEvidenceRecords,
  recordAcceptanceVerdict,
  registerBuiltinTools,
  runAcceptanceCommandInWorkspace,
  runTask,
  resumeTask,
} from '@rdk-moss/agent';

let checks = 0;
function ok(name) {
  checks += 1;
  console.log(`[host-acceptance] ok ${name}`);
}

const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-host-acceptance-'));
const workspace = path.join(temporary, 'provider');
await fs.mkdir(workspace, { recursive: true });

try {
  // A provider error can follow streamed output and precede a terminal event.
  // Neither partial text nor the trailing done may authorize verification.
  const seen = [];
  let checksAfterError = 0;
  const broken = createAgentTurnRunner(
    {
      async *streamChat() {
        yield { type: 'text_delta', delta: 'partial' };
        yield {
          type: 'error',
          error: 'upstream rejected request',
          errorDetails: {
            code: 'PROVIDER_UPSTREAM_ERROR',
            message: 'upstream rejected request',
            recoverable: false,
          },
        };
        yield { type: 'done', result: { response: '', stopReason: 'error' } };
      },
    },
    'failed-stream',
    { onEvent: (event) => seen.push(event.type) }
  );
  await assert.rejects(
    runTask(
      {
        workspaceDir: temporary,
        runTurn: broken,
        verdictProvider: {
          source: 'command',
          async evaluate(taskId) {
            checksAfterError++;
            return { taskId, source: 'command', passed: true, detail: 'must not run' };
          },
        },
      },
      'Fail before implementation'
    ),
    { code: 'PROVIDER_UPSTREAM_ERROR', message: 'upstream rejected request' }
  );
  assert.deepEqual(seen, ['text_delta', 'error', 'done']);
  assert.equal(checksAfterError, 0);
  const interrupted = createAgentTurnRunner(
    {
      async *streamChat() {
        yield { type: 'text_delta', delta: 'incomplete' };
      },
    },
    'cut-stream'
  );
  await assert.rejects(interrupted('prompt', 'planning'), /without done/);
  ok('stream errors and missing terminal events cannot enter acceptance or repair');

  assert.equal(typeof createDraftTask, 'function');
  const task = await createDraftTask(workspace, 'board acceptance', {
    acceptanceCommand: 'probe-board',
  });
  let executorCalls = 0;
  const provider = createTaskVerdictProvider({
    workspaceDir: workspace,
    command: 'probe-board',
    location: 'board',
    acceptanceExecutor: async (spec, signal) => {
      executorCalls += 1;
      assert.equal(spec.command, 'probe-board');
      assert.equal(spec.workspaceDir, workspace);
      assert.equal(spec.location, 'board');
      assert.equal(signal, undefined);
      return {
        passed: true,
        exitCode: 0,
        tail: 'board: PASS camera=42fps',
        timedOut: false,
        endedAt: Date.now(),
      };
    },
  });
  const verdict = await provider.evaluate(task.taskId);
  assert.equal(verdict.passed, true);
  assert.equal(executorCalls, 1);
  assert.match(verdict.detail, /acceptance command exited 0/);
  assert.match(verdict.detail, /board: PASS camera=42fps/);
  ok('the provider uses the injected board executor and returns its real output');

  const controller = new AbortController();
  await runAcceptanceCommandInWorkspace(
    { command: 'cancelable', location: 'board' },
    controller.signal,
    workspace,
    async (_spec, signal) => {
      assert.equal(signal, controller.signal);
      return {
        passed: true,
        exitCode: 0,
        tail: 'cancelable PASS',
        timedOut: false,
        endedAt: Date.now(),
      };
    }
  );
  ok('the host executor receives the caller cancellation signal');

  await assert.rejects(
    runAcceptanceCommandInWorkspace({ command: 'printf should-not-run', location: 'board' }),
    /requires an injected acceptanceExecutor/
  );
  ok('board acceptance never falls back to the local shell');

  const engineWorkspace = path.join(temporary, 'engine');
  await fs.mkdir(engineWorkspace, { recursive: true });
  const engineCalls = [];
  let enginePass = true;
  const engineDeps = {
    workspaceDir: engineWorkspace,
    acceptanceLocation: 'board',
    acceptanceExecutor: async (spec) => {
      engineCalls.push(spec.command);
      return {
        passed: enginePass,
        exitCode: enginePass ? 0 : 1,
        tail: enginePass ? 'engine board PASS' : 'engine board FAIL',
        timedOut: false,
        endedAt: Date.now(),
      };
    },
    runTurn: async (prompt) => {
      assert.doesNotMatch(prompt, /device_exec|target_device|camera_fps|build\/deploy/);
      assert.doesNotMatch(prompt, /run_tests|report its verdict/);
      return 'implemented';
    },
    maxRepairAttempts: 0,
  };
  const running = await runTask(engineDeps, 'verify through the engine', {
    acceptanceCommand: 'engine-initial',
  });
  assert.equal(running.outcome, 'pass');
  assert.deepEqual(engineCalls, ['engine-initial']);
  assert.equal(running.turns, 2, 'planning prose alone cannot skip execution');

  enginePass = false;
  const failed = await runTask(engineDeps, 'fail then resume on the board', {
    acceptanceCommand: 'engine-failing',
  });
  assert.equal(failed.outcome, 'fail');
  enginePass = true;
  const resumed = await resumeTask(engineDeps, failed.snapshot.taskId);
  assert.equal(resumed.outcome, 'pass');
  assert.equal(resumed.turns, 0);
  assert.deepEqual(engineCalls, ['engine-initial', 'engine-failing', 'engine-failing']);
  ok('runTask and resumeTask share the injected executor and preserve revision checks');

  // A repair is followed by fresh machine verification. An accepted command
  // never asks the model to confirm its own result.
  let implementationTurns = 0;
  let attempts = 0;
  const repaired = await runTask(
    {
      workspaceDir: engineWorkspace,
      runTurn: createAgentTurnRunner(
        {
          async *streamChat() {
            implementationTurns++;
            yield {
              type: 'tool_end',
              toolName: 'edit_file',
              toolCallId: String(implementationTurns),
              outcome: 'ok',
              isError: false,
              result: 'updated',
            };
            yield { type: 'done', result: { response: 'done' } };
          },
        },
        'repair'
      ),
      acceptanceLocation: 'board',
      acceptanceExecutor: async ({ location, command }) => {
        assert.equal(location, 'board');
        assert.equal(command, 'check-fix');
        const passed = ++attempts === 2;
        return { passed, exitCode: passed ? 0 : 1, tail: '', timedOut: false, endedAt: Date.now() };
      },
    },
    'verify after repair',
    { acceptanceCommand: 'check-fix' }
  );
  assert.equal(repaired.outcome, 'pass');
  assert.equal(implementationTurns, 2, 'implementation and repair each take one model turn');
  assert.equal(attempts, 2);
  ok('an ordinary failure is repaired and verified once more');

  // A verbose test runner can bury the only source frames before a long passing tail.
  const project = path.join(temporary, 'cross-file');
  await fs.mkdir(project);
  const save = (file, code) => fs.writeFile(path.join(project, file), code);
  await save('units.cjs', 'exports.cents = dollars => dollars * 10;');
  await save('cart.cjs', "exports.total = (n, check) => check(require('./units.cjs').cents(n));");
  await save(
    'check.cjs',
    `const assert = require('node:assert/strict');
     const { total } = require('./cart.cjs');
     const stream = process.argv[2];
     const write = stream === 'stdout' ? console.log : console.error;
     console.log('setup complete\\n'.repeat(stream === 'stderr' ? 12500 : 240));
     try { total(15, value => assert.equal(value, 1500, 'conversion in cart')); }
     catch (error) {
       write(stream === 'color' ? '\\x1b[31m' + error.stack + '\\x1b[0m'
         : stream === 'label' ? error.stack.replace('AssertionError', '\\x1b[31mAssertionError\\x1b[0m') : error.stack);
       write('api_key=fixture-needle-5591916');
       write('断言失败'.repeat(180));
       write('passing sibling\\n'.repeat(250));
       write('suite ended');
       process.exitCode = 1;
     }`
  );
  const command = 'node check.cjs stderr';
  const raw = await runAcceptanceCommandInWorkspace({ command }, undefined, project);
  assert.equal(raw.failureKind, 'exit_nonzero');
  assert.equal(raw.tail, ('passing sibling\n'.repeat(250) + '\nsuite ended').slice(-2000));
  for (const stream of ['stdout', 'color', 'label']) {
    const provider = createCommandVerdictProvider('node check.cjs ' + stream, {
      workspaceDir: project,
    });
    const result = await provider.evaluate(stream);
    assert.equal(result.passed, false);
    assert.match(result.detail, /conversion in cart/, 'missing assertion for ' + stream);
    assert.match(result.detail, /cart\.cjs:\d+:\d+/);
    assert.match(result.detail, /suite ended$/);
    assert.doesNotMatch(result.detail, /fixture-needle/);
    assert.ok(!result.detail.includes('\x1b'));
  }
  ok('repair retains stdout assertions and colored stderr diagnostics');
  let repairs = 0;
  const fixed = await runTask(
    {
      workspaceDir: project,
      maxRepairAttempts: 1,
      async runTurn(prompt, phase) {
        if (phase !== 'repairing') return 'ready';
        repairs++;
        const verdict = prompt.split('Verdict:\n')[1].split('\n\nGoal:')[0];
        assert.match(verdict, /conversion in cart/, 'repair lost the buried assertion');
        assert.match(verdict, /check\.cjs:\d+:\d+/);
        assert.match(verdict, /cart\.cjs:\d+:\d+/);
        assert.match(verdict, /150 !== 1500/);
        assert.match(verdict, /suite ended$/);
        assert.doesNotMatch(verdict, /fixture-needle/);
        const output = verdict.slice(verdict.indexOf('\n') + 1);
        assert.ok(estimateTokensForText(output) <= estimateTokensForText(raw.tail));
        assert.ok(verdict.length <= 'acceptance command failed (exit 1)\n'.length + 2000);
        await save('units.cjs', 'exports.cents = dollars => dollars * 100;');
        return 'updated';
      },
    },
    'Restore the cart total',
    { acceptanceCommand: command }
  );
  assert.equal(repairs, 1);
  assert.equal(fixed.outcome, 'pass');
  assert.equal(fixed.snapshot.attempt, 2);
  const failedSuite = (await listEvidenceRecords(project)).find(
    (row) => row.taskId === fixed.snapshot.taskId && row.result === 'fail'
  );
  assert.equal(failedSuite.details, raw.tail.slice(0, 500));
  ok('repair gets the stderr assertion after verbose stdout within the existing budget');

  const agentWorkspace = path.join(temporary, 'agent');
  await fs.mkdir(agentWorkspace, { recursive: true });
  const agentTask = await createDraftTask(agentWorkspace, 'agent board acceptance', {
    acceptanceCommand: 'agent-board',
  });
  const providerRequests = [];
  const agent = createAgent({
    llmProvider: {
      id: 'scripted-host-acceptance',
      displayName: 'Scripted host acceptance',
      capabilities: { streaming: false },
      async complete(request) {
        providerRequests.push(structuredClone(request));
        if (providerRequests.length === 1) {
          return {
            stopReason: 'tool_use',
            content: [
              {
                type: 'tool_use',
                id: 'board-acceptance',
                name: 'task_acceptance',
                input: { task_id: agentTask.taskId },
              },
            ],
          };
        }
        return { stopReason: 'end_turn', content: [{ type: 'text', text: 'accepted' }] };
      },
    },
    sessionStore: new InMemorySessionStore(),
    workspaceDir: agentWorkspace,
    acceptanceLocation: 'board',
    acceptanceExecutor: async (spec) => ({
      passed: true,
      exitCode: 0,
      tail: `agent saw ${spec.command}`,
      timedOut: false,
      endedAt: Date.now(),
    }),
    domainPrompt: false,
    maxLLMRetries: 0,
  });
  registerBuiltinTools(agent);
  try {
    await agent.chat('agent-acceptance', 'verify the board', { maxTurns: 3 });
    const history = await agent.config.sessionStore.loadMessages('agent-acceptance');
    assert.match(JSON.stringify(history), /agent saw agent-board/);
    ok('task_acceptance uses agent config and exposes the host output to the model');
  } finally {
    await agent.close();
  }

  const runnerWorkspace = path.join(temporary, 'runner');
  await fs.mkdir(runnerWorkspace, { recursive: true });
  let runnerExecutorCalls = 0;
  const runnerAgent = createAgent({
    llmProvider: {
      id: 'scripted-task-runner',
      displayName: 'Scripted task runner',
      capabilities: { streaming: false },
      async complete() {
        return { stopReason: 'end_turn', content: [{ type: 'text', text: 'implemented' }] };
      },
    },
    sessionStore: new InMemorySessionStore(),
    workspaceDir: runnerWorkspace,
    acceptanceLocation: 'board',
    acceptanceExecutor: async () => {
      runnerExecutorCalls += 1;
      return {
        passed: true,
        exitCode: 0,
        tail: 'runner PASS',
        timedOut: false,
        endedAt: Date.now(),
      };
    },
    domainPrompt: false,
  });
  try {
    const runnerResult = await runTask(
      {
        workspaceDir: runnerWorkspace,
        runTurn: createAgentTurnRunner(runnerAgent, 'runner-session'),
        maxRepairAttempts: 0,
      },
      'standard runner acceptance',
      { acceptanceCommand: 'runner-board' }
    );
    assert.equal(runnerResult.outcome, 'pass');
    assert.equal(runnerExecutorCalls, 1);
    ok('the standard agent turn runner carries acceptance config into runTask');
  } finally {
    await runnerAgent.close();
  }

  const definedAt = Date.now() - 1000;
  const messages = [
    {
      role: 'assistant',
      timestamp: definedAt,
      content: [
        {
          type: 'tool_use',
          id: 'define',
          name: 'task_define',
          input: { task_id: task.taskId },
        },
      ],
    },
    {
      role: 'user',
      timestamp: definedAt + 1,
      content: [{ type: 'tool_result', tool_use_id: 'define', content: 'defined' }],
    },
  ];
  const gateRequest = (sessionKey, runId, currentMessages = messages) => ({
    sessionKey,
    runId,
    turn: 1,
    response: 'done',
    messages: currentMessages,
    totalToolCalls: 1,
    toolCallsByName: { task_define: 1 },
  });
  const pair = (id, name, taskId, content) => [
    {
      role: 'assistant',
      timestamp: 1,
      content: [{ type: 'tool_use', id, name, input: { task_id: taskId } }],
    },
    { role: 'user', timestamp: 2, content: [{ type: 'tool_result', tool_use_id: id, content }] },
  ];
  const taskA = pair('a', 'task_define', 'a', 'Task contract a (draft):');
  const taskB = pair('b', 'task_define', 'b', 'Task contract b (draft):');
  const passA = pair('va', 'task_acceptance', 'a', 'Task acceptance (a): PASS');
  const passB = pair('vb', 'task_acceptance', 'b', 'Task acceptance (b): PASS');
  const groupGate = async (...sets) =>
    createAcceptanceCompletionGate()({
      ...gateRequest('group', 'run', sets.flat()),
      toolCallsByName: { task_define: 2 },
    });
  assert.equal((await groupGate(taskA, taskB, passB)).ok, false);
  assert.equal((await groupGate(taskA, taskB, passA)).ok, false);
  assert.equal((await groupGate(taskA, taskB, passB, passA)).ok, true);
  assert.equal((await groupGate(taskA, passA, taskB, passB)).ok, true);
  const gate = createAcceptanceCompletionGate();
  assert.equal((await gate(gateRequest('external', 'run-1'))).ok, false);
  const missing = await gate(gateRequest('external', 'run-1'));
  assert.equal(missing.ok, false);
  assert.equal(missing.retryLimit, 0);
  recordAcceptanceVerdict('external', 'run-1', 'pass');
  assert.equal((await gate(gateRequest('external', 'run-1'))).ok, true);
  assert.equal((await createAcceptanceCompletionGate()(gateRequest('external', 'run-1'))).ok, true);
  assert.equal(
    (await createAcceptanceCompletionGate()(gateRequest('external', 'run-2'))).ok,
    false
  );
  recordAcceptanceVerdict('external', 'run-3', 'fail');
  const failedDecision = await createAcceptanceCompletionGate()(gateRequest('external', 'run-3'));
  assert.equal(failedDecision.ok, false);
  assert.equal(failedDecision.kind, 'unrepaired-fail');
  recordAcceptanceVerdict('external', 'run-4', 'partial');
  assert.equal((await createAcceptanceCompletionGate()(gateRequest('external', 'run-4'))).ok, true);
  const repairedMessages = [
    ...messages,
    {
      role: 'assistant',
      timestamp: Date.now() + 10,
      content: [
        {
          type: 'tool_use',
          id: 'repair',
          name: 'record_failure',
          input: { task_id: task.taskId },
        },
      ],
    },
    {
      role: 'user',
      timestamp: Date.now() + 11,
      content: [{ type: 'tool_result', tool_use_id: 'repair', content: 'recorded' }],
    },
  ];
  recordAcceptanceVerdict('external', 'run-5', 'fail');
  assert.equal(
    (await createAcceptanceCompletionGate()(gateRequest('external', 'run-5', repairedMessages))).ok,
    true
  );
  ok('external verdicts are run-scoped and retain fail-then-repair semantics');

  console.log(`[host-acceptance] PASS (${checks} checks)`);
} finally {
  await fs.rm(temporary, { recursive: true, force: true });
}
