# README and Capability Documentation Refresh Plan

> **For agentic workers:** Execute the checklist in order. This is a documentation-only change except for the existing documentation parity probe.

**Goal:** Present Moss as an open-source coding-agent harness with a concise, trustworthy README, a current capability map, and maintained detail pages that agree with v0.38.0 source and CLI behavior.

**Architecture:** The README is the product entry point; `docs/README.md` is the documentation index; `docs/capabilities.md` is the user-facing capability map. Task-specific detail lives in focused pages, while dated plans, research, benchmarks and design records remain explicitly archival rather than current instructions.

**Tech Stack:** Markdown, Node.js ESM documentation probe, Prettier, the existing `scripts/verify/cli.mjs` gate.

---

## Done

- [x] Chinese and English READMEs use the same new section sequence: definition, capabilities, quick start, verified execution, common workflows, architecture, documentation, development, security/support, license.
- [x] Both READMEs contain working installation, provider setup, interactive/headless/goal, run inspection, device and SDK/example entry points.
- [x] `docs/README.md` separates current guides from historical design/research material; `docs/capabilities.md` covers agent loop/tools, tasks/runs, sessions/context, subagents, models, interfaces, extensions, devices, SDK, safety and current boundaries.
- [x] Maintained pages linked from the README have no known stale source roots, missing relative links, incorrect example counts, internal ticket references or claims that deleted behavior specs still exist.
- [x] `scripts/verify/readme-parity.mjs` checks the new structure, reciprocal language links, current command surface, tool counts and maintained-page links without requiring old README slogans or numeric probe-count marketing.
- [x] `AGENTS.md` fits the real 32 KiB loader cap; the pre-existing overflow is fixed without weakening the documented engineering/safety rules.
- [x] Prettier, `readme-parity`, static checks and the full verify gate run; results and any unrelated failures are reported exactly.

## Non-goals

- No product source behavior, package exports, CLI flags, dependencies or version changes.
- No rewrite of dated material under `docs/research/`, `docs/superpowers/plans/`, `docs/cli-parity/` or historical release/benchmark evidence merely because it describes an older tree.
- No unverified competitor comparison, performance promise, npm publication claim or real-device claim.
- No new behavior-spec suite and no commit, push, tag or release.

## Reference style

Use the information architecture visible in [Google MediaPipe's README](https://github.com/google-ai-edge/mediapipe/blob/master/README.md) and [Meta's Llama Cookbook README](https://github.com/meta-llama/llama-cookbook/blob/main/README.md): a short definition, prominent documentation/example links, a capability overview, a minimal start path, then development and license. Do not copy model-download content or retain Moss's old competitor-comparison/changelog style.

## File map

- Rewrite: `README.md`, `README.en.md` — concise bilingual product entry points.
- Create: `docs/README.md` — maintained-document index and archive boundary.
- Create: `docs/capabilities.md` — capability and support matrix with detail links.
- Rewrite: `docs/install.md` — installation, providers, configuration, upgrade, uninstall and networking.
- Rewrite: `docs/cli-reference.md` — scannable command/flag/index page.
- Rewrite: `docs/cli-commands.md` — readable per-command semantics instead of giant single-line table rows.
- Rewrite: `docs/safety.md` — current permissions, shell/OS-sandbox and device boundaries, credentials and outbound-network disclosure.
- Rewrite: `docs/capability-layer.md` — current package paths, planning-time discovery behavior and actual offline probes; old measurements labeled historical.
- Rewrite: `docs/rdk-board-deps.md` — current official Model Zoo platform/interface map and no stale wheel-install recommendation.
- Refresh: `docs/hooks.md`, `docs/sdk-host-integration.md`, `docs/superagent.md` — current paths, examples and navigation; preserve valid host contracts.
- Split current policy from history: `docs/release-policy.md` plus archival `docs/release-history.md`.
- Modify: `scripts/verify/readme-parity.mjs` — align mechanical checks with the new maintained-document set.
- Modify: `AGENTS.md` — correct stale metadata/count wording and reduce pre-existing loader-cap overflow.

## Execution checklist

### 1. Product entry and capability map

- [x] Write both READMEs from the same section/content checklist. Keep each within 120–260 lines. Include no measured duration, competitor table or internal issue ID.
- [x] Add `docs/README.md` with tables for getting started, workflows, extension/SDK, devices, development and archives.
- [x] Add `docs/capabilities.md`; use verified v0.38.0 facts: 52 built-in tools, 14 device tools, TUI/REPL/headless/SDK, DeepSeek/Qwen/OpenAI/Anthropic/OpenAI-compatible plus the D-Robotics preset, and five offline examples in the examples stage.

### 2. Maintained detail pages

- [x] Rewrite the pages listed above. Every command must occur in current help/source; every relative link must resolve from its own file directory.
- [x] Replace deleted `test/*.spec.mjs` references in current pages with the applicable `scripts/verify/` stage or remove historical claims from current guidance.
- [x] Replace old `src/core`, `src/tools`, `src/safety`, `src/context`, `src/device` implementation paths with their `packages/*/src` equivalents where the page describes current code.
- [x] State network behavior precisely: prompts go to the configured model provider; optional web/MCP integrations contact their configured services; default Jev behavior and its opt-out remain documented; do not equate local state with zero outbound requests.

### 3. Mechanical consistency

- [x] Update README required-command assertions to `moss goal`, `--accept`, `moss device`, `moss runs show latest`, `moss capabilities` and the SDK/example entry points.
- [x] Keep command-surface, tool-count, internal-ID, AGENTS-loader-cap and language-link assertions. Make example-count assertions conditional on prose actually making a count claim.
- [x] Extend relative-link checking to the maintained documentation set, not just the two READMEs.
- [x] Remove the requirement that the README advertise a numeric probe count; `npm run verify` output is the source for the current count.

### 4. Verification and review

- [x] Run `npx prettier --write` only on the files changed in this task.
- [x] Run `node scripts/verify/readme-parity.mjs` and inspect every assertion.
- [x] Run `npm run check` for formatting/lint/typecheck after the probe edit.
- [x] Run `npm run verify`; report its actual exit code and any failure separately from documentation checks.
- [x] Run a relative-link scan and inspect `git diff --check`, `git status --short` and the final diff. Confirm no unrelated files or credentials changed.

## Risks and uncertainties

- The baseline `readme-parity` currently fails because `AGENTS.md` is 34,355 bytes against a 32,768-byte loader cap. This must be reduced by real content consolidation, not by raising the cap.
- No real provider or board run is needed for this documentation task. Such a run would not prove Markdown correctness; command/help/source agreement and the offline gate are the relevant evidence.
- Historical files intentionally retain old paths and measurements. They are excluded from the maintained-page freshness claim and identified as dated records in the documentation index.
