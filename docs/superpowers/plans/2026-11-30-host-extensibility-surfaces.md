# Host Extensibility Surfaces Implementation Plan

> **For agentic workers:** Use the current runtime's plan-execution workflow to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Give embedded hosts four public Moss capabilities: configurable deferred tools, injected acceptance execution, external acceptance verdict recording, and message-boundary session forks.

**Architecture:** Keep policy in instance-owned registries and keep host execution behind existing task and tool providers. Add a small session fork module that uses stable message IDs from the built-in stores and copies the matching event and context-epoch prefix. Keep existing defaults unchanged.

**Tech Stack:** TypeScript, ESM, Node.js 22, Node assert probes, the repository `scripts/verify` runner.

---

## Done and non-goals

### Done

- `createAgent(config)` and `new MossAgent(config)` accept the same new configuration fields.
- A host can replace deferred groups, reveal groups at startup, and disable automatic task-intent reveal.
- `tool_search`, missing-tool guidance, query matching, and sticky reveal all use the host groups.
- An injected executor receives the acceptance spec and cancellation signal. Its real output reaches the existing task verdict path.
- `recordAcceptanceVerdict(sessionKey, runId, verdict)` releases the matching completion gate without a synthetic tool result.
- `createDraftTask` imports from `@rdk-moss/agent` in the built package.
- `listSessionMessages` exposes message IDs. `forkSession` copies an inclusive message prefix and matching event/context state into an independent session.
- The existing CLI whole-session fork calls the same core fork implementation.
- Each behavior probe passes against `dist/`. Static checks, build, smoke, examples, and package-root import pass.

### Non-goals

- No process-global deferred-group registry.
- No SSH implementation in core. The host owns board execution.
- No CLI flags or configuration-file schema for the new SDK options.
- No branch metadata service, branch merge, or branch deletion.
- No new task contract implementation. `createDraftTask` already reaches the package root through `src/core/index.ts`.
- No persistence format migration for unrelated session features.

## Public data shapes

```ts
export type DeferredToolGroups = Readonly<Record<string, readonly string[]>>;

export interface MossAgentConfig {
  deferredToolGroups?: DeferredToolGroups;
  revealOnStart?: readonly string[];
  revealTaskGroupOnIntent?: boolean;
  acceptanceExecutor?: AcceptanceExecutor;
}

export type AcceptanceExecutor = (
  spec: AcceptanceSpec,
  signal?: AbortSignal
) => Promise<AcceptanceResult>;

export interface AcceptanceSpec {
  command: string;
  timeoutMs?: number;
  workspaceDir?: string;
  location?: 'workspace' | 'board';
}

export type RecordedAcceptanceVerdict = 'pass' | 'fail' | 'partial';

export interface SessionMessage {
  id: string;
  message: LLMMessage;
}

export interface ForkSessionInput {
  sessionStore: SessionStore;
  sessionKey: string;
  atMessageId?: string;
  newSessionKey?: string;
  workspaceDir?: string;
}
```

`deferredToolGroups` replaces the default map when present. Include `subagent` and `task` in that map to keep those groups deferred. `atMessageId` includes the identified message. Omitting it forks the current history and keeps the existing CLI behavior.

## Alternative shapes considered

| Shape                                                  | Decision | Reason                                                                |
| ------------------------------------------------------ | -------- | --------------------------------------------------------------------- |
| Process-global deferred registry                       | Reject   | Two embedded agents would mutate each other's tool list.              |
| Instance configuration                                 | Use      | One owner per agent and no cleanup API.                               |
| Executor only on `task_acceptance`                     | Reject   | `runTask` and `resumeTask` would still run locally.                   |
| Executor through config, tool context, and task runner | Use      | All three existing acceptance paths share one implementation.         |
| Array-index-only fork                                  | Reject   | Compaction changes indices and cannot address a durable branch point. |
| Stable IDs with a custom-store index fallback          | Use      | Built-in stores get durable IDs without breaking custom stores.       |

## Task 1: Configurable deferred tools

**Files:**

