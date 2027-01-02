# SDK host integration

## Reply completion and verification

Run [the local test example](../examples/host-checks.mjs) to see the three results independently. Only the provider is simulated. The host runs Node in a disposable project, and the SDK pairs a test report with the exact operation. A process exit alone cannot establish that a test suite ran.

Read `result.stopReason` for reply delivery, and each `result.toolResults[].receipt` for dispatch, exit, target and verification. A completed answer can explain a failed operation. Keep an unknown write unresolved until the execution environment reports what happened. Never use answer text or a tool's prose as proof that it ran.

Use `createInlineThinkingRouter()` for streamed text, and `stripThinkingTagsKeepVisible(text)` when rendering a stored response. Publish only the router's `message` output. Both use the same nested tag boundaries. Headings and lists cannot reopen an unfinished hidden block. Reset on cancellation and use a separate router for each response. A completed answer may quote an error message. Determine failure from provider events and structured results.

A `run_tests` receipt with `checkPlanRejected: true` records that the tool rejected a command with an ambiguous exit before starting the test process. Keep the tool error in the timeline. Do not count a test execution for that attempt. A later direct check in the same scope can satisfy the pending check when it reports a verified pass and exit code zero. An actual failure retains its own identity. Do not infer this optional field from the message or from a missing exit code.

For a versioned conversation, use `chat(session, message, { acceptanceForIntent })` to derive checks from the last committed execution decision. A fixed `acceptance` takes precedence. A pending, cancelled or answer-only decision cannot call the factory. The SDK binds the revision. The host's `collectEvidence` callback receives the run ID, revision, signal and paired foreground receipts. Scope hardware observations to a trusted target. The SDK evaluates the contract once at settlement, without asking a second model to grade the answer.

`createCommandConstraint` binds a declared one-command limit to the quoted user input. Advertise `COMMAND_CONSTRAINT_GUIDANCE` only on surfaces enforcing it. Validate the decision, reserve the operation against the final invocation, then settle the matching receipt. The reservation does not authorize a tool. A missing declaration cannot enforce a natural-language limit. Use an explicit host policy for mandatory ceilings. Denial, cancellation, timeout and an unknown effect cannot release the reservation.

Use `validateSubagentWritePaths` and `planSubagentFanOut` to coordinate parallel edits. Dispatch each task with its scope and paths. Shared paths are serialized. Filesystem permissions and isolation remain the host's responsibility. Use `assessSubagentResult(child, { requireCheck: true, requiredChecks })` for a verifier. Ordinary exploration can require a receipt without requiring a test. Leave independent branches runnable if one dependency fails.

For a verifier, a plain successful lookup supplies no test result. A named custom command can use its own exit status. A recognized test runner must report a result. The latest revision wins, and a later failed check invalidates the earlier success. Explicit cross-review runs in the shared workspace only. A worker on a separate worktree returns its patch for handoff. Where the original lease cannot be restored, use the transcript-only resume option for discussion without tools. Resume rechecks the current expert definition and retains the original tool restrictions.

File checks are scoped to the operation. A file adapter that refuses a partial read calls `ctx.reportPartialReadRefusal?.(resolvedPath)`. The runtime protects that path until a full observation. Failure text never sets the lock. If a host selects `MOSS_TOOL_LOOP_EDIT_PATH_FAILURE_LIMIT`, invalid preflight edits count against that path only. The attempt remains undispatched. An approved later delete can resolve a refused delete of the same targets once changes confirm their prior versions and absence. A write to the same name cannot substitute for a deletion.

Use one `createToolFailureGuard()` per run for failure counts. Without a budget it does not inspect tool arguments, recommend an action or refuse retries. The optional budget remains available to hosts with an explicit limit. Keep operational permissions at the actual dispatch boundary.

An existing background service will not hold up the next turn. Calling a browser opener does not suppress a later page read. The deprecated `maybeSuppressRedundantWebFetchAfterOpenUrl` now returns `null`. Page visibility and page contents are separate observations.

When a provider publishes a route limit, pass it as `maxOutputTokensCeiling` on the agent. `maxTokens` sets the initial request. Recovery after an output-limit stop may increase that request up to the declared ceiling and available context, including when an alias has a lower estimate in the built-in table. `maxOutputTokensPinned` or a per-call `maxOutputTokens` prevents increases. An explicit per-model setting never overrides a smaller pin. Invalid provider limits are ignored. An interrupted tool call is discarded, never dispatched or appended as a completed operation.

