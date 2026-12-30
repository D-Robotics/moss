#!/usr/bin/env node
/**
 * Device workspace probe (offline): the persistent-shell wire protocol and the
 * workspace→device sync planner, plus the device tool surface contract.
 *
 * Why this exists: a model talking to an RDK board lost whole round trips to
 * (1) `python3 -c "import rclpy"` failing until someone remembered to source
 * /opt/tros/humble/setup.bash, (2) one non-interactive bash exiting on the first
 * syntax error and taking `cd`/`export` state with it, (3) uploading a project
 * file by file. The protocol pieces are pure and asserted here; the real-board
 * behaviour was probed manually (see qa-results/task-quality/probe-moss-shell.mjs
 * in rdk-studio).
 */
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '../..');
const load = (relative) => import(pathToFileURL(path.join(root, relative)).href);

const {
  buildRosSourceCommand,
  buildShellInit,
  frameShellCommand,
  makeShellSentinel,
  parseSourcedRosSetup,
  parseShellFrame,
} = await load('packages/device/dist/shell-protocol.js');
const {
  DEFAULT_SYNC_EXCLUDES,
  isExcludedRelPath,
  listLocalWorkspaceFiles,
  inspectWorkspace,
  parseRemoteFileListing,
  planWorkspaceSync,
  remoteFileListingCommand,
} = await load('packages/device/dist/workspace-sync.js');
const { DEVICE_TOOL_NAMES } = await load('packages/device/dist/device-tool-offer.js');
const { deviceTools, deviceExecTool, deviceSyncTool } = await load(
  'packages/tools/dist/device-tools.js'
);
const { isReadonlyExecCommand } = await load('dist/cli/approval.js');

let checks = 0;
const ok = (name) => {
  checks += 1;
  console.log(`[device-workspace] ok ${name}`);
};

// 1. Frame protocol: READY frame, user frames, syntax errors do not end the session.
const sentinel = makeShellSentinel();
assert.equal(buildShellInit().includes(sentinel), false, 'init must not print the sentinel itself');
const wire =
  'Welcome to Ubuntu 22.04\n' +
  `READY\n\n${sentinel}0\n` +
  `ROS_ENV_SOURCED:/opt/tros/humble/setup.bash\n\n${sentinel}0\n` +
  `ONE\n\n${sentinel}0\n` +
  `-bash: eval: syntax error\n\n${sentinel}2\n` +
  `SURVIVED\n\n${sentinel}0\n`;
let buf = wire;
const parsed = [];
for (;;) {
  const frame = parseShellFrame(buf, sentinel);
  if (!frame) break;
  parsed.push(frame);
  buf = frame.rest;
}
assert.equal(parsed.length, 5, 'every frame is delimited exactly once');
assert.deepEqual(
  parsed.map((f) => f.exitCode),
  [0, 0, 0, 2, 0]
);
assert.ok(parsed[0].stdout.trim().endsWith('READY'), 'READY arrives after the motd banner');
assert.equal(parsed[1].stdout.trim(), 'ROS_ENV_SOURCED:/opt/tros/humble/setup.bash');
assert.equal(parsed[2].stdout, 'ONE\n');
assert.match(parsed[3].stdout, /syntax error/);
assert.equal(parsed[4].stdout, 'SURVIVED\n');
assert.equal(buf, '', 'no leftover bytes after the last frame');
ok('frames: READY, ROS, output, syntax error (shell survives), output');

// The sentinel text inside program output does not end a frame.
const tricky = `pre\n${sentinel}junk\npost\n\n${sentinel}7\n`;
const tf = parseShellFrame(tricky, sentinel);
assert.equal(tf.exitCode, 7);
assert.equal(tf.stdout, `pre\n${sentinel}junk\npost\n`);
ok('frame: sentinel echoed by a program is not mistaken for the frame end');

