#!/usr/bin/env node
// Single-writer, one-step experiment. Receipts are local fixtures, never trusted
// by the production CLI. The supervisor alone observes the child's exit.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { createChildSessionRunner } from '../../../dist/cli/workflow-command.js';
import { atomicWriteFile } from '../../../packages/foundation/dist/utils/atomic-write.js';
import { ProcessError, runProcess } from '../../../packages/foundation/dist/utils/run-process.js';
import { parseWorkflowPlan } from '../../../packages/core/dist/workflow/workflow-plan.js';
import {
  createWorkflowState,
  loadWorkflowState,
  runWorkflow,
  saveWorkflowState,
  workflowMatchesPlan,
  workflowStatePath,
} from '../../../packages/core/dist/workflow/workflow-runner.js';

const cliPath = path.resolve(import.meta.dirname, '../../../dist/cli.js');
const { plan } = parseWorkflowPlan({ name: 'receipt', steps: [{ id: 'apply', task: 'Say OK' }] });
const runId = 'wf-recovery';
const load = (dir) => loadWorkflowState(dir, runId, true);
const receiptFile = (dir, id) =>
  path.join(path.dirname(workflowStatePath(dir, runId)), id + '.result.json');
const stop = 81;

function launch(cwd, ...args) {
  return runProcess(process.execPath, {
    cwd,
    args,
    timeout: 60_000,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: cwd,
      USERPROFILE: cwd,
      MOSS_NO_TUI: '1',
      MOSS_NO_RDK_DOCS: '1',
      MOSS_LANG: 'en',
    },
  });
}

async function until(file) {
  const deadline = performance.now() + 30_000;
  while (!fs.existsSync(file)) {
    assert.ok(performance.now() < deadline, 'missing ' + file);
    await wait(10);
  }
}

function operation(state) {
  const { id, attemptId, startedAt } = state.steps[0];
  return {
    schema: 'wf_receipt.v1',
    runId: state.runId,
    workspaceDir: state.workspaceDir,
    digest: state.planDigest,
    id,
    attemptId,
    startedAt,
  };
}

function verifiedResult(dir, state) {
  const step = state.steps[0];
  if (
    step.status !== 'running' ||
    !step.attemptId ||
    state.workspaceDir !== dir ||
    !workflowMatchesPlan(state, plan)
  )
    return;
  let receipt;
  try {
    receipt = JSON.parse(fs.readFileSync(receiptFile(dir, step.attemptId), 'utf8'));
  } catch {
    return;
  }
  if (!Object.entries(operation(state)).every(([k, v]) => receipt?.[k] === v)) return;
  const { finishedAt, result } = receipt;
  if (
    !(Date.parse(finishedAt) >= Date.parse(step.startedAt) && Date.parse(finishedAt) <= Date.now())
  )
    return;
  if (result?.passed !== true || result.exitCode !== 0 || typeof result.output !== 'string') return;
  return { finishedAt, result };
}

function adopt(dir) {
  const state = load(dir);
  const receipt = verifiedResult(dir, state);
  if (!receipt) return false;
  const { result, finishedAt } = receipt;
  Object.assign(state.steps[0], {
    status: 'passed',
    finishedAt,
    exitCode: result.exitCode,
    outputTail: result.output.slice(-4000),
    sessionKey: result.sessionKey,
    model: result.model,
    usage: result.usage,
    durationMs: result.durationMs,
  });
  if (!workflowMatchesPlan(state, plan)) return false;
  saveWorkflowState(dir, state);
  return true;
}

async function execute(state, mode) {
  const { workspaceDir } = state;
  if (mode === 'timing') {
    const usageDir = path.join(workspaceDir, 'usage');
    fs.mkdirSync(usageDir);
    return createChildSessionRunner({
      workspaceDir,
      cliPath,
      state,
      plan,
      usageDir,
      extraArgs: ['--mock'],
    })(plan.steps[0], state.steps[0].attemptId);
  }
  const child = await launch(
    workspaceDir,
    '-e',
    "require('node:fs').appendFileSync('effects','x');console.log('applied')"
  );
  return { passed: true, exitCode: child.exitCode, output: child.stdout };
}

async function supervise(dir, mode, id) {
  const state = load(dir);
  assert.equal(state.steps[0].status, 'running');
  assert.equal(state.steps[0].attemptId, id);
  assert.equal(state.workspaceDir, dir);
  assert.ok(workflowMatchesPlan(state, plan));
  const result = await execute(state, mode);
  const receipt = { ...operation(state), finishedAt: new Date().toISOString(), result };
  if (mode === 'orphan') {
    fs.writeFileSync(path.join(dir, 'exited'), '');
    await until(path.join(dir, 'release'));
  }
  if (mode !== 'lost') await atomicWriteFile(receiptFile(dir, id), JSON.stringify(receipt));
}

