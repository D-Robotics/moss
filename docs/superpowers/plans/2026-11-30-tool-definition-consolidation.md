# Tool Definition Consolidation Implementation Plan

> **For agentic workers:** Use the current runtime's plan-execution workflow to implement this plan task-by-task. Steps use checkbox (`- [x]`) syntax for tracking.

**Goal:** Make each Moss tool's declaration the source for model visibility and tool-family behavior, then delete the duplicate name catalogs without changing user-visible behavior.

**Architecture:** Pass the actual tool object to the run-visibility function instead of copying metadata into a second options shape. Reuse the existing classification declaration for shell-output presentation and file-mutation behavior. Do not add a process-global visibility registry.

**Tech Stack:** TypeScript, ESM, Node.js 22, executable `scripts/verify` probes.

---

## Evidence and baseline

- pi `ToolDefinition` owns prompt contributions, exposure, annotations, execution mode, and renderers (`pi/packages/coding-agent/src/core/extensions/types.ts:605`).
- pi shell execution accepts `BashOperations`, so the same tool can use local or remote execution (`pi/packages/coding-agent/src/core/tools/bash.ts:276`).
- Moss already reads loop-guard classification from `Tool.metadata.classification`. This part of the supplied comparison is stale.
- Moss still duplicates legacy aliases, plan-only visibility, exec-like tools, edit tools, and task-ledger tools in separate name tables.
- Baseline at `34bdc17c`: 168,673 lines in tracked `src/**/*.ts` and `src/**/*.tsx`. `tool-catalog.ts` has 64 lines. The review counts physical lines, not deleted concepts.

A change that preserves behavior but adds lines does not satisfy this slice. Revert it unless a later verified slice depends on it and the combined diff is smaller.

## Public and internal data shapes

Add `planOnly?: boolean` to `ToolMetadata` and `execLike?: boolean` to `ToolClassification`. Keep every existing field unchanged. The visibility signature is:

```ts
export function toolVisibleForRun(
  tool: Pick<Tool, 'name' | 'metadata'>,
  options?: {
    taskFlow?: boolean;
    deviceConfigured?: boolean;
    userQuestions?: boolean;
    planMode?: boolean;
  }
): boolean;
```

`hiddenFromModel` remains the public legacy-tool switch. `multi_edit` and `exec_background` use it. `exit_plan` uses `planOnly`. `exec`, `exec_background`, and `device_exec` declare `classification.execLike: true`.

## Non-goals

- No MCP server replacement. MCP annotations currently do not become `Tool.metadata`; removing the optional-provider classification fallbacks would change behavior.
- No provider, skills, or approval rewrite in this slice.
- No removal of the public `device_exec` tool. A shared execution adapter is a separate behavior-pinned slice.
- No new TypeBox dependency and no change to public tool names.
- No push without a new user request.

## Task 1: Pin current visibility and family behavior

**Files:**

- Create: `scripts/verify/tool-definition-contract.mjs`
- Create: `scripts/verify/stages/tool-definition-contract.mjs`
- Modify: `scripts/verify/cli.mjs`

- [x] **Step 1: Write the failing characterization probe**

```js
const byName = Object.fromEntries(builtinTools.map((tool) => [tool.name, tool]));
for (const name of ['multi_edit', 'exec_background']) {
  assert.equal(
    byName[name].metadata?.hiddenFromModel,
    true,
    `${name} declares its own hidden state`
  );
}
assert.equal(byName.exit_plan.metadata?.planOnly, true);
for (const name of ['exec', 'exec_background', 'device_exec']) {
  assert.equal(isExecLikeTool(name), true);
}
assert.equal(isExecLikeTool('run_tests'), false);
for (const name of ['edit_file', 'multi_edit', 'apply_patch', 'write_file', 'move_file']) {
  assert.equal(isFileMutationTool(name), true);
}

assert.equal(toolVisibleForRun(byName.exit_plan, { planMode: false }), false);
assert.equal(toolVisibleForRun(byName.exit_plan, { planMode: true }), true);
assert.equal(toolVisibleForRun(byName.ask_user_question, { userQuestions: false }), false);
assert.equal(toolVisibleForRun(byName.ask_user_question, { userQuestions: true }), true);
assert.equal(toolVisibleForRun(byName.task_define, { taskFlow: false }), false);
assert.equal(toolVisibleForRun(byName.read_file), true);

const custom = {
  name: 'host_only',
  metadata: { planOnly: true },
};
assert.equal(toolVisibleForRun(custom, { planMode: false }), false);
assert.equal(toolVisibleForRun(custom, { planMode: true }), true);
```