- Modify: `src/core/tools/deferred-tool-offer.ts`
- Modify: `src/tools/tool-search.ts`
- Modify: `src/tools/builtin.ts`
- Modify: `src/core/agent/moss-agent-types.ts`
- Modify: `src/core/agent/moss-agent.ts`
- Modify: `src/core/agent/index.ts`
- Modify: `src/core/tools/index.ts`
- Modify: `src/core/index.ts`
- Create: `scripts/verify/host-deferred-tools.mjs`
- Create: `scripts/verify/stages/host-deferred-tools.mjs`
- Modify: `scripts/verify/cli.mjs`

- [x] **Step 1: Write the failing public behavior probe**

```js
const { createAgent, InMemorySessionStore, DeferredToolOffer } = await import('@rdk-moss/agent');
const offer = new DeferredToolOffer(
  { mesh: ['mesh_run'], task: ['task_define'] },
  {
    revealOnStart: ['task'],
  }
);
assert.equal(offer.isOffered('mesh_run'), false);
assert.equal(offer.isOffered('task_define'), true);
assert.equal(offer.isOffered('create_subagent'), true);
assert.match(offer.reveal('mesh'), /Loaded mesh tools: mesh_run/);
assert.match(offer.reveal('missing'), /Groups: mesh, task/);

const agent = createAgent({
  llmProvider: provider,
  sessionStore: new InMemorySessionStore(),
  deferredToolGroups: { mesh: ['mesh_run'], task: ['task_define'] },
  revealOnStart: ['task'],
  revealTaskGroupOnIntent: false,
});
registerBuiltinTools(agent);
agent.tools.register({
  name: 'mesh_run',
  description: 'mesh',
  inputSchema: { type: 'object', properties: {} },
  metadata: { sideEffectClass: 'readonly' },
  async execute() {
    return 'ok';
  },
});
await agent.chat('deferred-probe', '/goal run acceptance');
assert.deepEqual(
  requests[0].tools
    .map((tool) => tool.name)
    .filter((name) => ['mesh_run', 'task_define', 'create_subagent'].includes(name)),
  ['task_define']
);
```

- [x] **Step 2: Build and confirm the red probe**

Run: `npm run build && node scripts/verify/host-deferred-tools.mjs`
Expected: FAIL because `createAgent` and configurable `DeferredToolOffer` do not exist.

- [x] **Step 3: Implement the instance-owned group registry**

```ts
export const DEFAULT_DEFERRED_TOOL_GROUPS = {
  subagent: SUBAGENT_DEFERRED_TOOLS,
  task: TASK_DEFERRED_TOOLS,
} satisfies DeferredToolGroups;

export class DeferredToolOffer {
  private readonly groups: DeferredToolGroups;
  private readonly revealed = new Set<string>();

  constructor(
    groups: DeferredToolGroups = DEFAULT_DEFERRED_TOOL_GROUPS,
    options: { revealOnStart?: readonly string[] } = {}
  ) {
    this.groups = normalizeDeferredToolGroups(groups);
    for (const group of options.revealOnStart ?? []) this.reveal(group);
  }

  groupNames(): readonly string[] {
    return Object.keys(this.groups);
  }
  groupFor(name: string): string | null {
    for (const [group, names] of Object.entries(this.groups)) {
      if (names.includes(name)) return group;
    }
    return null;
  }
  toolsFor(group: string): readonly string[] {
    return this.groups[group] ?? [];
  }
}
```

Make `createToolSearchTool(groups)` generate its description, schema enum, usage text, and query lookup from the same map. Keep `toolSearchTool` as the default-group export. Make `registerBuiltinTools` select the configured factory from `agent.config`.

Add `normalizeDeferredToolGroups` in the same file. Copy every group into a new object, trim each tool name, reject empty group names and empty tool names, and reject a tool assigned to two groups. Throw `MossError` with `ErrorCode.USER_INPUT_INVALID` for each invalid case. For each `revealOnStart` group that is absent from the map, throw `MossError` with `ErrorCode.USER_INPUT_INVALID`. Reveal each valid startup group in the constructor. Export the types and default helpers through `src/core/tools/index.ts` and `src/core/index.ts`.

- [x] **Step 4: Wire config and the task-intent switch**

