import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { copySessionMessages } from '../../packages/core/dist/agent/moss-agent-types.js';
import { collectTouchedWorkspaceFiles } from '../../packages/context/dist/turn-watch.js';
import {
  ErrorCode,
  MossAgent,
  MossError,
  ProcessError,
  VersionedSessionStore,
  execTool,
} from '../../dist/index.js';

const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'moss-receipts-')));
const db = path.join(dir, 'history.sqlite');
const turns = ['before.ts', 'after.ts'].flatMap((file, timestamp) => [
  {
    role: 'assistant',
    content: [{ type: 'tool_use', name: 'read_file', id: 'c', input: { path: file } }],
  },
  { role: 'user', timestamp, content: [{ type: 'tool_result', tool_use_id: 'c' }] },
]);
assert.deepEqual(
  [...collectTouchedWorkspaceFiles(turns, dir).values()].map((row) => row.relativePath),
  ['before.ts', 'after.ts']
);
const store = new VersionedSessionStore(db);
const session = 'receipts';
const calls = [
  ['exec', { command: 'node -v' }, 'succeeded'],
  ['exec', { command: 'node -v' }, 'failed'],
  ['exec', { command: 'node -v' }, 'timed_out'],
  ['cancelled', {}, 'cancelled'],
  ['invalid', {}, 'not_executed'],
  ['uncertain', {}, 'unknown'],
  ['observation', {}, 'succeeded'],
  ['observation', {}, 'replayed'],
  ['refused', {}, 'denied'],
  ['host_veto', {}, 'denied'],
  ['exec', { command: 'node interrupted.js' }, 'unknown'],
  ['exec', { command: 'node prohibited.js' }, 'not_executed'],
];
let index = 0;
let observations = 0;
const hooks = [];
const approvals = new Map();
const providerOutputs = new Map();
const events = [];
let pauseAfter;
const completed = [];
const agent = new MossAgent({
  workspaceDir: dir,
  sessionStore: store,
  model: 'offline',
  domainPrompt: false,
  taskIntent: false,
  verificationGate: false,
  llmProvider: {
    id: 'offline',
    displayName: 'offline',
    capabilities: { streaming: false },
    async complete({ messages }) {
      assert.ok(!JSON.stringify(messages).includes('receipt-target'));
      for (const message of messages) {
        if (Array.isArray(message.content))
          for (const block of message.content)
            if (block.type === 'tool_result') providerOutputs.set(block.tool_use_id, block.content);
      }
      if (index === pauseAfter) {
        return {
          stopReason: 'end_turn',
          content: [{ type: 'text', text: 'Awaiting inspection.' }],
        };
      }
      const entry = calls[index++];
      if (!entry) return { stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] };
      return {
        stopReason: 'tool_use',
        content: [{ type: 'tool_use', name: entry[0], input: entry[1], id: 'call-' + index }],
      };
    },
  },
  executionAdapter: {
    target: 'receipt-target',
    async execute({ command }) {
      if (command === 'node interrupted.js')
        throw new ProcessError(null, 'partial', '', false, undefined, 'SIGTERM');
      if (command === 'node prohibited.js')
        throw new MossError({ code: ErrorCode.TOOL_NOT_ALLOWED, message: 'Sandbox policy' });
      return {
        exitCode: [0, 17, null][index - 1],
        timedOut: index === 3,
        stdout: 'exit_code: 0',
        stderr: '',
      };
    },
  },
  hooks: {
    async onBeforeToolExec({ tool, toolCallId, turn }) {
      approvals.set(toolCallId, turn);
      return tool.name === 'refused'
        ? { approved: false, denialClass: 'user' }
        : { approved: true };
    },
    onToolResult(call, result) {
      hooks.push(result);
    },
  },
});
agent.tools.register(execTool);
for (const name of ['refused', 'invalid', 'uncertain', 'observation', 'cancelled', 'host_veto']) {
  agent.tools.register({
    name,
    description: name,
    metadata: { sideEffectClass: name === 'observation' ? 'readonly' : 'local_write' },
    inputSchema: {
      type: 'object',
      properties: {},
      ...(name === 'invalid' ? { required: ['path'] } : {}),
    },
    async execute(_, ctx) {
      if (name === 'host_veto')
        throw new MossError({
          code: ErrorCode.TOOL_NOT_ALLOWED,
          message: 'No consent',
          context: { denialClass: 'user' },
        });
      if (name === 'uncertain') {
        ctx.reportUnknownMutation();
        return 'done';
      }
      if (name === 'observation') {
        observations++;
        ctx.reportExecutionFacts({ version: 'v2', target: 'sample', evidenceIds: ['ev-1'] });
        ctx.reportVerification('sample', 'passed');
        return 'fetched';
      }
      throw new Error('unexpected dispatch');
    },
  });
}

