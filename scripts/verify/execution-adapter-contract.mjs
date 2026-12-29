#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createAgent, InMemorySessionStore, registerBuiltinTools } from '@rdk-moss/agent';

const root = path.resolve(import.meta.dirname, '../..');
const adapters = await import(
  pathToFileURL(path.join(root, 'packages/tools/dist/execution-adapter.js')).href
);
const { createDeviceExecutionAdapter, createLocalExecutionAdapter, formatCommandResult } = adapters;
const { resolveExecutable, trustedSearchDirs } = await import(
  pathToFileURL(path.join(root, 'packages/foundation/dist/utils/resolve-executable.js')).href
);

let checks = 0;
function ok(name) {
  checks += 1;
  console.log(`[execution-adapter-contract] ok ${name}`);
}

{
  const visited = [];
  let first = 'C:\\programs';
  const options = {
    platform: 'win32',
    env: { Path: '.;relative;C:\\ws\\bin;C:\\alias;C:\\first;C:\\later' },
    processCwd: 'C:\\ws',
    cwd: 'C:\\child',
    home: 'C:\\home',
    realpath(dir) {
      visited.push(dir);
      if (dir === 'C:\\alias') return 'C:\\CHILD\\tools';
      return dir === 'C:\\first' ? first : dir;
    },
    isFile: (file) => file.endsWith('.exe'),
  };
  assert.equal(resolveExecutable('tool', options), 'C:\\first\\tool.exe');
  assert.ok(!visited.includes('C:\\later'), 'searched PATH after a match');
  assert.deepEqual(trustedSearchDirs(options), ['C:\\first', 'C:\\later']);
  first = 'C:\\ws\\other';
  assert.equal(resolveExecutable('tool', options), 'C:\\later\\tool.exe');
  assert.equal(resolveExecutable('tool', { ...options, isFile: () => false }), null);
  ok('lookup stops at the first trusted match and rechecks directory aliases on every call');
}

const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-execution-adapter-'));
const local = createLocalExecutionAdapter({
  invocation: (command) => ({ cmd: 'bash', args: ['-c', command] }),
});

