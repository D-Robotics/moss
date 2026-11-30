# Sessions and context: what overlaps and what does not

Status: the one real overlap is closed; the rest is a map. Decision date
2026-12-01.
Question: "three session stores plus epoch, ledger and versioned context"
sounded like implementations that should converge. They are not. This note
records what each piece is, so the question is not asked again from scratch.

## Three stores, one port

`SessionStore` (`packages/core/src/session/session.ts`) is six methods: load
messages, append, replace, list, delete, exists. Three engines implement it.

| engine                  | file                       | used by                                                      | why it exists                                                                                                                                |
| ----------------------- | -------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `InMemorySessionStore`  | session.ts                 | embedded SDK hosts, examples, probes (32 construction sites) | no files                                                                                                                                     |
| `JsonlSessionStore`     | jsonl-session-store.ts     | the legacy context engine; the `legacy` of the next one      | one file per session, lock and replay                                                                                                        |
| `VersionedSessionStore` | versioned-session-store.ts | the default context engine                                   | `node:sqlite` at `runtime/context.sqlite`; checkpoints, claims, corrections, invocation and summary bookkeeping (41 methods beyond the port) |

They share the six port methods and three helpers by name only. The bodies
differ per engine: `loadDeliverySnapshot` is 30 lines in one and 31 in the
other, and no line is shared, because one replays a file under a lock and
the other reads rows in a transaction. Nothing to merge.

`VersionedSessionStore` reads its `legacy` (adoption, listing, exists,
delete) and never writes to it. That is by design: a workspace on the default
engine has exactly one copy of each new session, in SQLite.

## Three things called "context"

- **Ambient context sources** and their epoch: `context-epoch.ts` keeps a
  snapshot of the named blocks a session runs with and, when they change,
  tells the model "X is now: ...". Used by `moss-agent.ts` and `fork-session.ts`.
- **The message window**: `packages/context` (compaction, pruning, stale-read
  invalidation, tool-result folding, the deterministic fallback summary).
- **Versioned context**: `core/session/versioned-context.ts` projects SQLite
  rows into the window a turn sees, and `context-summary-evidence.ts` picks
  the excerpts the model is shown when it summarizes. The evidence picker and
  the deterministic fallback are complementary, one before the model and one
  without it.

`context-engine.ts` decides which engine assembles a run's context and names
the decision; unifying the two engines is a separate change it describes.

## The overlap that was real

The runtime built the session store through `resolveContextEngine` and
wrapped the legacy store in the versioned one. The `moss sessions` command
built its own `JsonlSessionStore`. On the default engine that is two
different answers to "which sessions does this workspace have":

| command                                                                              | before                         |
| ------------------------------------------------------------------------------------ | ------------------------------ |
| `moss sessions list --json` on a workspace whose only session is in `context.sqlite` | `{"sessions":[],"total":0}`    |
| `moss sessions search`                                                               | No saved sessions to search    |
| `moss sessions delete <key> --yes`                                                   | No session named "<key>" found |
| `moss resume` on the same workspace                                                  | finds it                       |

`src/cli/session-store.ts` is now the one constructor,
`createWorkspaceSessionStore({ runtimeDir, sessionsDir, engine?, env? })`.
The runtime passes the engine it already resolved; the command lets the
factory resolve it. The `sessions-engine` stage seeds a session the way the
runtime writes one and checks list, search, export and delete, then checks
that a JSONL-only workspace is still listed on both engine settings. With
the command's old construction put back it fails at the first check with the
empty listing above.

Rule: a CLI command that needs sessions takes `createWorkspaceSessionStore`.
It does not construct a store itself.
