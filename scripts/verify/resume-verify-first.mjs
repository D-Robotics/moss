#!/usr/bin/env node
/**
 * Resume verify-first probe (offline, B116).
 *
 * `moss task resume` used to spend one full agent execution turn before it
 * looked at the workspace, so a corrected oracle (or work that was already
 * finished) still cost a model turn. A resume now verifies first and only buys
 * a turn when the check is still red. Fresh runs keep planning → execution →
 * verification ordering.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { captureProcess } from './lib/proc.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const load = (relative) => import(pathToFileURL(path.join(root, relative)).href);
const { safeChildEnv } = await load('packages/foundation/dist/utils/safe-child-env.js');
const { runTask, resumeTask, summarizeTaskRun } = await load(
  'packages/core/dist/task/task-engine.js'
);
const { createDraftTask, appendTaskEvent, getTaskStateSnapshot } = await load(
  'packages/core/dist/task/task-store.js'
);
if (process.argv[2] === '--interrupt-after-check') {
  const { appendTaskRecord } = await load('packages/core/dist/task-runtime/artifacts.js');
  const { runTestsTool } = await load('packages/tools/dist/harness-tools.js');
  const workspaceDir = process.cwd();
  await fs.writeFile('value.cjs', 'module.exports = 1', { flag: 'wx' });
  await fs.writeFile('case.cjs', "if(require('./value.cjs')!==1)process.exit(1)", { flag: 'wx' });
  const task = await createDraftTask(workspaceDir, 'Check the imported value', {
    acceptanceCommand: 'node case.cjs',
  });
  await appendTaskRecord(workspaceDir, {
    ...task,
    status: 'active',
    acceptanceCriteria: [{ metric: 'tests_pass', expected: '==true' }],
  });
  await appendTaskEvent(workspaceDir, task.taskId, 'execution_started');
  const result = await runTestsTool.executeStructured(
    { command: 'node case.cjs' },
    { workspaceDir, taskId: task.taskId }
  );
  assert.equal(result.verification, 'passed');
  process.exit(42);
}

let checks = 0;
const ok = (name) => {
  checks += 1;
  console.log(`[resume-verify-first] ok ${name}`);
};

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-resume-verify-first-'));
const ws = path.join(tmp, 'ws');
await fs.mkdir(path.join(ws, '.git'), { recursive: true });
await fs.writeFile(path.join(ws, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
const child = (args) =>
  captureProcess(process.execPath, args, {
    cwd: ws,
    timeoutMs: 60000,
    env: safeChildEnv({
      MOSS_NO_RDK_DOCS: '1',
      MOSS_CONFIG_DIR: path.join(tmp, 'config'),
      MOSS_LANG: 'en',
      MOSS_CONTEXT_ENGINE: 'versioned',
      COLUMNS: '36',
      NO_COLOR: '1',
    }),
  });
const cli = (id, ...args) =>
  child([
    path.join(root, 'dist', 'cli.js'),
    '--mock',
    'task',
    'resume',
    id,
    '--max-repairs',
    '0',
    ...args,
  ]);
{
  const interrupted = await child([import.meta.filename, '--interrupt-after-check']);
  assert.equal(interrupted.status, 42, interrupted.stderr);
  const dir = path.join(ws, '.moss');
  const { taskId } = JSON.parse(
    (await fs.readFile(path.join(dir, 'tasks.jsonl'), 'utf8')).trim().split('\n')[0]
  );
  const saved = path.join(tmp, 'checkpoint');
  await fs.cp(dir, saved, { recursive: true });
  // Optional paired comparison from identical on-disk state. Both runs execute
  // the real Node acceptance command, without an LLM or timing the reset.
  if (process.argv[2] === '--baseline') {
    const baseline = await load(
      path.join(process.argv[3], 'packages/core/dist/task/task-engine.js')
    );
    const samples = [[], []];
    for (let i = 0; i <= 15; i++) {
      for (const j of i % 2 ? [1, 0] : [0, 1]) {
        await fs.rm(dir, { recursive: true, force: true });
        await fs.cp(saved, dir, { recursive: true });
        const start = performance.now();
        const result = await [baseline.resumeTask, resumeTask][j](
          { workspaceDir: ws, runTurn: async () => assert.fail('unexpected model request') },
          taskId
        );
        const elapsed = performance.now() - start;
        assert.equal(result.turns, 0);
        assert.equal(result.outcome, 'pass');
        if (j === 1) assert.equal(result.resume.localTests, 'current');
        if (i) samples[j].push(Number(elapsed.toFixed(2)));
      }
    }
    console.log(
      JSON.stringify({ samples, medianMs: samples.map((s) => s.toSorted((a, b) => a - b)[7]) })
    );
    await fs.rm(dir, { recursive: true, force: true });
    await fs.cp(saved, dir, { recursive: true });
  }
  const pendingFile = path.join(dir, 'task-events.jsonl.pending');
  await fs.writeFile(pendingFile, '{"originalSize":-1}');
  const unreadable = await cli(taskId);
  assert.notEqual(unreadable.status, 0);
  assert.match(unreadable.stderr, /unconfirmed task append/);
  assert.doesNotMatch(unreadable.stdout, /PASS/);
  await fs.unlink(pendingFile);
  const current = await cli(taskId);
  assert.equal(current.status, 0, current.stderr + current.stdout);
  assert.match(current.stderr, /Reading task/);
  assert(!current.stdout.includes(String.fromCharCode(27)));
  assert.match(current.stdout, /local tests.*current/i);
  assert.match(current.stdout, /turns: 0/);
  assert.equal((await getTaskStateSnapshot(ws, taskId)).phase, 'accepted');
  await fs.rm(dir, { recursive: true, force: true });
  await fs.cp(saved, dir, { recursive: true });
  await fs.writeFile(path.join(ws, 'value.cjs'), 'module.exports = 2');
  const stale = await cli(taskId);
  assert.equal(stale.status, 1, stale.stderr + stale.stdout);
  assert.match(stale.stdout, /local tests.*inputs changed/i);
  assert.match(stale.stdout, /turns: 0/);
  assert.equal((await getTaskStateSnapshot(ws, taskId)).phase, 'failed');
  if (process.env.MOSS_VERIFY_RESUME_DEBUG) console.log(current.stdout, stale.stdout);
  ok(
    'restarting from one interrupted check labels current and stale inputs and reruns the command'
  );
}

const red = {
  source: 'command',
  evaluate: async (taskId) => ({
    taskId,
    passed: false,
    source: 'command',
    detail: 'acceptance command failed (exit 1)\n',
  }),
};
const green = {
  source: 'command',
  evaluate: async (taskId) => ({
    taskId,
    passed: true,
    source: 'command',
    detail: 'acceptance command exited 0\n',
  }),
};
const blocked = {
  source: 'command',
  evaluate: async (taskId) => ({
    taskId,
    passed: false,
    source: 'command',
    detail: 'acceptance command unavailable\n',
    blocked: { kind: 'acceptance_command_unavailable', detail: 'command not found: nope-xyz' },
  }),
};

/** Seed a failed task (one verification) and return its id. */
async function failedTask(wsDir, goal) {
  const result = await runTask(
    {
      workspaceDir: wsDir,
      runTurn: async () => 'did something',
      verdictProvider: red,
      maxRepairAttempts: 0,
    },
    goal
  );
  assert.equal(result.outcome, 'fail');
  return result.snapshot.taskId;
}

