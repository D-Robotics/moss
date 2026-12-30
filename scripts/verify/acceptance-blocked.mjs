#!/usr/bin/env node
/**
 * Acceptance-harness degradation probe (offline).
 *
 * A missing or timed-out acceptance command is not a test failure: no agent
 * turn can install a tool or raise the harness budget. The engine used to spend
 * every repair turn re-running the same broken command; it now blocks the task
 * with a named reason (Claude hook exit-code semantics, Cursor hook timeouts).
 * The real CLI run is proven separately — this locks the classification and the
 * engine short-circuit.
 */
import assert from 'node:assert/strict';
import { AsyncResource } from 'node:async_hooks';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '../..');
const load = (relative) => import(pathToFileURL(path.join(root, relative)).href);
const { acceptanceShell, runAcceptanceCommandInWorkspace } = await load(
  'packages/core/dist/task/acceptance-command.js'
);
const { runTask, resumeTask, summarizeTaskRun } = await load(
  'packages/core/dist/task/task-engine.js'
);
const { persistedAcceptanceCommand, setPersistedAcceptanceCommand } = await load(
  'packages/core/dist/task/acceptance-authority.js'
);
const { recordGoalRun } = await load('packages/core/dist/task-runtime/goal-runs.js');
const { formatGoalRunRows } = await load('dist/cli/task-list.js');