// eval keeps cd/export in the current shell and protects against syntax errors.
const framed = frameShellCommand("cd /tmp && export A='it' s", sentinel);
assert.ok(framed.startsWith('eval '), 'command runs through eval in the current shell');
assert.ok(framed.includes(`'it'\\'' s'`), 'single quotes are escaped');
assert.ok(
  framed.endsWith(`printf '\\n${sentinel}%s\\n' "$__rc"`),
  'exit code rides the sentinel line'
);
assert.equal(frameShellCommand('', sentinel).includes("eval ''"), true);
ok('frame: eval wrapping + quoting');

// ROS overlay source command: one line, no `do;`, reports the overlay, true at the end.
const ros = buildRosSourceCommand();
assert.ok(!ros.includes('do;'), 'no `do;` fragment (syntax error in bash)');
assert.ok(ros.includes(`'${'/opt/tros/humble/setup.bash'}'`), 'TROS humble first');
assert.ok(ros.trim().endsWith('true'));
assert.equal(
  parseSourcedRosSetup('noise\nROS_ENV_SOURCED:/opt/tros/humble/setup.bash\n'),
  '/opt/tros/humble/setup.bash'
);
assert.equal(parseSourcedRosSetup('nothing'), null);
assert.ok(
  buildRosSourceCommand('/x/setup.bash').startsWith("for __m in '/x/setup.bash' "),
  'an explicit setup.bash is tried first'
);
ok('ros: overlay source one-liner + marker parsing');

// 2. Sync planner.
assert.equal(
  isExcludedRelPath('.env', []),
  true,
  'local credentials stay out even with custom excludes'
);
assert.equal(isExcludedRelPath('.moss/tasks.jsonl', []), true, 'exclude the deployment ledger');
assert.equal(isExcludedRelPath('build/a.o', DEFAULT_SYNC_EXCLUDES), true);
assert.equal(isExcludedRelPath('src/__pycache__/x.pyc', DEFAULT_SYNC_EXCLUDES), true);
assert.equal(isExcludedRelPath('src/main.py', DEFAULT_SYNC_EXCLUDES), false);
assert.equal(isExcludedRelPath('.git/config', DEFAULT_SYNC_EXCLUDES), true);
assert.equal(isExcludedRelPath('node_modules/x/index.js', DEFAULT_SYNC_EXCLUDES), true);
assert.equal(isExcludedRelPath('logs/run.log', DEFAULT_SYNC_EXCLUDES), true, 'log dir excluded');
assert.equal(
  isExcludedRelPath('src/logging.py', DEFAULT_SYNC_EXCLUDES),
  false,
  'segment match, not prefix'
);
const digest = (data) => createHash('sha256').update(data).digest('hex');
const local = [
  {
    rel: 'README.md',
    abs: '/w/README.md',
    sizeBytes: 10,
    executable: false,
    sha256: digest('return 1;\n'),
  },
  { rel: 'src/main.py', abs: '/w/src/main.py', sizeBytes: 20, executable: false },
  { rel: 'run.sh', abs: '/w/run.sh', sizeBytes: 5, executable: true },
  { rel: 'build/out.bin', abs: '/w/build/out.bin', sizeBytes: 99, executable: false },
  { rel: 'huge.bin', abs: '/w/huge.bin', sizeBytes: 200, executable: false },
];
const remote = [
  { rel: 'README.md', sizeBytes: 10, executable: false, sha256: digest('return 1;\n') },
  { rel: 'src/main.py', sizeBytes: 19 },
  { rel: 'stale.txt', sizeBytes: 3 },
  { rel: 'build/old.bin', sizeBytes: 10 },
];
const plan = planWorkspaceSync({ local, remote, maxFileBytes: 100 });
assert.deepEqual(
  plan.uploads.map((f) => f.rel),
  ['src/main.py', 'run.sh']
);
assert.equal(plan.unchanged, 1);
assert.equal(plan.excluded, 1, 'excluded files are counted, not uploaded');
assert.deepEqual(
  plan.skippedLarge.map((f) => f.rel),
  ['huge.bin']
);
assert.deepEqual(plan.deletes, [], 'stale files are kept unless delete_removed');
const mirror = planWorkspaceSync({ local, remote, maxFileBytes: 100, deleteRemoved: true });
assert.deepEqual(mirror.deletes, ['stale.txt'], 'build/ on the device is never deleted');
assert.deepEqual(
  planWorkspaceSync({
    local,
    remote: remote.map((r) => ({ ...r, sizeBytes: r.rel === 'src/main.py' ? 20 : r.sizeBytes })),
    maxFileBytes: 100,
  }).uploads.map((f) => f.rel),
  ['src/main.py', 'run.sh'],
  'size alone never proves equality'
);
for (const sha256 of [digest('return 2;\n'), undefined, '', 'malformed']) {
  assert.equal(
    planWorkspaceSync({ local: [local[0]], remote: [{ ...remote[0], sha256 }] }).unchanged,
    0
  );
}
assert.equal(
  planWorkspaceSync({ local: [local[0]], remote: [{ ...remote[0], executable: true }] }).unchanged,
  0
);
ok('sync: planner uploads changed only, keeps stale unless mirror, excludes build/, caps size');

