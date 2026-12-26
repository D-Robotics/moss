# CI and local verification

[Documentation](../README.md) · [Release policy](../release-policy.md) · [Verification runner](../../scripts/verify/cli.mjs)

## Choose a check

Run from a source checkout with dependencies installed. The local CLI and both workflows use the same stage definitions.

| Command                                   | Scope                                                                                 |
| ----------------------------------------- | ------------------------------------------------------------------------------------- |
| `npm run verify -- --dry-run`             | Print the current plan and stage descriptions without executing it                    |
| `npm run check`                           | Formatting, lint and TypeScript checks                                                |
| `npm run verify:quick`                    | Static checks and smoke tests, including their build dependency                       |
| `npm run examples`                        | [SDK examples and the uncapped-agent probe](../../scripts/verify/stages/examples.mjs) |
| `npm run verify -- --stage readme-parity` | Bilingual README checks, document paths, tool counts and CLI coverage                 |
| `npm run verify`                          | The complete default set of offline checks for this checkout                          |

Use `--stage` for an explicit comma-separated selection. The runner includes required dependencies by default. Check the summary for failed or unrun stages. A local run can pass with an over-budget warning. GitHub Actions treats an enforced budget overrun as a failure.

## Workflows

### Fast gate

[CI](../../.github/workflows/ci.yml) runs on pushes to main, pull requests and manual dispatch. Four Ubuntu jobs use Node.js 22.19.0. Each restores dependencies or runs `npm ci --ignore-scripts`, then runs `npm run verify` once.

Shard 1 runs format, lint and types together. Shards 2–4 build independently and split the probes, keeping the structure snapshot with its reader. The **60-second budget includes cold checks and compilation on each shard**. Checkout, installation and aggregation take additional time. The final `Fast gate` job requires every shard to pass.

Inspect the CI plans locally with the following commands. One- and two-way local splits still include static checks on each worker.

```bash
npm run verify -- --shard 1/4 --dry-run
npm run verify -- --shard 2/4 --dry-run
npm run verify -- --shard 3/4 --dry-run
npm run verify -- --shard 4/4 --dry-run
```

Remove `--dry-run` to execute the plans. Use separate worktrees for parallel builds to avoid competing writes to `dist/`. An explicit `--stage` selection takes precedence over sharding.

### Deep gate

[Deep verification](../../.github/workflows/deep.yml) runs nightly, for tags and on manual dispatch. It disables the fast gate's timing budget and aggregates results in `Deep gate`.

| Runner  | Node.js        | Checks                                               |
| ------- | -------------- | ---------------------------------------------------- |
| Linux   | 22.19.0 and 24 | Default gate plus `VERIFY_TUI_PTY=1`                 |
| macOS   | 22.19.0        | Default gate plus `VERIFY_TUI_PTY=1`                 |
| Windows | 22.19.0        | `static,build,smoke,examples` without Unix PTY smoke |

The workflow defines job names. Repository settings determine which statuses are required for merging.

## What this does not prove

- Offline providers and scripted tool calls test behavior under known inputs. Assess live model quality using a separately configured benchmark.
- A device adapter or simulated result does not establish physical performance. See [device benchmarks](../bench/device-bench.md).
- PTY smoke checks cover supported terminal behavior. Run `npm run bench:tui-feel` separately to measure interactive latency.
- Release decisions require evidence for the exact commit described in the [release policy](../release-policy.md).

## Adding a check

1. Extend an existing probe where possible. For a new stage, add a module under [stages](../../scripts/verify/stages/) exporting `stage` with a name, dependencies, description and asynchronous `run(context)`. Return `{ ok: true }` or `{ ok: false, detail }`.
2. Register the stage in `STAGES`. The runner derives `ORDER` from registration order. Include it in `FAST_GATE` when appropriate, then check the resulting plans for all shards.
3. Use the asynchronous [process helpers](../../scripts/verify/lib/proc.mjs) for verification subprocesses. A synchronous wait can delay the completion callbacks of unrelated stages.
4. Run the targeted behavior and then the relevant gate. Update the [command index](../cli-reference.md) and [command guide](../cli-commands.md) when the CLI surface changes.

## Reading timing results

The scheduler runs independent stages concurrently, with a default limit of four. Set `VERIFY_CONCURRENCY=1` to diagnose interference. The runner reserves exclusive slots for sensitive checks such as startup timing and package inspection. On failure, it stops scheduling new work and waits for active stages.

Record the commit, platform, Node version, cache state, shard and concurrency when comparing the `slowest stages` summary. Local unsharded timings and per-shard CI timings represent different workloads.

### Historical measurements

These measurements predate the current stage list. They document the original scheduling decisions.

- On 2026-11-04 a warm local run took 30.9 seconds. GitHub Actions runs `41823015856` and `41823597361` recorded 33 and 49 seconds for the verification step. The deep run `41823808483` used the earlier Node 22.16 matrix.
- On 2026-11-05 the same checkout measured 42.0 seconds serially and 24.6 seconds with the default concurrency, using the median of three runs each. In a separate probe, a synchronous PTY driver inflated a 0.7-second check to 17.7 seconds. Switching to asynchronous process helpers restored the 0.7-second reading.