// 1. Corrected oracle: a resume that already satisfies the oracle accepts with
//    ZERO agent turns and one new verification.
{
  const id = await failedTask(ws, 'oracle was wrong');
  let turns = 0;
  const resumed = await resumeTask(
    {
      workspaceDir: ws,
      runTurn: async () => {
        turns += 1;
        return 'should not run';
      },
      verdictProvider: green,
    },
    id
  );
  assert.equal(resumed.outcome, 'pass');
  assert.equal(turns, 0, 'a satisfied oracle must not buy an agent turn');
  assert.equal(resumed.snapshot.attempt, 2, 'exactly one new verification');
  assert.match(resumed.timeline, /Acceptance passed/, resumed.timeline);
  ok('resume with a passing workspace accepts with zero turns');
}

// 2. Still red + zero repair budget: fail after exactly one verification, no
//    execution turn at all.
{
  const id = await failedTask(ws, 'still red');
  let turns = 0;
  const resumed = await resumeTask(
    {
      workspaceDir: ws,
      runTurn: async () => {
        turns += 1;
        return 'should not run';
      },
      verdictProvider: red,
    },
    id,
    { maxRepairAttempts: 0 }
  );
  assert.equal(resumed.outcome, 'fail');
  assert.equal(turns, 0, 'no execution turn before the first verification');
  assert.equal(resumed.snapshot.attempt, 2);
  assert.match(resumed.timeline, /after 2 attempts \(repair budget exhausted\)/, resumed.timeline);
  ok('resume with a red workspace spends one verification and no turn');
}