```ts
export function createAgent(config: MossAgentConfig): MossAgent {
  return new MossAgent(config);
}

// MossAgent constructor
this.deferredTools = new DeferredToolOffer(config.deferredToolGroups, {
  revealOnStart: config.revealOnStart,
});

// createAgentLoopRun
if (
  options?.taskFlow === true ||
  (this.config.revealTaskGroupOnIntent !== false &&
    (messageRequestsTaskLedger(userMessage) || workspaceHasTaskLedger(workspaceDir)))
) {
  this.deferredTools.reveal('task');
}
```

Call `reveal('task')` only when that group exists. Use `this.deferredTools.groupFor(name)` for missing-tool guidance instead of the default global lookup.

- [x] **Step 5: Run the green probe and existing regression probe**

Run: `npm run build && node scripts/verify/host-deferred-tools.mjs && node scripts/verify/task-ledger-reveal.mjs`
Expected: both PASS. The default probe still sees `subagent, task` and the original reveal guidance.

- [x] **Step 6: Commit the verified unit**

```bash
git add src/core/tools/deferred-tool-offer.ts src/tools/tool-search.ts src/tools/builtin.ts src/core/agent src/core/tools/index.ts src/core/index.ts scripts/verify/host-deferred-tools.mjs scripts/verify/stages/host-deferred-tools.mjs scripts/verify/cli.mjs
git commit -m "feat(tools): make deferred groups host configurable"
```

## Task 2: Injected acceptance and public verdict recording

**Files:**

- Modify: `src/core/task/acceptance-command.ts`
- Modify: `src/core/task/verdict.ts`
- Modify: `src/core/task/task-engine.ts`
- Modify: `src/core/task/agent-turn.ts`
- Modify: `src/core/tools/tool-types.ts`
- Modify: `src/core/agent/moss-agent.ts`
- Modify: `src/tools/task-tools.ts`
- Create: `src/core/loop/acceptance-verdict-ledger.ts`
- Modify: `src/core/loop/acceptance-completion-gate.ts`
- Modify: `src/core/loop/index.ts`
- Modify: `src/core/index.ts`
- Modify: `src/cli/task-run.ts`
- Create: `scripts/verify/host-acceptance.mjs`
- Create: `scripts/verify/stages/host-acceptance.mjs`
- Modify: `scripts/verify/cli.mjs`

- [x] **Step 1: Write the failing acceptance probe**

```js
const {
  createAgent,
  createDraftTask,
  createTaskVerdictProvider,
  createAcceptanceCompletionGate,
  recordAcceptanceVerdict,
} = await import('@rdk-moss/agent');
assert.equal(typeof createDraftTask, 'function');

const task = await createDraftTask(workspace, 'board acceptance', { acceptanceCommand: 'probe' });
const provider = createTaskVerdictProvider({
  workspaceDir: workspace,
  command: 'probe',
  acceptanceExecutor: async (spec, signal) => {
    assert.equal(spec.command, 'probe');
    assert.equal(spec.location, 'board');
    assert.equal(signal?.aborted, false);
    return { passed: true, exitCode: 0, tail: 'board: PASS', timedOut: false, endedAt: Date.now() };
  },
  location: 'board',
});
const verdict = await provider.evaluate(task.taskId);
assert.equal(verdict.passed, true);
assert.match(verdict.detail, /acceptance command exited 0/);

const sessionKey = 'external-acceptance';
const runId = 'run-board';
recordAcceptanceVerdict(sessionKey, runId, 'pass');
const gate = createAcceptanceCompletionGate({ workspaceDir: workspace });
const decision = await gate({
  sessionKey,
  runId,
  turn: 1,
  response: 'done',
  messages: [definedTaskMessage],
  totalToolCalls: 1,
  toolCallsByName: { task_define: 1 },
});
assert.equal(decision.ok, true);
```

Add an agent-level case that passes `acceptanceExecutor` to `createAgent`, invokes `task_acceptance`, and checks the board output in the tool result. Add `runTask` and `resumeTask` cases so the engine cannot bypass the executor.

- [x] **Step 2: Build and confirm the red probe**

Run: `npm run build && node scripts/verify/host-acceptance.mjs`
Expected: FAIL because the executor option and verdict recorder do not exist. The existing `createDraftTask` root assertion already passes and must remain green.

- [x] **Step 3: Inject the executor through every acceptance path**

