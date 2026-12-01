# SDK host integration

Use the package-root API to configure deferred tools, run shell commands and acceptance through host connections, resolve the device target per call, and fork sessions at stable message boundaries.

## Configure deferred tools

```ts
import { DEFAULT_DEFERRED_TOOL_GROUPS, createAgent } from '@rdk-moss/agent';

const agent = createAgent({
  llmProvider,
  sessionStore,
  deferredToolGroups: {
    ...DEFAULT_DEFERRED_TOOL_GROUPS,
    mesh: ['mesh_run', 'mesh_status'],
  },
  revealOnStart: ['task'],
  revealTaskGroupOnIntent: false,
});
```

`deferredToolGroups` replaces the default map. Spread `DEFAULT_DEFERRED_TOOL_GROUPS` when the host also needs the default `subagent` and `task` groups. Tools omitted from the map are offered directly.

Moss normalizes group names and tool names once for deferral, `tool_search`, query matching, and missing-tool guidance. A tool cannot belong to two groups. An unknown startup group is a configuration error.

`revealOnStart` reveals each listed group before the first model call. Reveal is sticky for the agent. `revealTaskGroupOnIntent: false` disables automatic reveal from task wording and an existing task ledger. Explicit `taskFlow: true` still reveals the `task` group when that group exists.

## Execute acceptance in the host

```ts
import type { AcceptanceExecutor, AcceptanceResult } from '@rdk-moss/agent';

const acceptanceExecutor: AcceptanceExecutor = async (spec, signal) => {
  const result: AcceptanceResult = await boardExecutor(spec, signal);
  return result;
};

const agent = createAgent({
  llmProvider,
  sessionStore,
  acceptanceLocation: 'board',
  acceptanceExecutor,
});
```

The executor receives the command, timeout, workspace, location, and caller cancellation signal. `boardExecutor` is host code that runs the command through its SSH or device connection and returns an `AcceptanceResult`. Moss does not invent an SSH implementation.

The same executor serves `task_acceptance`, `runTask`, and `resumeTask`. `createAgentTurnRunner` carries the agent configuration into a standard task run. Explicit `TaskEngineDeps.acceptanceExecutor` and `acceptanceLocation` override the runner values.

Moss includes a non-empty result `tail` in the verdict and the model-visible `task_acceptance` result. `location: 'board'` without an executor throws `USER_INPUT_INVALID` instead of running the command in the local workspace.

After the host evaluates acceptance outside Moss tools, record the result for the live run:

```ts
import { recordAcceptanceVerdict } from '@rdk-moss/agent';

recordAcceptanceVerdict(sessionKey, runId, result.passed ? 'pass' : 'fail');
```

The completion gate reads only the exact `sessionKey` and `runId`. PASS and PARTIAL satisfy the missing-verdict gate. FAIL still requires a later repair record. This receipt store is process-local and bounded to 1000 entries. It is not a restart recovery format.

## Run shell commands through the host

```ts
import type { CommandExecutionAdapter } from '@rdk-moss/agent';

const executionAdapter: CommandExecutionAdapter = {
  async execute(spec) {
    const result = await hostSandbox.run(spec.command, {
      cwd: spec.workspaceDir,
      timeoutMs: spec.timeoutMs,
      signal: spec.signal,
      onOutput: spec.onOutput,
    });
    return {
      exitCode: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
    };
  },
};

const agent = createAgent({ llmProvider, sessionStore, executionAdapter });
```

The adapter replaces local process spawning for the `exec` tool. Moss still owns approval, protected-path tracking, OS sandbox planning, shell-file mutation notices, and output shaping, so the host only runs the command. `onOutput` is optional and receives stdout chunks when the caller renders live output.

An ordinary non-zero exit can be reported either way: reject with `ProcessError` to keep the historical `Command failed (exit N)` wording and shell-fault classification, or resolve the result to use the shared `exit_code: N` failure form. Both mark the tool result as failed. Reject when no exit code can be reported, and reject on cancellation rather than resolving `timedOut: true`.

