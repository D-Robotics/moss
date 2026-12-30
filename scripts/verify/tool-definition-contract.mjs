#!/usr/bin/env node
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { captureProcess } from './lib/proc.mjs';
import { distResolve } from './lib/dist-resolve.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const load = (file) => import(pathToFileURL(distResolve(root, file)).href);
const { builtinTools } = await load('tools/builtin.js');
const { toolVisibleForRun } = await load('core/agent/session-tool-offer.js');
const { isExecLikeTool, isFileMutationTool } = await load('core/tools/tool-classes.js');

let checks = 0;
function ok(name) {
  checks += 1;
  console.log(`[tool-definition-contract] ok ${name}`);
}

const byName = Object.fromEntries(builtinTools.map((tool) => [tool.name, tool]));
for (const name of ['multi_edit', 'exec_background']) {
  assert.equal(byName[name].metadata?.hiddenFromModel, true, `${name} declares its hidden state`);
  assert.equal(toolVisibleForRun(byName[name]), false);
}
assert.equal(byName.exit_plan.metadata?.planOnly, true);
assert.equal(toolVisibleForRun(byName.exit_plan, { planMode: false }), false);
assert.equal(toolVisibleForRun(byName.exit_plan, { planMode: true }), true);
ok('legacy visibility and plan-only visibility come from the tool declaration');

for (const name of ['exec', 'exec_background', 'device_exec']) {
  assert.equal(isExecLikeTool(name), true, `${name} is shell-output-like`);
}
assert.equal(isExecLikeTool('run_tests'), false);
assert.equal(isExecLikeTool('read_file'), false);
for (const name of ['edit_file', 'multi_edit', 'apply_patch', 'write_file', 'move_file']) {
  assert.equal(isFileMutationTool(name), true, `${name} is a local file mutation`);
}
assert.equal(isFileMutationTool('device_file_write'), false);
assert.equal(isFileMutationTool('read_file'), false);
ok('shell-output and local file-mutation families use existing classification');

assert.equal(toolVisibleForRun(byName.ask_user_question, { userQuestions: false }), false);
assert.equal(toolVisibleForRun(byName.ask_user_question, { userQuestions: true }), true);
for (const name of [
  'task_define',
  'task_acceptance',
  'task_plan_update',
  'record_evidence',
  'record_failure',
  'record_repair',
]) {
  assert.equal(toolVisibleForRun(byName[name], { taskFlow: false }), false);
  assert.equal(toolVisibleForRun(byName[name], { taskFlow: true }), true);
}
assert.equal(toolVisibleForRun(byName.device_exec, { deviceConfigured: false }), false);
assert.equal(toolVisibleForRun(byName.device_exec, { deviceConfigured: true }), true);
assert.equal(toolVisibleForRun(byName.read_file), true);
assert.equal(
  toolVisibleForRun(byName.read_file, {
    get deviceConfigured() {
      throw new Error('ordinary tools must not consult device configuration');
    },
  }),
  true
);
ok('question, task-ledger, device, and ordinary visibility keep their behavior');

const { buildProviderToolDeclarations } = await load('core/tools/provider-tool-declarations.js');
const [plan] = buildProviderToolDeclarations([byName.task_plan_update], {
  contextWindowTokens: 32000,
});
assert.deepEqual(plan.parameters.properties.steps.items.properties.status.enum, [
  'pending',
  'in_progress',
  'done',
  'failed',
  'skipped',
]);
ok('plan step statuses survive even when the host selects lean tool descriptions');

const { matchTaskCapabilities, buildCapabilityPromptLayer } = await load('core/task/capability.js');
const matches = matchTaskCapabilities('robotics camera across modules', {
  skills: [{ name: 'camera', description: 'camera data' }],
  mcpTools: [{ name: 'mcp__catalog__camera' }],
});
assert.equal(Object.hasOwn(matches, 'deviceTask'), false);
const hint = buildCapabilityPromptLayer({ ...matches, deviceConfigured: true });
assert.match(hint, /camera data/);
assert.match(hint, /mcp__catalog__camera/);
assert.doesNotMatch(hint, /device_probe|device_exec|device_deploy/);
ok('skill and MCP matches do not route a goal to device execution');