The same output limits apply to child work, child finalization and history summaries. A child on another model retains a user pin and uses its own model settings. When calling `switchModel`, supply `maxOutputTokensCeiling` for the new route if known. The prior route's ceiling is discarded.

For a strict verification stop, inspect `errorDetails.completionIssue` on an `EXECUTION_INCOMPLETE` event. The value `missing_evidence` denotes an unconfirmed check. The value `failed_check` records a failed check. When the field is absent, preserve the original error without guessing from its message. Neither value authorizes a repeat operation.

In ordinary chat the model can finish after editing a file without running a test. A measured failure gives the model one opportunity to correct the problem. If the answer is delivered, show the actual command outcomes and check receipts alongside it. An `unverified` conclusion carries no claim of success. To require explicit checks, pass acceptance criteria or opt in to the strict completion gate with `verificationGate: true`.

For a device write that failed before dispatch, call `recoveredDeviceWrites(pairToolResults(calls, results, { runId, sessionKey }))` to identify earlier receipts resolved by a later verified write. The returned set contains receipt IDs. It covers only matching device, task revision, absolute path, mode and content with a confirmed digest and byte count. Retain both receipts in history. An unknown write still requires reconciliation before retrying.

New integrations can start with [createMossRuntime and the migration guide](embedded-runtime.md) and the [offline example](../examples/embedded-runtime.mjs). The lower-level ports below remain available. When an acceptance command and `hostOnly` criteria coexist, command success alone cannot settle the task.

Use the package-root API to configure deferred tools, run shell commands and acceptance through host connections, resolve the device target per call, hand MCP server configs to the host MCP API, and fork sessions at stable message boundaries.

The public import path is `@rdk-moss/agent`. The internal workspace packages are bundled implementation details, not separate packages a host needs to install.

If the model follows a rejected, undispatched proposal with an authorized alternative,
`conclusion.recovery.supersededProposalIds` lists the original receipt IDs. Keep those
receipts as undispatched. A different action cannot establish success for the rejected one.
The CLI retains the redacted reply in JSON `result` and reports any outstanding failure in
`is_error`, `error` and the exit status.

## Choose an integration point

| Host requirement                                              | Public API / contract                                                          |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Run an agent with a custom model and session store            | `MossAgent`, `createAgent`, `LLMProvider`, `SessionStore`                      |
| Register host tools and control approval                      | `agent.tools.register`, `metadata.sideEffectClass`, `hooks.onBeforeToolExec`   |
| Reveal deferred groups or execute shell through the host      | `deferredToolGroups`, `revealOnStart`, `CommandExecutionAdapter`               |
| Run acceptance outside the local workspace                    | `AcceptanceExecutor`, `recordAcceptanceVerdict`                                |
| Reach a per-account/per-run device                            | `DeviceTargetResolver`, `DeviceConnectionFactory`, `DeviceApprovalPolicy`      |
| Connect MCP servers without reimplementing transports         | `McpToolRegistry`, `McpClient`, `McpServerConfig`                              |
| Suspend a tool and resume after a later request               | `suspendToolCall`, `getPendingTool`, `resumePendingTool`                       |
| Persist and answer a user question in a request/response host | `userQuestionMode: 'deferred'`, `getPendingUserQuestion`, `answerUserQuestion` |
| Fork or inspect session history                               | `forkSession`, `listSessionMessages`, `loadSessionTree`                        |
| Create a native task draft                                    | `createDraftTask`, `runTask`, `resumeTask`                                     |

Build the repository and run the offline examples before integrating:

```bash
npm run build
npm run examples
```

The examples use scripted providers, so they prove SDK wiring and persistence behavior without requiring a real model account.

## Configure deferred tools

```ts
import { DEFAULT_DEFERRED_TOOL_GROUPS, createAgent } from '@rdk-moss/agent';

const agent = createAgent({
  llmProvider,
  sessionStore,
  deferredToolGroups: {
    ...DEFAULT_DEFERRED_TOOL_GROUPS,
    host: ['host_status'],
  },
  revealOnStart: ['task'],
  revealTaskGroupOnIntent: false,
});
```

`deferredToolGroups` replaces the default map. The defaults are `subagent`, `task`, `web`, `media` (images and PDFs) and `background` (job control). Spread `DEFAULT_DEFERRED_TOOL_GROUPS` to extend them. Tools omitted from the map are offered directly.

