# Package layout: splitting `src/` into workspace packages

Status: in progress. Decision date 2026-12-01. Units 1 to 8 landed; next is the CLI package. Goal: make the module
boundaries real (structural, not only ESLint rules) without changing what users
install.

## Why now

One package holds 169k source lines and all layering is enforced by lint regexes.
The dependency directions already form a DAG, so the boundary work is a
mechanical extraction, not a redesign. Splitting makes each boundary a
`package.json` dependency that TypeScript enforces, gives each slice its own
build, and shrinks the reader's map.

## Target layout

```
packages/
  contracts/     @rdk-moss/contracts (done)           (0 deps)
  foundation/    src/errors.ts, logger.ts, utils/, safety/   (contracts)
  ai/            src/provider/, src/core/llm/         (contracts, foundation)
  context/       src/context/                         (contracts, foundation)
  device/        src/device/                          (contracts, foundation)
  core/          src/core/ minus llm/                 (contracts, foundation, ai, context)
  tools/         src/tools/                           (contracts, foundation, ai, core, context, device)
  cli/           src/cli/ (incl. tui for now)         (everything)
root src/        src/index.ts, cli.ts, cli-main.ts, prompts/  -> @rdk-moss/agent (assembly)
```

The TUI stays inside `cli` for now because it imports CLI helpers directly
(`../approval`, `../output`). Extracting it needs a CLI-lib package first, which
is its own unit.

## Published artifact stays one package

Users keep installing `@rdk-moss/agent`; internal packages are private
(`"private": true`) and are bundled into the published tarball.

Prototype evidence (run 2026-12-01):

- npm workspaces link internal packages as symlinks; `npm pack` does not follow
  them into `bundleDependencies`, so a packed package misses them.
- `bundleDependencies` does bundle real directories: a dependency installed as a
  real folder (even from a `file:` tarball) lands in the tarball at
  `package/node_modules/<name>`.
- Therefore the release step is a `prepack` assembler: replace each
  `node_modules/@rdk-moss/<pkg>` symlink with that package's built
  `package.json` plus `dist/`, pack (bundled deps included), then `postpack`
  restores the workspace links. A `package-publish-contract` verify stage packs,
  installs into a temp dir, and imports both the CLI and the SDK, so the
  assembler cannot rot.

Rejected: publishing every internal package (pi-style). It multiplies the
release process and semver matrix, and turns one install into eight. Revisit only
if an external consumer needs a slice standalone.

## Build

- Root `tsconfig.build.json` gets project references; each package has
  `composite: true`, `rootDir: src`, `outDir: dist`, and `exports: {"./*": "./dist/*.js"}`.
- `scripts/verify/stages/build.mjs` builds referenced packages first, then the
  root, keeps the `dist/cli.js` invariant and the stale-output sweep for root
  `dist/` only.
- Cross-package imports use package names (`@rdk-moss/core/session/session-tree.js`);
  in-package imports stay relative.

## Probe paths

About 249 deep `dist/<area>/...` imports live in `scripts/verify/*.mjs` (cli 104,
core 62, tools 20, context 14, safety 4, device 3, utils 2, contracts 2,
provider 1). One codemod maps each to `packages/<pkg>/dist/...`; the mapped
paths are checked by running the full gate, not by eyeballing.

## Units (each lands green)

1. Scaffold: workspaces, package manifests, tsconfigs, `prepack` assembler,
   `package-publish-contract` probe against the current unsplit tree. No source
   moves.
2. Extract `contracts` (89 files / 124 imports) with the import codemod; update
   build, probe paths, publish contract.
3. Extract `foundation` (errors, logger, utils, safety).
4. Extract `ai` (provider + core/llm port).
5. Extract `context` and `device`.
6. Extract `core` and `tools`.
7. Extract `cli`; root keeps only the assembly entry points.

Each unit ratchets `scripts/structure-budget.json` down where the move changes a
number (file count, area deps) and updates the probe-path map. A unit is done
when `npm run check` and `npm run verify` pass on the real tree.

## Progress

Line counts in this table are whole-tree numbers (`src/` plus every
`packages/*/src`). The earlier commits reported root-only counts that fell as
code moved into packages; those measured location, not size.

| Unit            | State | Evidence                                                                                                                                                                                  |
| --------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 scaffold      | done  | workspaces, package manifests, composite tsconfigs, publish-contract stage                                                                                                                |
| 2 contracts     | done  | `packages/contracts`, 24 files, no internal imports                                                                                                                                       |
| 3 foundation    | done  | `packages/foundation` (errors, logger, utils, safety); depends on contracts only                                                                                                          |
| 4 ai            | done  | `packages/ai` (provider and the LLM port); `SummarizeFn` moved to contracts so the port has no peer dependency on context                                                                 |
| 5 device        | done  | `packages/device` (SSH connection, shell protocol, deployment, sync)                                                                                                                      |
| 6 context       | done  | `packages/context` (compaction, pruning, token accounting, spill)                                                                                                                         |
| 7 core          | done  | `packages/core` (loop, agent, session, tools pipeline, task engine, MCP, skills, subagents, RSI, prompts); `RunOutcomeStatus` moved to contracts, which removed a core to CLI type import |
| 8 tools         | done  | `packages/tools` (built-in tool implementations and registration)                                                                                                                         |
| 9 ratchet scope | done  | the structure budget counts every first-party source and resolves package imports to files; 589 files, 169,186 lines, 52 files over 800 lines, 0 shims, 0 dead modules                    |
| 10 build trust  | done  | the build stage checks outputs against sources in both directions; a missing output or an orphaned one forces one full rebuild                                                            |
| 11 cli          | next  | `src/cli/` including the TUI; the root keeps the assembly entries                                                                                                                         |

## Risks

- Import codemod misses dynamic/string references: mitigated by `tsc -b` plus the
  full gate; the only string-path references are the probe paths listed above.
- `noUnusedLocals`/`verbatimModuleSyntax` can surface latent import cycles the
  single build tolerated: fix by moving the shared type down a package, never by
  adding a back edge.
- Publish regression: covered by the publish contract probe before any release.
