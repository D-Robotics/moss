<h1 align="center">Moss</h1>

<p align="center"><strong>Give a coding agent a task and choose the check that verifies its work.</strong></p>

<p align="center">
  <a href="https://www.npmjs.com/package/@rdk-moss/agent"><img alt="npm version" src="https://img.shields.io/npm/v/@rdk-moss/agent.svg"></a>
  <a href="https://nodejs.org"><img alt="Node.js 22.19.0 or later" src="https://img.shields.io/badge/node-%E2%89%A522.19.0-339933.svg"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
</p>

<p align="center">
  <a href="#quickstart">Quickstart</a> · <a href="#inspect-and-resume">Recovery</a> · <a href="#connect-a-device">RDK / Linux</a> · <a href="#embed-moss">SDK</a> · <a href="docs/README.md">Docs</a> · <a href="README.md">简体中文</a>
</p>

Moss is a cross-platform coding agent. Read code, edit files and run tests in your terminal, or embed the same tools and task runtime in an application. Moss can also connect to an RDK or Linux device over SSH for on-device checks.

In a project with an `npm test` script, give Moss a goal and the command that checks it.

```bash
moss goal "Fix the login timeout regression and preserve the API" --accept "npm test"
```

With `--accept`, Moss can run the check after the model finishes editing. If the tests fail, Moss can fix the code and retry within the task budget. When later output buries an error, Moss looks for the failing location and includes it alongside the end of the log in the repair turn. A `PASS` requires the command to exit with `0` and the result to be saved successfully.

## Quickstart

Use **Node.js ≥ 22.19.0**. Start in a project directory you trust.

```bash
npm install -g @rdk-moss/agent@latest
moss --version
```

**Try it without an API key.** This task uses a mock model and runs a real `node --version` check on your machine.

```bash
moss --mock goal "Check that Node.js is available" --accept "node --version"
moss task status latest --json
```

Look for `"phase": "accepted"` and `"status": "completed"`. This exercises local task verification. To work with your code, configure a live model and start with a read-only request.

```bash
moss setup
moss --read-only -p "Find the entry point and explain how to run the tests"
```

Run `moss` for an interactive session. Use `/help` for shortcuts, `/permissions` to inspect permissions and `/diff` to review changes. The default `full` mode allows most local writes and commands. Keep `--read-only` on for an initial look at unfamiliar code.

[Installation and configuration](docs/install.md) · [Permissions and data flow](docs/safety.md) · [Command index](docs/cli-reference.md)

## Choose a workflow

| Goal                                     | Command                                                     | Result                                            |
| ---------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------- |
| Work interactively and adjust directions | `moss`                                                      | A continuous session you can interrupt with `Esc` |
| Send an answer to a script               | `moss -p "Summarize changes" --output-format json`          | A structured response to one request              |
| Repair and verify within one task        | `moss goal "Fix the build" --accept "npm run build"`        | Task verdict and repair history                   |
| Start a fresh session for each retry     | `moss goal "Fix the build" --until "npm run build" --max 5` | External check results for up to five attempts    |
| Coordinate dependent steps               | `moss goal --workflow plan.json`                            | Per-step status and recovery records              |

The package includes **52 built-in tools**, including **14 device tools**. The tools available in a session depend on configuration, permissions and task type. Run `moss capabilities` to inspect your installation or see the [capability map](docs/capabilities.md).

## Inspect and resume

```bash
moss task status latest
moss task timeline latest
moss runs show latest
```

A task tracks a goal across attempts. A run records one execution, including its exit code, usage and artifacts. Each command resolves `latest` independently. Use explicit IDs when working with several tasks.

If requirements conflict or a reported bug cannot be reproduced, look for `SPEC-AUDIT.md` in the project root. Moss asks the model to record the evidence and any decisions it needs from you there.

| Result      | Next step                                                          |
| ----------- | ------------------------------------------------------------------ |
| `PASS`      | Review the actual check, its output and the diff                   |
| `FAIL`      | Locate the failed check in the timeline and resume after fixing it |
| `BLOCKED`   | Check for a missing command, a timeout or an unresolved write      |
| Interrupted | Run `moss goal --resume` to continue the latest resumable task     |