Moss normalizes group names and tool names for deferral, `tool_search`, query matching, and missing-tool guidance. A tool cannot belong to two groups. An unknown startup group is a configuration error.

`revealOnStart` reveals each listed group before the first model call. **Migration.** A group loaded by `tool_search` now stays open only for the current run. To offer a group on every run, add it to `revealOnStart`. To offer all eligible tools immediately, pass `deferredToolGroups: {}`. Only eligible group members appear in the search index. With default groups, a host or skill scope allowing a web, media or job tool without `tool_search` gets that allowed tool directly. A running local job also makes its controls available in its session.

`revealTaskGroupOnIntent: false` disables automatic reveal from an initial `/goal` or `/task` command and an existing task ledger. Explicit `taskFlow: true` still reveals the `task` group when that group exists.

`messageRequestsTaskLedger(text)` recognizes a leading `/goal` or `/task` command. A sentence about a task, an example of a command or an acceptance criterion does not reveal the group. Use `taskFlow: true` for a host-selected task turn. `taskFlow: false` excludes ledger tools from discovery in a fresh chat. Leaving it unset allows discovery.

## Replace a skill catalog

`agent.setSkillCatalog(catalog)` updates the prompt index and the built-in skill tool. Pass `undefined` to detach the catalog. This leaves a host-owned tool named `skill` in place.

Loading the same skill with the same arguments twice within a run activates it once. A later run, including a new turn in the same session, loads it again. The tool scope, model and effort only apply to the current run. Session hooks keep their own lifetime. When calling the tool directly outside a loop, reuse the same tool context for one run and use a new one for the next run.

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

Hosts implementing `streamChat` must emit a final `done` event with a result on success. The runner drains the stream for observers and rejects the turn on the first reported error, a missing terminal result, or an error stop reason. A later `done` does not clear a prior error. Catch the rejected promise and use the structured error code to diagnose the failure before resuming the task.

Moss includes a non-empty result `tail` in the verdict and the model-visible `task_acceptance` result. `location: 'board'` without an executor throws `USER_INPUT_INVALID` instead of running the command in the local workspace.

After the host evaluates acceptance outside Moss tools, record the result for the live run:

```ts
import { recordAcceptanceVerdict } from '@rdk-moss/agent';

recordAcceptanceVerdict(sessionKey, runId, result.passed ? 'pass' : 'fail');
```

The completion gate reads only the exact `sessionKey` and `runId`. PASS and PARTIAL satisfy the missing-verdict gate. FAIL still requires a later repair record. This receipt store is process-local and bounded to 1000 entries. It is not a restart recovery format.

## Run shell commands through the host

An adapter can implement `prepareCommand(spec)` for asynchronous environment discovery and
authorization in foreground and background exec. Return a one-use executor bound to the
checked command, directory and purpose. Preparation must not launch the command or allocate a
background job. Rejection or cancellation here leaves the call undispatched. Use the live
signal and output callback at launch. Adapters implementing only `execute` still work.

For command-name review only, `shellScriptSections(command, { omitSourceComments: true })` omits full-line comments in unambiguous, literal JavaScript and Python stdin programs. Keep the original command for path checks, authorization, execution, and the audit trail. This option never grants permission to execute an opaque program.

For a known POSIX shell, `inlinePrograms: true` separates a direct interpreter's literal argument into a program section. The shell section keeps the paired quotes and all following arguments. Review both sections. Execute and log the original command. Leave this option off for Windows command shells. Dynamic arguments remain in the shell scan, and default write detection is unchanged.

Use `shellScriptSections(command)` to distinguish inline program syntax from shell operators
when checking a command. Each section has `text`. A complete, quoted program input also
has `program: true`. A recognized literal file redirection can supply `output`. Unknown
receivers and incomplete input stay in the shell scan. Check the program for protected
paths too. This helper never executes code or grants permission. Send the unchanged
original command to the adapter and enforce the actual filesystem and network policy there.

```ts
import type { CommandExecutionAdapter } from '@rdk-moss/agent';

const executionAdapter: CommandExecutionAdapter = {
  target: 'project-sandbox',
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

const agent = createAgent({
  llmProvider,
  sessionStore,
  executionAdapter,
  requireExecutionAdapter: true,
});
```