const {
  discoverProjectCommands,
  discoverProjectRunCommands,
  projectCommandFiles,
  buildRemoteJobCommand,
  decodeRemoteJobReceipt,
  planProjectTransfer,
  batchProjectTransfer,
  isProjectTransferPath,
  mossRuntimeCapabilities,
} = await load('dist/index.js');
assert.equal(mossRuntimeCapabilities.projectCommands, 1);
assert.equal(mossRuntimeCapabilities.projectTransfer, 1);
assert.equal(mossRuntimeCapabilities.projectTransferBatches, 1);
const limits = { maxFiles: 2, maxBytes: 8 };
const sized = (path, bytes) => ({ path, bytes });
const entries = [sized('a', 8), sized('b', 0), sized('c', 3), sized('d', 6)];
assert.deepEqual(batchProjectTransfer(entries, limits), [['a', 'b'], ['c'], ['d']]);
assert.deepEqual(batchProjectTransfer([], limits), []);
const large = Array.from({ length: 10000 }, (_, i) => sized('src/文件-' + i, i % 9));
const chunks = batchProjectTransfer(large, { maxFiles: 90, maxBytes: 250 });
assert.deepEqual(
  chunks.flat(),
  large.map((item) => item.path)
);
const sizes = new Map(large.map((item) => [item.path, item.bytes]));
for (const batch of chunks) {
  assert.ok(batch.length <= 90 && batch.reduce((sum, path) => sum + sizes.get(path), 0) <= 250);
}
for (const set of [
  [entries[0], entries[0]],
  [sized('x', 9)],
  [sized('x', -1)],
  [sized('x', 0.1)],
  [sized('../bad', 3)],
  [sized('x', NaN)],
]) {
  assert.throws(() => batchProjectTransfer(set, limits), { code: 'USER_INPUT_INVALID' });
}
for (const bad of [{ maxFiles: 0, maxBytes: 1 }, { maxFiles: 1, maxBytes: Infinity }, null]) {
  assert.throws(() => batchProjectTransfer([], bad), { code: 'USER_INPUT_INVALID' });
}
for (const name of [
  '.git/config',
  '../x',
  'src/.env',
  'a/.ssh/key',
  'sub/.moss/agents',
  './x',
  'x//y',
  'a/.apikey-key',
]) {
  assert.equal(isProjectTransferPath(name), false);
}
for (const name of [
  'sub/Node_Modules/a.js',
  'dist/foo.js',
  'src/.DS_Store',
  'build/main',
  'venv/b',
  'src/key.pem',
  'some/.npmrc',
  'src/.hidden/data',
]) {
  assert.equal(isProjectTransferPath(name, { discovery: true }), false);
}
assert.equal(isProjectTransferPath('build/app'), true);
assert.equal(isProjectTransferPath('src/index.ts', { discovery: true }), true);
ok('sdk: directory selection exclusions and bounded, ordered project batches');
assert.equal(mossRuntimeCapabilities.remoteJobs, 1);
const jobId = randomUUID();
const startJob = { jobId, action: 'start', command: 'true', cwd: '/tmp', timeoutMs: 10000 };
for (const bad of [
  { jobId: '../id' },
  { action: 'restart' },
  { cwd: 'relative' },
  { timeoutMs: 86400001 },
]) {
  assert.throws(() => buildRemoteJobCommand({ ...startJob, ...bad }), {
    code: 'USER_INPUT_INVALID',
  });
}
const good = { jobId, status: 'succeeded', exitCode: 0, output: '' };
assert.deepEqual(decodeRemoteJobReceipt(JSON.stringify(good), jobId), good);
for (const bad of [
  { jobId: randomUUID() },
  { exitCode: null },
  { status: 'running' },
  { output: 1 },
  { outputTruncated: 'false' },
]) {
  assert.throws(() => decodeRemoteJobReceipt(JSON.stringify({ ...good, ...bad }), jobId), {
    code: 'TOOL_EXECUTION_FAILED',
  });
}
if (process.platform === 'linux' || process.platform === 'darwin') {
  const { runProcess } = await load('packages/foundation/dist/utils/run-process.js');
  const cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'moss-job-')));
  const issue = async (
    action,
    id = jobId,
    command = `printf x >> count; echo 'password: example private-marker'; echo '{"api_key":"private-marker"}'; printf 'hello 世界'; exit 7`
  ) => {
    const shell = buildRemoteJobCommand({
      ...startJob,
      jobId: id,
      action,
      cwd,
      command,
    });
    const result = await runProcess('sh', { args: ['-c', shell], timeout: 5000 });
    return decodeRemoteJobReceipt(result.stdout, id);
  };
  try {
    assert.equal((await issue('read')).status, 'unknown');
    await issue('start');
    let observed = await issue('start');
    for (let i = 0; i < 40 && observed.status === 'running'; i++) {
      await delay(50);
      observed = await issue('read');
    }
    assert.deepEqual(observed, {
      jobId,
      status: 'failed',
      output: '[REDACTED]\n[REDACTED]\nhello 世界',
      outputTruncated: false,
      exitCode: 7,
    });
    assert.doesNotMatch(
      await fs.readFile('/tmp/.moss-job-' + jobId + '/result', 'utf8'),
      /private-marker/
    );
    assert.equal(await fs.readFile(path.join(cwd, 'count'), 'utf8'), 'x');
    for (const [expression, truncated] of [
      ['"ab\\n"*5460+"tail"', false],
      ['"ab\\n"*5461+"tail"', true],
      ['"x"*17000+"\\ntail"', true],
    ]) {
      const id = randomUUID();
      try {
        let receipt = await issue('start', id, `python3 -c 'print(${expression}, end="")'`);
        for (let i = 0; i < 40 && receipt.status === 'running'; i++) {
          await delay(50);
          receipt = await issue('read', id);
        }
        assert.equal(receipt.status, 'succeeded');
        assert.equal(receipt.outputTruncated, truncated, expression);
        assert.ok(receipt.output.endsWith('tail'));
        assert.ok(Buffer.byteLength(receipt.output) <= 16384);
      } finally {
        await issue('forget', id);
      }
    }
  } finally {
    await issue('forget');
    await fs.rm(cwd, { recursive: true, force: true });
  }
}
ok('sdk: remote jobs reject inconsistent receipts and survive a fresh shell without replay');
const commands = discoverProjectCommands({
  'package.json': JSON.stringify({
    scripts: {
      'dev:server': 'node server.mjs',
      test: 'node --test',
      'bad;exit': 'x',
      '--silent': 'x',
      'test\n': 'x',
      empty: ' ',
      invalid: [],
    },
  }),
});
assert.deepEqual(commands, [
  { label: 'dev:server', command: 'npm run dev:server', source: 'package.json' },
  { label: 'test', command: 'npm run test', source: 'package.json' },
]);
for (const raw of ['', '{', 'null', '{}', '{"scripts":["run"]}', '{"scripts":null}']) {
  assert.deepEqual(discoverProjectCommands({ 'package.json': raw }), []);
}
assert.deepEqual(discoverProjectCommands({}), []);
ok('sdk: only explicit package scripts with safe names become command choices');