async function runProbes(stopAfter) {
  pauseAfter = stopAfter;
  let done;
  for await (const event of agent.streamChat(session, 'Run probes', {
    maxTurns: 14,
    toolAbortSignalFor: (id) => (id === 'call-4' ? AbortSignal.abort() : undefined),
  })) {
    if (event.type === 'tool_end') events.push(event);
    if (event.type === 'done') done = event.result;
    if (event.type === 'error') throw new Error(event.error);
  }
  assert.ok(done);
  completed.push(...done.toolResults);
  return done;
}

function reconcileProbe(tool) {
  const pending = agent.listUnsettledContextInvocations(session);
  assert.deepEqual(
    pending.map((entry) => entry.tool),
    [tool]
  );
  assert.equal(
    agent.reconcileContextInvocation(session, pending[0].id, 'The simulated target is unchanged.'),
    true
  );
  assert.deepEqual(agent.listUnsettledContextInvocations(session), []);
}

try {
  // Reconcile unknown writes between runs. Read-only observations can still run before reconciliation.
  await runProbes(3);
  reconcileProbe('exec');
  await runProbes(8);
  reconcileProbe('uncertain');
  const done = await runProbes();
  const receipts = events.map((e) => e.receipt);
  for (const { toolCallId, turn } of receipts.filter((r) => r.dispatched)) {
    assert.equal(approvals.get(toolCallId), turn, 'approval binds the same turn as dispatch');
  }
  assert.deepEqual(
    receipts.map((r) => r?.status),
    calls.slice(0, 9).map((c) => c[2])
  );
  assert.deepEqual(
    hooks.map((e) => e.receipt),
    receipts
  );
  assert.deepEqual(
    completed.map((e) => e.receipt),
    receipts
  );
  assert.deepEqual(hooks[1].execution, { exitCode: 17, timedOut: false });
  assert.deepEqual(hooks[8].denial, { denialClass: 'user' });
  assert.equal(index, 9, 'no new request after refusal');
  assert.equal(done.conclusion.status, 'denied');
  assert.equal(receipts[1].exitCode, 17);
  assert.equal(receipts[1].target, 'receipt-target');
  assert.equal(receipts[2].exitCode, null);
  assert.match(providerOutputs.get('call-1'), /^\[Process exit code: 0\]\n/);
  assert.match(providerOutputs.get('call-2'), /^\[Process exit code: 17\]\n/);
  assert.doesNotMatch(providerOutputs.get('call-3'), /\[Process exit code: 0\]/);
  assert.doesNotMatch(completed[0].content, /\[Process exit code:/);
  assert.equal(receipts[8].dispatched, false);
  assert.equal(receipts[5].mutationOutcome, 'unknown');
  assert.equal(receipts[6].verification, 'passed');
  assert.equal(receipts[6].version, 'v2');
  assert.deepEqual(receipts[6].evidenceIds, ['ev-1']);
  assert.equal(observations, 1);
  assert.equal(receipts[7].dispatched, false);
  assert.equal(receipts[7].verification, undefined);
  const lateEvents = [];
  const veto = await agent.chat('late', 'Ask the host before changing the file.', {
    onEvent: (event) => lateEvents.push(event.type),
  });
  assert.equal(lateEvents.filter((type) => type === 'tool_start').length, 1);
  assert.equal(veto.conclusion.status, 'denied');
  assert.equal(index, 10, 'a final host refusal must also stop the loop');
  assert.equal(veto.toolResults[0].receipt.status, 'denied');
  assert.equal(veto.toolResults[0].receipt.dispatched, false);
  assert.deepEqual(veto.toolResults[0].receipt, hooks.at(-1).receipt);
  const interrupted = await agent.chat('signals', 'Run the two checks');
  assert.deepEqual(
    interrupted.toolResults.map((r) => r.receipt.status),
    ['unknown', 'not_executed']
  );
  assert.equal(interrupted.toolResults[0].receipt.exitCode, null);
  assert.equal(interrupted.toolResults[1].receipt.exitCode, undefined);
  assert.equal(interrupted.toolResults[1].receipt.dispatched, false);
  const reader = new VersionedSessionStore(db);
  try {
    const history = await reader.loadMessages(session);
    const saved = copySessionMessages(history)
      .flatMap((m) => m.content)
      .filter((b) => b.type === 'tool_result');
    assert.deepEqual(
      saved.map((b) => b.receipt),
      receipts
    );
    assert.deepEqual(
      saved,
      history.flatMap((m) => m.content).filter((b) => b.type === 'tool_result')
    );
  } finally {
    reader.close();
  }
  console.log('Tool receipts match callback, stream, result and reopened history');
} finally {
  await agent.close();
  store.close();
  await fs.rm(dir, { force: true, recursive: true });
}
