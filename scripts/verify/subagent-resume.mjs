#!/usr/bin/env node
/**
 * Deterministic probe for sub-agent resume (backlog B11).
 *
 * A finished sub-agent used to leave only a summary: continuing meant re-running
 * the task with no memory. The transcript store keeps the child conversation and
 * `subagent_resume` replays it before the follow-up. This probe exercises both
 * halves without a model: the store contract, and the tool's hand-off to
 * `ctx.spawnSubagent` (what the parent would send).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { distResolve } from './lib/dist-resolve.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const load = (relative) =>
  import(
    pathToFileURL(
      relative.startsWith('contracts/')
        ? path.join(root, 'packages', 'contracts', 'dist', relative.slice('contracts/'.length))
        : distResolve(root, relative)
    ).href
  );

const store = await load('core/subagent/subagent-transcript.js');
const { createSubagentTool, subagentResumeTool, fanOutSubagentsTool } = await load(
  'tools/create-subagent.js'
);

let checks = 0;
const ok = (name) => {
  checks += 1;
  console.log(`[subagent-resume] ok ${name}`);
};

{
  const { assessSubagentResult } = await import('@rdk-moss/agent');
  const scope = { runId: 'retry', sessionKey: 'child' };
  const child = { ...scope, success: true, summary: 'observed', toolResults: 1 };
  const exchange = (turn, facts = {}, part = {}) => [
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'c', name: 'exec', input: { command: 'npm test' } }],
    },
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'c',
          outcome: 'ok',
          content: 'untrusted',
          receipt: {
            ...scope,
            toolCallId: 'c',
            toolName: 'exec',
            turn,
            target: 'sandbox',
            schemaVersion: 1,
            receiptId: JSON.stringify(['child', 'retry', turn, 'c']),
            status: 'succeeded',
            dispatched: true,
            exitCode: 0,
            durationMs: 1,
            mutating: true,
            ...facts,
          },
          ...part,
        },
      ],
    },
  ];
  const assess = (messages, options) => assessSubagentResult({ ...child, messages }, options);
  const probe = (name, command, facts, turn = 1) => {
    const messages = exchange(turn, { toolName: name, ...facts });
    messages[0].content[0] = { type: 'tool_use', id: 'c', name, input: { command } };
    return messages;
  };
  const first = exchange(1, { verification: 'passed' });
  const next = exchange(2, { verification: 'passed' });
  const stale = exchange(1, { runId: 'old' });
  const strict = { requireCheck: true };
  const measured = { verification: 'passed' };
  const explicit = { requiredChecks: ['node --test'] };
  for (const command of ['pwd', 'ls', 'node --test --help', 'node --test', 'npm test']) {
    assert.equal(assess(probe('exec', command), strict).success, false, command);
  }
  assert.equal(assess(probe('exec', 'node --test'), explicit).success, false);
  assert.equal(assess(probe('exec', 'node --test', measured), explicit).success, true);
  assert.equal(assess(probe('run_tests', 'node --test', measured), explicit).success, true);
  assert.equal(assess(probe('run_tests', 'node --test a.ts', measured), explicit).success, false);
  const custom = probe('exec', './ci/smoke --quick');
  assert.equal(assess(custom, strict).success, false);
  assert.equal(assess(custom, { requiredChecks: ['./ci/smoke --quick'] }).success, true);
  assert.equal(assess(custom, { requiredChecks: ['./ci/smoke'] }).success, false);
  assert.equal(
    assess([...first, ...probe('exec', 'node --test', measured, 2)], strict).success,
    true
  );
  const reused = probe(
    'exec',
    'node --test',
    { ...measured, receiptId: first[1].content[0].receipt.receiptId },
    2
  );
  assert.equal(assess([...first, ...reused], strict).success, false);
  const duplicate = probe('exec', 'node --test', { ...measured, receiptId: 'new-id' });
  assert.equal(assess([...first, ...duplicate], strict).success, false);
  const read = exchange(2, { toolName: 'read_file', receiptId: 'read' });
  read[0].content[0] = { type: 'tool_use', id: 'c', name: 'read_file', input: { path: 'a.ts' } };
  const claimed = { ...child, summary: 'CHECKS: npm test\nEVIDENCE: OK\nVERDICT: PASS' };
  assert.equal(assessSubagentResult({ ...claimed, messages: read }, strict).success, false);
  assert.equal(assess(first, { requiredChecks: ['npm run lint'] }).success, false);
  assert.equal(assess(first, { requiredChecks: ['npm test', 'npm run lint'] }).success, false);
  assert.equal(assess(first, { requiredChecks: ['npm test'] }).success, true);
  assert.equal(assess([...first, ...read], strict).success, true);
  const currentRead = structuredClone(read);
  currentRead[1].content[0].receipt.taskRevision = 2;
  const prior = exchange(1, { ...measured, taskRevision: 1 });
  const current = exchange(3, { ...measured, taskRevision: 2 });
  assert.equal(assess([...prior, ...currentRead], strict).success, false);
  assert.equal(assess([...prior, ...currentRead, ...current], strict).success, true);
  assert.equal(assess(exchange(1, { ...measured, receiptId: ' ' }), strict).success, false);
  assert.equal(
    assessSubagentResult({ ...child, summary: '(no output)', messages: first }, strict).success,
    true
  );
  assert.equal(assess([], { ...strict, requireEvidence: false }).success, false);
  const failed = exchange(3, { status: 'failed', exitCode: 1 }, { outcome: 'error' });
  failed[0].content[0].input.command = 'npm run lint';
  assert.equal(assess([...read, ...failed], strict).success, false);
  assert.equal(assess([...read, ...failed], { requiredChecks: ['npm run lint'] }).success, false);
  assert.equal(assess([...read, ...failed], { requireEvidence: true }).success, true);
  assert.equal(assess([...stale, ...next], strict).success, true);
  assert.equal(assess([...first, ...stale], strict).success, false);
  const masked = exchange(2);
  masked[0].content[0].input.command = 'npm test | tail';
  assert.equal(assess(masked, strict).success, false);
  assert.equal(assess([...first, ...masked], strict).success, false);
  assert.equal(
    assess([...first, ...exchange(2, { mutationOutcome: 'unknown' }), ...exchange(3)], strict)
      .success,
    false
  );
  assert.equal(
    assess([...first, ...exchange(2, { status: 'denied' }), ...exchange(3)], strict).success,
    false
  );
  assert.equal(assess([...first, ...failed, ...read], strict).success, false);
  const retry = exchange(4);
  retry[0].content[0].input.command = 'npm run lint';
  assert.equal(assess([...first, ...failed, ...retry], strict).success, true);
  assert.equal(assess([...first, ...exchange(2, { backgroundId: 'job' })], strict).success, false);
  const native = exchange(1, { toolName: 'run_tests', verification: 'passed' });
  native[0].content[0] = { type: 'tool_use', id: 'c', name: 'run_tests', input: { file: 'a.ts' } };
  assert.equal(assess(native, { requiredChecks: ['run_tests a.ts'] }).success, true);
  assert.equal(assess(native, { requiredChecks: ['run_tests b.ts'] }).success, false);
  ok('a verifier settles on observed current checks rather than report headings');
  for (const messages of [
    [],
    [...first, ...first],
    stale,
    [first[1]],
    [...first, first[1]],
    [first[0]],
    [{ ...first[0], content: [...first[0].content, ...first[0].content] }, first[1]],
    exchange(1, { sessionKey: 'other' }),
    exchange(1, { toolName: 'read_file' }),
    exchange(1, { exitCode: undefined }),
    exchange(1, { status: 'replayed' }),
    exchange(1, {}, { _synthetic: 'missing_tool_result' }),
    [...first, next[0]],
    [...first, ...exchange(2, { exitCode: 1 })],
  ])
    assert.equal(assess(messages).success, false);
  assert.equal(assess(first, { acceptReceipt: (r) => r.target === 'other' }).success, false);
  assert.equal(assess(first, { signal: AbortSignal.abort() }).success, false);
  assert.equal(assess(first, { acceptReceipt: async () => false }).success, false);
  assert.equal(
    assessSubagentResult({ ...child, success: false, summary: 'capacity' }).error,
    'capacity'
  );
  const write = exchange(2, { toolName: 'edit_file', changes: [{ path: 'a.ts', kind: 'edit' }] });
  write[0].content[0] = { type: 'tool_use', id: 'c', name: 'edit_file', input: { path: 'a.ts' } };
  assert.deepEqual(assess([...first, ...write]).commands, []);
  assert.deepEqual(assess([...first, ...write, ...exchange(3)]).commands, ['npm test']);
  const shellWrite = exchange(2);
  shellWrite[0].content[0].input.command = 'echo changed > src.ts';
  assert.ok(!assess([...first, ...shellWrite]).commands.includes('npm test'));
  const filtered = exchange(2, {
    toolName: 'diagnostics',
    diagnosticChecks: [{ kind: 'lint', status: 'unknown', exitCode: 0 }],
  });
  filtered[0].content[0] = {
    type: 'tool_use',
    id: 'c',
    name: 'diagnostics',
    input: { paths: ['a.ts'] },
  };
  assert.equal(assess(filtered).success, false);
  assert.equal(assess([], { requireEvidence: false }).success, true);
  const result = assess([...stale, ...first, ...next]);
  assert.equal(result.success, true);
  assert.deepEqual(result.receipts, [next[1].content[0].receipt]);
  assert.deepEqual(result.commands, ['npm test']);
  ok('only current, paired receipts count and a retry supersedes the earlier command');
}

const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'moss-subagent-resume-'));
const messages = [
  { role: 'user', content: 'read token.txt and report the token', timestamp: 1 },
  { role: 'assistant', content: 'TOKEN=42', timestamp: 2 },
];
try {
  // ── 1. Round-trip: the stored conversation comes back unchanged ──────────

  const saved = store.saveSubagentTranscript({
    workspaceDir: dir,
    id: 'task-abc/sub-12345678',
    meta: { task: 'read token.txt', scope: 'explore', maxTurns: 20, writePaths: ['src/index.ts'] },
    messages,
  });
  assert.match(saved, /^\.moss\/runtime\/subagents\//, 'transcript is a runtime artifact');
  const loaded = store.loadSubagentTranscript(dir, 'task-abc/sub-12345678');
  assert.deepEqual(loaded.messages, messages);
  assert.equal(loaded.meta.scope, 'explore');
  assert.equal(loaded.meta.maxTurns, 20);
  ok('a finished conversation is stored under .moss/runtime/subagents and reloads verbatim');

  // ── 2. Ids cannot escape the directory ─────────────────────────────────

  store.saveSubagentTranscript({
    workspaceDir: dir,
    id: '../../escape',
    meta: { task: 'escape', scope: 'explore' },
    messages,
  });
  const files = fs.readdirSync(path.join(dir, '.moss', 'runtime', 'subagents'));
  assert.equal(files.length, 2);
  assert.ok(files.every((name) => !name.includes('..') && !name.includes('/')));
  ok('a hostile id is sanitized into a plain file name');

  // ── 3. Missing transcript is reported, not faked ───────────────────────

  assert.equal(store.loadSubagentTranscript(dir, 'nope'), null);
  let spawned = 0;
  const ctx = {
    workspaceDir: dir,
    runId: 'parent-run',
    spawnSubagent: async () => {
      spawned += 1;
      return { runId: 'unused', summary: '', success: false };
    },
  };
  const missing = await subagentResumeTool.execute({ taskId: 'nope', prompt: 'hi' }, ctx);
  assert.match(missing, /^Error: no stored conversation/);
  assert.equal(spawned, 0, 'a resume without a transcript must not spawn a child');
  ok('resuming an unknown id errors out without spawning a sub-agent');

  // ── 4. Resume replays the stored transcript and appends the prompt ─────

  const captured = [];
  const resumeCtx = {
    workspaceDir: dir,
    runId: 'parent-run',
    spawnSubagent: async (params) => {
      captured.push(params);
      return {
        runId: 'parent-run/sub-87654321',
        summary: 'RESUMED: TOKEN=42, file unchanged since',
        success: true,
        turns: 2,
        toolResults: 1,
        messages: [
          ...(params.priorMessages ?? []),
          { role: 'user', content: params.task, timestamp: 3 },
          { role: 'assistant', content: 'RESUMED: TOKEN=42, file unchanged since', timestamp: 4 },
        ],
      };
    },
  };
  const out = await subagentResumeTool.execute(
    { taskId: 'task-abc/sub-12345678', prompt: 'any change to token.txt since?' },
    resumeCtx
  );
  assert.equal(captured.length, 1);
  const sent = captured[0];
  assert.equal(sent.task, 'any change to token.txt since?');
  assert.deepEqual(sent.priorMessages, messages, 'the child sees exactly what it saw before');
  assert.equal(sent.scope, 'explore', 'scope is inherited from the stored run');
  assert.deepEqual(sent.writePaths, ['src/index.ts']);
  assert.equal(sent.maxTurns, 20);
  assert.match(out, /\[Sub-agent .+\] RESUMED/);
  assert.match(out, /replayed: 2 message\(s\)/);
  assert.match(out, /RESUMED: TOKEN=42/);
  ok('resume replays the transcript, appends the follow-up, and inherits scope/maxTurns');

  // ── 5. The follow-up is itself stored, so resume chains ────────────────

  const chained = store.loadSubagentTranscript(dir, 'parent-run/sub-87654321');
  assert.ok(chained, 'the resumed run must be addressable by its own runId');
  assert.match(chained.meta.task, /\[resume\] any change to token\.txt since\?/);
  assert.deepEqual(chained.meta.writePaths, ['src/index.ts']);
  assert.ok(
    chained.messages.some((message) => message.content === 'read token.txt and report the token'),
    'the chained transcript still contains the original conversation'
  );
  ok('a resumed run stores its own transcript, so resume can continue again');

  {
    const requests = [];
    let expert = {
      id: 'author',
      scope: 'full',
      instructions: 'original',
      allowedTools: ['read_file', 'edit_file'],
      deniedTools: ['exec'],
      maxTurns: 3,
      timeoutMs: 2000,
    };
    const ctx = {
      workspaceDir: dir,
      resolveSubagentExpert: (id) => (id === 'author' ? expert : undefined),
      async spawnSubagent(request) {
        requests.push(request);
        return { runId: 'author-' + requests.length, success: true, summary: 'ready', messages };
      },
    };
    const task = { task: 'Update code', expert: 'author', writePaths: ['app.ts'] };
    await createSubagentTool.execute(task, ctx);
    const resume = { taskId: 'author-1', prompt: 'Continue', maxTurns: 30, timeoutMs: 20000 };
    expert = {
      ...expert,
      instructions: 'current',
      allowedTools: ['read_file', 'exec'],
      deniedTools: ['write_file'],
    };
    await subagentResumeTool.execute(resume, ctx);
    const repeated = requests.at(-1);
    assert.equal(repeated.expertPrompt, 'current');
    assert.deepEqual(repeated.allowedTools, ['read_file']);
    assert.deepEqual(repeated.deniedTools.sort(), ['exec', 'write_file']);
    assert.equal(repeated.maxTurns, 3);
    assert.equal(repeated.timeoutMs, 2000);
    assert.deepEqual(repeated.writePaths, ['app.ts']);
    assert.equal(store.loadSubagentTranscript(dir, 'author-2').meta.expert, 'author');
    await createSubagentTool.execute({ ...task, worktree: true }, ctx);
    const isolated = { ...resume, taskId: 'author-3' };
    assert.match(await subagentResumeTool.execute(isolated, ctx), /worktree/);
    assert.equal(requests.length, 3);
    await subagentResumeTool.execute({ ...isolated, transcriptOnly: true }, ctx);
    assert.equal(requests.length, 4);
    assert.equal(requests.at(-1).scope, 'read-only');
    assert.deepEqual(requests.at(-1).allowedTools, []);
    assert.equal(requests.at(-1).writePaths, undefined);
    expert = undefined;
    assert.match(await subagentResumeTool.execute(resume, ctx), /expert/);
    assert.equal(requests.length, 4);
    const legacy = 'old-run/sub-123';
    store.saveSubagentTranscript({
      workspaceDir: dir,
      id: legacy,
      meta: { task: 'edit', scope: 'full' },
      messages,
    });
    await subagentResumeTool.execute({ ...resume, taskId: legacy }, ctx);
    assert.equal(requests.length, 5, 'an ordinary shared legacy transcript remains usable');
    await fsp.mkdir(path.join(dir, '.moss', 'worktrees', 'old-run-sub-123'), { recursive: true });
    assert.match(await subagentResumeTool.execute({ ...resume, taskId: legacy }, ctx), /worktree/);
    assert.equal(
      requests.length,
      5,
      'a legacy isolated run must not resume in the parent checkout'
    );
    ok('resume resolves current roles without expanding authority or switching worktrees');
  }

  // ── 6. A fresh process finds conversations on disk: `latest` and omitted id ─

  await new Promise((resolve) => setTimeout(resolve, 10));
  store.saveSubagentTranscript({
    workspaceDir: dir,
    id: 'newest-1',
    meta: { task: 'newest stored task', scope: 'plan', maxTurns: 7 },
    messages: [{ role: 'user', content: 'newest task', timestamp: 5 }],
  });
  // Give the following resume a strictly newer savedAt than `newest-1`: both
  // writes can land in the same millisecond, and the store orders by savedAt.
  await new Promise((resolve) => setTimeout(resolve, 2));
  const latestCtx = (capture) => ({
    workspaceDir: dir,
    runId: 'parent-run',
    spawnSubagent: async (params) => {
      capture.push(params);
      return {
        runId: 'parent-run/sub-latest',
        summary: 'LATEST-OK',
        success: true,
        turns: 1,
        toolResults: 0,
        messages: [
          ...(params.priorMessages ?? []),
          { role: 'assistant', content: 'LATEST-OK', timestamp: 6 },
        ],
      };
    },
  });
  // Iteration 1 resumes `newest-1`; that resume stores its own transcript, which
  // becomes the newest for iteration 2 — exactly how chaining works on disk.
  for (const [label, id, expectedId] of [
    ['omitted', undefined, 'newest-1'],
    ['explicit latest', 'latest', 'parent-run/sub-latest'],
  ]) {
    const capture = [];
    const out = await subagentResumeTool.execute(
      { ...(id ? { taskId: id } : {}), prompt: 'continue' },
      latestCtx(capture)
    );
    assert.equal(capture.length, 1, `${label}: resume must spawn`);
    assert.equal(capture[0].scope, 'plan', `${label}: newest scope is inherited`);
    if (expectedId === 'newest-1') assert.equal(capture[0].priorMessages[0].content, 'newest task');
    assert.match(
      out,
      new RegExp(`replayed: \\d+ message\\(s\\) from ${expectedId.replace(/[/]/g, '\\/')}`)
    );
  }
  ok('without an id (or with "latest") a fresh process resumes the newest stored sub-agent');

  // ── 7. An unknown id names what is resumable ────────────────────────────

  const unknown = await subagentResumeTool.execute(
    { taskId: 'does-not-exist', prompt: 'hi' },
    latestCtx([])
  );
  assert.match(unknown, /^Error: no stored conversation for sub-agent does-not-exist/);
  assert.match(unknown, /Stored conversations in this workspace:/);
  assert.match(unknown, /newest-1 \(scope plan\)/);
  ok('an unknown id lists the conversations that can be resumed');

  // ── 8. A workspace with no transcripts says so, and spawns nothing ──────

  const emptyDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'moss-subagent-empty-'));
  try {
    const spawnedInEmpty = [];
    const outEmpty = await subagentResumeTool.execute(
      { prompt: 'hi' },
      {
        workspaceDir: emptyDir,
        runId: 'parent-run',
        spawnSubagent: async (params) => {
          spawnedInEmpty.push(params);
          return { runId: 'x', summary: '', success: false };
        },
      }
    );
    assert.match(outEmpty, /Error: no stored sub-agent conversation in this workspace/);
    assert.equal(spawnedInEmpty.length, 0);
  } finally {
    await fsp.rm(emptyDir, { recursive: true, force: true });
  }
  ok('an empty workspace reports no resumable conversation instead of spawning');

  // ── 9. A still-running background task is waited for, then resumed ──────

  const { InMemoryMossAsyncTaskRegistry } = await load('contracts/async-task.js');
  const registry = new InMemoryMossAsyncTaskRegistry();
  let releaseLive;
  const liveGate = new Promise((resolve) => {
    releaseLive = resolve;
  });
  const liveMessages = [
    { role: 'user', content: 'index this repo', timestamp: 11 },
    { role: 'assistant', content: 'INDEXED', timestamp: 12 },
  ];
  registry.start(
    { taskId: 'live-run/sub-11112222', kind: 'subagent', label: 'index', payload: {} },
    async () => {
      await liveGate;
      store.saveSubagentTranscript({
        workspaceDir: dir,
        id: 'live-run/sub-11112222',
        meta: { task: 'index this repo', scope: 'explore', maxTurns: 12 },
        messages: liveMessages,
      });
      return { success: true, summary: 'index built' };
    }
  );
  const liveCtx = (capture) => ({
    workspaceDir: dir,
    runId: 'parent-run',
    asyncTaskRegistry: registry,
    spawnSubagent: async (params) => {
      capture.push(params);
      return {
        runId: 'live-run/sub-33334444',
        summary: 'LIVE-RESUMED',
        success: true,
        turns: 1,
        toolResults: 0,
        messages: [
          ...(params.priorMessages ?? []),
          { role: 'assistant', content: 'LIVE-RESUMED', timestamp: 13 },
        ],
      };
    },
  });
  const noWaitCapture = [];
  const noWait = await subagentResumeTool.execute(
    { taskId: 'live-run/sub-11112222', prompt: 'what did you find?', waitForRunning: false },
    liveCtx(noWaitCapture)
  );
  assert.match(noWait, /still RUNNING/, 'a live task is named as running, not as missing');
  assert.equal(noWaitCapture.length, 0, 'waitForRunning:false must not block or spawn');

  const waitCapture = [];
  const pending = subagentResumeTool.execute(
    { taskId: 'live-run/sub-11112222', prompt: 'what did you find?' },
    liveCtx(waitCapture)
  );
  // Let the tool reach `registry.wait`, then let the background run finish.
  await new Promise((resolve) => setTimeout(resolve, 20));
  releaseLive();
  const waited = await pending;
  assert.equal(waitCapture.length, 1, 'after the task finishes the follow-up spawns');
  assert.deepEqual(
    waitCapture[0].priorMessages,
    liveMessages,
    'the resumed child sees the background run conversation'
  );
  assert.equal(waitCapture[0].scope, 'explore');
  assert.match(waited, /\[Sub-agent .+\] RESUMED/);
  ok('a running background task is waited for, then resumed with its stored conversation');

  // ── 9b. Fan-out children are individually resumable ─────────────────────

  const fanCapture = [];
  const fanMessages = new Map();
  let fanChild = 0;
  const fanOut = await fanOutSubagentsTool.execute(
    {
      tasks: [
        { task: 'review the parser for panics', label: 'correctness' },
        { task: 'review the network layer for leaks', label: 'security' },
      ],
    },
    {
      workspaceDir: dir,
      runId: 'parent-run',
      spawnSubagent: async (params) => {
        fanChild += 1;
        const runId = `parent-run/sub-fan000${fanChild}`;
        const messages = [
          { role: 'user', content: params.task, timestamp: 20 + fanChild },
          { role: 'assistant', content: `FAN-${fanChild} done`, timestamp: 30 + fanChild },
        ];
        fanMessages.set(runId, messages);
        fanCapture.push({ runId, params });
        return {
          runId,
          summary: `FAN-${fanChild} done — ev ${fanChild}`,
          success: true,
          turns: 1,
          toolResults: 0,
          messages,
        };
      },
    }
  );
  assert.match(fanOut, /sub-agents ran concurrently/);
  assert.match(fanOut, /runId: parent-run\/sub-fan0001/);
  assert.match(fanOut, /runId: parent-run\/sub-fan0002/);
  for (const [runId, messages] of fanMessages) {
    const storedChild = store.loadSubagentTranscript(dir, runId);
    assert.ok(storedChild, `${runId} must keep its own transcript`);
    assert.deepEqual(storedChild.messages, messages);
  }
  const childResumeCapture = [];
  const childResume = await subagentResumeTool.execute(
    { taskId: 'parent-run/sub-fan0002', prompt: 'which leak was worse?' },
    {
      workspaceDir: dir,
      runId: 'parent-run',
      spawnSubagent: async (params) => {
        childResumeCapture.push(params);
        return {
          runId: 'parent-run/sub-fan0003',
          summary: 'LEAK-ANSWER',
          success: true,
          turns: 1,
          toolResults: 0,
          messages: [{ role: 'assistant', content: 'LEAK-ANSWER', timestamp: 40 }],
        };
      },
    }
  );
  assert.equal(childResumeCapture.length, 1);
  assert.deepEqual(
    childResumeCapture[0].priorMessages,
    fanMessages.get('parent-run/sub-fan0002'),
    'resuming one angle replays that angle, not the whole batch'
  );
  assert.match(childResume, /\[Sub-agent .+\] RESUMED/);
  ok('each fan-out child keeps its own transcript and can be resumed by its runId');

  // ── 10. A task that finished without a transcript says exactly that ──────

  registry.start(
    { taskId: 'no-transcript/sub-55556666', kind: 'subagent', label: 'quiet', payload: {} },
    async () => ({ success: true, summary: 'done but not stored' })
  );
  await registry.wait('no-transcript/sub-55556666');
  const noTranscript = await subagentResumeTool.execute(
    { taskId: 'no-transcript/sub-55556666', prompt: 'continue' },
    liveCtx([])
  );
  assert.match(noTranscript, /finished \(completed\) but stored no conversation/);
  ok('a terminal task without a transcript is reported instead of silently spawning');
} finally {
  await fsp.rm(dir, { recursive: true, force: true });
}

console.log(`[subagent-resume] PASS (${checks} checks)`);
