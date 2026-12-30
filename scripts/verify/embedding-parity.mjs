#!/usr/bin/env node
/** Replay the same requests through the actual CLI and the package entry.
 *  Only model responses are scripted. Both clients read, edit and test real files. */
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createMossRuntime, PiAiLLMProvider, createHttpStreamFunction } from '@rdk-moss/agent';
import { runProcess } from '../../packages/foundation/dist/utils/run-process.js';

const temp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'moss-embedding-parity-')));
const session = 'repair-check';
const model = 'offline-coder';
// Reproduce an inclusive-boundary bug on an isolated copy of the actual
// comparator used by Moss. Leave the checkout and its own oracle untouched.
const patched = await fs.readFile(
  path.resolve(import.meta.dirname, '../../packages/contracts/dist/evidence.js'),
  'utf8'
);
const correct = '? lhs >= rhs';
const broken = '? (lhs > rhs)';
assert.equal(patched.split(correct).length, 2);
const original = patched.replace(correct, broken);
const source = 'evidence.mjs';
const testFile = 'evidence.test.mjs';
const check = { name: 'run_tests', input: { file: testFile } };
const read = { name: 'read_file', input: { path: source } };
const edit = {
  name: 'edit_file',
  input: { path: source, old_string: broken, new_string: correct },
};
const deniedPrompt = 'Read evidence.mjs and fix the inclusive lower bound.';
const allowedPrompt =
  'The edit is approved now. Reproduce the failing test, read the source, fix it and rerun the test.';

async function makeProject(name) {
  const dir = path.join(temp, name);
  await fs.mkdir(dir);
  await fs.writeFile(path.join(dir, source), original);
  await fs.writeFile(
    path.join(dir, testFile),
    `import assert from 'node:assert/strict';
import test from 'node:test';
import {evaluateExpectation} from './evidence.mjs';
test('inclusive and exclusive lower bounds', () => {
  assert.equal(evaluateExpectation('>=30',30).result,'pass');
  assert.equal(evaluateExpectation('>=30',29).result,'fail');
  assert.equal(evaluateExpectation('>30',30).result,'fail');
});
`
  );
  return dir;
}