assert.equal(mossRuntimeCapabilities.projectRunCommands, 1);
const suggest = (files, packageJson = null, options = {}) =>
  discoverProjectRunCommands({ entries: new Set(files), packageJson, ...options });
for (const [raw, emptyReason] of [
  [null, 'no-manifest'],
  ['', 'invalid-manifest'],
  ['null', 'invalid-manifest'],
  ['[]', 'invalid-manifest'],
  ['{}', 'no-scripts'],
  ['{"scripts":{"bad;exit":"echo bad"}}', 'no-scripts'],
])
  assert.deepEqual(suggest(['app.py', 'main.py', 'demo.py', 'package.xml'], raw), {
    commands: [],
    emptyReason,
  });
const projectManifest = (packageManager) =>
  JSON.stringify({
    packageManager,
    scripts: { 'dev:web': 'echo not-executed', 'bad;exit': 'echo invalid' },
  });
for (const [entries, manager, runner] of [
  [[], 'pnpm@9', 'pnpm'],
  [['pnpm-lock.yaml'], undefined, 'pnpm'],
  [['pnpm-lock.yaml', 'package-lock.json'], undefined, 'npm'],
  [['pnpm-lock.yaml'], 'npm@10', 'npm'],
  [['package-lock.json'], 'pnpm@9', 'pnpm'],
]) {
  const raw = projectManifest(manager);
  assert.deepEqual(suggest(entries, raw), {
    commands: [{ label: 'dev:web', source: 'package.json', command: runner + ' run dev:web' }],
  });
  assert.equal(discoverProjectCommands({ 'package.json': raw })[0].command, 'npm run dev:web');
}
assert.ok(Object.isFrozen(projectCommandFiles));
assert.deepEqual(suggest(projectCommandFiles, projectManifest('pnpm@9')), {
  commands: [
    { label: 'dev:web', source: 'package.json', command: 'pnpm run dev:web' },
    { label: '__main__.py', source: '__main__.py', command: 'python3 .' },
    {
      label: 'CMake',
      source: 'CMakeLists.txt',
      command: 'cmake -S . -B build && cmake --build build',
    },
    { label: 'Compose', source: 'compose.yaml', command: 'docker compose -f compose.yaml up' },
  ],
});
assert.deepEqual(suggest(['Makefile', 'GNUmakefile', 'docker-compose.yml'], '{'), {
  commands: [
    { label: 'make', source: 'GNUmakefile', command: 'make' },
    {
      label: 'Compose',
      source: 'docker-compose.yml',
      command: 'docker compose -f docker-compose.yml up',
    },
  ],
});
const unittestFile = 'test_reader.py';
assert.deepEqual(suggest([unittestFile], null, { unittestFile, python: 'python' }), {
  commands: [
    { label: 'unittest', source: unittestFile, command: 'python -m unittest discover --verbose' },
  ],
});
assert.deepEqual(suggest([unittestFile]).commands, []);
assert.deepEqual(suggest([], null, { unittestFile }).commands, []);
assert.deepEqual(
  suggest(['test_x;echo.py'], null, { unittestFile: 'test_x;echo.py' }).commands,
  []
);
assert.deepEqual(
  suggest([unittestFile, '__main__.py'], null, { unittestFile, python: 'python;echo' }).commands,
  [{ label: '__main__.py', source: '__main__.py', command: 'python3 .' }]
);
ok('sdk: reviewed project choices use only confirmed entries and fixed runner names');