The adapter receives foreground and background commands, test runner probes and tests, diagnostics, automatic verification and workspace acceptance. Child agents inherit it and the host approval hook. Existing adapters should handle `spec.purpose` and authorize each actual command, including automatic checks. `target` is an optional non-secret label. A background job uses `execute` until settlement, streams via `onOutput` and receives cancellation on `signal`. The host must terminate the actual job before settling. Host jobs have no local PID or writable stdin.

For a remote test layout, supply `discoverTests({ workspaceDir, file, timeoutMs, signal })` returning `Promise<{ run: string[], skipped?: string[] }>`. Moss runs the returned commands in order. An empty plan starts nothing. Without this callback Moss inspects the mounted workspace and sends executable probes through the adapter. File tools and verification snapshots still require a local or mounted workspace. Keep the execution target synchronized with it. For a different filesystem use an explicit host acceptance executor with its own version check.

Set `requireExecutionAdapter: true` for isolated runs. It blocks Moss's local process launcher throughout the run, including auxiliary tools with no adapter support. The host owns sandboxing, identity, environment, limits and any separately registered code or external services. The default CLI continues to use local commands. `runTask` and `resumeTask` accept the same execution settings or inherit them through `createAgentTurnRunner`. An explicit `acceptanceExecutor` takes precedence. Board acceptance always requires that separate executor.

An ordinary non-zero exit can be reported either way: reject with `ProcessError` to keep the historical `Command failed (exit N)` wording and shell-fault classification, or resolve the result to use the shared `exit_code: N` failure form. Both mark the tool result as failed. Reject when no exit code can be reported, and reject on cancellation rather than resolving `timedOut: true`.

