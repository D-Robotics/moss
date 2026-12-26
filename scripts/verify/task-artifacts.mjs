#!/usr/bin/env node
/**
 * `moss task artifacts` probe (offline, B131).
 *
 * `moss tasks <kind>` used to be a separate top-level command one letter away
 * from `moss task`, with its own help and usage. It is now folded into
 * `moss task artifacts`; the old verb stays as a working alias one release.
 * This locks the fold — every kind, the alias equivalence, exit codes and the
 * help surface — without needing a model.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { captureProcess } from './lib/proc.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const { safeChildEnv } = await import(
  pathToFileURL(path.join(root, 'packages/foundation/dist/utils/safe-child-env.js')).href
);
let checks = 0;
const ok = (name) => {
  checks += 1;
  console.log(`[task-artifacts] ok ${name}`);
};

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-task-artifacts-'));
const ws = path.join(tmp, 'ws');
const configDir = path.join(tmp, 'config');
await fs.mkdir(path.join(ws, '.git'), { recursive: true });
await fs.writeFile(path.join(ws, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
await fs.mkdir(configDir, { recursive: true });

const env = {
  ...safeChildEnv(),
  MOSS_CONFIG_DIR: configDir,
  MOSS_NO_RDK_DOCS: '1',
  MOSS_NO_TUI: '1',
  MOSS_LANG: 'en',
};
const cli = (args) =>
  captureProcess(process.execPath, [path.join(root, 'dist', 'cli.js'), ...args], {
    cwd: ws,
    env,
    timeoutMs: 60_000,
  });

try {
  const empty = await cli(['task', 'list', '--json']);
  assert.equal(empty.status, 0, empty.stderr);
  assert.deepEqual(JSON.parse(empty.stdout), []);
  await assert.rejects(fs.stat(path.join(ws, '.moss')), { code: 'ENOENT' });
  ok('empty task inspection does not initialize runtime storage');
  {
    const { getTaskStateSnapshot, appendTaskEvent } = await import(
      pathToFileURL(path.join(root, 'packages/core/dist/task/task-store.js')).href
    );
    const { createCommandVerdictProvider } = await import(
      pathToFileURL(path.join(root, 'packages/core/dist/task/verdict.js')).href
    );
    const dir = path.join(ws, '.moss');
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, 'task-events.jsonl');
    const taskId = 'task_probe';
    const contract = {
      taskId,
      goal: 'before',
      acceptanceCriteria: [],
      status: 'active',
      createdAt: 1,
      updatedAt: 1,
    };
    const row = (data) => JSON.stringify(data) + '\n';
    await fs.writeFile(path.join(dir, 'tasks.jsonl'), row(contract));
    const initial = row({
      taskId,
      eventId: 'e1',
      timestamp: 1,
      type: 'task_created',
      data: { acceptanceCommand: 'first' },
    });
    await fs.writeFile(
      file,
      initial +
        row({
          taskId,
          eventId: 'e2',
          timestamp: 2,
          type: 'task_revised',
          data: { revision: 1, contract: { ...contract, revision: 1, goal: 'after' } },
        }) +
        '{"torn":'
    );
    await fs.writeFile(
      file + '.pending',
      JSON.stringify({ originalSize: Buffer.byteLength(initial) })
    );
    const read = fs.readFile;
    let reads = 0;
    fs.readFile = async (name, ...args) => {
      if (name === file) reads++;
      return read(name, ...args);
    };
    try {
      const before = await getTaskStateSnapshot(ws, taskId);
      assert.equal(before.goal, 'before');
      assert.equal(before.revision, 0);
      assert.equal(reads, 1, 'contract and phase must use one event read');
    } finally {
      fs.readFile = read;
    }
    let dispatched = 0;
    const check = createCommandVerdictProvider('probe', {
      workspaceDir: ws,
      location: 'board',
      async acceptanceExecutor() {
        dispatched++;
        return { passed: false, exitCode: 127, timedOut: false, tail: '', endedAt: Date.now() };
      },
    });
    assert.equal(
      (await check.evaluate(taskId)).taskRevision,
      0,
      'pending revision stays invisible'
    );
    await fs.unlink(file + '.pending');
    await assert.rejects(check.evaluate(taskId), /current plan is required/);
    assert.equal(dispatched, 1);
    const after = await getTaskStateSnapshot(ws, taskId);
    assert.equal(after.goal, 'after');
    assert.equal(after.needsReplan, true);
    await appendTaskEvent(ws, taskId, 'note', {
      kind: 'acceptance_command',
      acceptanceCommand: 'second',
    });
    const status = await cli(['task', 'status', taskId, '--json']);
    assert.equal(status.status, 0, status.stderr);
    const view = JSON.parse(status.stdout);
    assert.equal(view.goal, 'after');
    assert.equal(view.phase, 'planning');
    assert.equal(view.acceptanceCommand, 'second');
    ok('one event replay respects pending prefix, revision, torn tail and fresh CLI command');
    await appendTaskEvent(ws, taskId, 'plan_ready', { taskRevision: 1 });
    const marker = path.join(dir, 'evidence.jsonl.pending');
    await fs.writeFile(marker, '{"originalSize":-1}');
    await assert.rejects(check.evaluate(taskId), /unconfirmed task append/);
    await fs.unlink(marker);
    assert.equal(dispatched, 1, 'unreadable evidence must block dispatch');
    assert.equal((await check.evaluate(taskId)).taskRevision, 1);
    const interrupted = createCommandVerdictProvider('probe', {
      workspaceDir: ws,
      location: 'board',
      async acceptanceExecutor() {
        await fs.writeFile(marker, '{"originalSize":-1}');
        return { passed: true, exitCode: 0, timedOut: false, tail: '', endedAt: Date.now() };
      },
    });
    await assert.rejects(interrupted.evaluate(taskId), /unconfirmed task append/);
    await fs.unlink(marker);
    await appendTaskEvent(ws, taskId, 'execution_started');
    await appendTaskEvent(ws, taskId, 'blocked_on_user', { reason: 'waiting' });
    const blocked = await getTaskStateSnapshot(ws, taskId);
    const statusBlocked = await cli(['task', 'status', taskId, '--json']);
    assert.equal(statusBlocked.status, 0, statusBlocked.stderr);
    const cliBlocked = JSON.parse(statusBlocked.stdout);
    assert.equal(cliBlocked.phase, blocked.phase);
    assert.equal(cliBlocked.blockedReason, blocked.blockedReason);
    const resume = await cli([
      '--mock',
      'task',
      'resume',
      taskId,
      '--accept',
      'node -e "process.exit(0)"',
    ]);
    assert.equal(resume.status, 0, resume.stderr + resume.stdout);
    const accepted = await getTaskStateSnapshot(ws, taskId);
    assert.equal(accepted.phase, 'accepted');
    assert.equal(accepted.attempt, 1);
    ok('CLI and SDK agree on blocked reason and corrected acceptance after restart');
  }
  // 1. Every kind answers with NO model configuration and exits 0.
  const kinds = ['', 'evidence', 'acceptance', 'device', 'tasks', 'failures'];
  for (const kind of kinds) {
    const args = kind ? ['artifacts', kind] : ['artifacts'];
    const result = await cli(args);
    assert.equal(result.status, 0, `moss ${args.join(' ')}: ${result.stderr}`);
    assert.ok(result.stdout.trim().length > 0, `${args.join(' ')} printed nothing`);
  }
  ok('artifacts: contracts/evidence/acceptance/device/tasks/failures answer without model config');

  // 1b. B265: recorded failures render as a named table, not an anonymous list.
  {
    const failuresFile = path.join(ws, '.moss', 'task-failures.jsonl');
    await fs.mkdir(path.dirname(failuresFile), { recursive: true });
    await fs.writeFile(
      failuresFile,
      `${JSON.stringify({ failureId: 'f1', taskId: 'task_demo', stage: 'verifying', symptom: 'acceptance command exited 1' })}\n`,
      'utf8'
    );
    const table = await cli(['artifacts', 'failures']);
    assert.match(table.stdout, /^TASK ID\s+STAGE\s+SYMPTOM$/m);
    assert.match(table.stdout, /^task_demo\s+verifying\s+acceptance command exited 1$/m);
    await fs.rm(failuresFile, { force: true });
  }
  ok('artifacts failures names its columns');

  // 2. The old verb is the same output, not a second implementation.
  const current = await cli(['artifacts']);
  const alias = await cli(['tasks']);
  assert.equal(alias.status, 0, alias.stderr);
  assert.equal(alias.stdout, current.stdout, '`moss tasks` must match `moss artifacts`');
  const aliasEvidence = await cli(['tasks', 'evidence']);
  assert.equal(aliasEvidence.stdout, (await cli(['artifacts', 'evidence'])).stdout);
  ok('`moss tasks …` is a working alias of `moss artifacts …`');

  // 3. Unknown kinds are rejected with the kind list instead of silently running.
  const bogus = await cli(['artifacts', 'bogus']);
  assert.equal(bogus.status, 2, 'unknown kind must exit 2');
  assert.match(bogus.stderr, /unknown kind "bogus"/);
  assert.match(bogus.stderr, /contracts \| list \| tasks/);
  ok('an unknown kind exits 2 and lists the valid kinds');

  // 4. `--help` shows the artifacts usage, not a fallback or a wrong kind.
  const help = await cli(['artifacts', '--help']);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /moss artifacts \[/);
  assert.match(help.stdout, /contracts {5}task contracts/);
  ok('`moss artifacts --help` prints its own usage');

  // 5. The command surface has one artifacts entry, not the retired `tasks` row.
  const full = await cli(['--help', '--all']);
  assert.equal(full.status, 0, full.stderr);
  // Expect the list the dispatcher actually accepts, not a hand-copied subset:
  // this assertion froze the old seven-kind row and hid `list` and `snapshots`.
  const { ARTIFACT_KINDS } = await import(
    pathToFileURL(path.join(root, 'dist/cli/command-surface.js')).href
  );
  assert.match(full.stdout, new RegExp(`artifacts ${ARTIFACT_KINDS.join('\\|')}`));
  assert.ok(!/tasks list\|evidence/.test(full.stdout), 'the retired `tasks` help row must be gone');
  ok('help lists one artifacts entry and no retired `tasks` row');

  // 6. B212: the advertised `--json` works for every kind, including the local
  //    ones and the global-flag-before-command spelling.
  for (const [expectedKind, args] of [
    ['tasks', ['artifacts', 'tasks', '--json']],
    ['tasks', ['artifacts', 'snapshots', '--json']],
    ['history', ['artifacts', 'history', '--json']],
    ['failures', ['artifacts', 'failures', '--json']],
    ['evidence', ['--json', 'artifacts', 'evidence']],
    ['contracts', ['artifacts', 'contracts', '--json']],
  ]) {
    const result = await cli(args);
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`);
    const parsed = JSON.parse(result.stdout);
    // B332: the envelope names the record kind; `tasks`/`tasks --json` share it.
    assert.equal(parsed.schema, 'moss_artifacts.v1', `${args.join(' ')} schema`);
    assert.equal(parsed.kind, expectedKind, `${args.join(' ')} kind`);
    assert.ok(Array.isArray(parsed.items), `${args.join(' ')} items must be an array`);
  }
  ok('artifacts --json returns a moss_artifacts.v1 envelope for every kind');
} finally {
  await fs.rm(tmp, { recursive: true, force: true });
}

console.log(`[task-artifacts] ${checks}/${checks} checks passed`);