`device_exec` keeps its own `DeviceConnection` adapter: the persistent device shell, device trust, and device risk classification stay in the device subsystem. The connection underneath it can be host-supplied; see [Supply the device connection](#supply-the-device-connection) below.

## Resolve the device target per call

```ts
import type { DeviceTarget, DeviceTargetResolver } from '@rdk-moss/agent';

const deviceTargetResolver: DeviceTargetResolver = async (request) => {
  const board = await accounts.boardForWorkspace(request.workspaceDir);
  return board ?? null;
};

const agent = createAgent({ llmProvider, sessionStore, deviceTargetResolver });
```

The device tools (`device_probe`, `device_exec`, `device_sync`, `device_file_*`, `device_deploy`) ask the resolver once per call with the calling `toolName` and the run's `workspaceDir`, and connect to the `DeviceTarget` it returns. The resolver may be async. Credentials stay references (`auth.passwordEnvVar`, `auth.privateKeyPath`), exactly as in a target from `moss device add`; Moss reads them at connect time.

Without a resolver, the device tools use the process-wide target (`configureDefaultDeviceTarget`, `MOSS_DEVICE_*`, the workspace `.moss/devices.json`), which is one answer for the whole process. A host that serves many accounts from one process therefore supplies a resolver: when it is present it is the only source, and its answer is final — `null` means "this caller has no device", and the tool returns the usual missing-target help instead of falling through to another caller's board. The device tools are offered to the model because a resolver is present (the per-call answer is only known when the tool runs); a run option `deviceConfigured: false` still hides them.

## Supply the device connection

```ts
import type { DeviceConnectionFactory } from '@rdk-moss/agent';

const deviceConnectionFactory: DeviceConnectionFactory = async (target, request) => {
  // The host owns the path to the board: a relay, ordered credential
  // candidates, a per-device queue, resource locks.
  return relay.connect(target, { toolName: request.toolName });
};

const agent = createAgent({
  llmProvider,
  sessionStore,
  deviceTargetResolver,
  deviceConnectionFactory,
});
```

Resolving the target is only half of reaching a board: without this port, moss still builds the connection itself — `getDeviceConnection(target)` opens an SSH session whose password is read from one process-wide env var — so a host that reaches boards another way could not use the device tools at all. `DeviceConnectionFactory` (contracts, beside `DeviceTargetResolver`) receives the `DeviceTarget` that was just answered — by the resolver, or by the process-wide sources when no resolver is supplied — together with the same `{ toolName, workspaceDir }` request, and returns a `DeviceConnection` or a promise of one. The tool runs every command, file read and deploy over that connection and never touches the SSH registry. It may be async. A factory that throws surfaces as the tool's usual `Error: <tool>: …` result, exactly like a failed connect; a resolver that answers `null` still yields the missing-target help before the factory is asked. The factory does not change which tools are offered — that is decided by the resolver / process target — and without a factory the SSH path runs exactly as before.

The connection is the host's to keep alive across calls: moss asks the factory once per tool call, so a host that wants a persistent shell returns the same connection for the same target.

## Fork a session

```ts
const messages = await agent.listSessionMessages(sessionKey);
const branch = await agent.forkSession({
  sessionKey,
  atMessageId: messages[0].id,
});

console.log(branch.sessionKey);
```

`atMessageId` includes the identified message. Omit it to copy the current history. Pass `newSessionKey` when the host owns branch IDs. Otherwise Moss generates a key.

The fork copies these items into independent state:

- The message prefix and delivery receipts needed by that prefix.
- The event ledger prefix that can be aligned with the message boundary.
- The context epoch with its baseline sequence clamped to the copied ledger.

The source session remains unchanged. Later writes to either session do not modify the other. An active source run or pending-tool resume must stop before `agent.forkSession` proceeds. An unknown message ID, an existing target key, or an unalignable event ledger fails without publishing a partial branch.

`InMemorySessionStore`, `JsonlSessionStore`, and `VersionedSessionStore` implement `loadMessageEntries`. Their message IDs survive repeated reads. JSONL and versioned IDs also survive restart, including deterministic IDs for legacy rows without stored identity.

## Walk a session tree

```ts
import { loadSessionTree } from '@rdk-moss/agent';

const tree = await loadSessionTree(sessionStore, sessionKey);
console.log(tree.roots); // root message IDs
console.log(tree.pathTo(messageId)); // root -> message
console.log(tree.descendantsOf(messageId)); // every message below it
```

The tree comes from parentage recorded at the storage boundary, so a forked branch keeps its real shape instead of being rebuilt from array order. Messages are appended with their parent ID; `forkSession` copies the source parentage into the branch. Sessions written before parentage existed, and custom stores that do not record it, keep a linear tree from array order. `buildSessionTree` runs the same read model over a message list without a store.

A custom store without `loadMessageEntries` receives `message-1`, `message-2`, and similar IDs for its current array. These compatibility IDs are valid only until a replacement or compaction changes the array. Implement `loadMessageEntries` when the host needs durable branch points.

The standalone `forkSession({ sessionStore, sessionKey, atMessageId, workspaceDir })` function provides the same store operation without an agent. Use `agent.forkSession` when the agent must enforce its active-run boundary.

## Prepare a task contract

```ts
import { createDraftTask } from '@rdk-moss/agent';

const task = await createDraftTask(workspaceDir, goal, {
  acceptanceCommand: 'node scripts/check-board.mjs',
  targetDeviceId: 'rdk-01',
});
```

The package root exports the existing task-store implementation. The draft enters the same task runtime used by `/goal`, `runTask`, and `resumeTask`.