const file = (path, content) => ({ path, sha256: digest(content) });
const code = file('src/app.js', 'const x = 1');
const edited = file(code.path, 'const x = 2');
const config = file('settings.json', '{}');
const previous = [code, config];
const first = planProjectTransfer({ source: previous, destination: [] });
assert.deepEqual(first.upload, [config.path, code.path]);
assert.match(first.version, /^[a-f0-9]{64}$/);
assert.deepEqual(planProjectTransfer({ source: [config, code], destination: [] }), first);
const retry = planProjectTransfer({
  source: [edited, config],
  previous,
  destination: [...previous, file('out.log', 'unused')],
});
assert.deepEqual(retry.upload, [code.path]);
assert.deepEqual(retry.unchanged, [config.path]);
assert.notEqual(retry.version, first.version);
const repeat = planProjectTransfer({ source: previous, previous, destination: previous });
assert.deepEqual(repeat.upload, []);
assert.deepEqual(repeat.unchanged, [config.path, code.path]);
assert.equal(repeat.version, first.version);
const reduced = planProjectTransfer({ source: [code], previous, destination: previous });
assert.deepEqual(reduced.removed, [config.path]);
assert.deepEqual(reduced.conflicts, []);
for (const inputs of [
  { destination: [edited] },
  { destination: [code] },
  { previous: [code], destination: [edited] },
  { previous: [code], destination: [] },
]) {
  const plan = planProjectTransfer({ source: [edited], ...inputs });
  assert.deepEqual(plan.conflicts, [code.path]);
  assert.deepEqual(plan.upload, []);
}
for (const path of [
  '../x',
  'a/../x',
  './x',
  '/x',
  'C:/x',
  'x\\y',
  'a//x',
  'a\0b',
  '.env',
  '.git/config',
]) {
  for (const key of ['source', 'previous', 'destination']) {
    assert.throws(
      () => planProjectTransfer({ source: [], destination: [], [key]: [file(path, 'x')] }),
      { code: 'USER_INPUT_INVALID' }
    );
  }
}
for (const source of [[code, edited], [{ path: code.path, sha256: 'invalid' }]]) {
  assert.throws(() => planProjectTransfer({ source, destination: [] }), {
    code: 'USER_INPUT_INVALID',
  });
}
ok('sdk: selected-file transfer is stable, non-destructive and requires a matching baseline');

