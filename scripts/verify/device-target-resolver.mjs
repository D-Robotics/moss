#!/usr/bin/env node
/**
 * Device target resolver probe (offline): the host-supplied, per-call device
 * target port, the matching connection port, and the matching trust port. A
 * multi-tenant host (one process, many accounts, one board per run) answers
 * for each tool call instead of sharing the process-wide target, may supply
 * the transport too (a relay, ordered credential candidates) instead of
 * letting moss build an SSH connection from env credentials, and may hand the
 * device risk gate a decision it already made in its own approval layer
 * (DeviceApprovalPolicy) instead of reaching into the trust ledger.
 *
 * Every "which target did the tool use" check is a real signal. The tool hands
 * the resolved target to the real connection registry, and the real SSH
 * connection fails in resolveAuth on a target that carries no credentials —
 * before any socket opens — with a message naming that target's own
 * `host:port`. Every "which connection ran the command" check drives the tool
 * over a fake DeviceConnection whose exec answers an info-probe frame with a
 * hostname marker, and asserts on the command that connection received. Every
 * trust check asserts on what did or did not reach that connection and on the
 * gate's own `Command blocked:` text. No ssh2 fixture, no network, no board.
 */
import { createHash } from 'node:crypto';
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
const { deviceExecTool, deviceFileReadTool, deviceFileWriteTool, deviceProbeTool, deviceSyncTool } =
  await load('packages/tools/dist/device-tools.js');
const { grantDeviceOperation } = await load('packages/foundation/dist/safety/device-trust.js');
const { INFO_PROBE_SCRIPT } = await load('packages/device/dist/observation.js');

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

const ctx = (deviceTargetResolver, deviceConnectionFactory, workspaceDir = workspace) => ({
  workspaceDir,
  sessionKey: 'probe',
  toolCallId: 'probe',
  ...(deviceTargetResolver ? { deviceTargetResolver } : {}),
  ...(deviceConnectionFactory ? { deviceConnectionFactory } : {}),
});
const own = (result, expected, ...others) => {
  assert.match(result, new RegExp(`${expected.host.replace('.', '\\.')}:${expected.port}`));
  for (const other of others) assert.doesNotMatch(result, new RegExp(other.host));
};

/**
 * A minimal host transport for the connection-port checks, typed against the
 * real interface: `exec` answers an info-probe frame whose hostname is the
 * marker, so a tool result names the connection that ran the command. Every
 * command the connection received is recorded on `execs`. No `execPersistent`:
 * the interface makes it optional and callers fall back to `exec`.
 */
const fakeConnection = (target, marker) => {
  const execs = [];
  const reads = [];
  /** @type {import('@rdk-moss/contracts').DeviceConnection} */
  const conn = {
    target,
    status: 'connected',
    async exec(command, options) {
      execs.push({ command, options });
      return {
        command,
        exitCode: 0,
        stdout: `S|Linux|${marker}|5.10|aarch64\nOS|relay ${marker}`,
        stderr: '',
        timedOut: false,
        durationMs: 1,
      };
    },
    async readFile(filePath) {
      reads.push(filePath);
      return '';
    },
    async writeFile() {},
    async listDir() {
      return [];
    },
    async disconnect() {},
  };
  return { conn, execs, reads };
};