let script;
const server = http.createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
    res.writeHead(404);
    res.end();
    return;
  }
  let body = '';
  req.on('data', (chunk) => {
    body += chunk;
  });
  req.on('end', () => {
    let request;
    try {
      request = JSON.parse(body);
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    script.requests.push(request);
    const call = script.calls.shift();
    const delta = call
      ? {
          tool_calls: [
            {
              index: 0,
              id: script.id + '-' + script.requests.length,
              type: 'function',
              function: { name: call.name, arguments: JSON.stringify(call.input) },
            },
          ],
        }
      : { content: 'Finished.' };
    const frame = { choices: [{ index: 0, delta, finish_reason: call ? 'tool_calls' : 'stop' }] };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: ' + JSON.stringify(frame) + '\n\ndata: [DONE]\n\n');
  });
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;

async function cli(workspaceDir, prompt, approve, format = 'stream-json') {
  const child = await runProcess(process.execPath, {
    args: [
      path.resolve(import.meta.dirname, '../../bin/moss.cjs'),
      '-p',
      '--output-format',
      format,
      '--session',
      session,
      '--full-access',
      ...(approve ? [] : ['--disallowed-tools', 'edit_file']),
      prompt,
    ],
    cwd: workspaceDir,
    env: {
      PATH: process.env.PATH,
      HOME: temp,
      USERPROFILE: temp,
      ...(process.platform === 'win32'
        ? { SystemRoot: process.env.SystemRoot, TEMP: temp, TMP: temp }
        : {}),
      MOSS_CONFIG_DIR: path.join(temp, 'config'),
      MOSS_NO_TUI: '1',
      MOSS_NO_RDK_DOCS: '1',
      MOSS_JEV_ENABLED: '0',
      MOSS_LANG: 'en',
      PARITY_FAKE_KEY: 'offline',
    },
    timeout: 30000,
  }).catch((err) => {
    if (err.exitCode !== 9) throw err;
    return err;
  });
  assert.equal(child.exitCode, approve ? 0 : 9, child.stderr);
  if (format === 'json') return JSON.parse(child.stdout);
  const rows = child.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(rows.at(-1).type, 'result');
  const receipts = rows
    .filter((e) => e.type === 'user')
    .flatMap((e) => e.message.content.map((b) => b.receipt));
  return { receipts, conclusion: rows.at(-1).conclusion };
}

async function sdk(workspaceDir, prompt, approve) {
  const proposals = [];
  const llmProvider = new PiAiLLMProvider({
    apiKey: 'offline',
    model: { provider: 'custom', api: 'openai-completions', id: model, baseUrl },
    streamFn: createHttpStreamFunction({
      baseUrl,
      model,
      apiKey: 'offline',
      providerLabel: 'loopback',
    }),
  });
  const runtime = createMossRuntime({
    llmProvider,
    model,
    workspaceDir,
    sessionKey: session,
    storageDir: path.join(temp, 'host-state'),
    hooks: {
      async onBeforeToolExec({ tool, fileChanges }) {
        if (tool.name !== 'edit_file') return { approved: true };
        proposals.push(...fileChanges);
        return approve
          ? { approved: true }
          : { approved: false, denialClass: 'policy', denialKind: 'deny-rule', reason: 'No edits' };
      },
    },
  });
  try {
    const result = await runtime.chat(prompt);
    assert.equal(proposals.length, 1);
    assert.ok(proposals[0].diff.includes(broken));
    assert.ok(proposals[0].diff.includes(correct));
    const receipts = result.toolResults.map((r) => r.receipt);
    if (approve) {
      const version = receipts[2].changes[0].afterVersion;
      assert.equal(version, proposals[0].afterVersion);
      assert.equal((await runtime.readFile(source, version)).content, patched);
    }
    const history = await runtime.history();
    assert.deepEqual(
      history
        .flatMap((m) => m.message.content)
        .filter((b) => b.type === 'tool_result')
        .map((b) => b.receipt)
        .slice(-receipts.length),
      receipts
    );
    return { receipts, conclusion: result.conclusion };
  } finally {
    assert.deepEqual(await runtime.listTasks(), []);
    await runtime.close();
  }
}

async function exercise(run) {
  const dir = await makeProject(run.name);
  script = { calls: [read, edit], id: 'refuse', requests: [] };
  const denied = await run(dir, deniedPrompt, false);
  assert.deepEqual(
    denied.receipts.map((r) => r.status),
    ['succeeded', 'denied']
  );
  assert.equal(denied.conclusion.status, 'denied');
  assert.equal(denied.receipts[1].dispatched, false);
  assert.equal(await fs.readFile(path.join(dir, source), 'utf8'), original);

  script = { calls: [check, read, edit, check], id: 'allow', requests: [] };
  const fixed = await run(dir, allowedPrompt, true);
  const first = script.requests[0].messages;
  assert.ok(
    first.some((m) => m.role === 'tool' && m.tool_call_id === 'refuse-2'),
    'prior refusal survives process restart'
  );
  assert.deepEqual(
    fixed.receipts.map((r) => r.status),
    ['failed', 'succeeded', 'succeeded', 'succeeded']
  );
  assert.deepEqual(
    fixed.receipts.filter((r) => r.toolName === 'run_tests').map((r) => r.exitCode),
    [1, 0]
  );
  assert.equal(await fs.readFile(path.join(dir, source), 'utf8'), patched);
  assert.equal(fixed.conclusion.status, 'accepted');
  assert.deepEqual(fixed.conclusion.unmet, []);
  assert.equal(fixed.conclusion.criteria[0].metric, 'tests_pass');
  assert.equal(fixed.conclusion.criteria[0].result, 'pass');
  assert.ok(fixed.conclusion.criteria[0].evidenceId);
  assert.ok(fixed.conclusion.evidenceIds.includes(fixed.conclusion.criteria[0].evidenceId));
  assert.equal(fixed.conclusion.criteria[0].evidenceId, fixed.receipts.at(-1).receiptId);
  await runProcess(process.execPath, {
    args: ['--test', testFile],
    cwd: dir,
    timeout: 15000,
  });
  assert.equal(fixed.receipts[1].version, fixed.receipts[2].changes[0].beforeVersion);
  await assert.rejects(fs.access(path.join(dir, '.moss', 'tasks.jsonl')), { code: 'ENOENT' });
  return [denied, fixed].map(({ receipts, conclusion }) => ({
    receipts: receipts.map(
      ({ toolCallId, toolName, status, dispatched, exitCode, verification, changes, denial }) => ({
        toolCallId,
        toolName,
        status,
        dispatched,
        exitCode,
        verification,
        changes,
        denial,
      })
    ),
    status: conclusion.status,
    revision: conclusion.revision,
    resumable: conclusion.recovery.resumable,
    criteria: conclusion.criteria.map(({ metric, expected, observed, required, result }) => ({
      metric,
      expected,
      observed,
      required,
      result,
    })),
  }));
}
try {
  await fs.mkdir(path.join(temp, 'config'));
  await fs.writeFile(
    path.join(temp, 'config', 'config.json'),
    JSON.stringify({ provider: 'openai-compatible', model, baseUrl, apiKeyEnv: 'PARITY_FAKE_KEY' })
  );
  const hosted = await exercise(sdk);
  assert.deepEqual(await exercise(cli), hosted);
  script = { calls: [check], id: 'final', requests: [] };
  const { conclusion } = await cli(
    path.join(temp, 'cli'),
    'Rerun the comparator test.',
    true,
    'json'
  );
  assert.equal(conclusion.status, 'accepted');
  assert.equal(conclusion.criteria[0].metric, 'tests_pass');
  console.log(
    'CLI and SDK agree on denied edit, restart, failed test, authorized repair and successful retest'
  );
} finally {
  await new Promise((resolve) => server.close(resolve));
  await fs.rm(temp, { recursive: true, force: true });
}
