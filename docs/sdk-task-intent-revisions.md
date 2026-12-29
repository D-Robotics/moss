# User corrections and task revisions

Enable `taskIntent: true` on `MossAgent` to reconcile real user input in the existing model response. Providers expose `turn_decision` alongside ordinary tools for task changes and action plans.

```ts
const agent = new MossAgent({ ...config, taskIntent: true });
await agent.chat(sessionKey, rawText, {
  userInput: { id: stableUserMessageId, text: rawText, taskId },
  taskId,
});
// An internal planner/repair prompt is not a new user instruction.
await agent.chat(sessionKey, enginePrompt, { userInput: false, taskId });
// Admission persists the correction before returning its delivery receipt.
agent.steer(sessionKey, correction, { id: stableCorrectionId, taskId });
```

The model proposes field-level changes and a plan through `turn_decision` in its normal response. Runtime checks input identity, exact source quotations, schema and the captured revision before committing. Unmentioned fields survive. This validates protocol and provenance, not the semantic correctness of an interpretation. Missing user information should produce `clarify`.

Hosts can opt into `allowInitialToolDecision: true` with `taskIntent`. On the first ordinary, unbound input only, a complete batch of offered tool calls can supply a missing `execute` declaration with no changes or supply an absent plan using the actual tool names. For this batch Moss also normalizes quoted scalar `add` and list `set` operations before checking their sources. It records no synthetic tool call or receipt. Validation and approval still apply. Later inputs, steering, invalidation, repair, claims and truncated batches keep strict handling.

For versioned sessions, set `isolateFollowUpDecisions: true` to offer only
`turn_decision` while resolving subsequent user inputs. A complete text reply
still needs one request. To continue work the model submits an execution plan.
Moss rejects a response that also includes a business call, even if the plan
itself is valid. The decision uses the conversation without historical tool
payloads when it fits the context window. The next request uses normal context
and tool selection. Approvals still apply to each action. The default keeps
decisions and actions in the same response.

A complete final text response can answer the current input without a decision.
For an ordinary input batch, Moss records a `replied` inbox receipt, preserves the
task state and plan, and grants no execution authorization. A batch with a
task-bound input, steer, or explicit invalidation stays pending until a valid
decision resolves it. A standalone text reply can still be delivered with
`task_intent_hold` for that batch.

A valid `answer` decision may carry a complete reply and context corrections.
`execute` continues the turn with a concrete plan whenever tools are still needed,
including read-only searches, documentation lookups and file reads. This selects
continuation and does not grant permissions or bypass tool approval. A promise to
look something up is not a complete `answer`. Decision schema descriptions are
preserved in provider requests, including small context windows and protocol
repair requests, so models receive these distinctions.

Hosts can set `MossAgentConfig.validateTaskIntentDecision` when a proposed
decision must follow host-specific rules. The synchronous callback receives a
copy of the parsed `TurnDecision` with any runtime-bound fields filled in. Return
without a value to continue to the SDK's commit checks. Throw an error with
model-facing repair guidance to reject the decision and every business call in
the response. Rejected decision arguments never qualify as reply text. If the
model supplies no independent final reply, Moss repairs the pending declaration
in the same run. Use a short error message suitable for the model with sensitive
details omitted.

In versioned sessions, the runtime owns the captured revision, sequence and input
IDs. It also binds exact repeated input citations to the latest identical input
without removing journal entries. A missing goal quote can be filled only when
the proposed goal is the complete, exact pending input. Reply-only declarations
with a non-empty answer discard redundant plans and never authorize business
tools. Other missing authorizations and ambiguous citations still require model
repair before an action can start.

`getTaskIntent` returns the committed state plus the current pending-input barrier. `getTaskIntentReceipt` distinguishes semantic commit from canonical message delivery. Input IDs are session-scoped and must never be reused for different text. After the inbox payload limit, processed inputs retain compact hash/receipt tombstones so retries remain idempotent; these small identity records grow with the session.

With `sessionInboxDir`, input, receipt and the retryable task projection share the existing locked, fsynced inbox journal. A projecting entry blocks actions until recovery completes. Deterministically rejected projections remain failed/pending and may be superseded by a valid new input, including a fresh task binding. Storage errors fail closed.

Every action binds its original input sequence, intent revision and plan ID. Admission of newer input blocks remaining batch calls, approval continuations, automatic retries and stale task writes. Already-started external operations may finish; this mechanism does not roll back side effects. Suspended tools retain the existing explicit continuation protocol; hosts can admit a correction with `admitTaskInput`/`steer` before resuming, so the resumed model reconciles it before further actions.

For native tasks, `applyTaskRevision` commits a revision with an idempotent `revisionId` and `expectedRevision`. It retains the original goal for audit, invalidates the old plan and requires revision-matching evidence. `resumeTask(..., { replan: true })` plans before verification. Accepted task history is immutable. A PASS already dispatched at the native append boundary may finish settlement; later corrections belong to subsequent work.