```ts
export async function runAcceptanceCommandInWorkspace(
  spec: AcceptanceSpec,
  signal?: AbortSignal,
  workspaceDir: string | undefined = spec.workspaceDir,
  executor?: AcceptanceExecutor
): Promise<AcceptanceResult> {
  const effectiveSpec = { ...spec, ...(workspaceDir ? { workspaceDir } : {}) };
  assertTaskExecutionCurrent();
  if (executor) return executor(effectiveSpec, signal);
  if (effectiveSpec.location === 'board') {
    throw new MossError({
      code: ErrorCode.USER_INPUT_INVALID,
      message: 'Board acceptance requires an injected acceptanceExecutor',
    });
  }
  return runLocalAcceptanceCommandInWorkspace(effectiveSpec, signal, workspaceDir);
}
```

Rename the existing local function to `runLocalAcceptanceCommandInWorkspace` and keep its body unchanged. The wrapper above is the only new dispatch layer.

Pass the option through `createCommandVerdictProvider`, `createTaskVerdictProvider`, `TaskEngineDeps`, `AgentTurnRunner`, and `ToolContext`. Add `location?: 'workspace' | 'board'` to the provider options and copy it into each command spec. Read `agent.config.acceptanceExecutor` in `createAgentTurnRunner` so a host that calls `runTask` with the standard runner gets the same executor. Also accept an explicit `TaskEngineDeps.acceptanceExecutor` override.

- [x] **Step 4: Implement the run-scoped external verdict ledger**

```ts
export function recordAcceptanceVerdict(
  sessionKey: string,
  runId: string,
  verdict: RecordedAcceptanceVerdict
): void {
  if (!sessionKey.trim() || !runId.trim()) {
    throw new MossError({
      code: ErrorCode.USER_INPUT_INVALID,
      message: 'A session and run are required',
    });
  }
  acceptanceVerdicts.set(ledgerKey(sessionKey, runId), { verdict, recordedAt: Date.now() });
  pruneOldestAcceptanceVerdicts();
}
```

Use a bounded map of 1000 entries because this is the public in-process channel between the host and one run. The completion gate reads the exact session/run key. PASS and PARTIAL count as recorded outcomes. FAIL uses the existing repair gate and accepts a successful repair tool after `recordedAt`. A record for another run has no effect.

- [x] **Step 5: Run behavior and existing acceptance regressions**

Run: `npm run build && node scripts/verify/host-acceptance.mjs && node scripts/verify/acceptance-blocked.mjs`
Expected: both PASS. The host probe proves the injected tail reaches the verdict, and the existing blocked semantics stay intact.

- [x] **Step 6: Commit the verified unit**

```bash
git add src/core/task src/core/tools/tool-types.ts src/core/agent src/core/loop src/core/index.ts src/tools/task-tools.ts src/cli/task-run.ts scripts/verify/host-acceptance.mjs scripts/verify/stages/host-acceptance.mjs scripts/verify/cli.mjs
git commit -m "feat(task): inject acceptance execution and external verdicts"
```

## Task 3: Stable message IDs and real session forks

**Files:**

- Create: `src/core/session/fork-session.ts`
- Modify: `src/core/session/session.ts`
- Modify: `src/core/session/jsonl-session-store.ts`
- Modify: `src/core/session/versioned-session-store.ts`
- Modify: `src/core/session/index.ts`
- Modify: `src/core/agent/moss-agent.ts`
- Modify: `src/cli/session.ts`
- Modify: `src/cli/runtime.ts`
- Modify: `src/core/index.ts`
- Create: `scripts/verify/session-fork.mjs`
- Create: `scripts/verify/stages/session-fork.mjs`
- Modify: `scripts/verify/cli.mjs`

- [x] **Step 1: Write failing fork probes for all built-in stores**

