# Loop: turn engine and product hooks

Status: in progress. Decision date 2026-12-01. Steps 1 and 2a landed; step 2b is next.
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

| Area            | Engine use today                                                                    | Treatment                                                                                                                                             |
| --------------- | ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core/task`     | `assertTaskExecutionCurrent`, `isTaskExecutionSupersededError`, `inAcceptanceScope` | inject as a task guard                                                                                                                                |
| `core/session`  | `TURN_DECISION_TOOL`                                                                | done: the reserved name is in `@rdk-moss/contracts/task-intent`                                                                                       |
| `core/subagent` | `createMiniAgentStream`                                                             | inject as a subagent runner                                                                                                                           |
| `core/skills`   | `getSkillRunPolicy`                                                                 | inject                                                                                                                                                |
| `core/prompts`  | `hashSystemPromptForTelemetry`                                                      | done: the engine only needed a short hash of the prompt; `shortHash` is in foundation                                                                 |
| `core/agent`    | `abortable`, `combineAbortSignals`                                                  | done: both in `foundation/utils/abort-signals.ts`; `core/agent/abort.ts` is deleted and `wrapToolWithAbortSignal` lives in `core/tools/tool-hooks.ts` |
| `core/tools`    | `executeOneToolCall`, background process registry                                   | inject; pure protocol helpers may stay                                                                                                                |

Type-only imports of `Tool` and `ToolContext` are allowed in the engine
until their definitions move down.

`runAgentLoop` is an SDK export and its only in-repo callers are
`core/agent/moss-agent.ts` and `core/subagent/subagent-runner.ts`. The plan is
an engine entry, `runTurnEngine`, whose ports are required, and a host-side
`runAgentLoop` that fills them from the product modules, so the SDK signature
and behavior stay as they are.

After step 2a the engine has 17 runtime import statements from product areas
(down from 20) and reaches 11 areas (down from 12).