const { buildEnvironmentContextLayer } = await load('context/environment.js');
const previousHost = process.env.MOSS_DEVICE_HOST;
try {
  delete process.env.MOSS_DEVICE_HOST;
  const context = () => buildEnvironmentContextLayer(root, { includeGit: false });
  assert.doesNotMatch(await context(), /Device environment:/);
  process.env.MOSS_DEVICE_HOST = 'offline-target.invalid';
  const deviceContext = await context();
  assert.match(deviceContext, /MOSS_DEVICE_HOST/);
  assert.doesNotMatch(deviceContext, /offline-target\.invalid/);
} finally {
  if (previousHost === undefined) delete process.env.MOSS_DEVICE_HOST;
  else process.env.MOSS_DEVICE_HOST = previousHost;
}
ok('no empty device environment, configured target names only');

// Observe the commands emitted to a stream, without opening an SSH connection.
const { SshDeviceConnection } = await load('device/ssh-device-connection.js');
for (const kind of ['linux', 'rdk']) {
  const calls = [];
  const stream = new EventEmitter();
  stream.close = () => stream.emit('close');
  stream.write = (frame) => {
    calls.push(frame);
    const marker = frame.match(/__MOSS_\w+__/)[0];
    const output = frame.includes('READY')
      ? 'READY'
      : frame.includes('verbose')
        ? 'x'.repeat(3 * 1024 * 1024)
        : '';
    stream.emit('data', Buffer.from(`${output}\n${marker}0\n`));
  };
  const connection = new SshDeviceConnection({ deviceId: 'fixture', host: 'offline', kind });
  const client = {
    shell: (_, done) => done(null, stream),
    exec: (_, done) => {
      const channel = new EventEmitter();
      channel.stderr = new EventEmitter();
      done(null, channel);
      channel.emit('data', Buffer.from('done'));
      channel.stderr.emit('data', Buffer.alloc(3 * 1024 * 1024));
      channel.emit('close', 0);
    },
  };
  connection.connect = async () => client;
  try {
    await connection.execPersistent('pwd');
    await connection.execPersistent('pwd');
    assert.equal(
      calls.filter((frame) => frame.includes('setup.bash')).length,
      kind === 'rdk' ? 1 : 0
    );
    assert.equal(calls.filter((frame) => frame.includes('pwd')).length, 2);
    assert.equal((await connection.execPersistent('verbose')).truncated, true);
    assert.equal((await connection.execPersistent('quiet')).truncated, false);
    const capture = await connection.exec('verbose');
    assert.equal(capture.truncated, true);
    assert.equal(capture.stdout, 'done');
    assert.equal(capture.stderr.length, 2 * 1024 * 1024);
  } finally {
    await connection.disconnect();
  }
}
ok('only RDK shell startup emits a ROS initialization command');

const custom = { name: 'host_only', metadata: { planOnly: true } };
assert.equal(toolVisibleForRun(custom, { planMode: false }), false);
assert.equal(toolVisibleForRun(custom, { planMode: true }), true);
const hidden = { name: 'host_hidden', metadata: { hiddenFromModel: true } };
assert.equal(toolVisibleForRun(hidden), false);
ok('unregistered host tools use their own declaration, not global state');

const classesUrl = pathToFileURL(path.join(root, 'packages/core/dist/tools/tool-classes.js')).href;
const standalone = await captureProcess(
  process.execPath,
  [
    '--input-type=module',
    '--eval',
    `const m = await import(${JSON.stringify(classesUrl)}); ` +
      `if (!m.isExecLikeTool('exec') || !m.isFileMutationTool('edit_file') || ` +
      `m.isExecLikeTool('read_file') || m.isFileMutationTool('read_file')) process.exit(1);`,
  ],
  { cwd: root, timeoutMs: 10_000 }
);
assert.equal(standalone.status, 0, standalone.stderr);
ok('name-only readers work before any registry is constructed');

console.log(`[tool-definition-contract] PASS (${checks} checks)`);
