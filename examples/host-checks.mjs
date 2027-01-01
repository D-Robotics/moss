// Run with "node examples/host-checks.mjs" after building or installing @rdk-moss/agent.
// Only the model is scripted. This host offers a single operation in a disposable project.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { MossAgent, InMemorySessionStore, execTool } from '@rdk-moss/agent';

const workspaceDir = await mkdtemp(join(tmpdir(), 'moss-checks-'));
const command = 'node --test sum.test.mjs';
const message = 'Run the unit tests and check they pass.';
const steps = [
  [
    'turn_decision',
    {
      disposition: 'execute',
      baseRevision: 0,
      inputSeq: 1,
      messageIds: ['request'],
      plan: ['Run the suite.'],
      changes: [
        {
          field: 'responseRequirements',
          operation: 'add',
          value: 'check:test',
          messageId: 'request',
          quote: message,
        },
      ],
    },
  ],
  ['exec', { command }],
];
const agent = new MossAgent({
  workspaceDir,
  taskIntent: true,
  domainPrompt: false,
  sessionStore: new InMemorySessionStore(),
  llmProvider: {
    id: 'offline',
    displayName: 'Scripted provider',
    capabilities: { streaming: false },
    async complete() {
      const step = steps.shift();
      if (!step)
        return { stopReason: 'end_turn', content: [{ type: 'text', text: 'The suite finished.' }] };
      const [name, input] = step;
      return { stopReason: 'tool_use', content: [{ type: 'tool_use', id: name, name, input }] };
    },
  },
  hooks: {
    onBeforeToolExec: ({ tool, input }) =>
      tool.name === 'exec' && input.command === command
        ? { approved: true }
        : { approved: false, reason: 'Only the example suite is available.' },
  },
  requireExecutionAdapter: true,
  executionAdapter: {
    target: 'fixture',
    async execute(spec) {
      assert.equal(spec.command, command);
      const output = await promisify(execFile)(
        process.execPath,
        ['--test', '--test-reporter=tap', 'sum.test.mjs'],
        { cwd: workspaceDir, timeout: 10000, signal: spec.signal }
      );
      return { ...output, exitCode: 0, timedOut: false };
    },
  },
});
agent.tools.register(execTool);
try {
  await writeFile(
    join(workspaceDir, 'sum.test.mjs'),
    "import assert from 'node:assert/strict'; import test from 'node:test'; test('add', () => assert.equal(2+3,5));"
  );
  let decisions = 0;
  const result = await agent.chat('example', message, {
    runId: 'test-run',
    userInput: { id: 'request', text: message },
    maxTurns: 5,
    acceptanceForIntent(intent) {
      decisions++;
      if (intent.state.responseRequirements.includes('check:test')) {
        return { criteria: [{ metric: 'tests_pass', expected: '==true', scope: 'local' }] };
      }
    },
  });
  const [operation] = result.toolResults;
  console.log({
    reply: result.stopReason,
    dispatched: operation?.receipt?.dispatched,
    exit: operation?.receipt?.exitCode,
    checks: result.conclusion?.criteria,
  });
  assert.equal(decisions, 1);
  assert.equal(result.toolResults.length, 1);
  assert.equal(result.stopReason, 'end_turn');
  assert.equal(operation.receipt.dispatched, true);
  assert.equal(operation.receipt.exitCode, 0);
  assert.equal(result.conclusion.criteria[0].result, 'pass');
  assert.deepEqual(result.conclusion.evidenceIds, [operation.receipt.receiptId]);
} finally {
  await agent.close();
  await rm(workspaceDir, { force: true, recursive: true });
}