async function host(workspaceDir, variant, mode) {
  const planFile = path.join(workspaceDir, 'plan.json');
  fs.writeFileSync(planFile, JSON.stringify(plan));
  const state = createWorkflowState({ workspaceDir, planFile, plan, runId });
  saveWorkflowState(workspaceDir, state);
  await runWorkflow({
    workspaceDir,
    plan,
    state,
    runner: async (_step, id) => {
      let result;
      if (variant === 'r1') {
        const child = launch(workspaceDir, import.meta.filename, 'supervise', mode, id);
        if (mode === 'orphan') {
          await Promise.race([until(path.join(workspaceDir, 'exited')), child]);
          process.exit(stop);
        }
        await child;
        result = verifiedResult(workspaceDir, state)?.result;
      } else result = await execute(state, mode);
      if (mode !== 'timing') process.exit(stop);
      assert.ok(result?.passed);
      return result;
    },
  });
  assert.equal(load(workspaceDir).steps[0].status, 'passed');
}

async function fixture(fn) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'moss-r1-')));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function crash(dir, variant, mode) {
  await assert.rejects(
    launch(dir, import.meta.filename, 'host', variant, mode),
    (e) => e instanceof ProcessError && e.exitCode === stop
  );
  const state = load(dir);
  assert.equal(state.steps[0].status, 'running');
  const resume = () => launch(dir, cliPath, 'workflow', 'resume', runId, '--mock');
  const unresolved = async () => {
    assert.equal(adopt(dir), false);
    await assert.rejects(
      resume(),
      (e) =>
        e instanceof ProcessError && e.exitCode === 1 && e.stderr.includes('--retry-running=apply')
    );
    assert.deepEqual(load(dir), state);
  };
  if (mode === 'orphan') {
    await unresolved();
    fs.writeFileSync(path.join(dir, 'release'), '');
    await until(receiptFile(dir, state.steps[0].attemptId));
  }
  if (variant === 'r0' || mode === 'lost') await unresolved();
  else {
    const file = receiptFile(dir, state.steps[0].attemptId);
    const bytes = fs.readFileSync(file, 'utf8');
    const original = JSON.parse(bytes);
    for (const mutation of [
      ...Object.keys(operation(state)).map((k) => ({ [k]: 'stale' })),
      { finishedAt: new Date(0).toISOString() },
      { finishedAt: 'invalid' },
      { result: { ...original.result, exitCode: 1 } },
      { result: { ...original.result, passed: false } },
      { result: { passed: true, output: 'ok' } },
    ]) {
      fs.writeFileSync(file, JSON.stringify({ ...original, ...mutation }));
      assert.equal(adopt(dir), false);
    }
    fs.writeFileSync(file, '{');
    await unresolved();
    fs.writeFileSync(file, bytes);
    // A retry explicitly authorized for the same step creates a new operation.
    // Even copying the old result to the new path must not settle this one.
    if (mode === 'superseded') {
      await assert.rejects(
        launch(dir, import.meta.filename, 'retry'),
        (e) => e instanceof ProcessError && e.exitCode === stop
      );
      const next = load(dir).steps[0];
      assert.equal(next.status, 'running');
      assert.notEqual(next.attemptId, state.steps[0].attemptId);
      fs.copyFileSync(file, receiptFile(dir, next.attemptId));
      assert.equal(adopt(dir), false);
      assert.equal(load(dir).steps[0].status, 'running');
      console.log('r1 rejects superseded attempt after explicit retry');
    } else {
      assert.equal(adopt(dir), true);
      assert.equal(adopt(dir), false);
      assert.equal((await resume()).exitCode, 0);
      assert.equal(load(dir).steps[0].outputTail.trim(), 'applied');
    }
  }
  assert.equal(fs.readFileSync(path.join(dir, 'effects'), 'utf8'), 'x');
  console.log(variant, mode, load(dir).steps[0].status, 'one effect');
}

async function compare(pairs) {
  for (const [variant, mode] of [
    ['r0', 'settled'],
    ['r1', 'lost'],
    ['r1', 'settled'],
    ['r1', 'orphan'],
    ['r1', 'superseded'],
  ]) {
    await fixture((dir) => crash(dir, variant, mode));
  }
  if (!pairs) return;
  const times = { r0: [], control: [], r1: [] };
  const order = Object.keys(times);
  for (let i = 0; i < pairs; i++) {
    for (const key of order) {
      await fixture(async (dir) => {
        const start = performance.now();
        await launch(dir, import.meta.filename, 'host', key === 'r1' ? 'r1' : 'r0', 'timing');
        times[key].push(Math.round(performance.now() - start));
      });
    }
    order.unshift(order.pop());
  }
  const median = (xs) => {
    const sorted = [...xs].sort((a, b) => a - b);
    return (sorted[Math.floor(xs.length / 2)] + sorted[Math.floor((xs.length - 1) / 2)]) / 2;
  };
  const medians = Object.fromEntries(Object.entries(times).map(([k, v]) => [k, median(v)]));
  console.log(
    JSON.stringify({ node: process.version, platform: process.platform, times, medians })
  );
}

const [, , command, first, second] = process.argv;
if (command === 'host') await host(process.cwd(), first, second);
else if (command === 'supervise') await supervise(process.cwd(), first, second);
else if (command === 'retry')
  await runWorkflow({
    workspaceDir: process.cwd(),
    state: load(process.cwd()),
    plan,
    retryRunning: ['apply'],
    runner: async () => process.exit(stop),
  });
else await compare(Number(command ?? 5));