```js
for (const store of [new InMemorySessionStore(), jsonlStore, versionedStore]) {
  await store.appendMessage('source', { role: 'user', content: 'first' });
  await store.appendMessage('source', { role: 'assistant', content: 'answer one' });
  await store.appendMessage('source', { role: 'user', content: 'later branch' });
  const messages = await listSessionMessages(store, 'source');
  const fork = await forkSession({
    sessionStore: store,
    sessionKey: 'source',
    atMessageId: messages[1].id,
    workspaceDir: workspace,
  });
  assert.notEqual(fork.sessionKey, 'source');
  assert.deepEqual(
    (await store.loadMessages(fork.sessionKey)).map((message) => message.content),
    ['first', 'answer one']
  );
  await store.appendMessage(fork.sessionKey, { role: 'assistant', content: 'branch only' });
  assert.equal((await store.loadMessages('source')).length, 3);
  assert.equal((await store.loadMessages(fork.sessionKey)).length, 3);
}
```

Record a two-turn event log and a context epoch before the fork. Assert that the new aggregate owns only the prefix events, its sequence starts at 1, and its epoch file is independent. Mutate the branch epoch and confirm that the source file does not change. Add unknown-ID, target-collision, active-run, and unalignable-ledger failures.

- [x] **Step 2: Build and confirm the red probe**

Run: `npm run build && node scripts/verify/session-fork.mjs`
Expected: FAIL because `listSessionMessages` and `forkSession` do not exist.

- [x] **Step 3: Add stable message entries to built-in stores**

```ts
export interface SessionMessage {
  id: string;
  message: LLMMessage;
}

export interface SessionStore {
  loadMessageEntries?(sessionKey: string): Promise<SessionMessage[]>;
}

export async function listSessionMessages(
  sessionStore: SessionStore,
  sessionKey: string
): Promise<SessionMessage[]> {
  if (sessionStore.loadMessageEntries) return sessionStore.loadMessageEntries(sessionKey);
  return (await sessionStore.loadMessages(sessionKey)).map((message, index) => ({
    id: `message-${index + 1}`,
    message,
  }));
}
```

Use random persisted IDs for new in-memory and JSONL messages. Reuse a delivery ID when `appendMessageOnce` has one. Store JSONL IDs in message rows and `state_replace.messageIds`. Derive deterministic legacy IDs when reading old rows, then persist generated IDs on the next replacement. Versioned stores use source IDs and deterministic overlay IDs.

- [x] **Step 4: Implement the fork and artifact boundary**

```ts
export async function forkSession(input: ForkSessionInput): Promise<{ sessionKey: string }> {
  const entries = await listSessionMessages(input.sessionStore, input.sessionKey);
  const boundary = input.atMessageId
    ? entries.findIndex((entry) => entry.id === input.atMessageId)
    : entries.length - 1;
  if (boundary < 0) throw sessionMessageNotFound(input.atMessageId);
  const sessionKey = input.newSessionKey ?? `fork-${randomUUID()}`;
  if (await input.sessionStore.exists(sessionKey)) throw sessionAlreadyExists(sessionKey);
  const prefix = entries.slice(0, boundary + 1);
  const delivery = input.sessionStore.loadDeliverySnapshot
    ? await input.sessionStore.loadDeliverySnapshot(input.sessionKey)
    : { deliveryIds: [] as string[] };
  const allIds = new Set(entries.map((entry) => entry.id));
  const prefixIds = new Set(prefix.map((entry) => entry.id));
  const deliveryIds = delivery.deliveryIds.filter((id) => prefixIds.has(id) || !allIds.has(id));
  const artifacts = await prepareArtifactPrefix(input, entries, boundary, sessionKey);
  await input.sessionStore.replaceMessages(
    sessionKey,
    prefix.map((entry) => entry.message),
    {
      deliveryIds,
    }
  );
  await commitArtifactPrefix(artifacts);
  return { sessionKey };
}
```

Define `prepareArtifactPrefix` in `src/core/session/fork-session.ts`. Return the source event prefix, rewritten target events, target file paths, and the cloned epoch. Define `commitArtifactPrefix` in the same file. Write only the prepared target files and remove the new session and target files if one write throws.

Derive the event prefix by aligning visible user and assistant messages with `prompt.promoted` and `step.*` ranges. Treat tool-result and internal runtime messages as part of the preceding model step. Rewrite copied events with the new aggregate ID and contiguous sequence numbers. Clamp `ContextEpoch.baselineSeq` to the copied event count. Reject a partial branch if the event history cannot be aligned. Roll back only the newly created branch if a later write fails.

- [x] **Step 5: Expose the agent method and migrate the CLI caller**