A resume normally starts by verifying the workspace. If the check already passes, the task can finish without another model turn. After a successful repair, the summary shows the final check and the timeline keeps earlier failures. See [recovery options](docs/cli-commands.md#中断与恢复) to select a task or correct its acceptance command.

## Connect a device

Set `MOSS_DEVICE_PASSWORD` in the environment first. Replace the example address and user with your device details. The device registry stores a reference to the credential variable.

```bash
moss device add rdk-01 192.168.1.10 --user root --kind rdk --password-env MOSS_DEVICE_PASSWORD
moss device test rdk-01
```

A connection test establishes reachability. To verify performance, run the current deployment on the target and record a measurement. Repeat the measurement after each deployment.

[Device tools and approvals](docs/capabilities.md#真实设备与机器人闭环) · [Board dependencies](docs/rdk-board-deps.md) · [Device benchmarks](docs/bench/device-bench.md)

## Embed Moss

Local development needs a project, a model provider and permission to perform the requested actions. Studio, a board and a vendor account are optional. The model chooses tools and decides when to finish its reply. Hosts can read the reply, dispatched operations and requested check results independently. Supply explicit checks through `acceptance` or `acceptanceForIntent`.

```bash
npm install @rdk-moss/agent
```

New integrations can import `createMossRuntime` from `@rdk-moss/agent`. Existing hosts can keep using `MossAgent`. Use a locally packed build to try APIs on main before the next npm release.

- [Embedded runtime, public APIs and migration](docs/embedded-runtime.md) · [Minimal runnable example](examples/embedded-runtime.mjs)
- [Let users choose project commands and files for incremental transfer](docs/embedded-runtime.md#让用户选择命令和传输文件)
- [Run a headless session](examples/headless-run.mjs) · [Register a tool and control approvals](examples/custom-tool-approval.mjs)
- [Suspend and resume a tool](examples/tool-continuation.mjs) · [Combine local and device checks](examples/joint-acceptance.mjs)
- [SDK integration guide](docs/sdk-host-integration.md) · [Acceptance protocol](docs/studio-sdk-task-acceptance.md)

## Architecture

The **agent loop** handles model requests, tool calls and follow-up input. The **task runtime** manages goals, revisions, verification and recovery. A task can still need verification or repair after the model finishes its answer.

[Trace a request through the runtime](docs/runtime.md) · [Package layout](docs/design/2026-12-01-package-layout.md) · [Extensions](docs/capabilities.md#扩展能力)

## Support matrix

| Environment       | Coverage                                                                                                       |
| ----------------- | -------------------------------------------------------------------------------------------------------------- |
| Operating systems | Linux, macOS, Windows                                                                                          |
| Terminal          | Full screen on compatible TTYs, inline fallback on some terminals, readline on Windows or with `MOSS_NO_TUI=1` |
| Providers         | DeepSeek, Qwen, OpenAI, Anthropic, OpenAI-compatible services and the D-Robotics gateway                       |
| CI                | Node.js 22.19.0 on all three platforms, plus Node.js 24 on Linux. Windows runs a supported subset              |

## Security and privacy

Moss stores tasks and sessions locally by default. Model requests, web tools, MCP and configured hooks can send data to external services. Review the project and acceptance command before granting trust.

`--workspace-write` limits writes by Moss file tools. Shell processes retain your OS user permissions by default. See [security and privacy](docs/safety.md).

## Development and verification

Run these commands from the root of the Moss source checkout.

```bash
npm ci
npm run examples
npm run verify
```

Run `examples` on its own to exercise the offline SDK examples. The full gate also runs them. Live models, physical devices and other platforms require separate verification.

[Documentation](docs/README.md) · [Contribution guidelines](AGENTS.md) · [Release policy](docs/release-policy.md) · [Changelog](CHANGELOG.md) · [Report an issue](https://github.com/D-Robotics/moss/issues)

## License

[MIT](LICENSE) · [Third-party notices](THIRD-PARTY-NOTICES.md)
