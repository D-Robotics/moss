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
  core/          src/core/ minus llm/, plus prompts/  (contracts, foundation, ai, context, device)
  tools/         src/tools/                           (contracts, foundation, ai, core, context, device)
  cli/           src/cli/ (incl. tui for now)         (everything)
root src/        src/index.ts, cli.ts, cli-main.ts, rsi entries  -> @rdk-moss/agent (assembly)
```

The TUI stays inside `cli` for now because it imports CLI helpers directly
(`../approval`, `../output`). Extracting it needs a CLI-lib package first, which
is its own unit.

## Published artifact stays one package

Users keep installing `@rdk-moss/agent`; internal packages are private
(`"private": true`) and are bundled into the published tarball.

How the internal packages reach the tarball (measured on npm 10.9.8 and
11.12.1, 2026-12-01):

- The root lists every internal package in `bundleDependencies`. A plain
  `npm pack` follows the workspace links and packs each package by its own
  manifest. No staging step is involved, and none is needed.
- The root `files` exclusions govern only the root package. Each internal
  package therefore carries its own: `dist`, without `*.map` and without
  `.tsbuildinfo`.
- npm bundles whatever a bundled package's manifest lists, including the
  dependencies of those dependencies. An internal package that declared
  `ssh2` pulled 1,587 third-party files into the tarball. Internal packages
  list only their sibling `@rdk-moss/*` packages; third-party runtime
  dependencies are declared once, in the root manifest, and resolve from there.

The first implementation got this wrong in both directions. A prototype
concluded that npm does not pack workspace links, so a script staged a clean
copy of each package before packing. npm does pack them, so a plain `npm pack`
shipped the unfiltered packages, 3,592 files and 22.6 MB, while the probe
passed because it checked the staged copy. The staging script is gone. The
`publish-contract` stage now runs the same `npm pack` a release runs, against
the tree as it stands, and asserts on that file list: entry points present,
all internal packages bundled, and no build state, source maps or third-party
files. The result is 1,198 files and 7.4 MB.

One probe detail matters across npm versions. `prepare` builds before every
pack, which is what a release wants. npm 10 runs it even under
`--ignore-scripts`, which would rebuild the tree inside the verify gate, so
the probe sets `MOSS_SKIP_PREPARE=1` and fails if a build ran anyway.

Rejected: publishing every internal package (pi-style). It multiplies the
release process and semver matrix, and turns one install into eight. Revisit only
if an external consumer needs a slice standalone.

## Build

- Root `tsconfig.build.json` references every package; each package has
  `composite: true`, `rootDir: src`, `outDir: dist`, and
  `exports: {"./*.js": "./dist/*.js"}`.
- `scripts/verify/stages/build.mjs` runs one `tsc -b`. A warm build is 0.3s.
- The stage does not trust `tsc -b` on its own. It derives every expected
  output from the sources, sweeps orphaned outputs in every project first, and
  forces one full rebuild if an output is missing or an orphan was removed.
  Both cases let `tsc -b` report success on a broken tree: a deleted `.js`
  next to intact build info stays missing, and a deleted source leaves the
  projects that import it marked up to date.
- Cross-package imports use package names (`@rdk-moss/core/session/session-tree.js`);
  in-package imports stay relative.

## Probe paths

About 249 deep `dist/<area>/...` imports live in `scripts/verify/*.mjs`. Literal
paths were rewritten to `packages/<pkg>/dist/...`. Probes that build a dist path
at runtime go through `scripts/verify/lib/dist-resolve.mjs`, one table that maps
a historical area to where it is emitted now. The mapped paths are checked by
running the full gate, not by eyeballing.

## Units (each lands green)

1. Scaffold: workspaces, package manifests, composite tsconfigs, and the
   `publish-contract` probe against the then-unsplit tree. No source moves.
2. Extract `contracts` (89 files / 124 imports) with the import codemod; update
   build, probe paths, publish contract.
3. Extract `foundation` (errors, logger, utils, safety).
4. Extract `ai` (provider + core/llm port).
5. Extract `context` and `device`.
6. Extract `core` and `tools`.
7. Extract `cli`; root keeps only the assembly entry points.

Each unit updates the probe-path map. Moving code between roots changes no
number in `scripts/structure-budget.json`, which counts every first-party
source; a number goes down when code is deleted. A unit is done when
`npm run check` and `npm run verify` pass on the real tree.

## Progress

Line counts in this table are whole-tree numbers (`src/` plus every
`packages/*/src`). The earlier commits reported root-only counts that fell as
code moved into packages; those measured location, not size.

| Unit            | State   | Evidence                                                                                                                                                                                  |
| --------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 scaffold      | done    | workspaces, package manifests, composite tsconfigs, publish-contract stage                                                                                                                |
| 2 contracts     | done    | `packages/contracts`, 24 files, no internal imports                                                                                                                                       |
| 3 foundation    | done    | `packages/foundation` (errors, logger, utils, safety); depends on contracts only                                                                                                          |
| 4 ai            | done    | `packages/ai` (provider and the LLM port); `SummarizeFn` moved to contracts so the port has no peer dependency on context                                                                 |
| 5 device        | done    | `packages/device` (SSH connection, shell protocol, deployment, sync)                                                                                                                      |
| 6 context       | done    | `packages/context` (compaction, pruning, token accounting, spill)                                                                                                                         |
| 7 core          | done    | `packages/core` (loop, agent, session, tools pipeline, task engine, MCP, skills, subagents, RSI, prompts); `RunOutcomeStatus` moved to contracts, which removed a core to CLI type import |
| 8 tools         | done    | `packages/tools` (built-in tool implementations and registration)                                                                                                                         |
| 9 ratchet scope | done    | the structure budget counts every first-party source and resolves package imports to files; 589 files, 169,186 lines, 52 files over 800 lines, 0 shims, 0 dead modules                    |
| 10 build trust  | done    | the build stage checks outputs against sources in both directions; a missing output or an orphaned one forces one full rebuild                                                            |
| 12 publish path | done    | a plain `npm pack` on the tree gives 1,198 files and 7.4 MB with nothing but the product in it; the staging script is deleted; same result on npm 10.9.8 and 11.12.1                      |
| 11 cli, tui     | decided | measured, not packaged: the seams are fences now (`cliIntoTui` and `sdkIntoCli` in the structure budget, both 0); see below                                                               |

## `cli` and `tui`: measured, not packaged

The objective named six packages, `contracts / ai / core / tools / cli / tui`.
The first four (and their siblings foundation, device, context) are packages.
The last two are not, and the measurements say why. Decision date 2026-12-01.

What was true before this round:

| direction              | before                                        | how                                                                                                                                                                                           |
| ---------------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CLI into the TUI       | 20 static imports from 17 files               | `copy.ts`, `text.ts` and `prompt-history.ts` lived under `tui/` and were used by bootstrap, the REPL, commands, help; `resume-replay.ts` took `toolLabel` from the 1,811-line `transcript.ts` |
| TUI into the CLI       | 50 modules, 134 names, plus 4 dynamic targets | the TUI is a consumer of CLI services                                                                                                                                                         |
| SDK entry into the CLI | 1                                             | `src/index.ts` re-exported `createJevIntentRuntime` from `./cli/jev-intent.js`                                                                                                                |

What was done:

- The shared modules moved out of `tui/` to where their users are:
  `ui-copy.ts`, `ui-text.ts`, `prompt-history.ts`, and `tool-label.ts` (the
  five-function cluster behind `toolLabel`, 61 lines). Nine helpers that had
  been exported from them and lost every outside user are private now.
- `jev-intent.ts` moved to `packages/core/src/agent/`: it depended on core and
  foundation only, and the SDK entry gets it through the core barrel. The
  public surface is 716 exports before and after.
- Two keys in the structure budget hold the line at zero: `cliIntoTui`
  (a static import from the rest of the CLI into `tui/`; the dynamic
  `import('./tui/app.js')` stays) and `sdkIntoCli` (`src/index.ts` importing
  from `./cli/`). Each was shown to fail on a violation before it was
  trusted.

Why not two more packages:

- A `tui` package would turn the 50 modules and 134 names the TUI reads
  into the CLI's public surface and buy nothing the fence does not already
  hold: the TUI is loaded on demand, and nothing else loads it.
- A `cli` package would move 176 files and 49,787 lines under `packages/`
  and change the tarball layout (`dist/cli/*` to `packages/cli/dist/*`),
  the bin, the project references and about forty probes that load CLI
  modules from `dist/`, while the root package stays the SDK plus the bin.
  The boundary that matters, SDK versus CLI, is one import in one file, and
  the fence now enforces it. Startup is resolution-bound (the measured
  regression is in resolving modules); one more package on the entry path
  would not help that.

Revisit when a second host needs the CLI without the bin, or when the TUI
is decomposed (see the CLI split note); either would make one of these a real
seam with a small surface.

## Risks

- Import codemod misses dynamic/string references: mitigated by `tsc -b` plus the
  full gate; the only string-path references are the probe paths listed above.
- `noUnusedLocals`/`verbatimModuleSyntax` can surface latent import cycles the
  single build tolerated: fix by moving the shared type down a package, never by
  adding a back edge.
- Publish regression: covered by the publish contract probe before any release.
  It only sees the pack file list. A release should still install the tarball
  into an empty project once and run the eight examples against it, which the
  verification pass of 2026-12-01 did by hand.