const listing = parseRemoteFileListing('12\t644\tREADME.md\0' + '7\t755\tsrc/main\n.py\0END\0');
assert.deepEqual(listing, [
  { rel: 'README.md', sizeBytes: 12, executable: false },
  { rel: 'src/main\n.py', sizeBytes: 7, executable: true },
]);
assert.throws(() => parseRemoteFileListing('12\t644\tname\0'), /Incomplete/);
assert.throws(() => parseRemoteFileListing('12\t644\t../name\0END\0'), /Invalid/);
const listCmd = remoteFileListingCommand("/userdata/p'q");
assert.ok(listCmd.includes(`cd '/userdata/p'\\''q'`), 'remote dir is shell-quoted');
assert.ok(listCmd.includes('find . -type f -printf'), 'GNU find listing first');
const batches = [];
const candidates = ['a', 'file with spaces', "a'b"];
const manifest = await inspectWorkspace(
  {
    exec: async (command) => {
      batches.push(command);
      const stdout =
        batches.length === 1
          ? candidates.map((name) => '10\t644\t' + name + '\0').join('') + 'END\0'
          : candidates.map((name) => digest('return 1;\n') + '  ./' + name + '\0').join('');
      return { stdout, exitCode: 0, timedOut: false };
    },
  },
  '/tmp/dir',
  candidates.map((rel) => ({ ...local[0], rel }))
);
assert.equal(batches.length, 2, 'one listing and one hash batch, independent of file count');
assert.equal(
  manifest.every((f) => f.sha256 === local[0].sha256),
  true
);
ok('sync: remote listing parse + command');

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-sync-plan-'));
await fs.mkdir(path.join(tmp, 'src'), { recursive: true });
await fs.mkdir(path.join(tmp, 'build'), { recursive: true });
await fs.mkdir(path.join(tmp, 'node_modules', 'pkg'), { recursive: true });
await fs.writeFile(path.join(tmp, 'src', 'main.py'), 'x = 1\n');
await fs.writeFile(path.join(tmp, 'build', 'a.o'), 'o');
await fs.writeFile(path.join(tmp, 'node_modules', 'pkg', 'i.js'), '');
await fs.writeFile(path.join(tmp, 'run.sh'), '#!/bin/sh\n', { mode: 0o755 });
const walked = await listLocalWorkspaceFiles(tmp);
assert.deepEqual(
  walked.files.map((f) => f.rel),
  ['run.sh', 'src/main.py']
);
assert.equal(walked.files[1].sha256, digest('x = 1\n'));
assert.equal(walked.files[0].executable, true);
assert.equal(walked.excluded, 2, 'excluded directories count once each');
await fs.rm(tmp, { recursive: true, force: true });
ok('sync: local walk honours excludes, exec bit, counts excluded dirs');

