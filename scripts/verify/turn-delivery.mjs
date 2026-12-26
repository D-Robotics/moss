import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  runAgentLoop,
  createStreamFunctionFromLlmProvider,
  PendingToolAbortStore,
} from '../../dist/index.js';
import { notifyLifecycle } from '../../packages/core/dist/tools/background-process-registry.js';
import { execBackgroundTool } from '../../packages/tools/dist/background-exec.js';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'moss-delivery-')));
const other = path.join(root, 'other');
fs.mkdirSync(other);
let seq = 0;
async function turn(
  sessionKey,
  {
    workspaceDir = root,
    call,
    fail = false,
    controller = new AbortController(),
    pendingToolAborts,
    currentMessages,
  } = {}
) {
  const saved = [],
    events = [],
    requests = [];
  const stream = runAgentLoop({
    runId: String(++seq),
    agentId: 'probe',
    sessionKey,
    systemPrompt: 'offline',
    currentMessages: currentMessages ?? [{ role: 'user', content: 'start', timestamp: 1 }],
    toolsForRun: call
      ? [
          {
            name: 'action',
            description: 'fixture',
            inputSchema: { type: 'object', properties: {} },
            metadata: { sideEffectClass: 'local_write' },
            execute: call,
          },
        ]
      : [],
    pendingToolAborts,
    toolCtx: { workspaceDir, sessionKey },
    modelDef: {
      id: 'probe',
      provider: 'offline',
      api: 'openai-completions',
      contextWindow: 32000,
      maxTokens: 1000,
    },
    contextTokens: 32000,
    maxTurns: 2,
    abortSignal: controller.signal,
    streamFn: createStreamFunctionFromLlmProvider({
      provider: {
        id: 'offline',
        capabilities: { streaming: false },
        async complete(input) {
          requests.push(input.messages);
          if (call && requests.length === 1)
            return {
              stopReason: 'tool_use',
              content: [{ type: 'tool_use', id: 'a1', name: 'action', input: {} }],
            };
          return { stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] };
        },
      },
    }),
    async appendMessage(_key, m) {
      if (fail && Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result'))
        throw new Error('injected write failure');
      saved.push(structuredClone(m));
    },
  });
  for await (const event of stream) events.push(event.type);
  return { saved, events, requests };
}
const failures = [];
try {
  await turn('shared');
  notifyLifecycle({
    id: 'mine',
    workspaceDir: root,
    command: 'ownership-probe',
    status: 'exited',
    exitCode: 0,
    sessionKey: 'shared',
    startedAt: 0,
    endedAt: 1,
  });
  const foreign = await turn('shared', { workspaceDir: other });
  const own = await turn('shared');
  if (
    JSON.stringify(foreign.saved).includes('ownership-probe') ||
    !JSON.stringify(own.saved).includes('ownership-probe')
  )
    failures.push('other workspace consumed same-key result');
  for (const pendingToolAborts of [undefined, new PendingToolAbortStore()]) {
    const controller = new AbortController();
    const aborted = await turn('cancel', {
      pendingToolAborts,
      controller,
      fail: true,
      call: async () => {
        controller.abort();
        return 'interrupted';
      },
    });
    const resume = { pendingToolAborts, currentMessages: aborted.saved };
    if (!pendingToolAborts) {
      const otherRun = await turn('cancel', { workspaceDir: other });
      assert.doesNotMatch(JSON.stringify(otherRun.saved), /a1/);
    }
    const failedAgain = await turn('cancel', { ...resume, fail: true });
    const recovered = await turn('cancel', resume);
    const twice = await turn('cancel', resume);
    const ids = (r) =>
      r.saved
        .flatMap((m) => m.content)
        .filter((b) => b.type === 'tool_result')
        .map((b) => b.tool_use_id);
    if (failedAgain.requests.length || ids(recovered).join() !== 'a1' || ids(twice).length)
      failures.push('cancelled receipt lost after append error');
    pendingToolAborts?.dispose();
  }
  const call = async (_, ctx) =>
    execBackgroundTool.execute({ command: 'node --version', settle_ms: 10000 }, ctx);
  const success = await turn('inline-ok', { call });
  assert.match(JSON.stringify(success.saved), /exit 0/);
  assert.doesNotMatch(JSON.stringify(success.saved), /Background command\(s\) finished/);
  await turn('inline-retry', { call, fail: true });
  const retried = await turn('inline-retry');
  const again = await turn('inline-retry');
  if (
    !JSON.stringify(retried.saved).includes('node --version') ||
    JSON.stringify(again.saved).includes('node --version')
  )
    failures.push('inline completion lost after append error');
  assert.deepEqual(failures, []);
  console.log('PASS ownership, interrupted append and inline completion');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
