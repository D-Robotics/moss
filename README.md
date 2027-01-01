<h1 align="center">Moss</h1>

<p align="center"><strong>让编码 Agent 修改代码，用你指定的检查验收结果。</strong></p>

<p align="center">
  <a href="https://www.npmjs.com/package/@rdk-moss/agent"><img alt="npm 版本" src="https://img.shields.io/npm/v/@rdk-moss/agent.svg"></a>
  <a href="https://nodejs.org"><img alt="Node.js 22.19.0 及以上" src="https://img.shields.io/badge/node-%E2%89%A522.19.0-339933.svg"></a>
  <a href="LICENSE"><img alt="MIT 许可证" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> · <a href="#查看结果与恢复">任务恢复</a> · <a href="#连接设备">RDK / Linux</a> · <a href="#嵌入应用">SDK</a> · <a href="docs/README.md">文档</a> · <a href="README.en.md">English</a>
</p>

Moss 是一款跨平台编码 Agent。你可以在终端里读代码、改文件、跑测试，也可以把同一套工具和任务运行时嵌入自己的应用。需要上板验证时，Moss 还能通过 SSH 连接 RDK 或 Linux 设备。

在一个已有 `npm test` 脚本的项目里，你可以直接给出目标和验收条件。

```bash
moss goal "修复登录超时的回归，保留现有接口" --accept "npm test"
```

指定 `--accept` 后，模型改完代码可以交给 Moss 运行验收命令。测试失败时，Moss 可以在预算内继续修复并复测。如果报错被后续日志淹没，Moss 会尝试把报错位置和日志末尾一起交给修复回合。验收命令返回 `0` 且结果成功写入后，任务才会标记为 `PASS`。

## 快速开始

需要 **Node.js ≥ 22.19.0**。在一个可信的项目目录中安装并检查版本。

```bash
npm install -g @rdk-moss/agent@latest
moss --version
```

**先试一次，无需 API 密钥。** 下面的命令用模拟模型走一遍任务流程，实际运行本机的 `node --version`。

```bash
moss --mock goal "检查 Node.js 是否可用" --accept "node --version"
moss task status latest --json
```

检查成功时，任务状态里会有 `"phase": "accepted"` 和 `"status": "completed"`。这一步验证了本地验收路径。要让模型读懂代码并动手修改，请配置模型服务。

```bash
moss setup
moss --read-only -p "找到项目入口，说明如何运行测试"
```

运行 `moss` 进入交互界面。`/help` 查看快捷键，`/permissions` 查看权限，`/diff` 查看改动。默认 `full` 模式允许多数本地写入和命令执行。初次浏览陌生代码时建议保留 `--read-only`。

[安装与配置](docs/install.md) · [权限和数据范围](docs/safety.md) · [查看全部命令](docs/cli-reference.md)

## 选择执行方式

| 你的目标               | 入口                                                   | 结果                       |
| ---------------------- | ------------------------------------------------------ | -------------------------- |
| 边看边改，随时补充要求 | `moss`                                                 | 连续对话，可用 `Esc` 中断  |
| 把回答交给脚本         | `moss -p "总结改动" --output-format json`              | 一次请求的结构化结果       |
| 在同一任务中修复并复验 | `moss goal "修复构建" --accept "npm run build"`        | 任务裁决和修复历史         |
| 每次重试都从新会话开始 | `moss goal "修复构建" --until "npm run build" --max 5` | 最多五次尝试的外部检查结果 |
| 协调有依赖关系的步骤   | `moss goal --workflow plan.json`                       | 各步骤的状态和恢复记录     |

构建包含 **52 个内置工具**，其中有 **14 个设备工具**。当前会话能用哪些工具取决于配置、权限和任务类型。运行 `moss capabilities` 查看本机能力，或查阅[能力地图](docs/capabilities.md)。

## 查看结果与恢复

```bash
moss task status latest
moss task timeline latest
moss runs show latest
```

`task` 跟踪一个目标及其历次尝试。`runs` 记录每次运行的退出码、用量和相关文件。两者的 `latest` 各自取最近一条，排查多个任务时请按 ID 查询。

如果要求互相矛盾，或报告的缺陷无法复现，可以查看项目根目录下的 `SPEC-AUDIT.md`。Moss 会提示模型在这里记录证据和需要你决定的问题。

