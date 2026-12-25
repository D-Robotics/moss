# 设备任务基准 / Device task bench

Board-task success rate for Moss. Results go to `bench/results/` and are not committed. A row passes only when Moss's verdict passes and an independent probe matches recorded evidence. `falseSuccess` is reported separately and does not count as a pass.

Schema: `summary.json` has `schemaVersion: 1`. Compare `successRate`, `core.successRate`, `falseSuccess`, and `repeat.mean` / `repeat.spread` across rounds.

## 模拟 / Simulated

No model and no device. The scripted oracle drives Task OS and the same acceptance command a live run uses:

```bash
npm run bench:device -- --dry
npm run bench:device -- --dry --repeat 3
npm run bench:device -- --dry --task report-identity
```

For a comparison across tool versions, add `--neutral` to select the six tasks that used to name a particular device probe. This changes only the prompt. Task IDs, setup, independent checks, evidence and cleanup still come from the original JSON files. Use separate labels for each build and prompt set, for example `npm run bench:device -- --dry --neutral --label neutral-dry`. Dry results exercise the harness and provide no board evidence.

In-process SSH, still on this machine. Needs a moss config (see below) and does not need the RDK:

```bash
npm run bench:device -- --target sim --sim-camera --sim-ros
npm run bench:device -- --target sim --model <id> --base-url <url>
```

`--sim-camera` and `--sim-ros` score the camera and ROS2 tasks instead of skipping them.

## 真机 / Real board

The password is read at run time from `RDK_S600_PASSWORD` (or `MOSS_DEVICE_PASSWORD`, or `MOSS_DEVICE_KEY`). It is never printed, logged, or written into the summary.

```bash
export MOSS_DEVICE_HOST=rdk-sandbox.d-robotics.cc
export MOSS_DEVICE_PORT=40018
export MOSS_DEVICE_USER=root
export MOSS_DEVICE_KIND=rdk
export RDK_S600_PASSWORD
npm run bench:device -- --target real
```

SSH options the bench expects on the device: `StrictHostKeyChecking=no`, `UserKnownHostsFile=/dev/null`. The runner does not reboot, reflash, change passwords, or edit SSH or network configuration. Every mutating task runs its cleanup.

## 模型配置 / Model config

Live runs resolve the model the same way the `moss` CLI does:

| Input                                         | Role                                                                                          |
| --------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `MOSS_CONFIG_DIR`                             | directory containing `config.json` (default `~/.config/moss`, or `%APPDATA%\moss` on Windows) |
| `MOSS_CONFIG_FILE` or `MOSS_CONFIG_PATH`      | explicit config file                                                                          |
| `XDG_CONFIG_HOME`                             | POSIX config root when `MOSS_CONFIG_DIR` is unset                                             |
| `--model`, `--base-url`                       | override the config file                                                                      |
| `apiKey`, `model`, `baseUrl` inside that file | what the CLI actually loads                                                                   |

These environment variables are ignored, matching the CLI: `MOSS_API_KEY`, `MOSS_MODEL`, `MOSS_BASE_URL`, `OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, `ANTHROPIC_API_KEY`.

Optional cost: `MOSS_BENCH_USD_PER_MILLION_TOKENS`. `moss task run` prints an `llm_usage` JSON line when the agent reports tokens.

## 指标 / Metrics

- `successRate` = passes / (passes + fails + falseSuccess). Skips are excluded.
- `core.successRate` uses a fixed denominator: tasks that need only SSH, coreutils, and python3 (`report-identity`, `python-program`, `localhost-port`, `rollback-state`). A core skip counts as a miss.
- `optional.successRate` excludes skips (camera, ROS2, gcc, dpkg, systemd, procfs probes).
- `meta.board` records `model`, `os`, and `kernel`.
- `repeat.mean` and `repeat.spread` are the mean and population standard deviation of the per-run success rates (`--repeat N`).
- Exit 0 when every scored row passed. Exit 1 when any row failed or is `falseSuccess`. Exit 2 when the live target has no moss config.

Approvals stay pluggable: `MOSS_DEVICE_BENCH_APPROVAL=full` (default), `inherit`, or `manual`.

`inherit` 让子进程以 full 模式运行，并且不设置 `MOSS_DEVICE_TRUST`。汇总里的 `meta.devicePolicy` 来自 `src/safety/device-risk.ts`：只读和可逆样本 `autoAllow: true`；毁灭性（`reboot`）和敏感读取（`cat /etc/shadow`）不是。headless moss 会拒绝这两档。`full` 用同一交互模式，同样不授予设备信任。`manual` 会询问，headless 下等于拒绝。

`inherit` runs the child in full mode and does not set `MOSS_DEVICE_TRUST`. The summary then includes `meta.devicePolicy` from `src/safety/device-risk.ts`: readonly and reversible samples are `autoAllow: true`; destructive (`reboot`) and sensitive (`cat /etc/shadow`) are not. Headless moss denies those tiers. `full` uses the same interaction mode and also does not grant device trust. `manual` prompts, which headless moss denies.

## 任务覆盖（16 个）

| 维度             | 任务                                                                                            |
| ---------------- | ----------------------------------------------------------------------------------------------- |
| 系统巡检（只读） | report-identity · report-network · report-processes · report-resources                          |
| 变更与回滚       | c-program · python-program · install-local-deb · rollback-state · systemd-oneshot               |
| 网络             | localhost-port（127.0.0.1 监听 + token 应答）                                                   |
| ROS2             | ros2-pubsub（topic 发布/回读；setup 用括号技巧 pkill 清残留 publisher）                         |
| NPU 推理         | bpu-inference（板上 HBDK3 BPU 自测）· bpu-perf（hrt_model_exec perf 延迟/FPS）                  |
| TROS AI 节点     | tros-dnn-bench（dnn_benchmark_example 吞吐）· tros-classify-image（MobileNetV2 图像分类全管线） |
| 相机             | camera-presence（无 `/dev/video*` 时 SKIP）                                                     |

真机参考（RDK X5，Ubuntu 22.04，2026-11）：**15/15 = 100%**（falseSuccess=0，camera SKIP）。NPU 基线：HBDK3 2K 模型 hrt perf 2 线程 200 帧 ≈ 44ms / 45FPS；TROS MobileNetV2 ≈ 520-600 FPS / 1.6-1.8ms 预测延迟。

注意：同一块板不要并发跑两个 bench（互相干扰会产生假失败）；板上若有残留的 `ros2 topic pub` 进程，ros2-pubsub 的 setup 会在开跑前清理它们。