try {
  const result = await local.execute({
    command: 'printf local-ok; printf local-err >&2',
    workspaceDir: workspace,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'local-ok');
  assert.equal(result.stderr, 'local-err');
  assert.match(
    formatCommandResult(result, { command: 'local', workspaceDir: workspace }),
    /local-ok/
  );
  assert.match(
    formatCommandResult(result, { command: 'local', workspaceDir: workspace }),
    /--- stderr ---/
  );
  const quiet = await local.execute({ command: 'exit 0', workspaceDir: workspace });
  assert.match(
    formatCommandResult(quiet, { command: 'exit 0', workspaceDir: workspace }),
    /exit_code: 0/
  );
  assert.doesNotMatch(
    formatCommandResult(
      { ...quiet, exitCode: null },
      { command: 'unknown', workspaceDir: workspace }
    ),
    /exit_code: 0/
  );
  ok('quiet verification reports the observed status without assuming missing exits succeeded');
  await assert.rejects(
    local.execute({ command: 'printf failed; exit 3', workspaceDir: workspace }),
    (error) => error.exitCode === 3 && error.stdout === 'failed'
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    local.execute({ command: 'sleep 1', workspaceDir: workspace, signal: controller.signal })
  );
  ok('local execution preserves output, nonzero ProcessError, and cancellation');

  const calls = [];
  const device = {
    target: { deviceId: 'fake', kind: 'linux', host: 'localhost' },
    status: 'connected',
    async exec(command, options) {
      calls.push({ persistent: false, command, options });
      return { command, exitCode: 0, stdout: 'once', stderr: '', timedOut: false, durationMs: 1 };
    },
    async execPersistent(command, options) {
      calls.push({ persistent: true, command, options });
      return {
        command,
        exitCode: 0,
        stdout: 'persistent',
        stderr: '',
        timedOut: false,
        durationMs: 1,
      };
    },
    async readFile() {
      return '';
    },
    async writeFile() {},
    async listDir() {
      return [];
    },
    async disconnect() {},
  };
  const persistent = createDeviceExecutionAdapter(device);
  const once = createDeviceExecutionAdapter(device, { persistent: false });
  const abort = new AbortController();
  assert.equal(
    (
      await persistent.execute({
        command: 'a',
        workspaceDir: workspace,
        timeoutMs: 4321,
        signal: abort.signal,
      })
    ).stdout,
    'persistent'
  );
  assert.equal((await once.execute({ command: 'b', workspaceDir: workspace })).stdout, 'once');
  assert.deepEqual(
    calls.map((call) => call.persistent),
    [true, false]
  );
  assert.equal(calls[0].options.timeoutMs, 4321);
  assert.equal(calls[0].options.signal, abort.signal);
  ok('device execution preserves persistent and one-shot shell selection');

  const nonzero = formatCommandResult(
    { exitCode: 7, stdout: 'bad', stderr: 'details', timedOut: false },
    { command: 'x', workspaceDir: workspace, device: true }
  );
  assert.match(nonzero, /exit_code: 7/);
  assert.match(nonzero, /--- stderr ---\ndetails/);
  const timedOut = formatCommandResult(
    { exitCode: null, stdout: 'partial', stderr: '', timedOut: true },
    { command: 'x', workspaceDir: workspace, device: true, timeoutMs: 1234 }
  );
  assert.match(timedOut, /device timeout after 1234ms/);
  assert.match(timedOut, /read-only/);
  assert.doesNotMatch(timedOut, /raise timeout_ms|nohup/);
  // looksBinary treats short captures (<20 chars) as text; use a realistic
  // binary blob so the suppression path is exercised.
  const binary = formatCommandResult(
    { exitCode: 0, stdout: '\u0000'.repeat(64), stderr: '', timedOut: false },
    { command: 'x', workspaceDir: workspace, device: true }
  );
  assert.match(binary, /binary output/);
  const long = formatCommandResult(
    { exitCode: 0, stdout: 'x'.repeat(90_000), stderr: '', timedOut: false },
    { command: 'x', workspaceDir: workspace }
  );
  assert.match(long, /chars omitted/);
  ok('shared formatting preserves nonzero, timeout, binary, and truncation behavior');

  // The spill copy is written after the egress filter, so a credential that the
  // model-facing result masks must not survive in the recovery file. The
  // formatter is shared, so local and device must both redact it.
  const secret = 'sk-probe-0123456789abcdefghijklmnop';
  process.env.MOSS_VERIFY_PROBE_KEY = secret;
  try {
    for (const deviceMode of [false, true]) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const leak = formatCommandResult(
        {
          exitCode: 0,
          stdout: `${'x'.repeat(45_000)}\nKEY=${secret}\n${'y'.repeat(45_000)}`,
          stderr: '',
          timedOut: false,
        },
        { command: 'leak', workspaceDir: workspace, device: deviceMode }
      );
      const spilled = leak.match(/full output: (\S+)/);
      assert.ok(spilled, `${deviceMode ? 'device' : 'local'} truncation points at a spill file`);
      const body = await fs.readFile(path.join(workspace, spilled[1]), 'utf8');
      assert.equal(
        body.includes(secret),
        false,
        `${deviceMode ? 'device' : 'local'} spill copy drops the known secret`
      );
      assert.match(body, /\[REDACTED\]/);
    }
    ok('shared spill path applies egress redaction for local and device output');
  } finally {
    delete process.env.MOSS_VERIFY_PROBE_KEY;
  }

  // Exercise the public agent stream, including tool dispatch and CLI classification.
  const { createRunCompletionTracker, noteRunCompletionEvent } = await import(
    pathToFileURL(path.join(root, 'dist/cli/run-completion.js')).href
  );
  const { resolveRunOutcome } = await import(
    pathToFileURL(path.join(root, 'dist/cli/run-outcome.js')).href
  );
  async function foreground({ command = 'node fixture.cjs', hook, adapter, post } = {}) {
    let requested = false;
    const runner = createAgent({
      llmProvider: {
        id: 'process-fixture',
        displayName: 'Process fixture',
        capabilities: { streaming: false },
        async complete() {
          if (requested)
            return { stopReason: 'end_turn', content: [{ type: 'text', text: 'Summary' }] };
          requested = true;
          return {
            stopReason: 'tool_use',
            content: [{ type: 'tool_use', name: 'exec', id: 'fixture', input: { command } }],
          };
        },
      },
      sessionStore: new InMemorySessionStore(),
      workspaceDir: workspace,
      domainPrompt: false,
      maxLLMRetries: 0,
      ...(adapter ? { executionAdapter: adapter } : {}),
    });
    registerBuiltinTools(runner);
    if (hook)
      runner.registerPreToolHook({
        name: hook,
        priority: 0,
        async check() {
          return { action: 'block', reason: 'not permitted' };
        },
      });
    if (post)
      runner.registerPostToolHook({
        name: 'fixture',
        priority: 0,
        async process() {
          return { result: post };
        },
      });
    const tracker = createRunCompletionTracker();
    let end;
    try {
      for await (const e of runner.streamChat('fixture', 'check', { maxTurns: 3 })) {
        noteRunCompletionEvent(tracker, e);
        if (e.type === 'tool_end') end = e;
      }
      assert.ok(end);
      const { exitCode } = resolveRunOutcome({ tracker, finalText: 'Summary' });
      return { end, exitCode, block: tracker.safetyBlocks?.[0]?.kind };
    } finally {
      await runner.close();
    }
  }
  const file = path.join(workspace, 'fixture.cjs');
  for (const output of [
    'Blocked dangerous command: a fixture',
    'Command blocked: a fixture',
    'Error: fixture',
    'exit_code: 7',
    'Operation blocked by workspace policy.',
  ]) {
    await fs.writeFile(file, 'console.log(' + JSON.stringify(output) + ');');
    const { end, exitCode, block } = await foreground();
    assert.ok(end.content.includes(output));
    assert.deepEqual(end.execution, { exitCode: 0, timedOut: false });
    assert.deepEqual([end.isError, exitCode, block], [false, 0, undefined], output);
  }
  for (const hook of ['check', 'policy-hook']) {
    const { end, exitCode, block } = await foreground({ hook });
    assert.equal(end.execution, 'hook-blocked');
    assert.deepEqual([end.isError, exitCode, block], [true, 9, 'hook'], hook);
  }
  const { registerPreToolHook } = await import(
    pathToFileURL(path.join(root, 'packages/core/dist/tools/tool-hooks.js')).href
  );
  const unregister = registerPreToolHook(async () => ({ ok: false, message: 'not permitted' }));
  try {
    assert.equal((await foreground()).block, 'hook');
  } finally {
    unregister();
  }
  ok('process text is data and real hook refusals survive arbitrary hook names');
  for (const [exitCode, timedOut] of [
    [null, false],
    [0, true],
    [4, false],
  ]) {
    const adapter = {
      async execute() {
        return { exitCode, timedOut, stdout: 'exit_code: 0', stderr: '' };
      },
    };
    const { end } = await foreground({ adapter });
    assert.equal(end.isError, true);
    assert.deepEqual(end.execution, { exitCode, timedOut });
    if (exitCode === null || timedOut) {
      assert.match(end.content, /read-only.*reconciliation/);
      assert.doesNotMatch(end.content, /raise timeout_ms|use run_in_background/);
    }
  }
  await fs.writeFile(file, 'process.exitCode=3;');
  assert.equal((await foreground({ post: 'exit_code: 0' })).end.isError, true);
  const protectedTracker = createRunCompletionTracker();
  noteRunCompletionEvent(protectedTracker, {
    type: 'tool_end',
    toolCallId: 'protected',
    toolName: 'exec',
    isError: false,
    outcome: 'ok',
    execution: { exitCode: 0, timedOut: false },
    result: 'redacted',
    protectedPathChanges: [{ path: '.git/config', kind: 'modified' }],
  });
  assert.equal(resolveRunOutcome({ tracker: protectedTracker, finalText: 'Summary' }).exitCode, 9);
  const invalid = await foreground({ command: 43 });
  assert.equal(invalid.end.isError, true);
  assert.equal(invalid.block, undefined);
  ok('unknown, timed out and nonzero exits remain errors, invalid arguments are not hook denials');

  const hostCalls = [];
  const agent = createAgent({
    llmProvider: {
      id: 'scripted-execution-adapter',
      displayName: 'Scripted execution adapter',
      capabilities: { streaming: false },
      async complete(request) {
        const seen = JSON.stringify(request.messages);
        if (seen.includes('host-exec-output') || seen.includes('host-exit-output')) {
          return { stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] };
        }
        const command = seen.includes('run exit-now') ? 'exit-now' : 'echo local';
        return {
          stopReason: 'tool_use',
          content: [
            { type: 'tool_use', id: `host-exec-${command}`, name: 'exec', input: { command } },
          ],
        };
      },
    },
    sessionStore: new InMemorySessionStore(),
    executionAdapter: {
      async execute(spec) {
        hostCalls.push(spec);
        if (spec.command === 'exit-now') {
          return {
            exitCode: 7,
            stdout: 'host-exit-output',
            stderr: 'host-exit-stderr',
            timedOut: false,
          };
        }
        return {
          exitCode: 0,
          stdout: 'host-exec-output',
          stderr: '',
          timedOut: false,
        };
      },
    },
    workspaceDir: workspace,
    domainPrompt: false,
    maxLLMRetries: 0,
  });
  registerBuiltinTools(agent);
  try {
    await agent.chat('host-execution', 'run the command', { maxTurns: 3 });
    assert.equal(hostCalls.length, 1);
    assert.equal(hostCalls[0].command, 'echo local');
    assert.match(
      JSON.stringify(hostCalls[0]),
      new RegExp(workspace.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    );
    const history = await agent.config.sessionStore.loadMessages('host-execution');
    assert.match(JSON.stringify(history), /host-exec-output/);
    ok('createAgent executionAdapter handles a real exec tool call');

    // A host adapter that resolves a non-zero result instead of rejecting uses
    // the shared failure encoding; the tool loop still sees an error result.
    await agent.chat('host-execution-nonzero', 'run exit-now', { maxTurns: 3 });
    assert.equal(hostCalls.length, 2);
    const failed = JSON.stringify(
      await agent.config.sessionStore.loadMessages('host-execution-nonzero')
    );
    assert.match(failed, /exit_code: 7\\n/);
    assert.match(failed, /--- stderr ---\\nhost-exit-stderr/);
    assert.match(failed, /host-exit-output/);
    ok('resolved non-zero host results keep the shared failure encoding');
  } finally {
    await agent.close();
  }
} finally {
  await fs.rm(workspace, { recursive: true, force: true });
}

console.log(`[execution-adapter-contract] PASS (${checks} checks)`);