// 3. A red first check still opens the repair path: the saved turn shows up in
//    the budget (1 repair + 1 execution instead of 2 executions + 1 repair).
{
  const id = await failedTask(ws, 'needs a repair');
  const phases = [];
  let turns = 0;
  const resumed = await resumeTask(
    {
      workspaceDir: ws,
      runTurn: async () => {
        turns += 1;
        return 'repairing';
      },
      verdictProvider: red,
      onProgress: (progress) => phases.push(progress.phase),
    },
    id,
    { maxRepairAttempts: 1 }
  );
  assert.equal(resumed.outcome, 'fail');
  assert.equal(turns, 2, 'one repair turn + one execution turn');
  assert.equal(phases.filter((phase) => phase === 'repairing').length, 1);
  assert.equal(phases.filter((phase) => phase === 'executing').length, 1);
  ok('a red first check opens exactly one repair + one execution turn');
}

// 4. A blocked resume stays blocked without spending a turn (the user must fix
//    the harness, not the agent).
{
  const id = await failedTask(ws, 'oracle unusable');
  let turns = 0;
  const resumed = await resumeTask(
    {
      workspaceDir: ws,
      runTurn: async () => {
        turns += 1;
        return 'should not run';
      },
      verdictProvider: blocked,
    },
    id
  );
  assert.equal(resumed.outcome, 'blocked');
  assert.equal(resumed.resume.blocked, 'acceptance_command_unavailable');
  assert.equal(resumed.resume.revision, 0);
  assert.equal(turns, 0);
  assert.match(resumed.timeline, /blocked|Blocked/i, resumed.timeline);
  ok('a blocked resume reports blocked with zero turns');
}