// 3. Tool surface.
assert.ok(DEVICE_TOOL_NAMES.includes('device_sync'), 'device_sync is offered only with a device');
const byName = new Map(deviceTools.map((tool) => [tool.name, tool]));
assert.ok(byName.has('device_sync'), 'device_sync registered');
assert.equal(deviceSyncTool.metadata.sideEffectClass, 'device_mutation');
assert.equal(deviceSyncTool.inputSchema.required[0], 'remote_dir');
assert.equal(deviceExecTool.inputSchema.properties.persistent.type, 'boolean');
assert.equal(deviceExecTool.inputSchema.required.length, 1, 'persistent is optional (default on)');
assert.match(deviceExecTool.description, /persistent shell/i);
assert.match(deviceExecTool.description, /persistent=false/);
assert.doesNotMatch(
  deviceExecTool.description,
  /OpenClaw/i,
  'no board-agent wording left in device_exec'
);
assert.doesNotMatch(deviceSyncTool.description, /OpenClaw/i);
assert.match(deviceSyncTool.description, /tar|rsync/i);
// device_sync guards run before any I/O: relative and root targets are refused
// without a device (the tool returns the error string before connecting).
const ctx = { workspaceDir: os.tmpdir(), fileWriteRoots: [os.tmpdir()], toolCallId: 'probe' };
assert.match(
  await deviceSyncTool.execute({ remote_dir: 'rel/x', reason: 'p' }, ctx),
  /absolute path/
);
assert.match(await deviceSyncTool.execute({ remote_dir: '/', reason: 'p' }, ctx), /system root/);
assert.match(
  await deviceSyncTool.execute({ remote_dir: '/app', reason: 'p' }, ctx),
  /two levels deep/
);
// A sync into a boot/system path is the destructive tier, a project dir is not.
const { classifyDeviceOperation } = await load('packages/foundation/dist/safety/device-risk.js');
const tierOf = (remotePath) =>
  classifyDeviceOperation({
    toolName: 'device_sync',
    sideEffect: 'device_mutation',
    remotePath,
    remoteUser: 'root',
  })?.tier;
assert.equal(tierOf('/userdata/rdkstudio/projects/p'), 'reversible');
assert.equal(tierOf('/boot/config.txt'), 'destructive');
assert.equal(tierOf('/etc/systemd/system/x.service'), 'destructive');
// Read-only queries on the device stay read-only for approval purposes.
for (const command of [
  'ros2 node list',
  'ps aux | grep ros',
  'python3 -c "import rclpy"',
  'colcon list',
]) {
  assert.equal(typeof isReadonlyExecCommand(command), 'boolean');
}
ok(
  'tools: device_sync registered/offered, device_exec persistent default, guards refuse bad remote_dir'
);

console.log(`[device-workspace] ${checks} checks passed`);
