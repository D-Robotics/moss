# Loop: turn engine and product hooks

Status: done. Decision date 2026-12-01. Steps 1, 2a and 2b landed.
Goal: `packages/core/src/loop/` is a turn engine that takes everything
product-specific as parameters, and the product behaviors that hook it live
outside it.

## What was already true

The loop did not need a new injection mechanism. Its input, `AgentLoopParams`
in `loop/agent-loop-types.ts`, already receives behavior from the outside:

- `AgentLoopDeps`: `appendMessage`, `replaceMessages`, `prepareCompaction`
- `AgentLoopToolInput`: tools, tool context, approval check, tool hooks
- `AgentLoopExtensions`: `completionGate`, `guardAssistantOutput`,
  `runtimeJudge`, `taskIntentTurn`, `compactHooks`, event observer
- `AgentHooks`: input and output guardrails, tool approval, stream events

Three things kept the engine from being separable:

1. Its vocabulary was borrowed from implementation modules. 28 files took
   `Message` and `ContentBlock` from the session store module, which only
   re-exported them from contracts.
2. The product completion gates lived inside `loop/`: acceptance,
   verification and plan gates, the review and acceptance ledgers, the
   background lifecycle gate and the best-of-n fixer. They read `.moss/`
   ledgers and the background process registry, and implement the
   `completionGate` parameter.
3. Eleven engine files call product modules directly at runtime.

## Target

```
packages/core/src/loop/         turn engine
  may import: contracts, foundation, @rdk-moss/ai (LLM port), @rdk-moss/context,
              protocol helpers of core/tools, and its own files
  never imports: core/loop-hooks, and (step 2) the session stores, subagent
                 runner, task engine, agent host, skills policy, prompts
packages/core/src/loop-hooks/   product hooks (completion gates and ledgers)
  may import: the engine's types, task and tool stores
  never imports: core/agent (the host imports the hooks)
packages/core/src/agent/        the host: implements AgentHooks and
                               AgentLoopExtensions, composes the gates
```

Enforced by `moss/boundary-loop-engine` and `moss/boundary-loop-hooks` in
`eslint.config.mjs`, and by the `loopForbiddenDeps` budget in
`scripts/structure-budget.json`.

## Step 1, done

- 8 files moved to `core/loop-hooks/` with a codemod that rewrites every
  specifier pointing at a moved file (1,220 lines). `background-completion.ts`
  stayed in the engine: `agent-loop.ts` and tool execution use it.
- The engine barrel no longer exports gates. The package barrel exports them
  from the hook layer, so the SDK surface is unchanged (715 exports before and
  after).
- `Message` and `ContentBlock` are imported from `@rdk-moss/contracts` in all
  28 files. The session module and barrel no longer re-export them.
- Engine: 33 files / 7,339 logic lines before, 25 / 6,191 after.

## Step 2, next

Remove the remaining runtime imports of product modules from the engine, one
area at a time, then forbid them:

| Area            | Engine use today                                                                    | Treatment                                                                                                                                                                                                       |
| --------------- | ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core/task`     | `assertTaskExecutionCurrent`, `isTaskExecutionSupersededError`, `inAcceptanceScope` | done: `LoopPorts.taskGuard`                                                                                                                                                                                     |
| `core/session`  | `TURN_DECISION_TOOL`                                                                | done: the reserved name is in `@rdk-moss/contracts/task-intent`                                                                                                                                                 |
| `core/subagent` | `createMiniAgentStream` and the event types                                         | done: the event protocol is the engine's own, `loop/agent-events.ts`                                                                                                                                            |
| `core/skills`   | `getSkillRunPolicy`                                                                 | done: `LoopPorts.getSkillRunPolicy`                                                                                                                                                                             |
| `core/prompts`  | `hashSystemPromptForTelemetry`                                                      | done: the engine only needed a short hash of the prompt; `shortHash` is in foundation                                                                                                                           |
| `core/agent`    | `abortable`, `combineAbortSignals`                                                  | done: both in `foundation/utils/abort-signals.ts`; `core/agent/abort.ts` is deleted and `wrapToolWithAbortSignal` lives in `core/tools/tool-hooks.ts`                                                           |
| `core/tools`    | `executeOneToolCall`, background process registry                                   | done: `LoopPorts.executeToolCall` and `LoopPorts.backgroundJobs`; the outcome protocol moved to the pure `tools/message-convert.ts`; the engine's 9 runtime imports from `core/tools` are pure protocol helpers |

Type-only imports of `Tool`, `ToolContext` and the task types are allowed in
the engine. They are the remaining coupling: 10 areas on paper, 0 at runtime.

## Step 2b, done

- `LoopPorts` (`loop/agent-loop-types.ts`) is everything the engine calls at
  runtime that belongs to the product: `executeToolCall`, `taskGuard`,
  `getSkillRunPolicy`, `backgroundJobs`. The engine takes it through
  `TurnEngineParams` and keeps it on the run state.
- `runTurnEngine(params)` is the engine entry. `runAgentLoop(params)` keeps
  its SDK signature and behavior and lives in
  `core/loop-hooks/run-agent-loop.ts`, the binding that builds the ports from
  the built-in tools, task context, skills and process registry.
- The engine tracks completions per `backgroundJobs` instance in
  `loop/background-completion.ts`. Automatic delivery claims only the current
  session's completions and acknowledges them after the session append succeeds.
  A supplied workspace must also match. Built-in commands supply this field.
  Inline completion output is acknowledged with the tool result. A cancelled
  batch whose append fails can restore its results within the pending abort
  store's in-memory retention window. Hosts supplying a store own its isolation.
  The SDK's explicit zero-argument readers still span the built-in registry.
- `moss/boundary-loop-engine` forbids runtime imports of session, subagent,
  task, agent, skills, prompts, the tool executor and the process registry,
  and allows type imports. `loopForbiddenDeps` in the structure budget
  counts the same thing and is 0.

Measured: runtime import statements from product areas in the engine went
from 20 to 9, and the 9 are pure protocol helpers in `core/tools`. Areas
reached at runtime: 0. The engine measures 27 files and 6,366 logic lines,
up from 25 and 6,180, because its event protocol (193 lines) and its queue
(42 lines) moved in; those two budget keys were re-baselined for that
reason and for no other.

Two things to know when reading the budget. `totalLines` was raised by 60
for this step, the cost of the ports type and the binding after every
reduction that did not hurt clarity; the commit before it deleted 497
lines, so the pair is net negative. And four SDK readers changed from
function declarations to arrow constants with the same names, arity and
return types.

## Review follow-ups

A second-opinion review of the ports step found four gaps; all are closed.

- The boundary rule was a block list anchored to one `../`, so a file in
  `loop/nudges/` could import the executor with `../../tools/` and pass both
  the rule and the budget. It is now a positive list: any relative import that
  leaves the engine is rejected unless it names one of seven pure tool protocol
  helpers, at any depth. The budget applies the same list to the resolved file
  and also counts `import * as`, default imports and `import('x').then(...)`.
- `tool-pipeline.ts` held the host's pre-tool hook registry next to the pure
  validator the engine uses. The registry moved to `tool-hooks.ts`, so the
  engine's import loads no host state.
- The background completion tracker remembered its subscription in module
  state only, so a host running `runTurnEngine` with its own `backgroundJobs`
  in the same process would never have been subscribed. It now also compares
  the jobs instance.
- `clearBackgroundRegistryForTests` had no caller left. With it gone, the
  queue reset and the installed flag that existed to re-subscribe after it are
  gone too, and the process registry no longer imports anything from the engine.

One deliberate exception stays on the list: `open-url-web-fetch-guard.ts`
keeps two host-tunable constants behind the SDK's `setOpenUrlMarkers`. They are
policy values, not state a run mutates.

The unused-export scan has a blind spot: a name quoted in a comment counts as a
reference. That is how the dead test hook survived it.
