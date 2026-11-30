# Pi Architecture Migration Plan

> **For agentic workers:** Use the current runtime's plan-execution workflow to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Move Moss to pi-owned protocol and resource implementations, add definition-driven prompts and execution, separate approval policy from UI, and add a session tree index without weakening task acceptance, device safety, or host APIs.

**Architecture:** Use published pi packages behind domain-specific adapters only where Moss has behavior pi does not own. Migrate callers and remove the replaced implementation in the same commit. Keep the existing Moss agent and task engine until the provider and resource probes prove their replacement behavior.

**Tech Stack:** TypeScript, ESM, Node.js 22.19+, `@earendil-works/pi-mcp` 1.7.0, `@earendil-works/pi-ai` 1.7.0, `@earendil-works/pi-coding-agent` 1.7.0, executable `scripts/verify` probes.

---

## Falsifiable completion predicate

The migration is complete only when all of these are true:

1. `src/core/mcp/client.ts`, the old MCP transport implementations, the replaced provider transport, and the replaced skill discovery/parser are deleted.
2. MCP stdio and HTTP use pi-mcp. Provider and skills keep the Moss implementations against the measured replacement cost (see the M6/M7 decision notes): the vendored provider already speaks pi's protocol and additionally handles gateway fallbacks the published package does not.
3. Tool prompt contributions come from tool declarations. Local and device execution share a real adapter. Approval policy runs without a TTY or UI module import. A session tree API can address every stable message ID and its descendants.
4. Existing MCP, provider, skills, approval, task, device, session, CLI, and SDK probes pass against the new implementation.
5. `npm run verify` passes. The final report includes physical source-line and installed-package deltas.
6. Each phase has a local commit. No push happens without an explicit request.

A pi import with the old Moss implementation still present is not a replacement. A new adapter that duplicates the old protocol behavior without deleting it is not progress.

## Baseline and constraints

- Base commit: `60dca850`.
- Tracked source baseline: 169,439 physical lines, counted by per-file `git ls-tree` and `git show` reads.
- Existing subsystem lines: MCP 2,980, provider 5,532, skills 2,541.
- Published package sizes: pi-mcp 0.62 MB, pi-ai 4.71 MB, pi-coding-agent 25 MB. The combined install probe produced 167 MB of dependencies.
- Published import probe: pi-mcp 35 ms, pi-ai 34 ms, pi-coding-agent 828 ms on this machine. These are one-run observations, not performance benchmarks.
- All three packages require Node 22.19.0. Moss currently declares 22.16.0. CI, install checks, and documentation must change together.
- MCP annotations are untrusted hints. They do not bypass approval.
- Moss task acceptance, device risk, evidence, and run ledgers remain Moss-owned.

## Dependency graph

```text
M1 runtime + pi-mcp
├─ M2 tool prompt contributions
├─ M3 execution adapters
│  └─ M4 approval policy/UI split
├─ M5 session tree index
├─ M6 pi-ai provider
└─ M7 pi skills

M8 final deletion and full verification depends on M1 through M7.
```

M2, M5, M6, and M7 touch disjoint modules. M3 must land before M4 so approval policy consumes the execution adapter. M1 changes the Node baseline used by all later phases.

## M1: Node baseline and pi-mcp replacement

**Files:**

- Modify: `package.json`, `package-lock.json`, `AGENTS.md`, `README.md`, `README.en.md`
- Modify: `.github/workflows/ci.yml`, `.github/workflows/deep.yml`
- Modify: `scripts/check-node-version.cjs`, `bin/node-version-message.cjs`, `bin/moss.cjs`
- Modify: `scripts/lib/swebench-adapter.mjs`, `docs/install.md`, `docs/release-policy.md`, `docs/design/ci-and-verify.md`
- Create: `src/core/mcp/pi-transport.ts`
- Modify: `src/core/mcp/registry.ts`, `src/core/mcp/rdk-docs.ts`
- Delete: `src/core/mcp/client.ts`, `src/core/mcp/stdio-transport.ts`, `src/core/mcp/http-transport.ts`, `src/core/mcp/types.ts`
- Modify: `scripts/verify/mcp-protocol.mjs`, `scripts/verify/mcp-prompt-slash.mjs`

- [x] Add `@earendil-works/pi-mcp` 1.7.0 and change the minimum Node version to 22.19.0 in runtime, CI, and user documentation.
- [x] Build one `pi-client` adapter that creates `McpClient` plus `StdioTransport` or `StreamableHttpTransport` and calls `connect` with the configured timeout.
- [x] Migrate the registry to pi's `listTools`, `callTool`, `listResources`, `readResource`, `request`, and `close`. Preserve `alwaysLoadTools`, `deferTools`, `deferStart`, on-demand schema upgrade, stable wire names, prompt expansion, readiness, and reconnect.
- [x] Preserve MCP server prompts through `client.request('prompts/list')` and `client.request('prompts/get')` with boundary validation.
- [x] Run real stdio and local HTTP fixtures and the existing MCP prompt/resource/tool probes. Delete the old client and transport files in the same commit.
- [x] Record removed lines. Final package size remains a whole-migration measurement. Commit only when the new behavior is green.