`device_exec` keeps its own `DeviceConnection` adapter: the persistent device shell, device trust, and device risk classification stay in the device subsystem. The connection underneath it can be host-supplied; see [Supply the device connection](#supply-the-device-connection) below. A host with its own approval layer can also vouch for the gated tiers it already approved; see [Approve gated device operations](#approve-gated-device-operations).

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

## Approve gated device operations

```ts
import type { DeviceApprovalPolicy } from '@rdk-moss/agent';

// The host already asked the user (approval card, danger-command gate,
// board-write allowlist) in onBeforeToolExec. This is that decision, handed
// to the gate — not a second prompt.
const deviceApprovalPolicy: DeviceApprovalPolicy = ({ toolName, operation }) =>
  operation.tier === 'destructive' && boardWrites.allows(toolName, operation.operand);

const agent = createAgent({
  llmProvider,
  sessionStore,
  deviceTargetResolver,
  deviceApprovalPolicy,
});
```

The device tools gate two risk tiers: `sensitive` (reads of `/etc/shadow`, private keys, `sshd_config`, `authorized_keys`) and `destructive` (reboot, flash, `/boot` and `/etc`, network changes, package removal, `systemctl stop` of ssh or networking, account changes), classified by `packages/foundation/src/safety/device-risk.ts`. The gate admits them only on `MOSS_DEVICE_TRUST`, a `MOSS_DEVICE_TRUST_DEVICES` allowlist, or a one-shot grant that moss's own CLI approval hook issues — none of which a host with its own approval layer has, even though it already approved the call in `onBeforeToolExec`. `DeviceApprovalPolicy` (contracts, beside the two device ports above; a trust type, not a transport) is the hand-off of that decision: `MossAgentConfig.deviceApprovalPolicy` is copied into every `ToolContext`, and the gate consults it wherever `permitDeviceOperation` is — `device_exec`, `device_file_read`, `device_file_write`, `device_deploy` and `device_sync`. `true` approves both gated tiers; a predicate approves exactly the operations it returns `true` for and receives `{ toolName, operation: { tier, signal, reason, operand } }`, where `operand` is the command, path or deploy target the classifier judged. Only an exact `true` grants. The policy is consulted nowhere else: `readonly` and `reversible` operations are never gated, and it cannot revoke anything — a denial is the approval layer's job and wins there. Without a policy the gate is exactly what the CLI knows (fail-closed), and a hook-issued grant is still spent first, so a host that also runs moss's hook leaves no entry behind. A host that used to import the private `device-trust` module to call `grantDeviceOperation` should delete that and supply this policy instead: the grant is keyed to a `toolCallId` and to an operand that depends on the resolved target's SSH user, which only the tool knows when it runs.

## Run MCP servers through the host MCP API

```ts
import { McpToolRegistry, buildMcpStableIndex, mcpToolWireName } from '@rdk-moss/agent';
import type { McpServerConfig } from '@rdk-moss/agent';

const servers: McpServerConfig[] = [
  { name: 'docs', transport: 'stdio', command: 'npx', args: ['-y', 'rdk-docs-mcp@0.3.0'] },
  { name: 'bridge', transport: 'http', url: 'http://127.0.0.1:7331/mcp' },
];

const mcp = await McpToolRegistry.connectAll(servers, {
  workspaceDir: workspace,
  // Asked once per connection (and once more for the lazy reconnect). The
  // config stays loggable; the host mints the secret here.
  resolveCredentials: async ({ server, workspaceDir }) =>
    server.name === 'bridge'
      ? { headers: { authorization: `Bearer ${await bridge.tokenFor(workspaceDir)}` } }
      : { env: { DOCS_HOME: workspaceDir ?? workspace } },
  // One dead server is one report; the other servers keep running.
  reportFailure: (failure) => telemetry.mcp(failure),
});

for (const tool of mcp.getTools()) agent.tools.register(tool);
agent.config.resolveMissingTool = (name, signal) => mcp.resolveCallableTool(name, signal);
agent.config.describeMissingTool = (name) => mcp.missingToolReason(name);

mcp.getStatuses(); // [{ name, state, toolCount?, error? }] per server
mcp.getCatalog(); // [{ server, tool, wireName, description }] — no schemas
mcp.buildPromptLayer(); // the cache-stable "## MCP Tool Servers" index, one line per server
```

The host supplies server configs and gets the machinery back; it does not re-implement transports, wire naming, lifecycle, or prompt layers. What the registry owns:

- `McpClient` (exported) wraps `@earendil-works/pi-mcp`: stdio and streamable-http transports, connect/request timeouts, keep-alive, safe child env and version pinning. `connectAll` never throws for one server's failure — a broken config becomes a `failed` status entry and no tools.
- Wire naming is one function, `mcpToolWireName(server, tool)` → `mcp__<server>__<tool>` (sanitized, provider-capped at 64 chars). `mcpServerWirePrefix(server)` is the prefix used by the per-server meta-tools.
- Lazy reveal: `getTools()` returns one `mcp__<server>__search` / `__resources` / `__prompts` meta-tool per server (readonly, no approval); `getCatalog()` returns the wire-named server tools without schemas (host-hidden tools are left out); `revealTools(wireNames)` installs exactly those so they are directly callable, and `resolveCallableTool(wireName)` resolves one lazily (bounded by that server's connect timeout, then a single reconnect after a drop). A host-hidden tool is not listed by the search meta-tool, cannot be revealed, and `resolveCallableTool` refuses it with the same reason `missingToolReason` returns.
- `buildPromptLayer()` / `buildMcpStableIndex(names)` produce the system-prompt index (names only, no counts — a late handshake must not rewrite the cached prefix). Add it to the host's prompt assembly as a dynamic layer; the CLI does the same with its `cli:mcp-index` layer.
- `getStatuses()` is the per-server source of truth (`deferred` / `connecting` / `connected` / `failed` / `closed`, plus `toolCount` and the first line of `error`); `promptCatalog()` and `expandPrompt()` cover `prompts/list` + `prompts/get`, and `readResourceText()` covers `resources/read`. `closeAll()` terminates every stdio child.
- A revealed real tool registers both `execute` (the string form) and `executeStructured` (`StructuredToolResult`). The structured form carries what the server sent instead of only its flattened text: an `image` block (and an embedded `image/*` resource) arrives as an image content part with its base64 `data` and `mimeType`, and a `structuredContent` payload is appended as a text block starting with `[structuredContent]` followed by pretty-printed JSON — the shared `ToolContentBlock` contract has no raw-JSON member, so marked text is the shape a host UI can render and a model can read. The text projection of a text-only result is byte-identical to the old flattening, so `execute()` and the agent loop's text agree. Blocks the contract cannot carry (`audio`, a non-image resource blob, a resource link) keep their legacy placeholder unless the host supplies the binary sink below; a model the run declares text-only (`ctx.supportsImages === false`) keeps the image placeholder rather than attaching an image its provider would reject.

The six host ports are contracts, beside the three device ports:

- `workspaceDir` (a `McpRegistryOptions` field): the workspace the servers belong to. A stdio server with no `cwd` starts there, and the connection-time ports are asked with it. A multi-tenant host creates one registry per workspace instead of relying on the process cwd.
- `resolveCredentials` (`McpCredentialResolver`): `({ server, workspaceDir }) → { env?, headers? } | undefined`, may be async. `env` is merged over the config's `env` for a stdio child, `headers` over the config's `headers` for an http request (resolver values win). A throw fails only that server's connection, with the resolver's message.
- `reportFailure` (`McpFailureReporter`): `({ server, phase: 'connect' | 'reconnect' | 'call', state, error, toolName?, serverTool?, workspaceDir? })`. The status entry stays the source of truth; a throwing reporter is logged and ignored, so reporting cannot break a run. A cancelled call (`USER_ABORTED`) is not reported as a server failure.
- `isToolVisible` (`McpToolVisibilityFilter`, a `McpRegistryOptions` field): `({ server, serverTool, wireName }) → boolean`, asked wherever the model-facing surface is built. Return exactly `true` to keep a tool; `false`, `undefined` and a truthy non-boolean hide it. A hidden tool is absent from `getCatalog()`, the per-server `search` listing (so the model can never reveal it), the prompt/status tool counts, and `revealTools` reports it as not revealable; `resolveCallableTool` refuses it with a `TOOL_NOT_ALLOWED` error whose message is the same reason `missingToolReason` returns, and the registry asks the filter again at the call boundary, so a tool revealed before the host changed its mind cannot run either. A filter that throws hides that tool and is logged; it never breaks the registry or the other tools. This is the catalog-side twin of `McpToolApprovalPolicy`: a host whose approval layer denies a tool hands the same decision here, so the model never tries a call it would be refused and burn a turn on it. Without a filter every tool stays visible and the CLI path is unchanged.
- `MossAgentConfig.mcpBinaryContentSink` (`McpBinaryContentSink`): the per-call persistence of the two blocks the shared `ToolContentBlock` contract cannot carry — an MCP `audio` block and an embedded non-image resource blob. Copied into every `ToolContext` the way the device and approval ports are. It receives `{ server, serverTool, toolName, kind: 'audio' | 'binary-resource', data (base64 as the server sent it), mimeType?, uri?, workspaceDir?, toolCallId?, sessionKey? }` and returns `{ text }` — the text the model reads in place of the bytes (a saved path plus a note, for example). `execute()` and `executeStructured()` both use that reference, so the string and structured forms cannot drift. `undefined` (or a throw, which is logged) keeps the exact legacy `[audio content]` / `[resource content]` placeholder, so a host that only handles some mime types keeps the old behaviour for the rest. Without a sink nothing changes. The bytes deliberately do not become a `ToolContentBlock` member: that would put base64 into every session JSONL and model message, the provider message types cannot accept audio in a tool result anyway, the transcript/compaction/truncation paths would all need a new member, and the 12k structured-content budget would drop the payload silently. Saving to the host's own storage and passing a reference is the bounded change.
- `MossAgentConfig.mcpToolApprovalPolicy` (`McpToolApprovalPolicy`): the per-call approval of a _real_ MCP server tool, copied into every `ToolContext` the way the device ports are. `true` approves all; a predicate receives `{ toolName (wire name), serverTool, server, input, workspaceDir, toolCallId }` and approves exactly what it returns exactly `true` for (a truthy non-boolean does not grant). A denied call throws before the server is called and leaves the server's status alone. The `search` / `resources` / `prompts` meta-tools never reach a server-side tool, so they are never gated. Without a policy the registry adds no gate, and an agent run is still governed by the ordinary approval layer.

A host that executes registry tools itself, outside an agent run, puts the same policy on the `ToolContext` it passes to `tool.execute`. The CLI is one such host: it keeps using the same `McpToolRegistry` (`connectInBackground`, `registerTool`, `onStatusChange`) and is unchanged by this API.

## Fetch the web with the host's headers and private-network rule

`createWebFetchTool(opts)` is the exported tool; a host owns its instance and its options, so the deployment-specific behaviours are options, both optional and both defaulting to today's behaviour. Inspect mode is an input `mode` on the tool, not an option.

- `headers` (`WebFetchHeaders`): a header map, or a function asked once per fetch, merged into every request hop (the first request, a redirect and the Cloudflare retry alike). This is how a host sends `Accept-Language` for its UI locale. The tool's own `User-Agent` (use the `userAgent` option), `Accept` and `Host` values win over a same-named header, because `Host` is pinned when the tool rewrites a request to the verified IP.
- `privateNetworkPolicy` (`WebFetchPrivateNetworkPolicy`): asked on the first request and again on every redirect hop with `{ url, hostname, phase: 'request' | 'redirect', addresses }`, where `addresses` are the resolved addresses that hop would connect to (`[]` when resolution failed). Return `true` to allow the hop even when it is private, `false` to refuse it with a dedicated `web_fetch: the host private-network policy refused ...` error, or `undefined` to fall back to `blockPrivateNetwork` + `allowPrivateHosts`. This replaces a hostname-pattern list for a deployment-wide rule (a desktop reaches its board's LAN pages, a web-cloud process reaches none, a link-local metadata address is never acceptable) and the redirect hop is decided by the same callback, so a chain cannot hop into a network the host refused. The policy is asked whether or not `blockPrivateNetwork` is set; without one nothing changes.

- `mode: "inspect"` on the tool input returns a JSON report instead of text: `schema: 'moss.web.inspect.v1'`, `requestedUrl`, `finalUrl`, `httpStatus`, `httpOk`, `contentType`, `fetchedAt`, `bodyTruncated`, `bytes`, `staticHtmlOnly: true`, `links: [{ url, label }]`, `anchors: [id]`, and the two truncation flags. It follows redirects (the report's `finalUrl` is the landing page and every hop still passes the private-network rule), reports a non-2xx status as data instead of `web_fetch_error`, skips the browser-UA retry so the status is the source's own, and bounds the link set (200 links, 500 anchors, 2048-char URLs, 160-char labels) inside the requested `max_chars`. It never fetches a linked target and never executes JavaScript. `mode: "read"` (the default) keeps the exact text result and `web_fetch_ok:` header, so nothing changes for an existing caller. `WebFetchInspectReport` is exported from the SDK root.

## Ask the user in a request/response host

`ask_user_question` has two host shapes, chosen with `MossAgentConfig.userQuestionMode` (`'blocking'` is the default and what the CLI does; the mode is copied into every `ToolContext`):

- `blocking`: the tool awaits `ctx.askUserQuestion`, so the answer must exist while the tool runs. That is the CLI REPL.
- `deferred`: the tool yields the run through the tool-suspension contract instead. `chat()` returns `stopReason: 'suspended'` with `suspendedTool = { continuationId, toolCallId, toolName: 'ask_user_question', payload }`; the call stays unresolved in the session. A request/response host (a web UI that projects a question card from the tool call, ends the run, and receives the answer as the next request) persists that, and on the next run submits the answer — no in-process asker exists or is needed, and the tool stays offered because the mode is a question channel.

The payload and the host-facing surface are contracts (`@rdk-moss/contracts/user-question`):

```ts
const pending = await agent.getPendingUserQuestion(sessionKey);
// { questionId, toolCallId?, kind: 'moss.user_question.v1', askedAt,
//   questions: [{ question, options?, multiSelect, id?, header? }] } | undefined

const result = await agent.answerUserQuestion(sessionKey, [
  { question: 'Which file?', answer: 'note.txt' },
]);
```

`getPendingUserQuestion` reads the persisted continuation (a new process recovers it). `answerUserQuestion` appends the answer as the suspended call's one tool result and resumes the run; it throws instead of starting a second run when there is no matching pending question, and an empty answer list submits the decline message. The answer text is `formatUserQuestionAnswerMessage`, which is exactly what the blocking path returns, so the model sees one format in both modes. Lower-level hosts can use `getPendingTool` / `resumePendingTool` directly with `parseDeferredUserQuestionPayload` and the formatter; direct `tool.execute` callers receive `ToolSuspension` from the SDK root. `userQuestionMode: 'deferred'` does not change the blocking CLI path, and a host that never sets it sees no difference.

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

## Related protocols and examples

- [Tool suspension and continuation](tool-continuation.md): durable pending tools and deferred user questions.
- [Durable steering](sdk-durable-steering.md): delivery receipts and recovery for embedded steering.
- [Task intent revisions](sdk-task-intent-revisions.md): user corrections, revision binding and versioned context.
- [Task acceptance protocol](studio-sdk-task-acceptance.md): acceptance authority, persistence barriers and cancellation races.
- [Joint acceptance](../examples/joint-acceptance.mjs) combines a real local check with offline device results in one host verdict.
- [`examples/`](../examples/): offline runnable contracts for agent, custom approval, skills and continuation.
- [Documentation index](README.md): current guides versus dated design and research records.