// 5. Fresh runs are unchanged: planning/execution happen before any verdict.
{
  const ws2 = path.join(tmp, 'ws2');
  await fs.mkdir(path.join(ws2, '.git'), { recursive: true });
  await fs.writeFile(path.join(ws2, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  let turns = 0;
  const result = await runTask(
    {
      workspaceDir: ws2,
      runTurn: async () => {
        turns += 1;
        return 'working';
      },
      verdictProvider: green,
    },
    'fresh goal'
  );
  assert.equal(result.outcome, 'pass');
  assert.ok(turns >= 1, 'a fresh run must still run the agent before accepting');
  ok('fresh runs keep the execution-first ordering');
}

{
  const { VersionedSessionStore } = await load(
    'packages/core/dist/session/versioned-session-store.js'
  );
  const { createAgentTurnRunner } = await load('packages/core/dist/task/agent-turn.js');
  const db = path.join(ws, '.moss', 'runtime', 'context.sqlite');
  const store = new VersionedSessionStore(db);
  const owner = 'original-session';
  const agent = {
    chat: async () => ({ response: 'ok' }),
    config: { sessionStore: store },
  };
  const orphan = await runTask(
    {
      workspaceDir: ws,
      runTurn: createAgentTurnRunner(agent, 'deleted-session'),
      verdictProvider: blocked,
    },
    'Lost owner'
  );
  await store.deleteSession('deleted-session');
  assert.equal(store.recordRequest('deleted-session', 0, {}), true);
  let calls = 0;
  for (const dbFile of [db, path.join(tmp, 'empty.sqlite')]) {
    const restored = new VersionedSessionStore(dbFile);
    try {
      const runner = createAgentTurnRunner(
        { ...agent, config: { sessionStore: restored } },
        'deleted-session'
      );
      const unknown = await resumeTask(
        {
          workspaceDir: ws,
          runTurn: runner,
          verdictProvider: {
            source: 'command',
            evaluate: async (taskId) => {
              calls++;
              return green.evaluate(taskId);
            },
          },
        },
        orphan.snapshot.taskId
      );
      assert.equal(unknown.resume.blocked, 'session_unavailable');
      assert.equal(unknown.turns, 0);
      assert.equal(calls, 0);
    } finally {
      restored.close();
    }
  }
  ok('missing context history and a recreated session key both block before dispatch');
  const task = await runTask(
    { workspaceDir: ws, runTurn: createAgentTurnRunner(agent, owner), verdictProvider: blocked },
    'Inspect before retry'
  );
  const id = task.snapshot.taskId;
  const events = path.join(ws, '.moss', 'task-events.jsonl');
  const rows = (await fs.readFile(events, 'utf8')).trim().split('\n').map(JSON.parse);
  const planning = rows.findIndex((row) => row.taskId === id && row.type === 'planning_started');
  assert.notEqual(planning, -1);
  rows.splice(planning + 1, 0, {
    taskId: id,
    type: 'task_resumed',
    data: { taskSession: 'ignored' },
    timestamp: Date.now(),
    eventId: 'illegal-resume',
  });
  await fs.writeFile(events, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
  assert.equal(store.recordRequest(owner, 0, {}), true);
  store.registerInvocation(owner, 'write-once', 0, 'edit', true, () => {});
  const foreign = await resumeTask(
    {
      workspaceDir: ws,
      runTurn: createAgentTurnRunner(agent, 'other'),
    },
    id
  );
  assert.equal(foreign.resume.blocked, 'session_unavailable');
  assert.equal(foreign.turns, 0);
  store.close();
  const marker = path.join(ws, '.moss', 'effects');
  await fs.writeFile(marker, '1');
  const command = `node -e "require('fs').appendFileSync('.moss/effects','2')"`;
  const pending = await cli(id, '--accept', command);
  assert.equal(pending.status, 1, pending.stderr + pending.stdout);
  assert.match(pending.stdout, /\/context unsettled/);
  assert.doesNotMatch(pending.stdout, /corrected command/);
  assert.equal(await fs.readFile(marker, 'utf8'), '1');
  const reopened = new VersionedSessionStore(db);
  assert.equal(
    reopened.reconcileInvocation(owner, 'write-once', 'Original change observed.'),
    true
  );
  assert.equal(reopened.recordRequest('other-session', 0, {}), true);
  reopened.registerInvocation('other-session', 'unrelated', 0, 'edit', true, () => {});
  reopened.close();
  const retried = await cli(id, '--accept', command);
  assert.equal(retried.status, 0, retried.stderr + retried.stdout);
  assert.equal(await fs.readFile(marker, 'utf8'), '12');
  if (process.env.MOSS_VERIFY_RESUME_DEBUG) console.log(pending.stdout, retried.stdout);
  ok('unknown write in the originating session blocks CLI re-dispatch until reconciled');
}
{
  const id = await failedTask(ws, 'timeout');
  const result = await resumeTask(
    {
      workspaceDir: ws,
      runTurn: async () => assert.fail('unexpected model turn'),
      acceptanceExecutor: async () => ({
        passed: false,
        timedOut: true,
        exitCode: 1,
        failureKind: 'timeout',
        tail: '',
        endedAt: Date.now(),
      }),
    },
    id,
    { acceptanceCommand: 'check' }
  );
  assert.equal(result.resume.blocked, 'acceptance_timeout');
  assert.equal(result.turns, 0);
  assert.equal(result.snapshot.repairs.length, 0);
  assert.match(summarizeTaskRun(result, 'zh'), /超时/);
  ok('a timed-out check is distinct from an unavailable command and spends no repair budget');
}
{
  const { VersionedSessionStore } = await load(
    'packages/core/dist/session/versioned-session-store.js'
  );
  const { VersionedContextPipeline } = await load(
    'packages/core/dist/session/versioned-context.js'
  );
  const { applyTaskRevision } = await load('packages/core/dist/task/task-revision.js');
  const { taskId } = await createDraftTask(ws, 'Before correction');
  await appendTaskEvent(ws, taskId, 'execution_started');
  const store = new VersionedSessionStore(path.join(ws, '.moss', 'runtime', 'context.sqlite'));
  const key = 'revision';
  for (let i = 0; i < 6; i++) {
    await store.appendMessage(key, { role: 'user', content: 'Previous goal ' + i }, 'user');
    await store.appendMessage(
      key,
      { role: 'assistant', content: 'previous plan '.repeat(80) },
      'assistant'
    );
  }
  const compacted = await new VersionedContextPipeline(store).prepare({
    signal: AbortSignal.timeout(15000),
    sessionKey: key,
    force: true,
    window: 14000,
    output: 1024,
    minOutput: 1024,
    measure: (messages) => Buffer.byteLength(JSON.stringify(messages)),
    summarize: async () => '[]',
    policyKey: 'resume-revision',
  });
  assert(compacted.stages.includes('S5'));
  const goal = 'Check the revised import';
  await store.appendMessage(key, { role: 'user', content: goal }, 'user');
  const source = (await store.sourceMessages(key)).at(-1);
  await applyTaskRevision(ws, taskId, {
    expectedRevision: 0,
    revisionId: 'revision-1',
    changes: { goal, acceptanceCriteria: [{ metric: 'tests_pass', expected: '==true' }] },
    sourceMessageIds: [source.id],
  });
  store.close();
  const result = await resumeTask(
    { workspaceDir: ws, runTurn: async () => assert.fail('no turns left'), maxTurns: 0 },
    taskId
  );
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.snapshot.goal, goal);
  assert.equal(result.snapshot.taskId, taskId);
  assert.equal(result.resume.revision, 1);
  assert.equal(result.resume.needsReplan, true);
  assert.equal(result.resume.localTests, 'missing');
  assert.match(summarizeTaskRun(result), /no evidence for this revision/);
  ok('a revision after compaction still invalidates planning and names missing tests');
}
await fs.rm(tmp, { recursive: true, force: true });
console.log(`[resume-verify-first] ${checks}/${checks} checks passed`);
