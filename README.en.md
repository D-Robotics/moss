# Moss

**An embeddable coding-agent harness for verifiable work, on your machine and on real hardware.**

Moss brings models, tools, context, permissions, sessions and a task runtime together in one cross-platform agent core. Use it directly from a terminal or embed it through the TypeScript SDK. When a task has an explicit definition of done, an external acceptance command—not the model's own prose—decides whether it passes.

[![npm](https://img.shields.io/npm/v/@rdk-moss/agent.svg)](https://www.npmjs.com/package/@rdk-moss/agent)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.19.0-339933.svg)](https://nodejs.org)
[![Platforms](https://img.shields.io/badge/Linux%20%7C%20macOS%20%7C%20Windows-supported-lightgrey.svg)](#support-matrix)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Quick start](#quick-start) · [Capability map](docs/capabilities.md) · [Documentation](docs/README.md) · [中文](README.md)

## Core capabilities

| Capability                      | What it provides                                                                                                                                             |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Verifiable execution**        | Give a goal an acceptance command with `--accept`; plan, execute, verify, diagnose and repair until a real verdict produces `PASS`.                          |
| **A complete coding toolchain** | 52 built-in tools cover files, patches, search, shell, background processes, tests, diagnostics, web access, review and task records.                        |
| **A real-device loop**          | 14 device tools connect to RDK / Linux over SSH for observation, sync, execution, deployment and evidence; fleet provides read-only multi-device inspection. |
| **Long runs and recovery**      | A shared task state machine, run ledger, failure/repair records, pause/resume, context compaction, session search and forks.                                 |
| **Four ways to run**            | Full-screen TUI, readline REPL, headless CLI and TypeScript SDK share the same agent and task semantics.                                                     |
| **Extensibility**               | MCP, skills, custom slash commands, file-defined subagents, lifecycle hooks and local capability packs.                                                      |
| **Host-controlled integration** | Supply models, tools, approval policy, command execution, device targets/connections and durable tool suspension from the host.                              |

Inspect the tools, skills, commands, subagents, hooks, MCP servers and devices actually available in this environment:

```bash
moss capabilities
moss capabilities --json
```

## Quick start

Prerequisite: **Node.js ≥ 22.19.0**.

```bash
npm install -g @rdk-moss/agent@latest
moss setup
```

Enter a project and open the interactive interface:

```bash
cd your-project
moss init   # optional: detect project entry points and write a minimal AGENTS.md
moss
```

`moss setup` configures the provider, model and credential. With configuration already in place, ask directly:

```bash
moss "Summarize this repository's architecture and identify its startup entry point"
```

Run your first goal with an external acceptance check:

```bash
moss goal "create hello.txt containing MOSS_OK" \
  --accept "grep -qx MOSS_OK hello.txt"

moss runs show latest
moss task status latest --json
```

The task passes only when the acceptance command exits `0`. Failed or blocked runs return a non-zero status and retain their next step. An interrupted goal can be resumed:

```bash
moss goal --resume
# Or name a task and, when needed, correct its acceptance command
moss task resume <task_id> --accept "grep -qx MOSS_OK hello.txt"
```

For troubleshooting, other providers, custom OpenAI-compatible gateways, proxies and uninstallation, see [Installation and configuration](docs/install.md).

## From intent to a verified result

Ordinary chat fits exploration, reading and immediate edits. `moss goal` fits work that is complete only when an external condition holds.

```text
Goal + acceptance criteria
        │
        ▼
  Plan → Execute → Verify
                    │
          ┌─────────┴─────────┐
          ▼                   ▼
       Accepted          Diagnose → Repair → Verify again
                            │
                            ▼
                 Failed / Blocked, with a reason and resume path
```

- With `--accept`, the command verdict takes precedence over the contract verdict; model prose cannot replace the command result.
- Without an acceptance command, task contracts and structured evidence can decide acceptance; missing evidence is not completion.
- An unavailable or timed-out acceptance command is blocked, not conflated with an ordinary failed check.
- Tasks, evidence, deployments, verdicts and run records live in the workspace's `.moss/`; read them offline through the CLI or consume them from an SDK host.

## Common workflows

| Scenario                                | Command                                                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------ |
| Interactive coding                      | `moss`                                                                               |
| One-shot / pipe                         | `moss -p "inspect this project" --output-format json`                                |
| Work until an acceptance command passes | `moss goal "fix the failing tests" --accept "npm test"`                              |
| A fresh-session loop for every attempt  | `moss goal "fix the failing tests" --until "npm test"`                               |
| Run a JSON plan with dependencies       | `moss goal --workflow plan.json`                                                     |
| Inspect, export and summarize runs      | `moss runs show latest` · `moss runs export latest` · `moss runs summary --by model` |
| Inspect tasks and closed-loop artifacts | `moss task timeline latest` · `moss artifacts evidence`                              |
| Independent review and a CI gate        | `moss review list` · `moss review check --json`                                      |

### Connect RDK / Linux devices

Device credentials are stored as environment-variable references. Set the referenced password or key variable first, then register the device:

```bash
moss device add rdk-01 192.168.1.10 \
  --user root --kind rdk --password-env MOSS_DEVICE_PASSWORD
moss device test rdk-01
moss device fleet resources --devices rdk-01,rdk-02 --concurrency 4
```

You can then ask Moss in chat or a goal to observe a device, sync a workspace, execute commands, deploy and record evidence. Sensitive reads and destructive device operations have separate approval boundaries; fleet is read-only. See [Device capabilities and boundaries](docs/capabilities.md) and [RDK board dependencies](docs/rdk-board-deps.md).

### Embed Moss in an application

The package root exports `MossAgent`, providers, session stores, the task runtime, tools, MCP and device interfaces. `examples/` contains offline, runnable embedding examples. Build and run them from a source checkout:

```bash
npm run examples
node examples/headless-run.mjs
node examples/tool-continuation.mjs
```

For custom tools, approval, host command execution, device connections, MCP and durable tool continuation, see [SDK host integration](docs/sdk-host-integration.md).

## Architecture

Users install one `@rdk-moss/agent` package. Internal workspace packages are bundled with it and are not separate installation requirements.

| Layer                   | Location                                              | Responsibility                                                               |
| ----------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------- |
| Interfaces and assembly | `src/cli/`, `src/index.ts`                            | TUI / REPL / headless, configuration and the public SDK entry                |
| Agent product layer     | `packages/core/src/`                                  | Loop, tasks, sessions, subagents, skills, MCP and completion gates           |
| Tools                   | `packages/tools/src/`                                 | Built-in coding, task, review and device tools                               |
| Device and context      | `packages/device/src/`, `packages/context/src/`       | SSH/deployment; compaction, tokens and output management                     |
| Model access            | `packages/ai/src/`                                    | Provider presets, HTTP transport, stream adaptation and error classification |
| Shared foundation       | `packages/contracts/src/`, `packages/foundation/src/` | Contracts, errors, logging, safety and utilities                             |

Workspace boundaries and ESLint enforce the dependency direction. See [Package layout](docs/design/2026-12-01-package-layout.md) for details.

## Support matrix

| Dimension           | Current support                                                                                                                  |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Node.js             | ≥ 22.19.0                                                                                                                        |
| Operating systems   | Linux, macOS, Windows                                                                                                            |
| Providers           | DeepSeek, Qwen, OpenAI, Anthropic and OpenAI-compatible, plus a D-Robotics gateway preset                                        |
| Interfaces          | Full-screen TUI on a TTY with inline fallback; readline REPL for `MOSS_NO_TUI=1` / Windows; headless for scripts and CI          |
| Verification matrix | Linux Node 22.19 fast gate; nightly/tag runs on three OSes with Node 22.19 plus Linux Node 24; Windows runs its supported subset |

Unlisted Node versions, provider protocols or terminal combinations are not claimed as verified. Real-model quality and real-device behavior require their own acceptance runs; the offline build gate does not prove them.

## Documentation

| Topic                                  | Entry point                                                                                                                                     |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Documentation and capability map       | [Documentation center](docs/README.md) · [Capability map](docs/capabilities.md)                                                                 |
| Installation, commands and interaction | [Installation and configuration](docs/install.md) · [Command index](docs/cli-reference.md) · [Command details](docs/cli-commands.md)            |
| Extensions and automation              | [Hooks](docs/hooks.md) · [Super-agent](docs/superagent.md)                                                                                      |
| SDK and host protocols                 | [Host integration](docs/sdk-host-integration.md) · [Tool suspension and continuation](docs/tool-continuation.md)                                |
| Devices and robotics                   | [Device capabilities](docs/capabilities.md) · [RDK board dependencies](docs/rdk-board-deps.md) · [Device benchmark](docs/bench/device-bench.md) |
| Security, releases and changes         | [Safety and privacy](docs/safety.md) · [Release policy](docs/release-policy.md) · [CHANGELOG](CHANGELOG.md)                                     |

`docs/research/`, `docs/superpowers/plans/`, `docs/design/` and `docs/cli-parity/` primarily contain dated research, proposals and design records. Old commands, paths or numbers in those files do not describe the current product surface.

## Development and verification

```bash
git clone https://github.com/D-Robotics/moss.git
cd moss
npm ci
npm run verify
```

Common commands:

```bash
npm run check         # Prettier + ESLint + TypeScript
npm run verify:quick  # static + smoke
npm run examples      # offline SDK examples
npm run bench         # model-backed capability benchmark; not part of the offline gate
```

See [AGENTS.md](AGENTS.md) for repository conventions and the [release policy](docs/release-policy.md) for release evidence. Report problems and suggestions through [GitHub Issues](https://github.com/D-Robotics/moss/issues).

## Safety and privacy

- The default `full` mode reduces prompts for ordinary writes; it does not disable deny rules, local hard blocks or device-risk checks.
- `--read-only` is a ceiling over other modes. `workspace-write` constrains Moss's own file tools; by default it is not an OS sandbox for shell commands.
- Setup can save provider credentials in user configuration, or you can supply them through environment variables / `.env`; device inventories store only credential references. Never write real secrets to logs or commits.
- Moss requires no Moss account, and tasks/sessions are local by default. Model requests and web/MCP integrations may contact external services. Jev judgments are off until you configure a service. See [Safety and privacy](docs/safety.md) for scope and opt-outs.

## License

Moss is available under the [MIT License](LICENSE). See [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) for third-party component notices.