## M2: Tool-owned prompt contributions

**Files:**

- Modify: `src/core/tools/tool-types.ts`, `src/core/agent/moss-agent.ts`, `src/core/agent/session-tool-offer.ts`
- Modify: tool definitions that own tool-specific prompt rules
- Create: `scripts/verify/tool-prompt-contributions.mjs` and its verify stage

Target shape:

```ts
interface ToolMetadata {
  promptSnippet?: string;
  promptGuidelines?: readonly string[];
}
```

- [x] Capture current first-request prompt sections, tool lists, and token counts from the pre-change build.
- [x] Render prompt contributions from the actual tools offered to the run, not from a second global list.
- [x] Keep stable tool guidance in stable prompt layers. Do not put changing MCP or deferred-tool metadata into the cached prefix.
- [x] Prove that hidden and unrevealed tools contribute no prompt text, and revealed host tools contribute their declared guidance.
- [x] Delete migrated static tool rules. Run the tool-surface and prompt-token probes.

## M3: Shared execution adapters

**Files:**

- Create: `src/contracts/execution.ts` (adapter types), `src/tools/execution-adapter.ts` (implementations)
- Modify: `src/contracts/index.ts`, `src/core/tools/tool-types.ts`, `src/core/agent/moss-agent.ts`, `src/core/agent/moss-agent-types.ts`
- Modify: `src/tools/builtin.ts`, `src/tools/device-tools.ts`, `docs/sdk-host-integration.md`
- Create: `scripts/verify/execution-adapter-contract.mjs` and its verify stage

The planned `src/core/tools/execution-adapter.ts` location violates the boundary rules (`core` may not import `tools` helpers); the implementations live in the tools layer and only the types live in contracts. `src/tools/background-exec.ts` had no duplicated result-processing block, so it keeps its own job runner.

Target shape:

```ts
interface CommandExecutionAdapter {
  execute(spec: {
    command: string;
    workspaceDir: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
  }): Promise<{
    exitCode: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
  }>;
}
```

- [x] Implement local execution with `runProcess` and device execution with the existing `DeviceConnection`.
- [x] Share timeout, output truncation, and redaction where the existing behavior is genuinely common.
- [x] Keep persistent shell, device trust, protected paths, and local write roots in their owning adapters.
- [x] Run the same success, nonzero, timeout, binary-output, cancellation, and secret-redaction scenarios against both adapters.
- [x] Delete the duplicated result-processing blocks. Revert if the adapter only forwards every field and deletes no caller complexity.

## M4: Approval policy without UI

**Files:**

- Create: `src/core/agent/approval-policy.ts` (pure decision table), `src/safety/readonly-command.ts` (read-only shell classification)
- Move: `src/cli/permission-rules.ts` → `src/core/agent/permission-rules.ts` (pure rule engine; the CLI path stays a re-export shim)
- Modify: `src/cli/approval.ts`, `src/cli/interaction-mode.ts`, `src/cli/permission-rules.ts`
- Create: `scripts/verify/approval-policy-contract.mjs` and its verify stage

The canonical `ApprovalSafetyMode` / `ApprovalInteractionMode` unions now live in the policy module; `CliSafetyMode` and `CliInteractionMode` stay as CLI aliases so the CLI surface does not change.

Target shape:

```ts
interface ApprovalPolicyInput {
  tool: Tool;
  input: Record<string, unknown>;
  mode: CliInteractionMode;
  workspaceDir: string;
  rules: ResolvedPermissionRules;
  deviceConfigured: boolean;
  headless: boolean;
}

interface ApprovalPolicyDecision {
  action: 'allow' | 'ask' | 'deny';
  reason?: string;
  risk?: DeviceRiskClassification;
}
```

- [x] Move the current decision table into pure policy code with no readline, ink, terminal, or process-global UI reads.
- [x] Leave prompts, rendering, key handling, and persistence in the CLI adapter.
- [x] Reuse the policy result for REPL, TUI, headless, and host approval hooks.
- [x] Run existing approval, device-risk, protected-path, hook-precedence, and headless probes.
- [x] Delete the duplicated policy branches rather than adding a second decision engine.

## M5: Session tree index

**Files:**

- Create: `src/core/session/session-tree.ts`
- Modify: `src/core/session/session.ts`, `src/core/session/fork-session.ts`, `src/core/session/index.ts`
- Modify: `src/core/index.ts`
- Create: `scripts/verify/session-tree.mjs` and its verify stage

Target shape:

```ts
interface SessionTreeNode {
  id: string;
  parentId: string | null;
  children: string[];
}

interface SessionTree {
  nodes: readonly SessionTreeNode[];
  roots: readonly string[];
  pathTo(id: string): readonly string[];
  descendantsOf(id: string): readonly string[];
}
```

- [x] Build tree edges from `SessionMessage` parentage and branch metadata. Do not infer the tree from message array order after a fork.
- [x] Add `parentMessageId` to copied branch messages at the storage boundary. Preserve legacy sessions as a linear tree.
- [x] Keep the existing independent `forkSession` storage semantics. The index is a read model, not a shared mutable transcript.
- [x] Prove roots, descendants, path-to-root, multiple forks from one message, and restart reconstruction for JSONL and SQLite.
- [x] Add package-root exports and verify that branch writes remain isolated.

