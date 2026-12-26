#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createChildSessionRunner } from '../../dist/cli/workflow-command.js';
import { runProcess, ProcessError } from '../../packages/foundation/dist/utils/run-process.js';
import {
  createWorkflowState,
  loadWorkflowState,
  runWorkflow,
  saveWorkflowState,
  workflowExitCode,
  workflowStatePath,
} from '../../packages/core/dist/workflow/workflow-runner.js';

const plan = { name: 'interrupt', steps: [{ id: 'apply', task: 'apply once' }] };
const stopCode = 81;

async function interrupt(workspaceDir, runId) {
  const planFile = path.join(workspaceDir, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify(plan));
  const state = createWorkflowState({ workspaceDir, runId, plan, planFile });
  saveWorkflowState(workspaceDir, state);
  if (runId === 'pending') process.exit(stopCode);
  await runWorkflow({
    workspaceDir,
    state,
    plan,
    onProgress(line) {
      if (line.trim() === 'apply: ' + runId) process.exit(stopCode);
    },
    async runner() {
      const observed = await runProcess(process.execPath, {
        args: ['-e', "require('node:fs').appendFileSync('effects','x'); console.log('applied')"],
        cwd: workspaceDir,
        timeout: 10000,
      });
      if (runId === 'unknown') process.exit(stopCode);
      return { passed: true, exitCode: observed.exitCode, output: observed.stdout };
    },
  });
  throw new Error('interruption boundary not reached');
}

async function verify(runId) {
  const workspaceDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'moss-dag-')));
  try {
    await assert.rejects(
      runProcess(process.execPath, {
        args: [import.meta.filename, '--worker', runId],
        cwd: workspaceDir,
        timeout: 30000,
      }),
      (err) => err instanceof ProcessError && err.exitCode === stopCode
    );
    const state = loadWorkflowState(workspaceDir, runId, true);
    const file = path.join(workspaceDir, 'effects');
    const started = ['unknown', 'passed'].includes(runId);
    assert.equal(fs.existsSync(file), started);
    const resume = () =>
      runWorkflow({
        workspaceDir,
        state,
        plan,
        runner: async () => {
          fs.appendFileSync(file, 'y');
          return { passed: true, exitCode: 0, output: 'retried' };
        },
      });
    if (runId === 'unknown' || runId === 'running') {
      await assert.rejects(resume(), /--retry-running=apply/);
      assert.equal(fs.existsSync(file), started);
      assert.ok(state.steps[0].attemptId);
    } else {
      await resume();
      await resume();
      assert.equal(workflowExitCode(state, plan), 0);
      if (started) assert.equal(state.steps[0].outputTail.trim(), 'applied');
    }
    if (fs.existsSync(file)) assert.equal(fs.readFileSync(file, 'utf8'), started ? 'x' : 'y');
    console.log('[workflow-recovery] ok', runId);
  } finally {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  }
}

async function verifyRetry() {
  const workspaceDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'moss-retry-')));
  try {
    const runId = 'retry';
    const state = createWorkflowState({ workspaceDir, runId, plan, planFile: 'plan.json' });
    const options = { workspaceDir, state, plan };
    await runWorkflow({
      ...options,
      runner: async () => ({
        passed: false,
        exitCode: 2,
        output: 'old',
        model: 'old',
        usage: { inputTokens: 1 },
        sessionKey: 'old',
      }),
    });
    const prior = state.steps[0].attemptId;
    const read = () => loadWorkflowState(workspaceDir, runId, true).steps[0];
    await assert.rejects(
      runWorkflow({
        ...options,
        runner: async (step, attemptId) => {
          assert.ok(prior && attemptId && prior !== attemptId);
          const saved = read();
          assert.deepEqual(saved, {
            id: step.id,
            status: 'running',
            startedAt: saved.startedAt,
            attemptId,
          });
          return { passed: true, exitCode: 0, output: 'new' };
        },
        onProgress(line) {
          if (line.includes('passed')) throw new Error('observer failed');
        },
      }),
      /observer failed/
    );
    const saved = read();
    assert.equal(saved.status, 'passed');
    assert.equal(saved.outputTail, 'new');
    assert.equal(saved.usage, undefined);
    assert.equal(saved.sessionKey, undefined);
    const bytes = () => fs.readFileSync(workflowStatePath(workspaceDir, runId), 'utf8');
    const before = bytes();
    await runWorkflow({ ...options, runner: async () => assert.fail('unexpected retry') });
    assert.equal(bytes(), before);
    console.log('[workflow-recovery] ok retry isolation and observer failure');
  } finally {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  }
}

async function verifyUnknownResult(runId) {
  const workspaceDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'moss-unsettled-')));
  try {
    const state = createWorkflowState({ workspaceDir, runId, plan, planFile: 'plan.json' });
    const options = { workspaceDir, state, plan };
    const cliPath = path.join(workspaceDir, 'wait.cjs');
    fs.writeFileSync(cliPath, 'setInterval(() => {}, 1000)');
    const runner =
      runId === 'timeout'
        ? createChildSessionRunner({ ...options, cliPath, usageDir: workspaceDir, timeoutMs: 100 })
        : async () => {
            fs.appendFileSync(path.join(workspaceDir, 'effects'), 'x');
            throw new Error('child result lost');
          };
    await runWorkflow({ ...options, runner });
    const saved = loadWorkflowState(workspaceDir, runId, true);
    assert.match(saved.steps[0].error, runId === 'timeout' ? /timed out/ : /result lost/);
    assert.equal(saved.steps[0].status, 'running');
    assert.equal(saved.steps[0].finishedAt, undefined);
    assert.equal(workflowExitCode(saved, plan), 1);
    await assert.rejects(
      runWorkflow({ ...options, state: saved, runner }),
      /--retry-running=apply/
    );
    if (runId !== 'timeout')
      assert.equal(fs.readFileSync(path.join(workspaceDir, 'effects'), 'utf8'), 'x');
    console.log('[workflow-recovery] ok', runId);
  } finally {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  }
}

if (process.argv[2] === '--worker') await interrupt(process.cwd(), process.argv[3]);
else {
  for (const runId of ['pending', 'running', 'unknown', 'passed']) await verify(runId);
  await verifyRetry();
  await verifyUnknownResult('timeout');
  await verifyUnknownResult('thrown');
}
