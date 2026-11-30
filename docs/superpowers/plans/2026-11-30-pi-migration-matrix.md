# Pi architecture migration compatibility matrix

**How to run everything:** `npm run verify` (static + build + smoke + examples + the stages below).
Run one row alone with `npm run verify -- --stage <stage>`. Statuses below are local results from
2026-11-30 on this worktree; CI `Fast gate` runs the same command and `Deep verification` runs it on
Linux/macOS/Windows with Node 22.19 and 24.

## Migration units

| Unit                | Behavior contract                                                                             | Probe / stage                                                                                             | Status                                              |
| ------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| M1 MCP transport    | stdio + streamable HTTP tools, resources, prompts, deferred startup, close                    | `mcp-protocol`                                                                                            | verified                                            |
| M1 MCP prompts      | server prompts expand to slash commands                                                       | `mcp-prompt-slash`                                                                                        | verified                                            |
| M1 MCP resources    | resource mentions reach the model                                                             | `mcp-resource-mentions`                                                                                   | verified                                            |
| M1 Node baseline    | Node 22.19 runtime guard and package install                                                  | `static`, `build`, `smoke`, `examples`                                                                    | verified                                            |
| M2 prompt ownership | each offered tool renders its own snippet/guidelines, including reveal-on-next-call           | `tool-prompt-contributions`                                                                               | verified                                            |
| M2 tool surface     | tool names, visibility, deferral, and classification unchanged                                | `tool-surface`, `tool-definition-contract`                                                                | verified                                            |
| M3 execution        | local and device execution share one adapter; success/nonzero/timeout/binary/cancel           | `execution-adapter-contract`                                                                              | verified                                            |
| M3 host seam        | `createAgent({ executionAdapter })` runs a real `exec` call                                   | `execution-adapter-contract`                                                                              | verified                                            |
| M4 approval policy  | allow/ask/deny across modes, rules, trust, protected paths, hook asks, headless               | `approval-policy-contract`                                                                                | verified                                            |
| M4 CLI approval     | existing prompt/dialog wording and answer handling                                            | `shell-approval`, `steering-intent` (runs `jev-approval`)                                                 | verified                                            |
| M4 rules            | rule precedence, session grants, org policy                                                   | `cli-tool-rules`, `org-policy`                                                                            | verified                                            |
| M5 session tree     | roots, path-to-root, descendants, two forks of one message, JSONL/SQLite restart              | `session-tree`                                                                                            | verified                                            |
| M5 fork storage     | independent branch writes, stable IDs, legacy deterministic IDs                               | `session-fork`                                                                                            | verified                                            |
| M5 session reads    | rewind, checkpoints, compaction history, run records                                          | `rewind-conversation`, `checkpoint-persist`, `compaction-history`, `chat-run-record`                      | verified                                            |
| M6 gateway contract | stream wire fields, SSE frames, JSON fallback, stream rejection retry, HTML page, error codes | `provider-gateway-fallbacks`                                                                              | verified (pins the behavior a pi-ai swap must keep) |
| M6 provider adapter | typed capacity/auth/rate-limit identity, tool-choice retry, reasoning options                 | `provider-error-identity`, `provider-tool-choice`, `reasoning-follow-up`                                  | verified                                            |
| M7 skills discovery | one skill inventory across `/context` and `skill list`                                        | `skill-surface-parity`, `skill-parse-shapes`                                                              | verified                                            |
| M7 skills runtime   | catalog budget, hooks, policy, forks, background skills                                       | `skill-catalog-budget`, `skill-hooks`, `skill-policy`, `skill-fork`, `skill-background`                   | verified                                            |
| Task acceptance     | task define → evidence → acceptance, blocked reasons, repair budget                           | `acceptance-blocked`, `goal-runs`, `goal-resume-args`, `host-acceptance`, `task-status`, `task-artifacts` | verified                                            |
| Device safety       | risk tiers, trust, protected device paths, sync/deploy guards                                 | `device-workspace`, `shell-write-sandbox`, `os-sandbox`                                                   | verified                                            |
| Host APIs           | agent hooks, deferred tools, host execution, session fork, package-root imports               | `hooks-contract`, `host-deferred-tools`, `host-acceptance`, `examples`                                    | verified                                            |
| Harness rules       | no host-side regex steering of model prose                                                    | `harness-injection`                                                                                       | verified                                            |

## Deliberately not replaced

| Unit          | Measured cost of the published package                                                    | Why the Moss implementation stays                                                                                                                                                                                                     |
| ------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Provider (M6) | `@earendil-works/pi-ai@1.7.0`: 87 packages / 106 MB; core import 55 ms, OpenAI API 161 ms | The published event protocol needs a translation layer, and its OpenAI adapter does not provide the gateway fallbacks pinned above (JSON response, stream rejection retry, HTML page). Moss's transport already speaks pi's protocol. |
| Skills (M7)   | `@earendil-works/pi-coding-agent@1.7.0`: 123 packages / 164 MB; root import 750 ms        | No skills-only subpath. Moss skills additionally own hooks, catalog budgets, run policy, and manifests, and the current parsing behavior is pinned by probes.                                                                         |

## Verification levels

| Level            | Command                                               | Result on 2026-11-30                                      |
| ---------------- | ----------------------------------------------------- | --------------------------------------------------------- |
| Local fast gate  | `npm run verify`                                      | PASS 1m 52.8s before the gateway contract probe was added |
| Local new stages | `npm run verify -- --stage <name>`                    | all new stages PASS individually                          |
| CI fast gate     | GitHub `Fast gate` (`VERIFY_BUDGET_SECONDS=60`)       | not run locally; the local gate exceeds the 60 s budget   |
| Deep matrix      | GitHub `Deep verification` (3 OS × Node, nightly/tag) | not run in this session                                   |
| Live provider    | real deepseek/qwen/openai/anthropic keys              | not verified: no credentials in this session              |
| Real hardware    | `MOSS_DEVICE_*` SSH into an RDK board                 | not verified in this session: no board attached           |

Inconclusive results above are recorded as inconclusive, not as passes.