let checks = 0;
const ok = (name) => {
  checks += 1;
  console.log(`[acceptance-blocked] ok ${name}`);
};

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-blocked-'));
const ws = path.join(tmp, 'ws');
await fs.mkdir(path.join(ws, '.git'), { recursive: true });
await fs.writeFile(path.join(ws, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');

// A zero exit describes the inputs the process loaded, not a later edit.
{
  const project = path.join(tmp, 'changing');
  await fs.mkdir(project);
  await fs.writeFile(path.join(project, 'dep.cjs'), 'module.exports = 1;');
  await fs.writeFile(
    path.join(project, 'verify.cjs'),
    [
      "const value = require('./dep.cjs');",
      "const fs = require('node:fs');",
      "if (fs.existsSync('change')) fs.writeFileSync('dep.cjs', 'module.exports = 2;');",
      "console.log(value === 1 ? '1/1 checks passed' : '1 check failed');",
      'process.exitCode = value === 1 ? 0 : 1;',
    ].join('\n')
  );
  await fs.writeFile(path.join(project, 'change'), '');
  const deps = { workspaceDir: project, runTurn: async () => 'ready', maxRepairAttempts: 2 };
  const drift = await runTask(deps, 'Check dependency', { acceptanceCommand: 'node verify.cjs' });
  assert.equal(drift.outcome, 'blocked');
  assert.equal(drift.snapshot.evidenceCount, 0);
  assert.equal(drift.snapshot.lastVerdict, undefined);
  assert.equal(drift.snapshot.attempt, 1);
  assert.equal(drift.snapshot.repairs.length, 0);
  assert.match(drift.blockedReason, /workspace/i);
  const failed = await runAcceptanceCommandInWorkspace(
    { command: 'node verify.cjs' },
    undefined,
    project
  );
  assert.equal(failed.passed, false);
  assert.equal(failed.failureKind, 'exit_nonzero');
  await fs.unlink(path.join(project, 'change'));
  await fs.writeFile(path.join(project, 'dep.cjs'), 'module.exports = 1;');
  const recovered = await resumeTask(
    { ...deps, runTurn: async () => assert.fail('unnecessary turn') },
    drift.snapshot.taskId
  );
  assert.equal(recovered.outcome, 'pass');
  assert.equal(recovered.turns, 0);
  ok('same-size dependency drift cannot certify a task and resume rechecks without a model turn');
  // run_tests has a separate tool path and can finalize the turn via on_pass.
  // A stale green must invalidate earlier tests_pass without claiming failure.
  const { runTestsTool } = await load('packages/tools/dist/harness-tools.js');
  const { listEvidenceRecords } = await load('packages/core/dist/task-runtime/artifacts.js');
  const { evaluateAcceptance } = await load('packages/contracts/dist/task.js');
  const taskId = drift.snapshot.taskId;
  const reported = [];
  const context = {
    workspaceDir: project,
    taskId,
    sessionKey: 'suite',
    abortSignal: new AbortController().signal,
    reportVerification: (_target, status) => reported.push(status),
  };
  const check = () => runTestsTool.executeStructured({ command: 'node verify.cjs' }, context);
  assert.equal((await check()).verification, 'passed');
  await fs.writeFile(path.join(project, 'change'), '');
  const stale = await check();
  assert.equal(stale.isError, true);
  assert.equal(stale.verification, 'blocked');
  assert.deepEqual(reported, ['passed', 'blocked']);
  const rows = await listEvidenceRecords(project);
  assert.equal(rows[0].source, 'run_tests');
  assert.equal(rows[0].result, 'inconclusive');
  assert.equal(rows[0].observed, undefined);
  const contract = { taskId, acceptanceCriteria: [{ metric: 'tests_pass', expected: '==true' }] };
  const verdict = evaluateAcceptance(contract, rows.reverse());
  assert.equal(verdict.criteriaResults[0].result, 'no-evidence');
  assert.notEqual(verdict.verdict, 'pass');
  assert.equal((await check()).verification, 'failed');
  assert.equal((await listEvidenceRecords(project))[0].result, 'inconclusive');
  await fs.unlink(path.join(project, 'change'));
  assert.equal((await check()).verification, 'failed');
  assert.equal((await listEvidenceRecords(project))[0].observed, false);
  ok('run_tests refuses stale success and supersedes previous PASS with an unknown result');
}

// Exercise the Git inventory too. Include tracked and new source, skip generated output.
{
  const { captureAcceptanceInputs } = await load('packages/core/dist/task/acceptance-inputs.js');
  const { runProcess } = await load('packages/foundation/dist/utils/run-process.js');
  const repo = path.join(tmp, 'repo');
  await fs.mkdir(repo);
  await runProcess('git', { cwd: repo, args: ['init', '-q'] });
  await fs.writeFile(path.join(repo, '.gitignore'), 'out/\n');
  await fs.writeFile(path.join(repo, 'tracked.js'), 'a');
  await runProcess('git', { cwd: repo, args: ['add', 'tracked.js'] });
  await fs.writeFile(path.join(repo, 'draft.js'), 'b');
  await fs.mkdir(path.join(repo, 'out'));
  await fs.writeFile(path.join(repo, 'out', 'result'), 'old');
  const unchanged = await captureAcceptanceInputs(repo);
  await fs.writeFile(path.join(repo, 'out', 'result'), 'new');
  assert.equal(await unchanged(), true);
  await fs.rename(path.join(repo, 'draft.js'), path.join(repo, 'renamed.js'));
  assert.equal(await unchanged(), false);
  const next = await captureAcceptanceInputs(repo);
  await fs.unlink(path.join(repo, 'tracked.js'));
  assert.equal(await next(), false);
  ok('Git inputs include untracked code, detect renames/deletions and skip ignored reports');
}

const pass = await runAcceptanceCommandInWorkspace({ command: 'true' }, undefined, ws);
assert.equal(pass.passed, true);
assert.equal(pass.failureKind, undefined);
const nonzero = await runAcceptanceCommandInWorkspace({ command: 'exit 3' }, undefined, ws);
assert.equal(nonzero.passed, false);
assert.equal(nonzero.exitCode, 3);
assert.equal(nonzero.failureKind, 'exit_nonzero');
ok('a plain non-zero exit stays an ordinary failure (repair can help)');

// Log filters must not turn an upstream failure into an acceptance receipt.
if (process.platform !== 'win32') {
  const project = await fs.mkdtemp(path.join(tmp, 'pipeline-'));
  const check = (command) => runAcceptanceCommandInWorkspace({ command }, undefined, project);
  const filtered = await check('(printf x; exit 23) | tee report.log');
  assert.equal(filtered.passed, false);
  assert.equal(filtered.exitCode, 23);
  assert.equal(filtered.failureKind, 'exit_nonzero');
  assert.equal(await fs.readFile(path.join(project, 'report.log'), 'utf8'), 'x');
  assert.equal((await check('true | (exit 7) | cat')).exitCode, 7);
  assert.equal((await check('(exit 23) | (exit 42) | cat')).exitCode, 42);
  assert.equal((await check("printf '%s' 'left|right' | cat")).tail, 'left|right');
  assert.equal((await check('(exit 23) | cat || true')).passed, true);
  const phases = [];
  const unavailable = await runTask(
    {
      workspaceDir: project,
      maxRepairAttempts: 1,
      runTurn: async (_, phase) => {
        phases.push(phase);
        return '';
      },
    },
    'check the pipeline',
    { acceptanceCommand: 'definitely-no-such-test-bin | cat' }
  );
  assert.equal(unavailable.outcome, 'blocked');
  assert.equal(phases.includes('repairing'), false);
  ok('local pipelines keep failures and unavailable checks without retrying the command');
}
{
  const command = 'check "file name" | filter';
  assert.deepEqual(acceptanceShell(command, 'win32').args, ['/d', '/s', '/c', `"${command}"`]);
  const host = await runAcceptanceCommandInWorkspace(
    { command, location: 'board' },
    undefined,
    ws,
    async (spec) => {
      assert.equal(spec.command, command);
      return { passed: true, exitCode: 0, tail: 'host', timedOut: false, endedAt: Date.now() };
    }
  );
  assert.equal(host.tail, 'host');
  ok('Windows quoting and host-owned pipeline execution are preserved');
}

const missing = await runAcceptanceCommandInWorkspace(
  { command: 'definitely-not-a-real-binary-xyz --version' },
  undefined,
  ws
);
assert.equal(missing.passed, false);
assert.equal(missing.exitCode, 127);
assert.equal(missing.failureKind, 'command_unavailable');
const slow = await runAcceptanceCommandInWorkspace(
  { command: 'sleep 5', timeoutMs: 250 },
  undefined,
  ws
);
assert.equal(slow.passed, false);
assert.equal(slow.timedOut, true);
assert.equal(slow.failureKind, 'timeout');
ok('missing command (127) and timeout are classified as harness failures');

for (const [error, expected] of [
  [{ code: 'ENOENT' }, 'command_unavailable'],
  [{ timedOut: true }, 'timeout'],
]) {
  const result = await runAcceptanceCommandInWorkspace(
    { command: 'check' },
    undefined,
    ws,
    async () => {
      throw Object.assign(new Error('host process failed'), error);
    }
  );
  assert.equal(result.failureKind, expected);
}
const cancelled = new AbortController();
cancelled.abort();
await assert.rejects(
  runAcceptanceCommandInWorkspace({ command: 'check' }, cancelled.signal, ws, async () => {
    assert.fail('cancelled verification invoked the host');
  }),
  { name: 'AbortError' }
);
ok('host spawn failures block and cancellation never starts a command');

const calls = [];
const phases = [];
const blockedResult = await runTask(
  {
    workspaceDir: ws,
    runTurn: async (prompt, phase) => {
      calls.push(phase);
      return 'done looking';
    },
    verdictProvider: {
      source: 'command',
      evaluate: async (taskId) => ({
        taskId,
        passed: false,
        source: 'command',
        detail: 'acceptance command is unavailable (exit 127)\ncommand not found',
        blocked: {
          kind: 'acceptance_command_unavailable',
          detail: 'acceptance command is unavailable (exit 127) — install it or correct --accept',
        },
      }),
    },
    maxRepairAttempts: 3,
    onProgress: (progress) => phases.push(progress.phase),
  },
  'write a file'
);
assert.equal(blockedResult.outcome, 'blocked');
assert.equal(blockedResult.snapshot.phase, 'blocked');
assert.match(blockedResult.snapshot.blockedReason ?? '', /acceptance command is unavailable/);
assert.equal(calls.filter((phase) => phase === 'repairing').length, 0, 'no repair turn was spent');
assert.ok(!phases.includes('repairing'));
ok('the engine blocks instead of burning repair turns on a broken harness');

const snapshots = blockedResult.snapshot;
assert.ok(blockedResult.timeline.includes('Blocked') || blockedResult.timeline.includes('阻塞'));
ok('the timeline names the blocked state');

// Contrast: an ordinary failing verdict still spends a repair turn, so the
// blocked path above is a real short-circuit and not a disabled repair loop.
const repairCalls = [];
const failing = await runTask(
  {
    workspaceDir: ws,
    runTurn: async (prompt, phase) => {
      repairCalls.push(phase);
      return 'tried';
    },
    verdictProvider: {
      source: 'command',
      evaluate: async (taskId) => ({
        taskId,
        passed: false,
        source: 'command',
        detail: 'acceptance command failed (exit 1)\nassertion failed',
      }),
    },
    maxRepairAttempts: 1,
  },
  'write another file'
);
assert.equal(failing.outcome, 'fail');
assert.ok(repairCalls.includes('repairing'), 'a genuine failure still gets repaired');
ok('an ordinary failure still enters repair (the short-circuit is specific)');

// The blocked reason tells the user to correct the oracle and resume. That must
// actually work: `resumeTask(..., {acceptanceCommand})` records an auditable
// note and the next verdict uses the new command (B98 closes B97's loop).
const resumed = await resumeTask(
  {
    workspaceDir: ws,
    runTurn: async () => 'wrote blocked.txt',
  },
  blockedResult.snapshot.taskId,
  { acceptanceCommand: 'true' }
);
assert.equal(resumed.outcome, 'pass');
assert.equal(resumed.snapshot.phase, 'accepted');
assert.equal(resumed.blockedReason, undefined);
assert.equal(await persistedAcceptanceCommand(ws, blockedResult.snapshot.taskId), 'true');
ok('resume --accept replaces the persisted oracle and the task can pass');
assert.ok(resumed.timeline.includes('Acceptance command updated'), resumed.timeline);
ok('the timeline shows the oracle correction instead of an anonymous note');

const again = await resumeTask(
  {
    workspaceDir: ws,
    runTurn: async () => 'should not run',
  },
  blockedResult.snapshot.taskId
).then(
  () => 'resumed',
  (err) => String(err instanceof Error ? err.message : err)
);
assert.match(String(again), /already accepted/);
ok('the original command stays in history while the accepted task is closed');

const row = await recordGoalRun(ws, {
  taskId: snapshots.taskId,
  goal: 'write a file',
  phase: snapshots.phase,
  outcome: blockedResult.outcome,
  attempts: snapshots.attempt,
  repairs: snapshots.repairs.length,
  turns: blockedResult.turns,
  startedAt: Date.now() - 2_000,
  blockedReason: snapshots.blockedReason,
});
const table = formatGoalRunRows([row], { limit: 5 });
assert.ok(table.some((line) => line.includes('blocked')));
assert.ok(
  table.some((line) => line.includes('↳') && line.includes('acceptance command is unavailable'))
);
ok('the goal rollup carries the blocked reason into `moss task list`');

const { verifyTaskOnce } = await load('dist/cli/commands/task-verify.js');
const { taskAcceptanceTool, taskDefineTool } = await load('packages/tools/dist/task-tools.js');
const { recordEvidenceTool } = await load('packages/tools/dist/evidence-tools.js');
const {
  appendTaskEvent,
  getTaskStateSnapshot,
  listTaskEvents,
  createDraftTask,
  listAcceptanceVerdicts,
} = await load('packages/core/dist/task/task-store.js');
const { createAcceptanceCompletionGate, evaluateAcceptanceCompletionGate } = await load(
  'packages/core/dist/loop-hooks/acceptance-completion-gate.js'
);
const { createCommandVerdictProvider, createTaskVerdictProvider, evaluateContractAcceptance } =
  await load('packages/core/dist/task/verdict.js');

// A one-off command may differ from the saved oracle. Each side of the
// executor must see one coherent history and the second read must be fresh.
{
  const { taskId } = await createDraftTask(ws, 'command history', { acceptanceCommand: 'saved' });
  const { createContractVerdictProvider } = await load('packages/core/dist/task/verdict.js');
  const superseded = { name: 'TaskExecutionSupersededError' };
  await assert.rejects(evaluateContractAcceptance(ws, taskId), superseded);
  await assert.rejects(createContractVerdictProvider(ws).evaluate(taskId), superseded);
  await assert.rejects(
    createTaskVerdictProvider({ workspaceDir: ws }).evaluate(taskId),
    superseded
  );
  assert.deepEqual(await listAcceptanceVerdicts(ws, taskId), []);
  ok('contract-only SDK checks cannot replace a saved command');
  const reads = [0, 0];
  const evidenceReads = [0, 0];
  let side = 0;
  const provider = createCommandVerdictProvider('once', {
    workspaceDir: ws,
    location: 'board',
    async acceptanceExecutor() {
      side = 1;
      return { passed: false, exitCode: 127, timedOut: false, tail: '', endedAt: Date.now() };
    },
  });
  const read = fs.readFile;
  try {
    fs.readFile = (file, ...args) => {
      if (path.basename(String(file)) === 'task-events.jsonl') reads[side]++;
      if (path.basename(String(file)) === 'evidence.jsonl') evidenceReads[side]++;
      return read(file, ...args);
    };
    assert.equal((await provider.evaluate(taskId)).blocked?.kind, 'acceptance_command_unavailable');
  } finally {
    fs.readFile = read;
  }
  assert.deepEqual(reads, [1, 1]);
  assert.deepEqual(
    evidenceReads,
    [1, 0],
    'preflight checks storage, command recheck only needs history'
  );
  const interrupted = createCommandVerdictProvider('saved', {
    workspaceDir: ws,
    location: 'board',
    async acceptanceExecutor() {
      await appendTaskEvent(ws, taskId, 'replanning_started');
      return { passed: true, exitCode: 0, timedOut: false, tail: '', endedAt: Date.now() };
    },
  });
  await assert.rejects(interrupted.evaluate(taskId), /current plan is required/);
  await assert.rejects(provider.evaluate(taskId), /current plan is required/);
  ok('command checks replay once on either side and reject replanning during execution');
}

// A matching revision number and command text do not prove the same check
// is still running. Neither a completed replan nor a restored command may
// commit a result dispatched before the change.
for (const change of ['missing', 'replan', 'restore', 'progress', 'standalone']) {
  const workspaceDir = await fs.mkdtemp(path.join(tmp, 'authority-'));
  const taskId =
    change === 'standalone'
      ? 'once'
      : (await createDraftTask(workspaceDir, 'dispatch', { acceptanceCommand: 'saved' })).taskId;
  const provider = createTaskVerdictProvider({
    workspaceDir,
    command: 'saved',
    location: 'board',
    async acceptanceExecutor() {
      if (change === 'missing') {
        const file = path.join(workspaceDir, '.moss', 'tasks.jsonl');
        await fs.rename(file, file + '.saved');
      } else if (change === 'replan') {
        await appendTaskEvent(workspaceDir, taskId, 'replanning_started');
        await appendTaskEvent(workspaceDir, taskId, 'plan_ready');
        await appendTaskEvent(workspaceDir, taskId, 'execution_started');
      } else if (change === 'restore') {
        await setPersistedAcceptanceCommand(workspaceDir, taskId, 'other');
        await setPersistedAcceptanceCommand(workspaceDir, taskId, 'saved');
      } else if (change === 'progress') {
        await appendTaskEvent(workspaceDir, taskId, 'note', { kind: 'progress' });
      }
      return { passed: true, exitCode: 0, timedOut: false, tail: '', endedAt: Date.now() };
    },
  });
  const valid = change === 'progress' || change === 'standalone';
  if (valid) assert.equal((await provider.evaluate(taskId)).passed, true);
  else await assert.rejects(provider.evaluate(taskId), { name: 'TaskExecutionSupersededError' });
  assert.equal((await listAcceptanceVerdicts(workspaceDir, taskId)).length, valid ? 1 : 0);
  const state = await getTaskStateSnapshot(workspaceDir, taskId);
  assert.equal(state?.phase === 'accepted', change === 'progress');
  if (!valid) assert.equal(state?.evidenceCount ?? 0, 0);
  if (change === 'replan' || change === 'restore') {
    const fresh = createTaskVerdictProvider({
      workspaceDir,
      command: 'saved',
      location: 'board',
      async acceptanceExecutor() {
        return { passed: true, exitCode: 0, timedOut: false, tail: '', endedAt: Date.now() };
      },
    });
    assert.equal((await fresh.evaluate(taskId)).passed, true);
    assert.equal((await getTaskStateSnapshot(workspaceDir, taskId)).phase, 'accepted');
    assert.equal((await listAcceptanceVerdicts(workspaceDir, taskId)).length, 1);
  }
}
ok('only the dispatching plan, command and contract may record the result');

// Queue another writer while the evidence lock is held. An ordinary note
// preserves authority. Even replacing a command with itself starts a new check.
for (const change of ['replace', 'same', 'progress']) {
  const workspaceDir = await fs.mkdtemp(path.join(tmp, 'commit-authority-'));
  const { taskId } = await createDraftTask(workspaceDir, 'commit', { acceptanceCommand: 'saved' });
  const provider = createTaskVerdictProvider({
    workspaceDir,
    command: 'once',
    location: 'board',
    acceptanceExecutor: async () => ({
      passed: true,
      exitCode: 0,
      timedOut: false,
      tail: 'once',
      endedAt: Date.now(),
    }),
  });
  const writer = new AsyncResource('independent-writer');
  const append = fs.appendFile;
  const next = change === 'replace' ? 'new' : 'saved';
  let update;
  try {
    fs.appendFile = async (file, ...args) => {
      await append(file, ...args);
      if (path.basename(String(file)) === 'evidence.jsonl') {
        update = writer.runInAsyncScope(() =>
          change === 'progress'
            ? appendTaskEvent(workspaceDir, taskId, 'note', { kind: 'progress' })
            : setPersistedAcceptanceCommand(workspaceDir, taskId, next)
        );
      }
    };
    const result = provider.evaluate(taskId);
    if (change === 'progress') assert.equal((await result).passed, true);
    else await assert.rejects(result, { name: 'TaskExecutionSupersededError' });
  } finally {
    fs.appendFile = append;
    await update;
    writer.emitDestroy();
  }
  assert.ok(update);
  assert.equal(await persistedAcceptanceCommand(workspaceDir, taskId), next);
  const current = await getTaskStateSnapshot(workspaceDir, taskId);
  assert.equal(current.evidenceCount, 1, 'the measurement belongs to history');
  assert.equal(current.phase === 'accepted', change === 'progress');
  assert.equal(
    (await listAcceptanceVerdicts(workspaceDir, taskId)).length,
    change === 'progress' ? 1 : 0
  );
}
ok('a replacement queued during evidence recording retires the old check before commit');

// Once the PASS append starts, queued writers must see the settled lifecycle.
// This also covers the contract audit and command row belonging to one check.
{
  const { appendTaskRecord, listTaskRecords } = await load(
    'packages/core/dist/task-runtime/artifacts.js'
  );
  for (const change of ['command', 'replan', 'contract']) {
    const workspaceDir = await fs.mkdtemp(path.join(tmp, 'settle-authority-'));
    const draft = await createDraftTask(workspaceDir, 'original', { acceptanceCommand: 'saved' });
    const { taskId } = draft;
    const task = { ...draft, acceptanceCriteria: [{ metric: 'quality', expected: '>=30' }] };
    await appendTaskRecord(workspaceDir, task);
    const writer = new AsyncResource('independent-writer');
    const append = fs.appendFile;
    const provider = createTaskVerdictProvider({
      workspaceDir,
      command: 'saved',
      location: 'board',
      acceptanceExecutor: async () => ({
        passed: true,
        exitCode: 0,
        timedOut: false,
        tail: 'ok',
        endedAt: Date.now(),
      }),
    });
    let update;
    try {
      fs.appendFile = async (file, ...args) => {
        await append(file, ...args);
        if (
          path.basename(String(file)) !== 'acceptance.jsonl' ||
          JSON.parse(args[0]).verdict !== 'pass'
        )
          return;
        update = writer
          .runInAsyncScope(() => {
            if (change === 'contract')
              return appendTaskRecord(workspaceDir, { ...task, goal: 'new' });
            if (change === 'replan')
              return appendTaskEvent(workspaceDir, taskId, 'replanning_started');
            return setPersistedAcceptanceCommand(workspaceDir, taskId, 'new');
          })
          .then(
            () => 'changed',
            (error) => error.code
          );
      };
      assert.equal((await provider.evaluate(taskId)).passed, true);
    } finally {
      fs.appendFile = append;
      writer.emitDestroy();
    }
    assert.equal(await update, 'EXECUTION_STATE_INVALID', change);
    assert.equal(await persistedAcceptanceCommand(workspaceDir, taskId), 'saved');
    assert.equal((await listTaskRecords(workspaceDir))[0].goal, 'original');
    assert.equal((await getTaskStateSnapshot(workspaceDir, taskId)).phase, 'accepted');
    assert.deepEqual(
      (await listAcceptanceVerdicts(workspaceDir, taskId)).map((row) => row.verdict),
      ['fail', 'pass']
    );
  }
  ok('PASS publishes the contract, command and lifecycle before releasing queued writers');
}

// A bound engine check must not silently become a one-off override when
// the saved command changes between verification_started and dispatch.
for (const withCommand of [true, false]) {
  const workspaceDir = await fs.mkdtemp(path.join(tmp, 'predispatch-'));
  let change;
  let calls = 0;
  const result = await runTask(
    {
      workspaceDir,
      async runTurn(_prompt, phase, { taskId }) {
        if (withCommand || phase !== 'planning') return 'ready';
        const criterion = { metric: 'quality', expected: '>=30' };
        const ctx = { workspaceDir, taskId };
        await taskDefineTool.execute(
          { goal: 'bound check', acceptance_criteria: [criterion] },
          ctx
        );
        return recordEvidenceTool.execute({ ...criterion, observed: 31, source: 'probe' }, ctx);
      },
      onProgress({ phase, taskId }) {
        if (phase === 'verifying')
          change = setPersistedAcceptanceCommand(workspaceDir, taskId, 'new');
      },
      acceptanceExecutor: async () => {
        calls++;
        return { passed: true, exitCode: 0, timedOut: false, tail: 'old', endedAt: Date.now() };
      },
    },
    'bound check',
    withCommand ? { acceptanceCommand: 'old' } : {}
  );
  assert.equal(await change, 'new');
  assert.equal(calls, 0);
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.snapshot.evidenceCount, withCommand ? 0 : 1);
  assert.deepEqual(await listAcceptanceVerdicts(workspaceDir, result.snapshot.taskId), []);
}
ok('bound checks cannot override a replaced or newly added command');

// Stop events at dispatch must win even before the executor receives control.
for (const type of ['task_abandoned', 'task_failed', 'blocked_on_user']) {
  const workspaceDir = await fs.mkdtemp(path.join(tmp, 'stopped-'));
  let change;
  let calls = 0;
  const result = await runTask(
    {
      workspaceDir,
      runTurn: async () => 'ready',
      onProgress({ phase, taskId }) {
        if (phase === 'verifying')
          change = appendTaskEvent(workspaceDir, taskId, type, {
            detail: 'aborted',
            reason: 'stop',
          });
      },
      async acceptanceExecutor() {
        calls++;
        return { passed: true, exitCode: 0, timedOut: false, tail: 'old', endedAt: Date.now() };
      },
    },
    'stopped verification',
    { acceptanceCommand: 'check' }
  );
  assert.equal((await change).type, type);
  assert.equal(calls, 0);
  assert.notEqual(result.outcome, 'pass');
  assert.deepEqual(await listAcceptanceVerdicts(workspaceDir, result.snapshot.taskId), []);
}
ok('a stopped task cannot accidentally reopen before command dispatch');

// Same-revision redefinition and lifecycle changes retire an old check.
// Starting a fresh check after a failure remains legal.
for (const change of ['contract', 'task_failed', 'task_abandoned', 'blocked_on_user']) {
  const workspaceDir = await fs.mkdtemp(path.join(tmp, 'dispatch-control-'));
  const { taskId } = await createDraftTask(workspaceDir, 'original', {
    acceptanceCommand: 'check',
  });
  await appendTaskEvent(workspaceDir, taskId, 'execution_started');
  const provider = createTaskVerdictProvider({
    workspaceDir,
    command: 'check',
    bound: true,
    async acceptanceExecutor() {
      if (change === 'contract') {
        const reply = await taskDefineTool.execute(
          { goal: 'new goal', acceptance_criteria: [{ metric: 'quality', expected: '>=99' }] },
          { workspaceDir, taskId }
        );
        assert.doesNotMatch(reply, /^Error:/);
      } else
        await appendTaskEvent(workspaceDir, taskId, change, {
          detail: 'aborted',
          reason: 'paused',
        });
      return { passed: true, exitCode: 0, timedOut: false, tail: 'ok', endedAt: Date.now() };
    },
  });
  await assert.rejects(provider.evaluate(taskId), { name: 'TaskExecutionSupersededError' });
  assert.deepEqual(await listAcceptanceVerdicts(workspaceDir, taskId), []);
  assert.notEqual((await getTaskStateSnapshot(workspaceDir, taskId)).phase, 'accepted');
}
ok('an in-flight check cannot reopen a stopped task or accept a redefined contract');

// A newer observation for this task can arrive between measurement and
// publication. A different task in the same workspace must not invalidate it.
for (const sameTask of [true, false]) {
  const workspaceDir = await fs.mkdtemp(path.join(tmp, 'latest-observation-'));
  const { appendEvidenceRecord, appendTaskRecord } = await load(
    'packages/core/dist/task-runtime/artifacts.js'
  );
  const draft = await createDraftTask(workspaceDir, 'quality');
  const { taskId } = draft;
  const other = (await createDraftTask(workspaceDir, 'other')).taskId;
  await appendTaskRecord(workspaceDir, {
    ...draft,
    acceptanceCriteria: [{ metric: 'quality', expected: '>=30' }],
  });
  const evidence = {
    taskId,
    metric: 'quality',
    expected: '>=30',
    observed: 31,
    source: 'probe',
    timestamp: 1,
    evidenceId: 'first',
    result: 'pass',
  };
  await appendEvidenceRecord(workspaceDir, evidence);
  const provider = createTaskVerdictProvider({ workspaceDir, bound: true });
  const writer = new AsyncResource('new-observation');
  const read = fs.readFile;
  const historyReads = { 'tasks.jsonl': 0, 'task-events.jsonl': 0 };
  let update;
  try {
    fs.readFile = async (file, ...args) => {
      const content = await read(file, ...args);
      const name = path.basename(String(file));
      if (Object.hasOwn(historyReads, name)) historyReads[name]++;
      if (!update && path.basename(String(file)) === 'evidence.jsonl')
        update = writer.runInAsyncScope(() =>
          appendEvidenceRecord(workspaceDir, {
            ...evidence,
            taskId: sameTask ? taskId : other,
            evidenceId: 'second',
            timestamp: 2,
            observed: 1,
            result: 'fail',
          })
        );
      return content;
    };
    const result = provider.evaluate(taskId);
    if (sameTask) await assert.rejects(result, { name: 'TaskExecutionSupersededError' });
    else assert.equal((await result).passed, true);
  } finally {
    fs.readFile = read;
    await update;
    writer.emitDestroy();
  }
  assert.ok(update);
  const state = await getTaskStateSnapshot(workspaceDir, taskId);
  assert.equal(state.phase === 'accepted', !sameTask);
  if (sameTask) {
    assert.deepEqual(await listAcceptanceVerdicts(workspaceDir, taskId), []);
    assert.equal((await provider.evaluate(taskId)).passed, false);
  } else {
    // Preflight, concurrent writer, settlement and durable readback. Each
    // lifecycle event within settlement should reuse the locked snapshot.
    for (const count of Object.values(historyReads))
      assert.ok(count <= 4, JSON.stringify(historyReads));
  }
}
ok('newer task evidence supersedes a pending contract verdict without blocking unrelated tasks');

// Rechecking an accepted task must establish a new lifecycle even if it
// passes again. Otherwise the previous evaluation can still publish a FAIL.
{
  const workspaceDir = await fs.mkdtemp(path.join(tmp, 'parallel-recheck-'));
  const { taskId } = await createDraftTask(workspaceDir, 'quality', { acceptanceCommand: 'check' });
  const evaluate = (acceptanceExecutor) =>
    createTaskVerdictProvider({
      workspaceDir,
      command: 'check',
      location: 'board',
      bound: true,
      acceptanceExecutor,
    }).evaluate(taskId);
  const pass = async () => ({
    passed: true,
    exitCode: 0,
    timedOut: false,
    tail: 'ok',
    endedAt: Date.now(),
  });
  await evaluate(pass);
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const late = evaluate(async () => {
    started.resolve();
    await finish.promise;
    return { passed: false, exitCode: 1, timedOut: false, tail: 'late', endedAt: Date.now() };
  });
  await started.promise;
  try {
    assert.equal((await evaluate(pass)).passed, true);
  } finally {
    finish.resolve();
  }
  await assert.rejects(late, { name: 'TaskExecutionSupersededError' });
  const latest = await getTaskStateSnapshot(workspaceDir, taskId);
  assert.equal(latest.phase, 'accepted');
  assert.equal(latest.lastVerdict.verdict, 'pass');
  assert.equal(latest.evidenceCount, 2);
}
ok('a successful recheck retires older attempts even on an already accepted task');

// An accepted event alone cannot restore a lost task journal.
{
  const workspaceDir = await fs.mkdtemp(path.join(tmp, 'lost-contract-'));
  const { taskId } = await createDraftTask(workspaceDir, 'interrupted settlement');
  const file = path.join(workspaceDir, '.moss', 'tasks.jsonl');
  const provider = createTaskVerdictProvider({
    workspaceDir,
    command: 'check',
    location: 'board',
    async acceptanceExecutor() {
      return { passed: true, exitCode: 0, timedOut: false, tail: '', endedAt: Date.now() };
    },
  });
  const read = fs.readFile;
  let moved = false;
  try {
    fs.readFile = async (name, ...args) => {
      const value = await read(name, ...args);
      if (
        !moved &&
        path.basename(String(name)) === 'task-events.jsonl' &&
        String(value)
          .trim()
          .split('\n')
          .some((line) => JSON.parse(line).type === 'acceptance_pass')
      ) {
        await fs.rename(file, file + '.saved');
        moved = true;
      }
      return value;
    };
    await assert.rejects(provider.evaluate(taskId), /Acceptance was not committed/);
  } finally {
    fs.readFile = read;
  }
  assert.equal(moved, true);
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  ok('a missing contract cannot attest PASS or be recreated by compensation');
}

// A tool inside runTask must not reconstruct a different local authority.
{
  const observed = [];
  const outcome = await runTask(
    {
      workspaceDir: ws,
      verdictProvider: {
        source: 'command',
        async evaluate(id) {
          observed.push('authority');
          return {
            taskId: id,
            source: 'command',
            passed: false,
            detail: 'offline',
            blocked: { kind: 'acceptance_timeout', detail: 'offline' },
          };
        },
      },
      async runTurn(_prompt, _phase, binding) {
        return taskAcceptanceTool.execute(
          {},
          {
            workspaceDir: ws,
            taskId: binding.taskId,
            acceptanceExecutor: async () => {
              observed.push('wrong host');
              return { passed: true, exitCode: 0, timedOut: false, tail: '', endedAt: Date.now() };
            },
          }
        );
      },
    },
    'bound check',
    { acceptanceCommand: 'probe' }
  );
  assert.deepEqual(observed, ['authority']);
  assert.equal(outcome.outcome, 'blocked');
  ok('task_acceptance retains the engine verdict provider and cannot certify using another host');
}

{
  const { inAcceptanceScope } = await load('packages/core/dist/task/acceptance-commit-scope.js');
  let receipt;
  const result = await runTask(
    {
      workspaceDir: ws,
      verdictProvider: {
        source: 'command',
        async evaluate(taskId) {
          return { taskId, source: 'command', passed: true, detail: 'custom pass' };
        },
      },
      async runTurn(_prompt, _phase, { taskId }) {
        receipt = await inAcceptanceScope(ws, () =>
          taskAcceptanceTool.execute({}, { workspaceDir: ws, taskId })
        );
        return receipt.value;
      },
    },
    'single settlement',
    { acceptanceCommand: 'bound' }
  );
  assert.equal(result.outcome, 'pass');
  assert.equal(
    receipt.committed?.detail,
    'custom pass',
    'stop the batch on a persisted custom verdict'
  );
}

for (const throughTool of [false, true]) {
  const stale = await runTask(
    {
      workspaceDir: ws,
      verdictProvider: {
        source: 'command',
        async evaluate(taskId) {
          await setPersistedAcceptanceCommand(ws, taskId, 'replacement');
          return { taskId, source: 'command', passed: true, detail: 'old check' };
        },
      },
      async runTurn(_prompt, _phase, binding) {
        return throughTool
          ? taskAcceptanceTool.execute({}, { workspaceDir: ws, taskId: binding.taskId })
          : 'implemented';
      },
    },
    'changed authority',
    { acceptanceCommand: 'original' }
  );
  assert.equal(stale.outcome, 'blocked', 'a replaced custom command must never be accepted');
  ok(
    'custom provider cannot accept a superseded command ' +
      (throughTool ? 'through the tool' : 'in the engine')
  );
}

// A command correction is an append-only note, not a task revision.
{
  let id;
  const stale = await runTask(
    {
      workspaceDir: ws,
      async runTurn(_prompt, _phase, binding) {
        id = binding.taskId;
        return 'implemented';
      },
      async acceptanceExecutor() {
        await setPersistedAcceptanceCommand(ws, id, 'corrected');
        return { passed: true, exitCode: 0, timedOut: false, tail: '', endedAt: Date.now() };
      },
    },
    'stale command',
    { acceptanceCommand: 'original' }
  );
  assert.equal(stale.outcome, 'blocked');
  assert.ok(!(await listTaskEvents(ws, id)).some((e) => e.type === 'acceptance_pass'));
  ok('an old in-flight command cannot settle a corrected oracle');
}

// A failed task_acceptance belongs to the repair loop, not an immediate second attempt.
{
  let calls = 0;
  const failedOnce = await runTask(
    {
      workspaceDir: ws,
      maxRepairAttempts: 0,
      acceptanceExecutor: async () => {
        const passed = ++calls > 1;
        return { passed, exitCode: passed ? 0 : 1, timedOut: false, tail: '', endedAt: Date.now() };
      },
      runTurn: async (_prompt, _phase, binding) =>
        taskAcceptanceTool.execute({}, { workspaceDir: ws, taskId: binding.taskId }),
    },
    'check once',
    { acceptanceCommand: 'one-check' }
  );
  assert.equal(calls, 1, 'a failed check cannot turn green through automatic retries');
  assert.equal(failedOnce.outcome, 'fail');
  ok('one failed task_acceptance enters repair once');

  const recovered = await resumeTask(
    {
      workspaceDir: ws,
      maxRepairAttempts: 1,
      acceptanceExecutor: async () => {
        const passed = ++calls === 3;
        return {
          passed,
          exitCode: passed ? 0 : 1,
          timedOut: false,
          tail: passed ? 'fixed receipt' : 'old receipt mismatch',
          endedAt: Date.now(),
        };
      },
      runTurn: async (_prompt, phase, binding) => {
        assert.equal(phase, 'repairing');
        return taskAcceptanceTool.execute({}, { workspaceDir: ws, taskId: binding.taskId });
      },
    },
    failedOnce.snapshot.taskId
  );
  assert.equal(calls, 3);
  assert.equal(recovered.outcome, 'pass');
  assert.match(recovered.verdictDetail, /fixed receipt/);
  assert.doesNotMatch(
    summarizeTaskRun(recovered).split('Timeline (tail):')[0],
    /old receipt mismatch/
  );
  assert.equal(recovered.failureDetail, undefined);
  ok('acceptance inside repair supersedes the earlier failed verdict in the run summary');
}

// Fork the same accepted history for each recheck, including the original blocked attempt.
const { taskId } = resumed.snapshot;
const before = await getTaskStateSnapshot(ws, taskId);
await Promise.all(
  [126, 127, 'timeout', 1, 0].map(async (exit) => {
    const workspace = path.join(tmp, 'recheck-' + exit);
    await fs.cp(ws, workspace, { recursive: true });
    const result = await verifyTaskOnce(workspace, {
      taskId,
      ...(exit === 'timeout'
        ? {
            verdictProvider: createTaskVerdictProvider({
              workspaceDir: workspace,
              command: 'slow',
              acceptanceExecutor: async () => ({
                passed: false,
                exitCode: 1,
                timedOut: true,
                tail: 'deadline',
                endedAt: Date.now(),
              }),
            }),
          }
        : { command: 'exit ' + exit }),
    });
    const after = await getTaskStateSnapshot(workspace, taskId);
    const blocked = exit === 126 || exit === 127 || exit === 'timeout';
    const events = await listTaskEvents(workspace, taskId);
    assert.equal(
      after.phase,
      blocked ? 'blocked' : exit === 1 ? 'diagnosing' : 'accepted',
      result.summary
    );
    assert.equal(result.exitCode, exit === 0 ? 0 : 1);
    assert.equal(events.filter((e) => e.type === 'acceptance_fail').length, exit === 1 ? 1 : 0);
    assert.equal(events.filter((e) => e.data?.kind === 'regression').length, exit === 1 ? 1 : 0);
    assert.equal(events.filter((e) => e.type === 'acceptance_pass').length, exit === 0 ? 2 : 1);
    if (blocked) {
      assert.match(result.summary, /BLOCKED/);
      assert.equal(after.contractStatus, 'active');
      assert.equal(after.lastVerdict, undefined);
      assert.deepEqual(await listAcceptanceVerdicts(workspace, taskId), [before.lastVerdict]);
      assert.equal(after.evidenceCount, before.evidenceCount);
      if (exit === 126) {
        const fixed = await resumeTask(
          { workspaceDir: workspace, runTurn: async () => 'ready' },
          taskId,
          { acceptanceCommand: 'exit 0' }
        );
        assert.equal(fixed.outcome, 'pass');
        assert.equal(await persistedAcceptanceCommand(workspace, taskId), 'exit 0');
      }
      if (exit !== 127) return;
      const { TaskRuntime } = await load('packages/core/dist/task-runtime/runtime.js');
      const runtime = new TaskRuntime({ workspaceDir: workspace });
      await runtime.refresh();
      assert.equal(runtime.taskDetail(taskId).summary.state, 'BLOCKED');
      assert.equal(runtime.taskDetail(taskId).acceptance, undefined);
      assert.equal((await verifyTaskOnce(workspace, { taskId })).exitCode, 0);
      assert.equal((await getTaskStateSnapshot(workspace, taskId)).phase, 'accepted');
    }
  })
);

ok(
  'reverification distinguishes unavailable, timeout, regression and pass without corrupting audit rows'
);

for (const exit of [126, 127, 'timeout']) {
  const { taskId } = await createDraftTask(ws, 'tool ' + exit, { acceptanceCommand: 'check' });
  const output = await taskAcceptanceTool.execute(
    { task_id: taskId },
    {
      workspaceDir: ws,
      acceptanceExecutor: async () => ({
        passed: false,
        exitCode: exit === 'timeout' ? 1 : exit,
        timedOut: exit === 'timeout',
        tail: 'no output',
        endedAt: Date.now(),
      }),
    }
  );
  const after = await getTaskStateSnapshot(ws, taskId);
  assert.match(output, /BLOCKED/);
  assert.equal(after.phase, 'blocked');
  assert.equal(after.lastVerdict, undefined);
  assert.equal(after.evidenceCount, 0);
  assert.deepEqual(
    (await listTaskEvents(ws, taskId))
      .filter((e) => ['acceptance_fail', 'blocked_on_user'].includes(e.type))
      .map((e) => e.type),
    ['blocked_on_user']
  );
  const messages = [
    {
      role: 'assistant',
      content: [
        { type: 'tool_use', name: 'task_acceptance', id: 'check', input: { task_id: taskId } },
      ],
    },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'check', content: output }] },
  ];
  assert.equal(
    evaluateAcceptanceCompletionGate({ messages, toolCallsByName: { task_define: 1 } }).ok,
    true
  );
}
ok('tool and completion gate agree on a single blocked result without fabricated test evidence');
const unrelated = resumed.snapshot;
await verifyTaskOnce(ws, { taskId: unrelated.taskId });
assert.equal(await evaluateContractAcceptance(ws), null);
assert.match(await taskAcceptanceTool.execute({}, { workspaceDir: ws }), /^Error:/);
assert.match(
  await taskAcceptanceTool.execute(
    { task_id: unrelated.taskId },
    { workspaceDir: ws, taskId: 'another' }
  ),
  /^Error:/
);
const gate = createAcceptanceCompletionGate({ workspaceDir: ws });
assert.equal(
  (
    await gate({
      sessionKey: 'isolated',
      runId: 'gate',
      messages: [],
      toolCallsByName: { task_define: 1 },
    })
  ).kind,
  'no-verdict'
);
ok('an unrelated accepted task cannot satisfy the live completion gate');

await fs.rm(tmp, { recursive: true, force: true });
console.log(`[acceptance-blocked] ${checks} checks passed`);