The custom tool is deliberately not registered. Visibility must depend on the supplied declaration, not process-global state.

- [x] **Step 2: Run the red probe**

Run: `npm run build && node scripts/verify/tool-definition-contract.mjs`
Expected: FAIL because the declarations and `isExecLikeTool` do not exist.

- [x] **Step 3: Register the probe**

Use the existing `captureProcess` stage pattern, require `build`, and include the new stage in `FAST_GATE`.

## Task 2: Move visibility into the tool declaration

**Files:**

- Modify: `src/core/tools/tool-types.ts`
- Modify: `src/core/agent/session-tool-offer.ts`
- Modify: `src/core/agent/moss-agent.ts`
- Modify: `src/cli/context-report.ts`
- Modify: `src/tools/file-tools.ts`
- Modify: `src/tools/background-exec.ts`
- Modify: `src/tools/plan-gate.ts`
- Modify: `scripts/measure-tool-surface.mjs`
- Modify: `scripts/prompt-token-report.mjs`
- Modify: `scripts/verify/tool-lean.mjs`

- [x] **Step 1: Add the declarations**

Add `planOnly?: boolean` to `ToolMetadata`. Set `hiddenFromModel: true` on `multi_edit` and `exec_background`, and `planOnly: true` on `exit_plan`.

- [x] **Step 2: Change the visibility interface**

```ts
export function toolVisibleForRun(
  tool: Pick<Tool, 'name' | 'metadata'>,
  options: {
    taskFlow?: boolean;
    deviceConfigured?: boolean;
    userQuestions?: boolean;
    planMode?: boolean;
  } = {}
): boolean {
  if (tool.metadata?.hiddenFromModel === true) return false;
  if (hiddenToolNames().has(tool.name)) return false;
  if (tool.metadata?.planOnly === true && options.planMode !== true) return false;
  const deviceConfigured = options.deviceConfigured ?? deviceTargetConfigured();
  if (isDeviceToolName(tool.name) && !deviceConfigured) return false;
  if (options.taskFlow === false && TASK_LEDGER_TOOL_NAMES.has(tool.name)) return false;
  if (tool.metadata?.requiresUserQuestion === true && options.userQuestions === false) return false;
  return true;
}
```

Define `TASK_LEDGER_TOOL_NAMES` as `new Set<string>(TASK_DEFERRED_TOOLS)`. Remove the copied `hiddenFromModel` and `requiresUserQuestion` options from every caller.

- [x] **Step 3: Delete the old visibility catalog**

Remove `LEGACY_ALIAS_TOOL_NAMES`, `PLAN_ONLY_TOOL_NAMES`, and their helpers from `tool-catalog.ts`. Migrate all imports before deleting the symbols.

- [x] **Step 4: Run the visibility probe**

Run: `npm run build && node scripts/verify/tool-definition-contract.mjs && node scripts/verify/cli.mjs --stage tool-surface`
Expected: both PASS, including the custom unregistered tool.

## Task 3: Move family behavior into classification and delete the catalog

**Files:**

- Modify: `src/core/tools/tool-types.ts`
- Modify: `src/core/tools/tool-classes.ts`
- Modify: `src/tools/builtin.ts`
- Modify: `src/tools/background-exec.ts`
- Modify: `src/tools/device-tools.ts`
- Modify: `src/cli/run-progress.ts`
- Modify: `src/cli/output.ts`
- Modify: `src/cli/tui/tool-summary.ts`
- Modify: `src/cli/run-completion.ts`
- Delete: `src/core/tools/tool-catalog.ts`

- [x] **Step 1: Add `execLike` to existing classification**

Add `execLike?: boolean` with the doc comment `Display-only shell-output family; does not enable shell failure tracking.` to `ToolClassification`. Add this predicate:

```ts
export function isExecLikeTool(name: string): boolean {
  return toolClassification(name).execLike === true;
}
```

Mark exactly `exec`, `exec_background`, and `device_exec`. Do not add `shellCommand` to `device_exec`, because that field changes loop-guard failure policy.

- [x] **Step 2: Migrate family readers**

Replace `EXEC_LIKE_TOOL_NAME_SET.has(name)` and the duplicate `EXEC_TOOLS.has(name)` with `isExecLikeTool(name)`. Replace `CODE_EDIT_TOOLS.has(name)` and edit-family membership with `isFileMutationTool(name)`.

