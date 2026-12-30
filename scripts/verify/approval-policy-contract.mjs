#!/usr/bin/env node
/**
 * Approval policy contract probe.
 *
 * Pins the decision table that used to live inside the CLI approval hook:
 * which tools are blocked, which are auto-approved, and which prompt, across
 * interaction modes, rule levels, protected paths, host hook asks, and the
 * device risk tiers. The hooks below are the same seams the REPL, TUI,
 * headless runs, and host agents use, so this matrix is behavior, not internals.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '../..');
const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);

const {
  createCliToolApprovalHook,
  describeCliToolApproval,
  describeApprovalDialog,
  isReadonlyExecCommand,
} = await load('dist/cli/approval.js');
const { parsePermissionRuleSpec } = await load('packages/core/dist/agent/permission-rules.js');
const { editFileTool, multiEditTool, writeFileTool } = await load(
  'packages/tools/dist/file-tools.js'
);
const { execTool } = await load('packages/tools/dist/builtin.js');
const { deviceExecTool, deviceFileWriteTool } = await load('packages/tools/dist/device-tools.js');
const { todoWriteTool } = await load('packages/tools/dist/todo-tool.js');
const { applyPatchTool } = await load('packages/tools/dist/patch-tool.js');

let checks = 0;
function ok(name) {
  checks += 1;
  console.log(`[approval-policy-contract] ok ${name}`);
}

const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-approval-policy-'));
const localEnv = { HOME: workspace };
const deviceEnv = { HOME: workspace, MOSS_DEVICE_HOST: 'board.local', MOSS_DEVICE_USER: 'root' };
const deviceOptions = { workspaceDir: workspace, device: { host: 'board.local', user: 'root' } };
let callSeq = 0;
const request = (tool, input) => ({
  tool,
  input,
  sessionKey: 'policy-probe',
  runId: 'policy-run',
  toolCallId: `call-${++callSeq}`,
  abortSignal: new AbortController().signal,
});

/** Run one hook decision; `answer` installs an asker that counts prompts. */
async function decide({
  tool,
  input,
  mode = 'workspace-write',
  env = localEnv,
  options = {},
  answer,
  context,
}) {
  const hook = createCliToolApprovalHook(mode, env, { detailMode: 'quiet', ...options });
  let prompts = 0;
  if (answer !== undefined) {
    hook.setAsker(async () => {
      prompts += 1;
      return answer;
    });
  }
  const decision = await hook(request(tool, input), context);
  return { hook, decision, prompts: () => prompts };
}

function expectDenied(name, result, denialClass) {
  assert.equal(result.decision.approved, false, `${name} must be denied`);
  assert.equal(result.decision.denialClass, denialClass, `${name} denial class`);
  assert.ok(result.decision.reason, `${name} carries a reason`);
}

