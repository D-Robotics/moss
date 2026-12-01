#!/usr/bin/env node
/**
 * Device target resolver probe (offline): the host-supplied, per-call device
 * target port. A multi-tenant host (one process, many accounts, one board per
 * run) answers for each tool call instead of sharing the process-wide target.
 *
 * Every "which target did the tool use" check is a real signal. The tool hands
 * the resolved target to the real connection registry, and the real SSH
 * connection fails in resolveAuth on a target that carries no credentials —
 * before any socket opens — with a message naming that target's own
 * `host:port`. No ssh2 fixture, no network, no board.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  configureDefaultDeviceTarget,
  createAgent,
  InMemorySessionStore,
  registerBuiltinTools,
} from '@rdk-moss/agent';

const root = path.resolve(import.meta.dirname, '../..');
const load = (relative) => import(pathToFileURL(path.join(root, relative)).href);

const { configureDeviceWorkspace } = await load('packages/device/dist/device-target.js');
const { DEVICE_TOOL_NAMES, deviceTargetConfigured } = await load(
  'packages/device/dist/device-tool-offer.js'
);
const { toolVisibleForRun } = await load('packages/core/dist/agent/session-tool-offer.js');
const { deviceProbeTool } = await load('packages/tools/dist/device-tools.js');

// The probe owns every process-wide source: no env board, no registry tier and
// no host target unless a check installs a synthetic one. A developer shell
// that exports MOSS_DEVICE_* must not turn this into a real board probe.
for (const key of Object.keys(process.env)) {
  if (key.startsWith('MOSS_DEVICE_')) delete process.env[key];
}
configureDeviceWorkspace(null);
configureDefaultDeviceTarget(null);

let checks = 0;
const ok = (name) => {
  checks += 1;
  console.log(`[device-target-resolver] ok ${name}`);
};

const workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-device-target-resolver-'));

// Synthetic, credential-less targets. Each one reaches the real
// "No credentials are configured for <host>:<port>." connect failure, so the
// host:port in a tool result names the target the tool actually used. The
// wording is locale-dependent; host:port is not.
const target = (host, port) => ({ deviceId: host, kind: 'linux', host, port, user: 'root' });
const GLOBAL = target('board-global.invalid', 3333);
const ACCT_A = target('board-acct-a.invalid', 2222);
const ACCT_B = target('board-acct-b.invalid', 2468);
const ASYNC = target('board-async.invalid', 2223);
const MISSING = 'no device configured, run /device add';

const ctx = (deviceTargetResolver, workspaceDir = workspace) => ({
  workspaceDir,
  sessionKey: 'probe',
  toolCallId: 'probe',
  ...(deviceTargetResolver ? { deviceTargetResolver } : {}),
});
const own = (result, expected, ...others) => {
  assert.match(result, new RegExp(`${expected.host.replace('.', '\\.')}:${expected.port}`));
  for (const other of others) assert.doesNotMatch(result, new RegExp(other.host));
};

try {
  // 1. Offer: a resolver counts as "a device may exist" even with no global
  //    target; the per-call answer is only known when the tool runs.
  assert.ok(DEVICE_TOOL_NAMES.includes('device_probe'), 'device_probe is a device tool');
  assert.equal(deviceTargetConfigured(), false, 'no global target, no resolver: not offered');
  assert.equal(
    deviceTargetConfigured(() => ACCT_A),
    true,
    'a resolver offers device tools without a global target'
  );
  assert.equal(
    deviceTargetConfigured(async () => null),
    true,
    'the offer cannot know the per-call answer, so any resolver counts'
  );
  assert.equal(toolVisibleForRun(deviceProbeTool, { deviceTargetResolver: () => ACCT_A }), true);
  assert.equal(toolVisibleForRun(deviceProbeTool, {}), false);
  assert.equal(
    toolVisibleForRun(deviceProbeTool, {
      deviceTargetResolver: () => ACCT_A,
      deviceConfigured: false,
    }),
    false,
    'an explicit deviceConfigured:false is the documented per-run kill switch and still wins'
  );
  assert.equal(toolVisibleForRun(deviceProbeTool, { deviceConfigured: true }), true);
  assert.equal(
    toolVisibleForRun({ name: 'read_file' }, { deviceTargetResolver: () => ACCT_A }),
    true,
    'non-device tools are unaffected'
  );
  ok('device tools are offered when a resolver is supplied, with no global target');

  // 2. The tool uses the resolver's target while a different process-wide
  //    target is configured, and the resolver is asked about this call.
  configureDefaultDeviceTarget(GLOBAL);
  const requests = [];
  const resolved = await deviceProbeTool.execute(
    { kind: 'info' },
    ctx((request) => {
      requests.push(request);
      return ACCT_A;
    })
  );
  own(resolved, ACCT_A, GLOBAL);
  assert.deepEqual(requests, [{ toolName: 'device_info', workspaceDir: workspace }]);
  ok('the resolver target wins over the process-wide target; request = { toolName, workspaceDir }');

  // 3. Multi-tenant property: two contexts with different resolvers, in one
  //    process, at the same time, each reach their own board.
  const [first, second] = await Promise.all([
    deviceProbeTool.execute(
      { kind: 'info' },
      ctx(() => ACCT_A)
    ),
    deviceProbeTool.execute(
      { kind: 'info' },
      ctx(() => ACCT_B)
    ),
  ]);
  own(first, ACCT_A, ACCT_B, GLOBAL);
  own(second, ACCT_B, ACCT_A, GLOBAL);
  ok('two contexts in one process each reach their own target');

  // 4. An async resolver is awaited (a host may look the board up first).
  const asyncResult = await deviceProbeTool.execute(
    { kind: 'info' },
    ctx(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return ASYNC;
    })
  );
  own(asyncResult, ASYNC, GLOBAL);
  ok('an async resolver is awaited');

  // 5. The resolver owns the answer: null is "this caller has no device" and
  //    never falls through to another account's process-wide target.
  const nullResult = await deviceProbeTool.execute(
    { kind: 'info' },
    ctx(() => null)
  );
  assert.equal(nullResult, MISSING);
  assert.equal(
    await deviceProbeTool.execute(
      { kind: 'info' },
      ctx(async () => null)
    ),
    MISSING
  );
  ok('a resolver that answers null yields the missing-target help, not the global target');

  // 6. No resolver: byte-identical to the process-wide path.
  own(await deviceProbeTool.execute({ kind: 'info' }, ctx()), GLOBAL);
  configureDefaultDeviceTarget(null);
  assert.equal(await deviceProbeTool.execute({ kind: 'info' }, ctx()), MISSING);
  ok('no resolver: the process-wide target and the missing-target help behave as before');

  // 7. End to end: the port on createAgent reaches the tool through the real
  //    agent loop, and the device tools are offered to the model because of it.
  const scripted = (marker, offered) => ({
    id: `scripted-device-target-${marker}`,
    displayName: `Scripted device target ${marker}`,
    capabilities: { streaming: false },
    async complete(request) {
      offered.push(...(request.tools ?? []).map((tool) => tool.name));
      const seen = JSON.stringify(request.messages);
      if (seen.includes(marker) || seen.includes('Unknown tool')) {
        return { stopReason: 'end_turn', content: [{ type: 'text', text: 'done' }] };
      }
      return {
        stopReason: 'tool_use',
        content: [
          {
            type: 'tool_use',
            id: `probe-${marker}`,
            name: 'device_probe',
            input: { kind: 'info' },
          },
        ],
      };
    },
  });
  const runAgent = async (sessionKey, marker, extra) => {
    const offered = [];
    const agent = createAgent({
      llmProvider: scripted(marker, offered),
      sessionStore: new InMemorySessionStore(),
      workspaceDir: workspace,
      domainPrompt: false,
      maxLLMRetries: 0,
      ...extra,
    });
    registerBuiltinTools(agent);
    try {
      await agent.chat(sessionKey, 'probe the board', { maxTurns: 3 });
      const history = JSON.stringify(await agent.config.sessionStore.loadMessages(sessionKey));
      return { history, offered };
    } finally {
      await agent.close();
    }
  };

  const acctA = await runAgent('resolver-acct-a', ACCT_A.host, {
    deviceTargetResolver: () => ACCT_A,
  });
  assert.ok(acctA.offered.includes('device_probe'), 'device_probe is offered with a resolver');
  own(acctA.history, ACCT_A);
  assert.doesNotMatch(acctA.history, /Unknown tool/);
  ok('createAgent deviceTargetResolver is threaded to the tool and offers device tools');

  const acctB = await runAgent('resolver-acct-b', ACCT_B.host, {
    deviceTargetResolver: async () => ACCT_B,
  });
  own(acctB.history, ACCT_B, ACCT_A);
  ok('a second agent with another resolver reaches its own target in the same process');

  const bare = await runAgent('no-resolver-no-device', 'never-matches', {});
  assert.match(bare.history, /Unknown tool: device_probe/);
  assert.equal(bare.offered.includes('device_probe'), false);
  ok('no resolver and no process target: device tools stay hidden (unchanged)');

  configureDefaultDeviceTarget(GLOBAL);
  const globalRun = await runAgent('no-resolver-global-device', GLOBAL.host, {});
  own(globalRun.history, GLOBAL, ACCT_A, ACCT_B);
  ok('no resolver with a process target: device tools run against it (unchanged)');
} finally {
  configureDefaultDeviceTarget(null);
  await fs.rm(workspace, { recursive: true, force: true });
}

console.log(`[device-target-resolver] PASS (${checks} checks)`);
