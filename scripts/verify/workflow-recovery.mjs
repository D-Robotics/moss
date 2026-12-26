#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runProcess, ProcessError } from '../../packages/foundation/dist/utils/run-process.js';
import {
  createWorkflowState,
  loadWorkflowState,
  runWorkflow,
  saveWorkflowState,
  workflowExitCode,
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

if (process.argv[2] === '--worker') await interrupt(process.cwd(), process.argv[3]);
else for (const runId of ['pending', 'running', 'unknown', 'passed']) await verify(runId);
