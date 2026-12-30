// Install a build with createMossRuntime as shown in docs/embedded-runtime.md. No key needed.
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createMossRuntime, mossRuntimeCapabilities } from '@rdk-moss/agent';

assert.equal(mossRuntimeCapabilities.version, 1);
assert.equal(mossRuntimeCapabilities.diagnosticChecks, 1);
assert.equal(mossRuntimeCapabilities.initialToolDecision, 1);
assert.equal(mossRuntimeCapabilities.subagentAssessment, 1);
assert.equal(mossRuntimeCapabilities.skillSearch, 1);
const workspaceDir = await mkdtemp(join(tmpdir(), 'embedded-moss-'));
const file = 'sum.test.mjs';
const requests = [
  ['read_file', { path: file }],
  ['edit_file', { path: file, old_string: 'a - b', new_string: 'a + b' }],
  ['run_tests', { file }],
];
// Only the provider is scripted. Moss executes the tools and evaluates the real test.
const runtime = createMossRuntime({
  workspaceDir,
  sessionKey: 'demo',
  allowedTools: ['read_file', 'edit_file', 'run_tests'],
  llmProvider: {
    id: 'offline',
    displayName: 'Offline',
    capabilities: { streaming: false },
    async complete() {
      const next = requests.shift();
      if (!next)
        return {
          stopReason: 'end_turn',
          content: [{ type: 'text', text: 'See the recorded check.' }],
        };
      const [name, input] = next;
      return { stopReason: 'tool_use', content: [{ type: 'tool_use', name, input, id: name }] };
    },
  },
  hooks: {
    async onBeforeToolExec({ tool, fileChanges }) {
      if (tool.name === 'edit_file') {
        const change = fileChanges?.[0];
        if (!change?.diff || change.path !== file)
          return { approved: false, denialClass: 'user', reason: 'Unexpected edit' };
        console.log(change.diff);
      }
      // The host owns this disposable fixture. Replace this with the application's approval UI.
      return { approved: true };
    },
  },
});
try {
  await writeFile(
    join(workspaceDir, file),
    `import assert from 'node:assert/strict';
import test from 'node:test';
const sum = (a,b) => a - b;
test('sum adds both operands', () => assert.equal(sum(2,3),5));
`
  );
  runtime.subscribe((event) => {
    if (event.type === 'tool_end')
      console.log(event.toolName, event.receipt.status, event.receipt.exitCode);
  });
  const { conclusion } = await runtime.chat('Fix the sum and run the test.');
  assert.equal(conclusion.status, 'accepted');
  assert.equal(conclusion.criteria[0].metric, 'tests_pass');
  console.log(conclusion.status, conclusion.evidenceIds);
} finally {
  await runtime.close();
  await rm(workspaceDir, { recursive: true, force: true });
}