```ts
listSessionMessages(sessionKey: string): Promise<SessionMessage[]> {
  return listSessionMessages(this.config.sessionStore, sessionKey);
}

async forkSession(input: Omit<ForkSessionInput, 'sessionStore' | 'workspaceDir'>) {
  this.assertOpen();
  if (this.activeRunIds.get(input.sessionKey)?.size) {
    throw new MossError({ code: ErrorCode.EXECUTION_STATE_INVALID, message: 'Stop the source run before forking' });
  }
  return forkSession({
    ...input,
    sessionStore: this.config.sessionStore,
    ...(this.config.workspaceDir ? { workspaceDir: this.config.workspaceDir } : {}),
  });
}
```

Pass `workspaceDir` from `src/cli/runtime.ts` into `resolveCliSession`. Replace the direct `loadMessages` plus `replaceMessages` fork in `src/cli/session.ts` with `forkSession`. Omit `atMessageId` for the existing whole-session CLI fork.

- [x] **Step 6: Run fork and session regressions**

Run: `npm run build && node scripts/verify/session-fork.mjs && node scripts/verify/rewind-conversation.mjs`
Expected: both PASS. Run the versioned-context probe as well because it shares the store implementation.

- [x] **Step 7: Commit the verified unit**

```bash
git add src/core/session src/core/agent/moss-agent.ts src/core/index.ts src/cli/session.ts src/cli/runtime.ts scripts/verify/session-fork.mjs scripts/verify/stages/session-fork.mjs scripts/verify/cli.mjs
git commit -m "feat(session): fork messages and runtime state at stable boundaries"
```

## Task 4: Package and delivery verification

**Files:**

- Modify: `README.md`
- Modify: `README.en.md`
- Review: `docs/superpowers/plans/2026-11-30-host-extensibility-surfaces.md`

- [x] **Step 1: Document the four host entry points**

Add a concise SDK example that uses `createAgent`, custom groups, `revealOnStart`, `acceptanceExecutor`, `recordAcceptanceVerdict`, and `agent.forkSession`. Document full-map replacement and the custom-store index fallback.

- [x] **Step 2: Run the mechanical self-review**

```bash
git diff --check
rg "deferredToolGroups|revealOnStart|revealTaskGroupOnIntent" src scripts/verify
rg "acceptanceExecutor|recordAcceptanceVerdict" src scripts/verify
rg "listSessionMessages|forkSession|loadMessageEntries" src scripts/verify
```

Confirm every declaration has a runtime reader and a behavior assertion. Check sibling callers of `createTaskVerdictProvider`, `replaceMessages`, and `toolSearchTool`.

- [x] **Step 3: Run the real package and repository gates**

```bash
npm run check
npm run verify
node --input-type=module -e "import('@rdk-moss/agent').then((m) => { for (const k of ['createAgent','createDraftTask','recordAcceptanceVerdict','forkSession','listSessionMessages']) if (typeof m[k] !== 'function') throw new Error(k); })"
npm pack --dry-run --json --ignore-scripts
```

Expected: all commands exit 0. The package import loads `dist/index.js` through `package.json.exports`. The pack output includes the new declarations and implementation files.

- [x] **Step 4: Review and commit the documentation**

```bash
git add README.md README.en.md docs/superpowers/plans/2026-11-30-host-extensibility-surfaces.md scripts/verify/cli.mjs scripts/verify/stages
git commit -m "docs(sdk): document host extensibility entry points"
```

## Risks and direct checks

- **Custom stores lack durable IDs.** The fallback ID is valid only for the current message array. Built-in stores have durable IDs. Test the fallback separately.
- **Old event logs may not align with compacted transcripts.** Fail with `EXECUTION_STATE_INVALID` instead of copying later events into the branch. Test this failure with a mismatched event log.
- **The public verdict ledger is process-local.** It joins a live host run and is not a restart recovery format. Test exact run isolation and bounded behavior without documenting it as durable storage.
- **Board execution is host-owned.** Test a fake board executor and verify that `location: 'board'` without an executor fails instead of running locally.
- **The fork can end after a tool call.** Preserve the prefix exactly so existing pending-tool recovery can inspect it. Do not synthesize a tool result.
