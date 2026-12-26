#!/usr/bin/env node
// From a built checkout: node scripts/bench-task-read.mjs [baseline-checkout].
// For SDK-only A/B a copy of packages/core/dist in a subdirectory suffices.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '..');
const roots = process.argv[2] ? [path.resolve(process.argv[2]), root] : [root];
const samples = Number(process.env.SAMPLES ?? 5);
const sizes = (process.env.SIZES ?? '1000,10000,100000').split(',').map(Number);
const ws = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'moss-read-')));
const dir = path.join(ws, '.moss');
const id = 'task_fixture';
const engines = await Promise.all(
  roots.map(async (base) => {
    const load = (file) =>
      import(pathToFileURL(path.join(base, 'packages/core/dist/task', file + '.js')).href);
    const { getTaskStateSnapshot, withTaskEventLock } = await load('task-store');
    const { acceptanceAlreadySatisfied } = await load('verdict');
    const { resumeTask } = await load('task-engine');
    return {
      withTaskEventLock,
      snapshot: () => getTaskStateSnapshot(ws, id),
      preflight: () => acceptanceAlreadySatisfied(ws, id),
      resume: () =>
        resumeTask(
          {
            workspaceDir: ws,
            runTurn: async () => assert.fail('unneeded model turn'),
            verdictProvider: {
              source: 'command',
              evaluate: async (taskId) => ({
                taskId,
                passed: true,
                source: 'command',
                detail: 'offline verdict',
              }),
            },
          },
          id
        ),
    };
  })
);
const task = {
  taskId: id,
  goal: 'task read fixture',
  acceptanceCriteria: [{ metric: 'size', expected: '>=1' }],
  status: 'active',
  createdAt: 1,
  updatedAt: 1,
};
const evidence = {
  taskId: id,
  evidenceId: 'e1',
  metric: 'size',
  observed: 4,
  expected: '>=1',
  timestamp: 1,
  result: 'pass',
  source: 'manual',
};
const file = path.join(dir, 'task-events.jsonl');
let history;
async function seed(count) {
  const event = (i, taskId, type, phase, data) =>
    JSON.stringify({ taskId, eventId: 'e' + i, type, phase, timestamp: i, data }) + '\n';
  const lines = [
    event(0, id, 'task_created', 'draft', { goal: task.goal }),
    event(1, id, 'execution_started', 'executing'),
  ];
  for (let i = 2; i < count - 1; i++)
    lines.push(event(i, 'other-' + (i % 20), 'note', 'draft', { detail: 'prior work' }));
  lines.push(event(count - 1, id, 'blocked_on_user', 'blocked', { reason: 'waiting' }));
  history = lines.join('');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, history);
  await fs.writeFile(path.join(dir, 'tasks.jsonl'), JSON.stringify(task) + '\n');
  await fs.writeFile(path.join(dir, 'evidence.jsonl'), JSON.stringify(evidence) + '\n');
}
const measure = async (side, op, trace) => {
  if (op === 'resume') await fs.writeFile(file, history);
  const read = fs.readFile;
  let reads = 0;
  if (trace)
    fs.readFile = async (name, ...args) => {
      if (name === file) reads++;
      return read(name, ...args);
    };
  try {
    const start = performance.now();
    const result = await engines[side][op]();
    const ms = performance.now() - start;
    if (op === 'snapshot') {
      assert.equal(result.phase, 'blocked');
      assert.equal(result.blockedReason, 'waiting');
    }
    if (op === 'preflight') assert.equal(result, true);
    if (op === 'resume') {
      assert.equal(result.outcome, 'pass');
      assert.equal(result.turns, 0);
    }
    return { reads, ms, result: op === 'resume' ? result.snapshot.phase : result };
  } finally {
    fs.readFile = read;
  }
};

// Differential replay is outside the timed path. Simulate an interrupted
// append and an in-flight rollback while a reader waits on the workspace lock.
async function checkReplay() {
  await seed(10);
  const candidate = engines.at(-1);
  const compare = async () => {
    const expected = await engines[0].snapshot();
    assert.deepEqual(await candidate.snapshot(), expected);
    return expected;
  };
  const original = await compare();
  const revision =
    JSON.stringify({
      taskId: id,
      eventId: 'update',
      timestamp: 11,
      type: 'task_revised',
      data: { revision: 1, contract: { ...task, goal: 'updated', revision: 1 } },
    }) + '\n';
  const marker = file + '.pending';
  await fs.writeFile(marker, JSON.stringify({ originalSize: Buffer.byteLength(history) }));
  await fs.appendFile(file, revision + '{"partial":');
  assert.deepEqual(await compare(), original);
  await fs.unlink(marker);
  assert.equal((await compare()).needsReplan, true);
  const locked = Promise.withResolvers();
  const release = Promise.withResolvers();
  const rollback = candidate.withTaskEventLock(ws, async () => {
    locked.resolve();
    await release.promise;
    await fs.truncate(file, Buffer.byteLength(history));
  });
  await Promise.race([locked.promise, rollback]);
  const waiting = candidate.snapshot();
  release.resolve();
  await rollback;
  assert.deepEqual(await waiting, original);
  assert.deepEqual(await compare(), original);
  assert.equal(await candidate.preflight(), true);
  await fs.appendFile(
    path.join(dir, 'evidence.jsonl'),
    JSON.stringify({ ...evidence, evidenceId: 'e2', timestamp: 2, observed: 0, result: 'fail' }) +
      '\n'
  );
  for (const engine of engines) assert.equal(await engine.preflight(), false);
}
try {
  await checkReplay();
  for (const count of sizes) {
    for (const op of (process.env.OPS ?? 'snapshot,preflight,resume').split(',')) {
      await fs.rm(dir, { recursive: true, force: true });
      await seed(count);
      const trace = [];
      for (const side of engines.keys()) trace.push(await measure(side, op, true));
      if (trace[1]) assert.deepEqual(trace[1].result, trace[0].result);
      const times = engines.map(() => []);
      for (let i = 0; i < samples; i++) {
        const order = [...engines.keys()];
        for (const side of i % 2 ? order.reverse() : order) {
          const { ms, result } = await measure(side, op, false);
          assert.deepEqual(result, trace[0].result);
          times[side].push(Math.round(ms * 100) / 100);
        }
      }
      const median = times.map((ms) => {
        const sorted = ms.toSorted((a, b) => a - b);
        return samples
          ? (sorted[Math.floor((samples - 1) / 2)] + sorted[Math.floor(samples / 2)]) / 2
          : null;
      });
      console.log(JSON.stringify({ count, op, reads: trace.map((t) => t.reads), median, times }));
    }
  }
} finally {
  await fs.rm(ws, { recursive: true, force: true });
}