For `RESOLVING_TOOLS`, use a function:

```ts
function resolvesSafetyBlock(kind: SafetyBlockKind, toolName: string): boolean {
  if (kind === 'partial-read') return isFileMutationTool(toolName);
  if (kind === 'truncated-write') return isSurgicalEditTool(toolName);
  return false;
}
```

Keep the legacy host-only `delete_file` fallback explicit in `wroteFiles`; no built-in tool with that name exists.

- [x] **Step 3: Delete the old module**

After `git grep` finds no `tool-catalog.js` imports, delete `src/core/tools/tool-catalog.ts`. Remove the now-empty exec/verify/family constants and all unused local sets.

- [x] **Step 4: Run behavior and delivery gates**

```bash
npm run build
node scripts/verify/tool-definition-contract.mjs
node scripts/verify/loop-guard-defaults.mjs
node scripts/verify/cli.mjs --stage tool-surface
npm run verify
```

Expected: all PASS. Run `git diff --check` and `git grep` for every removed symbol.

- [x] **Step 5: Measure the result**

```bash
git ls-files 'src/**/*.ts' 'src/**/*.tsx' | xargs wc -l | tail -1
git diff --stat 34bdc17c..HEAD
```

The tracked source total must be below 168,673 and every migrated predicate must have a behavior assertion. Commit only after those checks pass.

## Task 4: Share MCP meta-tool connection readiness

**Files:**

- Modify: `src/core/mcp/registry.ts`
- Modify: `scripts/verify/mcp-protocol.mjs`

- [x] **Step 1: Pin deferred startup through all three public tools**

Add a real `McpToolRegistry` case to `mcp-protocol.mjs` with `deferStart: true` and the existing stdio fixture:

```js
const registry = McpToolRegistry.connectInBackground([{ ...config, deferStart: true }]);
const tools = Object.fromEntries(registry.getTools().map((tool) => [tool.name, tool]));
const context = { workspaceDir: ws, sessionKey: 'mcp-deferred-probe' };
assert.match(await tools['mcp__mock__search'].execute({}, context), /mock_echo/);
assert.match(await tools['mcp__mock__resources'].execute({}, context), /mock:\/\/doc\/one/);
assert.match(await tools['mcp__mock__prompts'].execute({}, context), /greet/);
await registry.closeAll();
```

Run `node scripts/verify/mcp-protocol.mjs` before the structural change. This case passes on the old code and becomes the behavior pin.

- [x] **Step 2: Replace three copies with one method**

Add this private method, with per-operation text supplied by each caller:

```ts
private async readyMetaClient(
  client: McpClient,
  operation: { en: string; zh: string; plural?: boolean; reconnectHint?: boolean }
): Promise<McpClient> {
  const entry = this.entryFor(client.name);
  let liveClient = entry?.client ?? client;
  if (entry && (entry.status.state === 'deferred' || entry.status.state === 'connecting')) {
    this.ensureStarted(entry);
    await entry.ready;
  }
  if (entry && entry.status.state !== 'connected') {
    if (!entry.connectedOnce) throw this.serverDidNotStart(client.name, entry.status.error);
    if (!(await this.reconnect(entry))) {
      throw new MossError({
        code: ErrorCode.TOOL_EXECUTION_FAILED,
        message: uiText(
          `${operation.en} on "${client.name}" ${operation.plural ? 'are' : 'is'} not callable: server state is "${entry.status.state}".`,
          `「${client.name}」${operation.zh}不可调用：服务器状态为「${entry.status.state}」。`
        ),
        ...(operation.reconnectHint
          ? {
              hint: uiText(
                'The MCP connection dropped and a reconnect attempt failed; check the server, then retry.',
                'MCP 连接已断开且重连失败；请检查服务器后再试。'
              ),
            }
          : {}),
        recoverable: true,
      });
    }
    liveClient = entry.client;
  }
  return liveClient;
}
```

The search caller uses `en: 'mcp search'`, `zh: '上的 mcp 搜索'`, and `reconnectHint: true`. Resource and prompt callers use `plural: true` and their current English and Chinese text without the hint. `executeRealTool` remains separate because its connecting-state behavior differs.

- [x] **Step 3: Verify the same public behavior and smaller implementation**

Run `npm run build && node scripts/verify/mcp-protocol.mjs && node scripts/verify/cli.mjs --stage mcp-prompt-slash`.
Expected: PASS. The three old readiness blocks and the resource-only `prepare` wrapper are deleted. The source total remains below the previous commit.