try {
  // Exercise the actual stream projection with a scripted, offline model.
  const { runProcess } = await load('packages/foundation/dist/utils/run-process.js');
  const fixture = path.join(workspace, 'provider.mjs');
  const configDir = path.join(workspace, 'config');
  await fs.mkdir(configDir);
  await fs.writeFile(
    path.join(configDir, 'config.json'),
    JSON.stringify({
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
      apiKeyEnv: 'DEEPSEEK_API_KEY',
    })
  );
  await fs.writeFile(
    fixture,
    `
    let turn = 0;
    globalThis.fetch = async (_, {body}) => {
      const request = JSON.parse(body);
      if (request.messages.some(m => 'denial' in m)) throw Error('Host denial leaked into messages');
      const command = ['node --version', 'node -v'][turn++];
      const delta = command ? { tool_calls: [{
        index: 0, id: 'call-' + turn, type: 'function',
        function: {name:'exec', arguments:JSON.stringify({command})}
      }] } : {content:'Finished.'};
      const data = {choices:[{index:0,delta,finish_reason:command?'tool_calls':'stop'}]};
      return new Response('data: ' + JSON.stringify(data) + '\\n\\ndata: [DONE]\\n\\n', {
        headers: {'content-type':'text/event-stream'}
      });
    };
  `
  );
  const cli = await runProcess(process.execPath, {
    args: [
      '--import',
      pathToFileURL(fixture).href,
      path.join(root, 'dist/cli.js'),
      '-p',
      '--output-format',
      'stream-json',
      '--disallowed-tools',
      'exec(node --version)',
      '--model',
      'deepseek-v4-flash',
      'Check Node.',
    ],
    env: {
      PATH: process.env.PATH,
      HOME: workspace,
      MOSS_CONFIG_DIR: configDir,
      MOSS_NO_RDK_DOCS: '1',
      MOSS_NO_TUI: '1',
      MOSS_JEV_ENABLED: '0',
      MOSS_PROVIDER: 'deepseek',
      DEEPSEEK_API_KEY: 'offline',
    },
    cwd: await fs.realpath(workspace),
    timeout: 20000,
  }).catch((error) => {
    if (error.exitCode !== 9) throw error;
    return error;
  });
  const blocks = cli.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
    .flatMap((event) => (event.type === 'user' ? event.message.content : []));
  assert.equal(cli.exitCode, 9, cli.stderr);
  assert.equal(blocks.length, 2, cli.stderr);
  assert.equal(blocks[0].is_error, true);
  assert.deepEqual(blocks[0].denial, { denialClass: 'policy', kind: 'deny-rule' });
  assert.ok(!blocks[1].is_error && !('denial' in blocks[1]));
  ok('stream-json distinguishes denied and allowed calls and keeps an incomplete exit');

  const { createHeadlessPrintState, formatHeadlessStreamEvent } = await load('dist/cli/print.js');
  const events = formatHeadlessStreamEvent(createHeadlessPrintState({ sessionId: 'probe' }), {
    type: 'tool_end',
    toolCallId: 'untyped',
    toolName: 'exec',
    isError: true,
    result: 'blocked',
    outcome: 'denied',
    denial: { denialClass: 'policy', kind: 'private/path', operand: 'hidden', reason: 'hidden' },
  });
  assert.deepEqual(events.at(-1).message.content[0].denial, { denialClass: 'policy' });
  ok('stream-json emits only known denial enum values');

  // ── the readonly fast path still decides exec without a prompt ──
  for (const command of ['ls -la', 'cat a.txt | head -5', 'git status && ls -la']) {
    assert.equal(isReadonlyExecCommand(command), true, `${command} is readonly`);
  }
  for (const command of ['rm -f note.txt', 'git branch -d old', 'echo $HOME', 'npm test']) {
    assert.equal(isReadonlyExecCommand(command), false, `${command} must prompt`);
  }
  ok('readonly exec classification is unchanged');

  const readonlyExec = await decide({ tool: execTool, input: { command: 'ls -la' } });
  assert.equal(readonlyExec.decision.approved, true);
  assert.equal(readonlyExec.prompts(), 0, 'readonly exec runs without a prompt');

  const writeExecHeadless = await decide({ tool: execTool, input: { command: 'rm -f note.txt' } });
  expectDenied('exec write headless', writeExecHeadless, 'headless');
  assert.equal(writeExecHeadless.decision.denialKind, 'approval-headless');

  const writeExecYes = await decide({
    tool: execTool,
    input: { command: 'rm -f note.txt' },
    answer: 'y',
  });
  assert.equal(writeExecYes.decision.approved, true);
  assert.equal(writeExecYes.prompts(), 1);
  const writeExecNo = await decide({
    tool: execTool,
    input: { command: 'rm -f note.txt' },
    answer: 'n',
  });
  expectDenied('exec write declined', writeExecNo, 'user');
  assert.equal(writeExecNo.decision.denialKind, undefined);
  ok('exec approval asks once, honors yes/no, and denies without a terminal');

  // ── workspace file edits: mode ceilings, trust grants, and headless ──
  const writeHeadless = await decide({
    tool: writeFileTool,
    input: { path: 'a.txt', content: 'x' },
  });
  expectDenied('write_file headless', writeHeadless, 'headless');

  const planWrite = await decide({
    tool: writeFileTool,
    input: { path: 'a.txt', content: 'x' },
    mode: 'full-access',
    options: { workspaceDir: workspace, interactionMode: () => 'plan' },
  });
  expectDenied('plan mode write', planWrite, 'mode');
  assert.equal(planWrite.decision.denialKind, 'mode-block');
  assert.match(planWrite.decision.reason, /Plan mode is an exploration ceiling/);

  const fullWrite = await decide({
    tool: writeFileTool,
    input: { path: 'a.txt', content: 'x' },
    options: { workspaceDir: workspace, interactionMode: () => 'full' },
  });
  assert.equal(fullWrite.decision.approved, true);
  assert.equal(fullWrite.prompts(), 0);

  const ceilingWrite = await decide({
    tool: writeFileTool,
    input: { path: 'a.txt', content: 'x' },
    options: { workspaceDir: workspace, interactionMode: () => 'full', readOnlyCeiling: true },
  });
  expectDenied('read-only ceiling write', ceilingWrite, 'mode');
  assert.match(ceilingWrite.decision.reason, /read-only ceiling/);

  const trustedWrite = await decide({
    tool: writeFileTool,
    input: { path: 'a.txt', content: 'x' },
    options: { workspaceDir: workspace, trustedTools: ['write_file'] },
  });
  assert.equal(trustedWrite.decision.approved, true);
  assert.equal(trustedWrite.prompts(), 0);

  const deniedWrite = await decide({
    tool: writeFileTool,
    input: { path: 'a.txt', content: 'x' },
    options: { workspaceDir: workspace, deniedTools: ['write_file'] },
    answer: 'y',
  });
  expectDenied('deniedTools write', deniedWrite, 'policy');
  assert.equal(deniedWrite.prompts(), 0, 'a deny never prompts');

  const autoWrite = await decide({
    tool: writeFileTool,
    input: { path: 'a.txt', content: 'x' },
    options: { workspaceDir: workspace, approvalPolicy: 'never' },
  });
  assert.equal(autoWrite.decision.approved, true);
  assert.equal(autoWrite.prompts(), 0);

  const runtimeWrite = await decide({
    tool: todoWriteTool,
    input: { todos: [] },
  });
  assert.equal(runtimeWrite.decision.approved, true);
  assert.equal(runtimeWrite.prompts(), 0);
  ok('mode ceilings, trust, deny, and runtime-state decisions are unchanged');

  // ── rule levels: deny wins in full, ask rules are skipped in full ──
  const rulesOf = (level) => ({
    workspaceDir: workspace,
    interactionMode: () => 'full',
    permissionRules: () => ({
      rules: [parsePermissionRuleSpec('write_file', 'session', level)],
      sources: {},
    }),
  });
  const denyRule = await decide({
    tool: writeFileTool,
    input: { path: 'a.txt', content: 'x' },
    options: rulesOf('deny'),
    answer: 'y',
  });
  expectDenied('deny rule in full', denyRule, 'policy');
  assert.equal(denyRule.prompts(), 0);
  const askRuleFull = await decide({
    tool: writeFileTool,
    input: { path: 'a.txt', content: 'x' },
    options: rulesOf('ask'),
    answer: 'n',
  });
  assert.equal(askRuleFull.decision.approved, true);
  assert.equal(askRuleFull.prompts(), 0, 'full mode skips user ask rules');
  const allowRule = await decide({
    tool: writeFileTool,
    input: { path: 'a.txt', content: 'x' },
    options: { ...rulesOf('allow'), interactionMode: () => 'manual' },
  });
  assert.equal(allowRule.decision.approved, true);
  assert.equal(allowRule.prompts(), 0);
  ok('rule ordering is unchanged');

  // Check policy only. Never invoke the tools or grant a session permission.
  for (const tool of [editFileTool, multiEditTool]) {
    const change = { old_string: 'before', new_string: 'after' };
    const edits = [
      { ...change, path: 'a.txt' },
      { ...change, path: 'b.txt' },
    ];
    const review = (input, options) =>
      decide({ tool, input, answer: 'n', options: { workspaceDir: workspace, ...options } });
    const rule = (path, level) => () => ({
      rules: [parsePermissionRuleSpec(`${tool.name}(${path})`, 'policy', level)],
      sources: {},
    });
    const readOnly = await review({ edits }, { readOnlyCeiling: true });
    expectDenied('read-only batch', readOnly, 'mode');
    assert.equal(readOnly.prompts(), 0);
    const blocked = await review({ edits }, { permissionRules: rule('b.txt', 'deny') });
    expectDenied('deny on one target blocks the batch', blocked, 'policy');
    assert.equal(blocked.prompts(), 0);
    const required = await review(
      { edits },
      {
        interactionMode: () => 'full',
        permissionRules: rule('b.txt', 'ask'),
      }
    );
    expectDenied('review applies to every target', required, 'user');
    assert.equal(required.prompts(), 1);
    const mixed = await review(
      { path: 'a.txt', edits: [change, edits[1]] },
      {
        interactionMode: () => 'manual',
        permissionRules: rule('a.txt', 'allow'),
      }
    );
    expectDenied('one file grant does not cover another', mixed, 'user');
    assert.equal(mixed.prompts(), 1);
    const protectedBatch = await review(
      { edits: [edits[0], { ...change, file_path: '.env' }] },
      { printMode: true }
    );
    expectDenied('protected batch without a terminal', protectedBatch, 'headless');
    assert.equal(protectedBatch.decision.denialKind, 'protected-headless');
    const batch = { edits: [edits[0], { ...edits[0], old_string: 'other' }] };
    const ordinary = await review(batch);
    expectDenied('decline a single-file batch', ordinary, 'user');
    assert.equal(ordinary.prompts(), 1);
    const preview = describeCliToolApproval(request(tool, batch), 'workspace-write', localEnv);
    assert.equal(describeApprovalDialog(preview, batch).subject, 'a.txt');
    assert.equal(describeApprovalDialog(preview, { edits }).subject, 'a.txt, b.txt');
  }
  ok('batch targets honor file rules, read-only ceilings and protected paths');
  {
    const input = {
      patch: '*** Begin Patch\n*** Add File: a.txt\n+one\n*** Add File: b.txt\n+two\n*** End Patch',
    };
    const check = (file, level) =>
      decide({
        tool: applyPatchTool,
        input,
        answer: 'n',
        options: {
          workspaceDir: workspace,
          interactionMode: () => 'manual',
          permissionRules: () => ({
            rules: [parsePermissionRuleSpec(`apply_patch(${file})`, 'policy', level)],
            sources: {},
          }),
        },
      });
    const denied = await check('b.txt', 'deny');
    expectDenied('deny on the second file blocks the whole patch', denied, 'policy');
    assert.equal(denied.prompts(), 0);
    const partial = await check('a.txt', 'allow');
    expectDenied('allow on one path cannot authorize a sibling', partial, 'user');
    assert.equal(partial.prompts(), 1);
    const preview = describeCliToolApproval(
      request(applyPatchTool, input),
      'workspace-write',
      localEnv
    );
    assert.equal(describeApprovalDialog(preview, input).subject, 'a.txt, b.txt');
    ok('one explicit patch requires authority over every file');
  }

  // ── protected paths confirm once in every mode, session grant is sticky ──
  const protectedYes = await decide({
    tool: writeFileTool,
    input: { path: '.env', content: 'SECRET=1' },
    answer: 'y',
  });
  assert.equal(protectedYes.decision.approved, true);
  assert.equal(protectedYes.prompts(), 1);
  const protectedSecond = await protectedYes.hook(
    request(writeFileTool, { path: '.env', content: 'SECRET=2' })
  );
  assert.equal(protectedSecond.approved, true, 'approving once is not a session grant');
  const protectedAlways = await decide({
    tool: writeFileTool,
    input: { path: '.env', content: 'SECRET=1' },
    answer: 'a',
  });
  assert.equal(protectedAlways.decision.approved, true);
  const protectedAfterAlways = await protectedAlways.hook(
    request(writeFileTool, { path: '.env', content: 'SECRET=2' })
  );
  assert.equal(protectedAfterAlways.approved, true, 'session protected grant is sticky');
  const protectedNo = await decide({
    tool: writeFileTool,
    input: { path: '.env', content: 'SECRET=1' },
    answer: 'n',
  });
  expectDenied('protected path declined', protectedNo, 'policy');
  const protectedHeadless = await decide({
    tool: writeFileTool,
    input: { path: '.env', content: 'SECRET=1' },
  });
  expectDenied('protected path headless', protectedHeadless, 'headless');
  assert.equal(protectedHeadless.decision.denialKind, 'protected-headless');
  ok('protected paths ask once per mode and keep the session grant');

  // ── host hook asks force a confirmation in every mode ──
  const hookAskContext = { hookAsks: [{ hook: 'probe-hook', reason: 'needs a human' }] };
  const hookAskHeadless = await decide({
    tool: execTool,
    input: { command: 'ls -la' },
    context: hookAskContext,
  });
  expectDenied('hook ask headless', hookAskHeadless, 'headless');
  assert.equal(hookAskHeadless.decision.denialKind, 'hook-headless');
  const hookAskYes = await decide({
    tool: execTool,
    input: { command: 'ls -la' },
    context: hookAskContext,
    answer: 'y',
  });
  assert.equal(hookAskYes.decision.approved, true);
  assert.equal(hookAskYes.prompts(), 1);
  ok('host hook asks are honored in every mode');

  // ── device risk tiers: destructive asks even in full, reversible does not ──
  const deviceDestructive = await decide({
    tool: deviceExecTool,
    input: { command: 'reboot' },
    env: deviceEnv,
    options: { ...deviceOptions, interactionMode: () => 'full' },
  });
  expectDenied('destructive device headless', deviceDestructive, 'headless');
  assert.match(deviceDestructive.decision.reason, /destructive device operation/);

  const deviceReversible = await decide({
    tool: deviceFileWriteTool,
    input: { path: '/tmp/x.txt', remote_path: '/tmp/x.txt', content: 'x' },
    env: deviceEnv,
    options: { ...deviceOptions, interactionMode: () => 'full' },
  });
  assert.equal(deviceReversible.decision.approved, true);
  assert.equal(deviceReversible.prompts(), 0);

  const deviceTrusted = await decide({
    tool: deviceExecTool,
    input: { command: 'reboot' },
    env: deviceEnv,
    options: { ...deviceOptions, interactionMode: () => 'full', deviceTrust: 'full' },
  });
  assert.equal(deviceTrusted.decision.approved, true);
  assert.equal(deviceTrusted.prompts(), 0);

  const deviceManualYes = await decide({
    tool: deviceExecTool,
    input: { command: 'reboot' },
    env: deviceEnv,
    options: deviceOptions,
    answer: 'y',
  });
  assert.equal(deviceManualYes.decision.approved, true);
  assert.equal(deviceManualYes.prompts(), 1);
  const deviceSecondCall = await decide({
    tool: deviceExecTool,
    input: { command: 'reboot' },
    env: deviceEnv,
    options: deviceOptions,
  });
  expectDenied('device destructive after one call', deviceSecondCall, 'headless');
  ok('device risk tiers gate destructive work and trust opt-ins');

  // ── the structured preview keeps its public fields ──
  const previewOf = (tool, input, mode = 'workspace-write', options = {}) =>
    describeCliToolApproval(request(tool, input), mode, localEnv, options);
  const execReadonly = previewOf(execTool, { command: 'ls -la' });
  assert.equal(execReadonly.sideEffect, 'readonly');
  assert.equal(execReadonly.requiresApproval, false);
  assert.match(execReadonly.decisionContext, /readonly tool/);
  const execWrite = previewOf(execTool, { command: 'rm -f note.txt' });
  assert.equal(execWrite.sideEffect, 'local_write');
  assert.equal(execWrite.requiresApproval, true);
  const hardBlock = previewOf(execTool, { command: 'rm -rf /' }, 'full-access');
  assert.match(hardBlock.hardBlockReason ?? '', /^Blocked dangerous command:/);
  const trusted = previewOf(writeFileTool, { path: 'a.txt', content: 'x' }, 'workspace-write', {
    trustedTools: ['write_file'],
  });
  assert.equal(trusted.trusted, true);
  assert.equal(trusted.trustedPattern, 'write_file');
  assert.equal(trusted.workspaceFileMutation, true);
  const denied = previewOf(writeFileTool, { path: 'a.txt', content: 'x' }, 'workspace-write', {
    deniedTools: ['write_*'],
  });
  assert.equal(denied.denied, true);
  assert.equal(denied.deniedPattern, 'write_*');
  const auto = previewOf(writeFileTool, { path: 'a.txt', content: 'x' }, 'workspace-write', {
    approvalPolicy: 'never',
  });
  assert.equal(auto.autoApproved, true);
  const board = previewOf(deviceExecTool, { command: 'ls' }, 'workspace-write', {
    boardMode: () => true,
  });
  assert.equal(board.boardAutoApproved, true);
  ok('the approval preview keeps its decision fields');

  const store = await load('packages/core/dist/task/task-store.js');
  const { listEvidenceRecords } = await load('packages/core/dist/task-runtime/artifacts.js');
  const { taskPlanUpdateTool, recordFailureTool, recordRepairTool } = await load(
    'packages/tools/dist/task-tools.js'
  );
  const { taskId } = await store.createDraftTask(workspace, 'bound goal');
  const other = await store.createDraftTask(workspace, 'unrelated goal');
  const unbound = { workspaceDir: workspace };
  const bound = { ...unbound, taskId };
  const todos = [{ content: 'one', status: 'in_progress' }];
  const hook = createCliToolApprovalHook('workspace-write', deviceEnv, deviceOptions);
  const inspect = () => request(deviceExecTool, { command: 'ls' });
  await todoWriteTool.execute({ todos }, unbound);
  await hook(inspect());
  assert.equal((await listEvidenceRecords(workspace))[0].taskId, undefined);
  assert.equal(await store.buildTaskContextBrief(workspace), '');
  assert.match(await store.buildTaskContextBrief(workspace, taskId), /bound goal/);
  assert.equal((await store.getTaskStateSnapshot(workspace, taskId)).plan.length, 0);
  await todoWriteTool.execute({ todos }, bound);
  await hook({ ...inspect(), taskId });
  assert.equal((await listEvidenceRecords(workspace))[0].taskId, taskId);
  assert.equal((await store.getTaskStateSnapshot(workspace, taskId)).plan[0].title, 'one');
  for (const tool of [taskPlanUpdateTool, recordFailureTool, recordRepairTool]) {
    const input = {
      task_id: other.taskId,
      symptom: 'oops',
      action: 'fix',
      steps: [{ step_id: 'a', title: 'a' }],
    };
    assert.match(await tool.execute(input, bound), /conflict/);
  }
  assert.deepEqual(
    (await store.listTaskEvents(workspace, other.taskId)).map((e) => e.type),
    ['task_created']
  );
  ok('session todos, subagent briefs and device decisions never borrow another task');
} finally {
  await fs.rm(workspace, { recursive: true, force: true });
}

console.log(`[approval-policy-contract] PASS (${checks} checks)`);