Host callbacks outside normal tool execution must freeze the binding at callback creation and use `withTaskExecutionGuard(() => agent.assertTaskIntentCurrent(sessionKey, capturedIntent), action)`. Do not reread a new binding when an old callback wakes. Host evidence must also preserve its producing plan identity: stamping an old observation with the current revision does not make it current evidence.

Hosts that provision an isolated workspace can register `hooks.prepareToolBatch`.
The hook receives currently available, schema-checked business calls after the
runtime commits the pending decision. Use `assertCurrent()` before provisioning
and after each asynchronous step. The hook can update the host tool registry and
return a dispatch context with the new workspace. The SDK rechecks the decision,
resolves the updated tools and applies its usual approval and execution guards.
An answer or decision with no business calls skips the hook.

For tools that wait for approval inside `execute` or `executeStructured`, a
trusted host wrapper can set `dispatchBoundary: 'host'`. Call
`ctx.beginToolDispatch()` synchronously once after approval and immediately
before the first possible side effect. This checks cancellation and the captured
task before recording dispatch. A wrapper that reports success without this
call fails. Other tools register before entering the execution function.

Each active constraint may have an exact author citation in `state.constraintSources`. A host can use that citation to bind an execution allowance to its originating input. `VersionedSessionStore.claimExecutionReceipt(scope, id)` atomically reserves a host action in a durable namespace. Call it when a validated operation is about to cross its dispatch boundary. A reservation only records admission and survives an uncertain or failed dispatch. Confirm the outcome from the transport or tool receipt.

The SDK defaults to the existing path when this option is absent. Studio enables it for ordinary runs, while fixed JSON execution profiles retain their own protocol.

Verification: `npm run verify` includes the `task-intent` stage, which exercises a scripted provider, durable recovery and native task revision/acceptance. These offline probes do not measure model interpretation accuracy or real-device behavior.

## Versioned context

The CLI defaults to versioned context and reopens the same workspace database
on later launches. Enable task intent separately with `MOSS_TASK_INTENT=1`.
Selecting `MOSS_CONTEXT_ENGINE=versioned` or `MOSS_VERSIONED_CONTEXT=1` alone
leaves task intent off. The legacy engine does not enable it.

When embedding, supply `new VersionedSessionStore(databasePath, legacyStore)`
and set `taskIntent: true` to enable task intent. The store is scoped by the host's
account and session identity. Close the agent before closing a store owned by the host.

Before dispatch, MossAgent checks the context revision and writes one entry to
the SQLite `requests` table in the same transaction. New entries contain the run
ID, model, projection stages and counts of messages, tools and source IDs.
Older entries can still contain full requests and are left intact. Recovery
uses source messages, corrections, checkpoints and invocation records.

- `/context sources` lists original message IDs, and `/context claims` shows
  recorded conclusions and their status.
- `/context correct <id> <text>` records a correction to an assistant message or
  claim. `MossAgent.correctContext(sessionKey, { id, targetId, text })` is the
  idempotent SDK equivalent.
- `/compact` prepares or selects a source-checked checkpoint. It preserves
  original source rows. `MossAgent.listContextSources` can inspect them after
  a restart. Imported sessions can only retain messages still present on disk.
- Hosts can call `readContextToolEvidence(store.snapshot(sessionKey), query)` to
  retrieve a bounded excerpt from an original tool receipt. Resolve the session
  and its owner on the host. The query accepts a source ID, a result block
  index, an offset and an optional literal match. The result carries the
  context revision and original tool call ID. A receipt from an earlier
  execution remains historical evidence for that execution.
- Hosts that switch the active workspace within a session can call
  `store.enterContextScope(sessionKey, scopeId)` with an identity selected by the
  host. Switching starts a new revision and hides the previous workspace's
  sources, corrections, claims and checkpoints from the next model request.
  The original rows remain in `sourceMessages`. The store rejects scope changes
  while an input is still pending. `activeContextScope` returns a scope identity
  and revision that a host can include in a context handoff's `scopeCheck` to
  reject a transfer captured before either session changed scope.

The request pipeline progressively adjusts the output reservation, shortens old
tool results, prepares checkpoints in the background, reuses compatible
checkpoints, or performs bounded synchronous summarization. It keeps the latest
tool result batch intact when it fits. If that batch still prevents a request,
the projection sends source-linked excerpts with the same tool call IDs. The
original results remain available in the archive. Provider-independent
admission uses a conservative serialized-size estimate. Provider-reported
overflow triggers a bounded retry with a smaller budget. Structured summaries
are historical data, and do not authorize work or commit acceptance.

On correction, the store invalidates dependent claims and supersedes all prior
checkpoint revisions. Legacy unstructured replies in the affected range are
excluded from the model view conservatively. In-flight provider responses and
business tool dispatch check their captured version. Tools already started can
have side effects. After an uncertain interruption their invocation record
remains unsettled. Use `/context unsettled` to inspect these records. After
checking the external state, record the observed outcome with
`/context reconcile <invocation-id> <observed outcome>` to resume mutations.

Run `node scripts/verify/cli.mjs --stage versioned-context,task-intent` for the
scripted provider and restart probes.