try {
  // A transport can lose the acknowledgement after the target has changed.
  const { VersionedSessionStore } = await load(
    'packages/core/dist/session/versioned-session-store.js'
  );
  const { executeOneToolCall } = await load('packages/core/dist/tools/execute-tool-call.js');
  const { abortable } = await load('packages/foundation/dist/utils/abort-signals.js');
  await assert.rejects(
    abortable(Promise.reject(new Error('late failure')), AbortSignal.abort()),
    /aborted/
  );
  await new Promise((resolve) => setImmediate(resolve));

  const db = path.join(workspace, 'receipts.sqlite');
  let store = new VersionedSessionStore(db);
  try {
    let attempts = 0;
    const { conn } = fakeConnection(ACCT_A, 'receipt');
    const send = async (
      sessionKey,
      tool,
      input,
      factory = () => conn,
      checkToolApproval,
      signal = new AbortController().signal,
      toolTimeoutMs = 10000
    ) => {
      const id = String(++attempts);
      return executeOneToolCall(
        { id, name: tool.name, input },
        {
          sessionKey,
          runId: 'test',
          turnIndex: 1,
          toolsForRun: [tool],
          checkToolApproval,
          toolCtx: { ...ctx(() => ACCT_A, factory), sessionKey, abortSignal: signal },
          abortSignal: signal,
          toolTimeoutMs,
          enableHeartbeat: false,
          heartbeatIntervalMs: 5000,
          skipHeartbeatToolNames: new Set(),
          push: () => {},
          assertMutationAllowed: (scope) => store.assertMutationAllowed(sessionKey, scope),
          registerToolInvocation: (key, name, mutates, scope) =>
            store.registerInvocation(
              sessionKey,
              key,
              store.revision(sessionKey),
              name,
              mutates,
              () => {},
              scope
            ),
        }
      );
    };
    for (const phase of ['awaiting', 'dispatched', 'missing', 'ordinary']) {
      store.recordRequest(phase, 0, {});
      const stop = new AbortController();
      let pendingAtEntry;
      let begin;
      const wrapped = {
        name: 'host_write',
        description: 'Host with an interactive approval step',
        inputSchema: { type: 'object', properties: {} },
        metadata: { sideEffectClass: 'device_mutation' },
        ...(phase === 'ordinary' ? {} : { dispatchBoundary: 'host' }),
        async execute(_, context) {
          pendingAtEntry = store.unsettledInvocations(phase).length;
          begin = context.beginToolDispatch;
          if (phase === 'missing') return 'Premature success';
          if (phase === 'dispatched') begin();
          stop.abort();
          context.abortSignal.throwIfAborted();
        },
      };
      const result = await send(phase, wrapped, {}, undefined, undefined, stop.signal);
      const dispatched = phase === 'dispatched' || phase === 'ordinary';
      assert.equal(pendingAtEntry, Number(phase === 'ordinary'), phase);
      assert.equal(result.isError, true, phase);
      assert.equal(result.dispatched, dispatched, phase);
      assert.equal(result.facts?.mutationOutcome, dispatched ? 'unknown' : undefined, phase);
      if (phase !== 'ordinary') assert.throws(() => begin(), undefined, phase);
      assert.equal(store.unsettledInvocations(phase).length, Number(dispatched), phase);
    }
    ok('cancellation during host approval never creates an uncertain write before dispatch');
    const command = { command: 'echo ok' };
    store.recordRequest('known', 0, {});
    await send('known', deviceExecTool, command, () => {
      throw new Error('before dispatch');
    });
    assert.deepEqual(store.unsettledInvocations('known'), []);
    const exec = conn.exec;
    const { MossError, ErrorCode } = await load('packages/foundation/dist/errors.js');
    conn.exec = async () => {
      throw new MossError({
        code: ErrorCode.TOOL_EXECUTION_FAILED,
        message: 'shell open failed',
        context: { deviceDispatch: 'not_started' },
      });
    };
    await send('known', deviceExecTool, command);
    assert.deepEqual(store.unsettledInvocations('known'), []);
    conn.exec = async (...args) => ({ ...(await exec(...args)), exitCode: 1 });
    await send('known', deviceExecTool, command);
    assert.deepEqual(store.unsettledInvocations('known'), []);

    let writes = 0;
    conn.writeFile = async () => {
      writes++;
      throw new Error('lost ack');
    };
    store.recordRequest('lost', 0, {});
    const input = { path: '/tmp/test.txt', content: 'ok' };
    await send('lost', deviceFileWriteTool, input);
    assert.equal(writes, 1);
    store.close();
    store = new VersionedSessionStore(db);
    const pending = store.unsettledInvocations('lost');
    assert.equal(pending.length, 1);
    await send('lost', deviceFileWriteTool, input);
    assert.equal(writes, 1);
    const read = await send('lost', deviceFileReadTool, { path: '/tmp/test.txt' });
    assert.equal(read.isError, false);
    const inspected = [];
    const mixed = {
      ...deviceExecTool,
      isReadOnlyInvocation: (args) => args.command === 'uptime',
      async execute(args, context) {
        inspected.push(args.command);
        if (inspected.length === 2) context.reportUnknownMutation();
        return 'probe';
      },
    };
    const probe = { command: 'uptime' };
    assert.equal((await send('lost', mixed, probe)).isError, false);
    const failedProbe = await send('lost', mixed, probe);
    assert.equal(failedProbe.isError, true);
    assert.equal(failedProbe.facts.mutationOutcome, undefined);
    const rewrite = async () => ({ approved: true, decision: 'allow-once', updatedInput: command });
    await send('lost', mixed, probe, undefined, rewrite);
    await send('lost', mixed, { ...command, effect: 'inspect' });
    await send('lost', { ...mixed, isReadOnlyInvocation: undefined }, probe);
    assert.deepEqual(inspected, ['uptime', 'uptime']);
    const { outcomeToResult } = await load('packages/core/dist/tools/message-convert.js');
    const local = { ...mixed, metadata: { sideEffectClass: 'local_write' } };
    for (const tool of [mixed, local]) {
      const result = await send('lost', tool, probe);
      assert.equal(result.dispatched, true);
      const { receipt } = outcomeToResult(
        result,
        { id: 'probe', name: tool.name },
        { runId: 'probe', sessionKey: 'lost', turn: 1 },
        tool.metadata.sideEffectClass
      );
      assert.equal(receipt.mutating, false);
      assert.equal((await send('lost', tool, probe, undefined, rewrite)).dispatched, false);
    }
    assert.deepEqual(inspected, ['uptime', 'uptime', 'uptime', 'uptime']);
    assert.deepEqual(store.unsettledInvocations('lost'), pending);
    assert.equal(store.reconcileInvocation('lost', pending[0].id, 'read back target'), true);
    conn.writeFile = async () => {
      writes++;
    };
    await send('lost', deviceFileWriteTool, input);
    assert.equal(writes, 2);

    // Only a trusted implementation can bound writes to disjoint targets.
    // Legacy rows and arbitrary commands without such proof conflict with both.
    store.recordRequest('scoped', 0, {});
    const scoped = (scope, lost) => ({
      ...mixed,
      metadata: { sideEffectClass: scope === 'local' ? 'local_write' : 'device_mutation' },
      mutationScope: scope,
      async execute(_, context) {
        if (lost) context.reportUnknownMutation();
        return 'done';
      },
    });
    await send('scoped', scoped('device', true), command);
    store.close();
    store = new VersionedSessionStore(db);
    const approvals = [];
    const approve = async () => {
      approvals.push('sdk');
      return { approved: true, decision: 'allow-once' };
    };
    const wrappedUpload = {
      ...scoped('device'),
      dispatchBoundary: 'host',
      async execute(_, context) {
        approvals.push('host');
        context.beginToolDispatch();
        approvals.push('write');
        return 'uploaded';
      },
    };
    const suppressed = await send('scoped', wrappedUpload, command, undefined, approve);
    assert.deepEqual(approvals, [], 'do not ask for approval for a fenced mutation');
    assert.equal(suppressed.outcome, 'blocked');
    assert.equal(suppressed.dispatched, false);
    assert.match(suppressed.text, /read-only.*reconciliation/);
    assert.equal(suppressed.facts?.mutationOutcome, undefined);
    await send('scoped', wrappedUpload, command);
    assert.deepEqual(approvals, [], 'a missing SDK approval hook must not expose a host dialog');
    await send('scoped', wrappedUpload, probe, undefined, rewrite);
    assert.deepEqual(approvals, [], 'recheck a read rewritten as a write before the host dialog');
    await send('scoped', mixed, probe, undefined, approve);
    await send('scoped', scoped('local'), command, undefined, approve);
    assert.deepEqual(
      approvals,
      ['sdk', 'sdk'],
      'read-only and disjoint operations retain normal approval'
    );
    assert.equal((await send('scoped', scoped('device'), command)).dispatched, false);
    assert.equal((await send('scoped', scoped(undefined), command)).dispatched, false);
    assert.equal((await send('scoped', scoped('local', true), command)).dispatched, true);
    const [device, host] = store.unsettledInvocations('scoped');
    assert.ok(device && host);
    assert.equal(store.reconcileInvocation('scoped', device.id, 'checked device'), true);
    assert.equal((await send('scoped', scoped('local'), command)).dispatched, false);
    assert.equal((await send('scoped', scoped('device'), command)).dispatched, true);
    assert.deepEqual(store.unsettledInvocations('scoped'), [host]);
    assert.equal(store.reconcileInvocation('scoped', host.id, 'checked file'), true);
    await send('scoped', scoped(undefined, true), command);
    for (const scope of ['device', 'local'])
      assert.equal((await send('scoped', scoped(scope), command)).dispatched, false);
    ok('unknown writes only permit certified disjoint mutations, including after restart');

    store.recordRequest('approval-race', 0, {});
    approvals.length = 0;
    const racingHost = {
      ...wrappedUpload,
      async execute(args, context) {
        context.assertToolDispatchAllowed();
        await send('approval-race', scoped('device', true), command);
        return wrappedUpload.execute(args, context);
      },
    };
    const raced = await send('approval-race', racingHost, command, undefined, approve);
    assert.deepEqual(
      approvals,
      ['sdk', 'host'],
      'approval cannot replace the atomic dispatch check'
    );
    assert.match(raced.text, /unknown outcome/);
    assert.doesNotMatch(raced.text, /workspace policy|no contents were read/i);
    assert.equal(raced.dispatched, false);
    assert.equal(store.unsettledInvocations('approval-race').length, 1);
    ok('preflight suppresses conflicting approval prompts without reserving a write');

    for (const phase of ['waiting', 'read', 'write']) {
      const session = 'deadline-' + phase;
      store.recordRequest(session, 0, {});
      const stalled = {
        ...scoped('device'),
        dispatchBoundary: 'host',
        async execute(_, context) {
          if (phase !== 'waiting') context.beginToolDispatch();
          await new Promise((resolve) => context.abortSignal.addEventListener('abort', resolve));
          return 'late response';
        },
      };
      const result = await send(
        session,
        stalled,
        phase === 'read' ? probe : command,
        undefined,
        undefined,
        undefined,
        40
      );
      assert.equal(result.aborted?.by, 'timeout', phase);
      assert.equal(result.dispatched, phase !== 'waiting', phase);
      assert.equal(result.facts?.mutationOutcome, phase === 'write' ? 'unknown' : undefined, phase);
      assert.equal(store.unsettledInvocations(session).length, Number(phase === 'write'), phase);
      if (phase === 'write') {
        assert.doesNotMatch(result.text, /and retry|exec_background/i);
        assert.match(result.text, /read-only.*reconcil/i);
        assert.equal((await send(session, scoped('device'), command)).dispatched, false);
      }
    }
    ok('a real deadline protects only a dispatched mutation and never recommends replaying it');

    for (const [status, timedOut] of [
      [null, true],
      [null, false],
      [1, false],
    ]) {
      const session = 'host-exit-' + status + '-' + timedOut;
      store.recordRequest(session, 0, {});
      const host = {
        ...local,
        async execute(_, context) {
          context.reportProcessExit(status, timedOut);
          return 'exit reported';
        },
      };
      await send(session, host, command);
      assert.equal(store.unsettledInvocations(session).length, Number(status === null));
      await send(session, host, probe);
      assert.equal(store.unsettledInvocations(session).length, Number(status === null));
    }

    for (const mode of ['drop', 'timeout', 'no-status']) {
      store.recordRequest(mode, 0, {});
      conn.exec = async (...args) => {
        if (mode === 'drop') throw new Error('lost ack');
        return { ...(await exec(...args)), exitCode: null, timedOut: mode === 'timeout' };
      };
      await send(mode, deviceExecTool, command);
      assert.equal(store.unsettledInvocations(mode).length, 1, mode);
    }
    for (const mode of ['throw', 'structured', 'local']) {
      store.recordRequest(mode, 0, {});
      const hostTool = {
        name: 'host_publish',
        description: 'test host write',
        inputSchema: { type: 'object', properties: {} },
        metadata: { sideEffectClass: mode === 'local' ? 'local_write' : 'device_mutation' },
        async execute() {
          throw new Error('lost acknowledgement');
        },
        ...(mode === 'structured'
          ? {
              async executeStructured() {
                return {
                  content: [{ type: 'text', text: 'no receipt' }],
                  mutationOutcome: 'unknown',
                };
              },
            }
          : {}),
      };
      const result = await send(mode, hostTool, {});
      assert.equal(result.isError, true, mode);
      assert.equal(store.unsettledInvocations(mode).length, Number(mode !== 'local'), mode);
    }
    ok('lost device acknowledgements survive reopening, block writes and permit reconciliation');
  } finally {
    store.close();
  }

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
  const scripted = (marker, offered, call = { name: 'device_probe', input: { kind: 'info' } }) => ({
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
            name: call.name,
            input: call.input,
          },
        ],
      };
    },
  });
  const runAgent = async (sessionKey, marker, extra, call) => {
    const offered = [];
    const agent = createAgent({
      llmProvider: scripted(marker, offered, call),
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

  // 8. Connection port: a host factory on the context receives the resolver's
  //    target and the tool runs its command over the connection it returns,
  //    never reaching the SSH registry. Before the port existed the factory
  //    was ignored: the real registry answered for the credential-less
  //    target with an `Error:` result and the fake connection saw nothing.
  for (const kind of deviceProbeTool.inputSchema.properties.kind.enum) {
    for (const outcome of [{ exitCode: 1 }, { exitCode: null }, { exitCode: 0, timedOut: true }]) {
      const { conn } = fakeConnection(ACCT_A, 'incomplete');
      conn.exec = async () => ({ stdout: 'partial', stderr: '', timedOut: false, ...outcome });
      assert.match(
        await deviceProbeTool.execute(
          { kind },
          ctx(
            () => ACCT_A,
            () => conn
          )
        ),
        /^Error:/,
        kind
      );
    }
  }
  const factoryCalls = [];
  const relayA = fakeConnection(ACCT_A, 'relay-a');
  const viaFactory = await deviceProbeTool.execute(
    { kind: 'info' },
    ctx(
      () => ACCT_A,
      (target, request) => {
        factoryCalls.push({ target, request });
        return relayA.conn;
      }
    )
  );
  assert.match(viaFactory, /hostname: relay-a/);
  assert.doesNotMatch(viaFactory, /^Error:/);
  assert.deepEqual(factoryCalls, [
    { target: ACCT_A, request: { toolName: 'device_info', workspaceDir: workspace } },
  ]);
  assert.deepEqual(
    relayA.execs.map((call) => call.command),
    [INFO_PROBE_SCRIPT]
  );
  ok(
    'a context factory receives the resolver target; the tool runs over its connection, not the registry'
  );

  // 9. A factory without a resolver still owns the transport, for the
  //    process-wide target: the port sits after target resolution, not
  //    inside the resolver branch.
  configureDefaultDeviceTarget(GLOBAL);
  const globalCalls = [];
  const relayGlobal = fakeConnection(GLOBAL, 'relay-global');
  const viaGlobal = await deviceProbeTool.execute(
    { kind: 'info' },
    ctx(null, (target, request) => {
      globalCalls.push({ target, request });
      return relayGlobal.conn;
    })
  );
  assert.match(viaGlobal, /hostname: relay-global/);
  assert.deepEqual(globalCalls, [
    { target: GLOBAL, request: { toolName: 'device_info', workspaceDir: workspace } },
  ]);
  assert.deepEqual(
    relayGlobal.execs.map((call) => call.command),
    [INFO_PROBE_SCRIPT]
  );
  ok('a factory with no resolver is consulted for the process-wide target');

  // 10. An async factory is awaited (a host may open a relay first). Unawaited,
  //     the tool would hold a promise and fail on `exec` not being a function.
  const relayAsync = fakeConnection(ASYNC, 'relay-async');
  let asyncTarget;
  const viaAsync = await deviceProbeTool.execute(
    { kind: 'info' },
    ctx(
      () => ASYNC,
      async (target) => {
        asyncTarget = target;
        await new Promise((resolve) => setTimeout(resolve, 5));
        return relayAsync.conn;
      }
    )
  );
  assert.deepEqual(asyncTarget, ASYNC);
  assert.match(viaAsync, /hostname: relay-async/);
  assert.deepEqual(
    relayAsync.execs.map((call) => call.command),
    [INFO_PROBE_SCRIPT]
  );
  ok('an async factory is awaited');

  // 11. Multi-tenant property for the transport: two contexts with different
  //     factories, in one process, at the same time, each run over their own
  //     connection. The assertion is on what each connection received — the
  //     command, and the target its factory was handed — never on identity.
  const tenantA = fakeConnection(ACCT_A, 'relay-a');
  const tenantB = fakeConnection(ACCT_B, 'relay-b');
  const handedTo = [];
  const [ownA, ownB] = await Promise.all([
    deviceProbeTool.execute(
      { kind: 'info' },
      ctx(
        () => ACCT_A,
        (target) => {
          handedTo.push(['A', target]);
          return tenantA.conn;
        }
      )
    ),
    deviceProbeTool.execute(
      { kind: 'info' },
      ctx(
        () => ACCT_B,
        (target) => {
          handedTo.push(['B', target]);
          return tenantB.conn;
        }
      )
    ),
  ]);
  assert.match(ownA, /hostname: relay-a/);
  assert.doesNotMatch(ownA, /relay-b/);
  assert.match(ownB, /hostname: relay-b/);
  assert.doesNotMatch(ownB, /relay-a/);
  assert.equal(handedTo.length, 2);
  assert.ok(handedTo.some(([who, target]) => who === 'A' && target === ACCT_A));
  assert.ok(handedTo.some(([who, target]) => who === 'B' && target === ACCT_B));
  assert.deepEqual(
    tenantA.execs.map((call) => call.command),
    [INFO_PROBE_SCRIPT]
  );
  assert.deepEqual(
    tenantB.execs.map((call) => call.command),
    [INFO_PROBE_SCRIPT]
  );
  ok('two contexts with different factories each run over their own connection');

  // 12. No factory: the default SSH path exactly as before. The resolver
  //     target still reaches the real registry, which fails on the
  //     credential-less target by naming its own host:port (check 2's
  //     signal), and no factory connection receives a command.
  const before = relayA.execs.length + relayGlobal.execs.length;
  const viaSsh = await deviceProbeTool.execute(
    { kind: 'info' },
    ctx(() => ACCT_A)
  );
  assert.match(viaSsh, /^Error: device_info: /);
  own(viaSsh, ACCT_A, GLOBAL);
  own(await deviceProbeTool.execute({ kind: 'info' }, ctx()), GLOBAL);
  assert.equal(relayA.execs.length + relayGlobal.execs.length, before);
  ok('no factory: the default SSH path runs exactly as before');

  // 13. A factory that throws surfaces through the existing `Error: <tool>: …`
  //     result convention, like a failed connect — never as an exception out
  //     of the tool.
  const thrown = await deviceProbeTool.execute(
    { kind: 'info' },
    ctx(
      () => ACCT_A,
      () => {
        throw new Error('relay refused: no candidate credential worked');
      }
    )
  );
  assert.equal(thrown, 'Error: device_info: relay refused: no candidate credential worked');
  ok("a factory that throws surfaces as the tool's Error result, like a failed connect");

  // 14. End to end: the port on createAgent reaches the tool through the real
  //     agent loop, which is the one threading site the direct checks above
  //     cannot see. The scripted provider calls device_probe; the result
  //     carries the fake connection's hostname and no SSH connect error.
  const relayAgent = fakeConnection(ACCT_B, 'relay-agent');
  const agentCalls = [];
  const viaAgent = await runAgent('factory-acct-b', 'relay-agent', {
    deviceTargetResolver: () => ACCT_B,
    deviceConnectionFactory: (target, request) => {
      agentCalls.push({ target, request });
      return relayAgent.conn;
    },
  });
  assert.ok(viaAgent.offered.includes('device_probe'), 'device_probe is offered with a resolver');
  assert.match(viaAgent.history, /hostname: relay-agent/);
  assert.doesNotMatch(viaAgent.history, /No credentials are configured/);
  assert.deepEqual(agentCalls, [
    { target: ACCT_B, request: { toolName: 'device_info', workspaceDir: workspace } },
  ]);
  ok('createAgent deviceConnectionFactory is threaded to the tool and replaces the SSH connection');

  // ── Trust port: the host's approval of the gated tiers ──────────────────
  // The two ports above answer "which board" and "which transport"; neither
  // answers "may this destructive command run". The gate admits the sensitive
  // and destructive tiers only on env trust, a device allowlist, or the CLI
  // hook's one-shot grant — none of which a host with its own approval layer
  // has, though it already approved the call in onBeforeToolExec.
  // `MossAgentConfig.deviceApprovalPolicy` is the hand-off of that decision.
  // Every check uses a fresh fake connection, so `execs` / `reads` name
  // exactly what reached the board.
  const STOP_SSH = 'systemctl stop ssh';
  const STOP_SSH_BLOCKED =
    'Command blocked: systemctl stop of a critical unit or with no unit name';
  const SHADOW = '/etc/shadow';
  const SHADOW_BLOCKED = `Command blocked: read of credential or ssh file ${SHADOW}`;
  const approvesTier = (tier) => (request) => request.operation.tier === tier;
  let callSeq = 0;
  const gated = (conn, { policy, toolCallId = `policy-call-${++callSeq}` } = {}) => ({
    workspaceDir: workspace,
    sessionKey: 'probe',
    toolCallId,
    deviceTargetResolver: () => ACCT_A,
    deviceConnectionFactory: () => conn,
    ...(policy !== undefined ? { deviceApprovalPolicy: policy } : {}),
  });

  // 15. A host policy that approves the destructive tier: `systemctl stop ssh`
  //     runs over the factory connection, and the predicate is handed the
  //     gate's own classification. Before the port existed the policy was an
  //     unknown field: the gate refused the destructive tier and the
  //     connection saw nothing.
  const approvedRelay = fakeConnection(ACCT_A, 'relay-approved');
  const asked = [];
  const approvedRun = await deviceExecTool.execute(
    { command: STOP_SSH },
    gated(approvedRelay.conn, {
      policy: (request) => {
        asked.push(request);
        return approvesTier('destructive')(request);
      },
    })
  );
  assert.doesNotMatch(approvedRun, /^Command blocked/);
  assert.match(approvedRun, /relay-approved/);
  assert.deepEqual(
    approvedRelay.execs.map((call) => call.command),
    [STOP_SSH]
  );
  assert.deepEqual(asked, [
    {
      toolName: 'device_exec',
      operation: {
        tier: 'destructive',
        signal: 'systemd-lockout',
        reason: 'systemctl stop of a critical unit or with no unit name',
        operand: STOP_SSH,
      },
    },
  ]);
  ok(
    'a host policy approving the destructive tier lets systemctl stop ssh run over the factory connection'
  );

  // 16. Fail-closed: no policy, a `false` policy and a refusing predicate all
  //     refuse exactly as before, and nothing reaches the board. The factory
  //     is still asked (the gate sits after target resolution, as it always
  //     did); only the command is withheld.
  const bareRelay = fakeConnection(ACCT_A, 'relay-bare');
  for (const policy of [undefined, false, () => false]) {
    const refused = await deviceExecTool.execute(
      { command: STOP_SSH },
      gated(bareRelay.conn, policy === undefined ? {} : { policy })
    );
    assert.equal(refused, STOP_SSH_BLOCKED);
  }
  assert.deepEqual(bareRelay.execs, []);
  ok(
    'no policy, a false policy and a refusing predicate: the destructive tier is refused exactly as before'
  );

  // 17. A predicate grants only the tiers it says yes to. One that approves
  //     the sensitive tier does not admit a destructive command, and the
  //     converse: a destructive-only policy does not admit a credential read.
  const sensitiveOnlyRelay = fakeConnection(ACCT_A, 'relay-sensitive-only');
  assert.equal(
    await deviceExecTool.execute(
      { command: STOP_SSH },
      gated(sensitiveOnlyRelay.conn, { policy: approvesTier('sensitive') })
    ),
    STOP_SSH_BLOCKED
  );
  assert.deepEqual(sensitiveOnlyRelay.execs, []);
  const destructiveOnlyRelay = fakeConnection(ACCT_A, 'relay-destructive-only');
  assert.equal(
    await deviceFileReadTool.execute(
      { path: SHADOW },
      gated(destructiveOnlyRelay.conn, { policy: approvesTier('destructive') })
    ),
    SHADOW_BLOCKED
  );
  assert.deepEqual(destructiveOnlyRelay.reads, []);
  const sensitiveRelay = fakeConnection(ACCT_A, 'relay-sensitive');
  assert.equal(
    await deviceFileReadTool.execute(
      { path: SHADOW },
      gated(sensitiveRelay.conn, { policy: approvesTier('sensitive') })
    ),
    '(empty file)'
  );
  assert.deepEqual(sensitiveRelay.reads, [SHADOW]);
  const everyTierRelay = fakeConnection(ACCT_A, 'relay-every-tier');
  await deviceExecTool.execute({ command: STOP_SSH }, gated(everyTierRelay.conn, { policy: true }));
  await deviceFileReadTool.execute({ path: SHADOW }, gated(everyTierRelay.conn, { policy: true }));
  assert.deepEqual(
    everyTierRelay.execs.map((call) => call.command),
    [STOP_SSH]
  );
  assert.deepEqual(everyTierRelay.reads, [SHADOW]);
  ok(
    'a predicate grants only the tiers it approves; true approves both; the sensitive tier is gated the same way'
  );

  // 18. The CLI path, with no policy, is unchanged: the approval hook's
  //     one-shot grant — keyed by tool call id and operand, spent once — is
  //     still what admits the call. A grant for another call id is refused,
  //     and a spent grant cannot be replayed.
  const cliRelay = fakeConnection(ACCT_A, 'relay-cli');
  grantDeviceOperation('device_exec', STOP_SSH, 'cli-granted');
  assert.equal(
    await deviceExecTool.execute(
      { command: STOP_SSH },
      gated(cliRelay.conn, { toolCallId: 'cli-other' })
    ),
    STOP_SSH_BLOCKED
  );
  assert.deepEqual(cliRelay.execs, []);
  await deviceExecTool.execute(
    { command: STOP_SSH },
    gated(cliRelay.conn, { toolCallId: 'cli-granted' })
  );
  assert.deepEqual(
    cliRelay.execs.map((call) => call.command),
    [STOP_SSH]
  );
  assert.equal(
    await deviceExecTool.execute(
      { command: STOP_SSH },
      gated(cliRelay.conn, { toolCallId: 'cli-granted' })
    ),
    STOP_SSH_BLOCKED
  );
  assert.deepEqual(
    cliRelay.execs.map((call) => call.command),
    [STOP_SSH]
  );
  ok(
    'no policy: the CLI hook one-shot grant still admits the call, once, and only for its own call id'
  );

  // 19. A grant does not survive a call the host policy approved: the ledger
  //     entry is spent either way, so nothing is left for a later replay.
  const spentRelay = fakeConnection(ACCT_A, 'relay-spent');
  grantDeviceOperation('device_exec', STOP_SSH, 'cli-and-host');
  await deviceExecTool.execute(
    { command: STOP_SSH },
    gated(spentRelay.conn, { policy: true, toolCallId: 'cli-and-host' })
  );
  assert.equal(
    await deviceExecTool.execute(
      { command: STOP_SSH },
      gated(spentRelay.conn, { toolCallId: 'cli-and-host' })
    ),
    STOP_SSH_BLOCKED
  );
  assert.deepEqual(
    spentRelay.execs.map((call) => call.command),
    [STOP_SSH]
  );
  ok('a grant is consumed even when the host policy is what approves');

  // 20. End to end: the policy on createAgent reaches the gate through the
  //     real agent loop — the one threading site the direct checks cannot
  //     see. The scripted model runs `systemctl stop ssh`; with the policy the
  //     result carries the connection's frame, without it `Command blocked`
  //     and the connection sees nothing. (The frame, not the bare marker: the
  //     scripted model's tool_use id embeds the marker, the board alone emits
  //     the frame.)
  const RAN = 'stop-ssh-ran';
  const FRAME = /stop-ssh-ran\|5\.10/;
  const runExec = async (sessionKey, extra) => {
    const relay = fakeConnection(ACCT_B, RAN);
    const run = await runAgent(
      sessionKey,
      RAN,
      {
        deviceTargetResolver: () => ACCT_B,
        deviceConnectionFactory: () => relay.conn,
        ...extra,
      },
      { name: 'device_exec', input: { command: STOP_SSH } }
    );
    return { ...run, execs: relay.execs.map((call) => call.command) };
  };
  const hostApproved = await runExec('policy-approves', {
    deviceApprovalPolicy: approvesTier('destructive'),
  });
  assert.ok(hostApproved.offered.includes('device_exec'), 'device_exec is offered with a resolver');
  assert.match(hostApproved.history, FRAME);
  assert.doesNotMatch(hostApproved.history, /Command blocked/);
  assert.deepEqual(hostApproved.execs, [STOP_SSH]);
  const hostSilent = await runExec('policy-absent', {});
  assert.match(hostSilent.history, /Command blocked: systemctl stop of a critical unit/);
  assert.doesNotMatch(hostSilent.history, FRAME);
  assert.deepEqual(hostSilent.execs, []);
  ok(
    'createAgent deviceApprovalPolicy is threaded to the gate; without it the agent loop is refused as before'
  );
  const { taskDefineTool, taskAcceptanceTool } = await load('packages/tools/dist/task-tools.js');
  const { recordEvidenceTool } = await load('packages/tools/dist/evidence-tools.js');
  const { listTaskRecords, listEvidenceRecords } = await load(
    'packages/core/dist/task-runtime/artifacts.js'
  );
  const { appendDeploymentRecord, listDeploymentRecords } = await load(
    'packages/device/dist/deployment.js'
  );
  const { acceptanceAlreadySatisfied } = await load('packages/core/dist/task/verdict.js');
  const { evaluateAcceptance } = await load('packages/contracts/dist/task.js');
  const metric = { metric: 'camera_fps', expected: '>=30' };
  const local = { metric: 'build_ok', expected: '==true', scope: 'local' };
  const define = async (name, criteria, device = ACCT_A) => {
    const workspaceDir = path.join(workspace, name);
    await fs.mkdir(workspaceDir);
    const params = {
      goal: name,
      acceptance_criteria: criteria,
      ...(device ? { target_device: device.deviceId } : {}),
    };
    await taskDefineTool.execute(params, { workspaceDir });
    const [task] = await listTaskRecords(workspaceDir);
    return { workspaceDir, task, params, task_id: task.taskId };
  };
  const measured = async ({ workspaceDir, task_id }, device, stdout, extra = {}) => {
    const { conn } = fakeConnection(device, 'probe');
    conn.exec = async () => ({ stdout, stderr: '', exitCode: 0, timedOut: false, ...extra });
    return deviceExecTool.execute(
      { command: 'sample-fps', task_id, metric: metric.metric },
      ctx(
        () => device,
        () => conn,
        workspaceDir
      )
    );
  };
  const ready = ({ workspaceDir, task_id }) => acceptanceAlreadySatisfied(workspaceDir, task_id);
  if (process.platform !== 'win32') {
    const { runProcess } = await load('packages/foundation/dist/utils/run-process.js');
    const { frameShellCommand, parseShellFrame } = await load(
      'packages/device/dist/shell-protocol.js'
    );
    const job = await define('pipeline', [metric]);
    const { conn } = fakeConnection(ACCT_A, 'pipeline');
    const context = ctx(
      () => ACCT_A,
      () => conn,
      job.workspaceDir
    );
    const sent = [];
    conn.execPersistent = async (command) => {
      sent.push(command);
      const script = [
        'set +o pipefail',
        'fps=31',
        'sample_fps() { printf "%s" "$fps"; return 23; }',
        frameShellCommand(command, 'FRAME_'),
        '[[ ! -o pipefail ]]',
      ].join('\n');
      const { stdout } = await runProcess('bash', {
        args: ['--noprofile', '--norc', '-c', script],
        timeout: 5000,
      });
      return { ...parseShellFrame(stdout, 'FRAME_'), stderr: '', timedOut: false };
    };
    const measure = async (command) => {
      await deviceExecTool.execute(
        { command, task_id: job.task_id, metric: metric.metric },
        context
      );
      const [row] = await listEvidenceRecords(job.workspaceDir);
      assert.equal(row.details, command);
      assert.equal(row.observed, '31');
      return row.deviceExecution.exitCode;
    };
    const plain = "unused='a|b' || exit 1; printf 31";
    assert.equal(await measure(plain), 0);
    assert.equal(sent.at(-1), plain);
    assert.equal(await ready(job), true);
    const failing = 'sample_fps | cat';
    assert.deepEqual(
      { exitCode: await measure(failing), ready: await ready(job) },
      { exitCode: 23, ready: false },
      'a failed measurement must supersede an older PASS even if the last filter succeeded'
    );
    assert.equal(await deviceExecTool.execute({ command: failing }, context), '31');
    assert.equal(sent.at(-1), failing, 'ordinary shell pipelines retain their original behavior');
    assert.equal(await ready(job), false);
    assert.equal(await measure("printf '%s' '31' | cat"), 0);
    assert.equal(await ready(job), true);
    ok(
      'device measurements preserve upstream failures, shell functions and the parent shell options'
    );
  }
  const manual = ({ workspaceDir, task_id }, device) =>
    recordEvidenceTool.execute(
      {
        ...metric,
        task_id,
        observed: '31',
        source: 'device_exec',
        device_id: device?.deviceId,
        deviceExecution: { deploymentId: null, exitCode: 0 },
      },
      { workspaceDir }
    );
  const targetTask = await define('target', [metric]);
  for (const device of [ACCT_B, undefined, ACCT_A]) {
    await manual(targetTask, device);
    assert.equal(
      await ready(targetTask),
      false,
      'typing a source or device does not prove device execution'
    );
  }
  assert.match(await measured(targetTask, ACCT_B, '31'), /Error:/);
  assert.equal(await ready(targetTask), false);
  await measured(targetTask, ACCT_A, '31');
  assert.equal(await ready(targetTask), true);
  const [receipt] = await listEvidenceRecords(targetTask.workspaceDir);
  const altered = (overrides) => ({ ...receipt, timestamp: receipt.timestamp + 1, ...overrides });
  for (const other of [
    { deviceId: ACCT_B.deviceId },
    { deviceId: undefined },
    { taskRevision: 1 },
  ]) {
    assert.equal(evaluateAcceptance(targetTask.task, [altered(other)]).verdict, 'fail');
    assert.equal(
      evaluateAcceptance(targetTask.task, [receipt, altered({ ...other, observed: '29' })]).verdict,
      'pass'
    );
    assert.equal(
      evaluateAcceptance(targetTask.task, [{ ...receipt, observed: '29' }, altered(other)]).verdict,
      'fail'
    );
  }
  await measured(targetTask, ACCT_A, '31', { exitCode: 1 });
  assert.equal(await ready(targetTask), false, 'nonzero exit supersedes an older PASS');
  await measured(targetTask, ACCT_A, '31');
  assert.equal(await ready(targetTask), true);
  await measured(targetTask, ACCT_A, '31', { timedOut: true });
  assert.equal(await ready(targetTask), false, 'timeout cannot satisfy an observation');
  await measured(targetTask, ACCT_A, '31');
  const offline = fakeConnection(ACCT_A, 'disconnected');
  offline.conn.exec = async () => {
    throw new Error('lost connection');
  };
  await deviceExecTool.execute(
    { command: 'sample-fps', metric: metric.metric },
    {
      ...ctx(
        () => ACCT_A,
        () => offline.conn,
        targetTask.workspaceDir
      ),
      taskId: targetTask.task_id,
    }
  );
  assert.equal(
    await ready(targetTask),
    false,
    'a failed transport invalidates a prior measurement'
  );
  await measured(targetTask, ACCT_A, '31');
  const redefine = (changes) =>
    taskDefineTool.execute(
      { ...targetTask.params, task_id: targetTask.task_id, ...changes },
      targetTask
    );
  assert.match(await redefine({ target_device: ACCT_B.deviceId }), /Error:/);
  assert.match(await redefine({ acceptance_criteria: [{ ...metric, scope: 'local' }] }), /Error:/);
  assert.match(await redefine({ acceptance_criteria: [{ ...metric, expected: '>=1' }] }), /Error:/);
  ok('only the task target and revision contribute genuine execution receipts before latest-wins');
  const deploy = (device, deploymentId, status = 'running') =>
    appendDeploymentRecord(targetTask.workspaceDir, {
      deviceId: device.deviceId,
      deploymentId,
      status,
      startedAt: Date.now(),
      steps: [],
    });
  await deploy(ACCT_B, 'other');
  assert.equal(await ready(targetTask), true);
  await deploy(ACCT_A, 'first');
  assert.equal(await ready(targetTask), false);
  await measured(targetTask, ACCT_A, '31');
  assert.equal(await ready(targetTask), true);
  await deploy(ACCT_A, 'second', 'failed');
  assert.equal(await ready(targetTask), false);
  await deploy(ACCT_A, 'late', 'pending');
  await deploy(ACCT_A, 'third');
  assert.equal(await ready(targetTask), false);
  await measured(targetTask, ACCT_A, '31');
  await deploy(ACCT_A, 'late');
  assert.match(
    await taskAcceptanceTool.execute({ task_id: targetTask.task_id }, targetTask),
    /PASS/
  );
  ok('a new or failed deployment invalidates receipts for that device only');
  // A simulated transport only exercises the host's receipt handling.
  const job = await define('synced', [metric]);
  const localPath = path.join(job.workspaceDir, 'sample.js');
  await fs.writeFile(localPath, 'return 2;\n');
  const sha = (n) =>
    createHash('sha256')
      .update('return ' + n + ';\n')
      .digest('hex');
  let remote = 1,
    writes = 0,
    fail = '',
    stale = false;
  const commands = [];
  const { conn } = fakeConnection(ACCT_A, 'sync');
  const syncCtx = ctx(
    () => ACCT_A,
    () => conn,
    job.workspaceDir
  );
  conn.writeFile = async () => {
    writes++;
  };
  conn.exec = async (command) => {
    commands.push(command);
    const result = { exitCode: 0, stderr: '', timedOut: false, stdout: '' };
    if (command.includes('find .')) {
      if (fail === 'listing') return { ...result, exitCode: 1 };
      if (fail === 'timeout') return { ...result, timedOut: true };
      result.stdout = '10\t644\tsample.js\0' + (stale ? '3\t644\told.txt\0' : '') + 'END\0';
    } else if (command.includes('sha256sum')) result.stdout = sha(remote) + '  ./sample.js\0';
    else if (command.includes('tar -xzf')) {
      if (fail === 'extract') return { ...result, exitCode: 2 };
      if (fail !== 'drift') remote = 2;
    } else if (command.includes('rm -f --')) {
      if (fail === 'delete') return { ...result, exitCode: 1 };
      stale = false;
    } else if (command.includes('sample-fps')) {
      assert.match(command, /cd '\/tmp\/moss-check'/);
      result.stdout = '31';
      if (fail === 'during') remote = 1;
    }
    return result;
  };
  const sync = (more = {}, context = syncCtx) =>
    deviceSyncTool.execute(
      { remote_dir: '/tmp/moss-check', task_id: job.task_id, ...more },
      context
    );
  const sample = (context = syncCtx) =>
    deviceExecTool.execute(
      { command: 'sample-fps', task_id: job.task_id, metric: metric.metric },
      context
    );
  const dry = await sync({ dry_run: true });
  assert.match(dry, /would upload \(1\)/);
  assert.equal(writes, 0);
  assert.equal(
    commands.some((c) => c.includes('mkdir')),
    false,
    'no side effects on dry runs'
  );
  assert.equal((await listDeploymentRecords(job.workspaceDir)).length, 0);
  assert.match(await sync(), /upload 1 file/);
  assert.equal(writes, 1);
  assert.match(await sample(), /31/);
  assert.equal(await ready(job), true);
  await fs.writeFile(localPath, 'return 3;\n');
  assert.equal(
    await ready(job),
    false,
    'a post-measurement source edit must invalidate acceptance'
  );
  await fs.writeFile(localPath, 'return 2;\n');
  assert.match(await sync(), /unchanged 1/);
  assert.equal(writes, 1);
  assert.equal(await ready(job), false, 'new sync must invalidate previous receipts');
  await sample();
  assert.equal(await ready(job), true);
  await deviceFileWriteTool.execute(
    { path: '/tmp/moss-check/sample.js', content: 'return 3;\n' },
    syncCtx
  );
  assert.equal(await ready(job), false, 'a remote write must invalidate the earlier measurement');
  await sync();
  await sample();
  assert.equal(await ready(job), true);
  fail = 'during';
  await sample();
  assert.equal(await ready(job), false, 'a mid-command change invalidates the receipt');
  fail = '';
  assert.match(await sample(), /failed|[Ee]rror/);
  await sync();
  await sample();
  assert.equal(await ready(job), true);
  const other = { ...ACCT_A, host: 'another.invalid' };
  assert.match(
    await sample(
      ctx(
        () => other,
        () => ({ ...conn, target: other }),
        job.workspaceDir
      )
    ),
    /Error:/
  );
  assert.equal(await ready(job), false);
  await fs.writeFile(localPath, 'return 3;\n');
  assert.match(await sample(), /failed|[Ee]rror/);
  assert.equal(await ready(job), false);
  await fs.writeFile(localPath, 'return 2;\n');
  for (fail of ['listing', 'timeout', 'extract', 'delete', 'drift']) {
    remote = 1;
    stale = true;
    assert.match(await sync({ delete_removed: true }), /^Error:/, fail);
    assert.equal((await listDeploymentRecords(job.workspaceDir))[0].status, 'failed');
    assert.equal(await ready(job), false);
    if (fail === 'extract' || fail === 'drift')
      assert.equal(stale, true, 'do not mirror after a failed transfer');
  }
  fail = '';
  assert.match(await sync({ delete_removed: true }), /delete 1 stale/);
  assert.equal(stale, false);
  assert.match(await sync({}, { ...syncCtx, abortSignal: AbortSignal.abort() }), /^Error:/);
  ok('sync proves content, endpoint and version and rejects incomplete measurements');

  const mixed = await define('mixed', [metric, local]);
  await measured(mixed, ACCT_A, '31');
  assert.equal(await ready(mixed), false);
  await recordEvidenceTool.execute(
    { ...local, observed: 'true', source: 'run_tests', task_id: mixed.task_id },
    mixed
  );
  assert.equal(await ready(mixed), true);
  const laptop = await define('local', [metric], null);
  await manual(laptop);
  assert.equal(await ready(laptop), true);
  ok('explicit local checks work in mixed contracts and ordinary unbound tasks still pass');
} finally {
  configureDefaultDeviceTarget(null);
  await fs.rm(workspace, { recursive: true, force: true });
}

console.log(`[device-target-resolver] PASS (${checks} checks)`);