| 看到的结果 | 接下来做什么                                 |
| ---------- | -------------------------------------------- |
| `PASS`     | 查看实际执行的验收命令、结果和代码差异       |
| `FAIL`     | 从时间线定位失败检查，修复后继续验收         |
| `BLOCKED`  | 先排查缺失的命令、超时或待确认的写入         |
| 运行被中断 | 用 `moss goal --resume` 继续最近可恢复的任务 |

恢复通常先复验。工作区已经满足条件时，可以不再调用模型。修复通过后，摘要显示最终验收结果，时间线保留早先的失败记录。需要指定任务或修正验收命令时，见[中断与恢复](docs/cli-commands.md#中断与恢复)。

## 连接设备

先在环境中设置 `MOSS_DEVICE_PASSWORD`，再把地址和用户替换为你的设备信息。设备清单保存凭据变量名。

```bash
moss device add rdk-01 192.168.1.10 --user root --kind rdk --password-env MOSS_DEVICE_PASSWORD
moss device test rdk-01
```

连接测试只说明设备可达。验收板端性能时，还要在目标设备上运行当前部署并记录实测值。重新部署后需要重新测量。

[设备工具与审批](docs/capabilities.md#真实设备与机器人闭环) · [板端依赖](docs/rdk-board-deps.md) · [真机验收](docs/bench/device-bench.md)

## 嵌入应用

本机开发只需项目目录、模型服务与相应的执行权限。无需 Studio、设备或厂商账号。模型决定何时使用工具和结束回答。宿主可分别读取回答、实际操作和用户指定的检查结果。明确要求的检查可以用 `acceptance` 或 `acceptanceForIntent` 声明。

```bash
npm install @rdk-moss/agent
```

新产品可从 `@rdk-moss/agent` 导入 `createMossRuntime`，已有宿主可以继续使用 `MossAgent`。主线新增的接口请先用本地打包产物验证。

- [嵌入式运行时、接口清单与迁移指南](docs/embedded-runtime.md) · [最小可运行示例](examples/embedded-runtime.mjs)
- [让用户选择项目命令与增量传输的文件](docs/embedded-runtime.md#让用户选择命令和传输文件)
- [运行一次无界面的会话](examples/headless-run.mjs) · [注册工具并控制审批](examples/custom-tool-approval.mjs)
- [挂起和恢复工具调用](examples/tool-continuation.mjs) · [组合本地和设备验收](examples/joint-acceptance.mjs)
- [SDK 接入指南](docs/sdk-host-integration.md) · [验收协议](docs/studio-sdk-task-acceptance.md)

## 架构

**Agent Loop** 负责一次模型请求、工具调用和后续输入。**Task Runtime** 负责目标、修订、验收与恢复。模型结束回答后，任务仍可能需要验证或修复。

[从一次请求读懂运行时](docs/runtime.md) · [源码包结构](docs/design/2026-12-01-package-layout.md) · [扩展工具和能力](docs/capabilities.md#扩展能力)

## 支持矩阵

| 环境     | 支持范围                                                                            |
| -------- | ----------------------------------------------------------------------------------- |
| 操作系统 | Linux、macOS、Windows                                                               |
| 终端     | 兼容 TTY 默认全屏，部分终端回退到内联显示。Windows 或 `MOSS_NO_TUI=1` 使用 readline |
| 模型服务 | DeepSeek、Qwen、OpenAI、Anthropic、OpenAI 兼容服务和 D-Robotics 网关                |
| CI       | 三个平台使用 Node.js 22.19.0，Linux 另测 Node.js 24。Windows 跑受支持的子集         |

## 安全与隐私

任务和会话默认保存在本地。模型请求、Web、MCP 和配置的钩子可能向外部服务发送数据。请先检查项目和验收命令，再授予信任。

`--workspace-write` 限制 Moss 文件工具的写入范围。默认情况下，Shell 子进程仍拥有当前用户的权限。详见[安全与隐私](docs/safety.md)。

## 开发与验证

在 Moss 源码仓库根目录执行以下命令。

```bash
npm ci
npm run examples
npm run verify
```

`examples` 可单独运行离线 SDK 示例，完整验证也包含这些示例。真实模型、真机和其他平台需要分别验证。

[文档中心](docs/README.md) · [贡献约定](AGENTS.md) · [发布策略](docs/release-policy.md) · [变更记录](CHANGELOG.md) · [反馈问题](https://github.com/D-Robotics/moss/issues)

## License

[MIT](LICENSE) · [第三方组件声明](THIRD-PARTY-NOTICES.md)