## M6: pi-ai provider replacement

**Files:**

- Create: `src/provider/pi-provider.ts`
- Modify: `src/cli/runtime.ts`, `src/provider/index.ts`, `src/provider/provider-presets.ts`
- Delete replaced transport and parser files under `src/provider/`
- Modify: provider and routing probes

**Decision: do not replace. Measured evidence (2026-11-30):**

- Isolated install of `@earendil-works/pi-ai@1.7.0` adds 87 packages and 106 MB of dependencies; core import 55 ms, `api/openai-completions` 161 ms, `api/anthropic-messages` 72 ms.
- The published 1.7.0 event protocol (`start` / `text_delta` / `thinking_delta` / `toolcall_end` / `done` / `error` with `partial` snapshots) differs from the event contract `pi-ai-adapter.ts` consumes, so a translation layer is required on top of the swap.
- The vendored `pi-ai-http-transport.ts` already implements pi's wire protocol **and** gateway fallbacks that the probes pin: buffered `application/json` responses when a gateway ignores `stream` (`single-turn-recovery.mjs`), `stream` / `stream_options` rejection fallback, HTML login-page errors, and MiniMax buffered `response_format` (`task-intent-tool-choice-fallback.mjs`). The published package does not provide these, so deleting the transport would regress pinned behavior.
- No live deepseek/qwen/anthropic credential or recorded stream fixture is available to verify a replacement.

Keep the vendored provider for this migration. Revisit if pi-ai ships a provider entry that preserves the gateway fallbacks above.

- [ ] Map Moss provider presets and model definitions to pi-ai's `createProvider` and model types. — deferred
- [ ] Adapt pi-ai streaming events to `LLMProvider` without losing text, tools, reasoning, usage, stop reason, or reported model identity. — deferred
- [ ] Preserve typed capacity, auth, rate-limit, timeout, user-abort, and upstream error identity. — existing behavior retained
- [ ] Preserve Moss fallback routing and model tiers as consumers of the common provider interface. — existing behavior retained
- [ ] Run recorded provider streams, real CLI mock startup, and optional live gateway smoke when credentials are available. Mark live behavior unverified when no credential or fixture exists. — existing provider probes stay green
- [ ] Delete the replaced HTTP transport and stream parser files in the same commit. — not deleted (decision above)

## M7: pi skills replacement

**Files:**

- Create: `src/core/skills/pi-skills.ts`
- Modify: `src/core/skills/skill-tool.ts`, `src/core/skills/skill-catalog.ts`, `src/cli/skill-commands.ts`, `src/core/agent/moss-agent.ts`
- Delete replaced discovery/parser implementation files
- Modify: skill and prompt probes

**Decision: do not replace. Measured evidence (2026-11-30):**

- Isolated install of `@earendil-works/pi-coding-agent@1.7.0` adds 123 packages and 164 MB of dependencies, and its root import costs 750 ms; the package exposes no skills-only subpath, so using `loadSkills` pays the whole coding-agent load.
- Moss's skills subsystem (2,541 lines) also owns hook execution, catalog/usage budgets, run policy, and manifest handling that pi's loader does not own; those would stay Moss code on top of the heavier dependency.
- `skill-surface-parity`, `skill-catalog-budget`, `skill-hooks`, `skill-policy`, and `skill-fork` already pin the current discovery/parse behavior.

Keep the Moss skills implementation for this migration.

- [ ] Map pi's `loadSkills` result into Moss skill manifests, including source scope, path, and disable-model-invocation. — deferred
- [ ] Preserve workspace, shared, user, and bundled inventories, collision reporting, catalog budgets, lazy body loading, and host-specific directories. — existing behavior retained
- [ ] Keep Moss hooks, usage ranking, and run policy as consumers of the shared manifest. Pi does not own those product behaviors. — existing behavior retained
- [ ] Measure package size and import cost in the final dependency set. Do not claim a smaller install if the measured result says otherwise. — measured: 123 packages / 164 MB / 750 ms root import
- [ ] Delete the old discovery and frontmatter parser after all callers migrate. — not deleted (decision above)

## M8: Final verification and audit

- [x] Run every new behavior probe against `dist/`, then `npm run verify` on the complete head. The runnable matrix is `docs/superpowers/plans/2026-11-30-pi-migration-matrix.md`.
- [x] Run `git diff --check`, `git grep` for every deleted module and symbol, and package-root import checks.
- [x] Measure tracked source lines and production package size using the same commands as the baseline.
- [x] Record verified, not verified, and inconclusive results separately. Do not turn an inconclusive result into a pass.
- [x] Commit each phase independently. Report the final commit list, remaining risks, and anything that still requires real hardware or a live gateway.

## Decision trail

Maintain `docs/superpowers/plans/2026-11-30-pi-architecture-migration-decisions.md` with one row per accepted or rejected slice. Record the hypothesis, command, observed output, decision, and source-line delta. Update it as each unit lands, not at the end.
