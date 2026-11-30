#!/usr/bin/env node
import assert from 'node:assert/strict';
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
ok('question, task-ledger, device, and ordinary visibility keep their behavior');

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
