# Moss 文档

这里从“我要做什么”组织文档，而不是按代码目录或历史里程碑排列。中文 README 与 [English README](../README.en.md) 是产品入口；本页是细节文档索引。

如果文档与当前安装不一致，优先运行 `moss --help --all`、`moss <command> --help`、`moss config --help`、`moss config env` 和 `moss capabilities` 核对实际环境，并通过 [GitHub Issues](https://github.com/D-Robotics/moss/issues) 报告漂移。

## 从这里开始

| 目标                                   | 文档                               |
| -------------------------------------- | ---------------------------------- |
| 了解 Moss 能做什么、适合哪些场景       | [能力地图](capabilities.md)        |
| 安装、选择 provider、配置网关或代理    | [安装与配置](install.md)           |
| 找到命令、常用旗标和交互命令           | [命令与配置索引](cli-reference.md) |
| 理解某个命令的退出码、恢复和持久化语义 | [逐命令说明](cli-commands.md)      |
| 理解权限、shell、设备风险与出站请求    | [安全与隐私](safety.md)            |

## 任务、运行与自动化

| 主题                                        | 文档                                                       |
| ------------------------------------------- | ---------------------------------------------------------- |
| 目标、验收、证据、loop、workflow 与运行账本 | [能力地图：任务与运行](capabilities.md#任务验收与运行账本) |
| 逐命令的任务/运行语义                       | [逐命令说明](cli-commands.md)                              |
| 生命周期 hooks 与完成门 recipe              | [Hooks](hooks.md)                                          |
| 本地多工单协调与隔离 worker                 | [Super-agent](superagent.md)                               |
| 版本、tag 与发布证据口径                    | [发布策略](release-policy.md)                              |
| 历史版本证据                                | [历史发布记录](release-history.md)                         |

## 设备与机器人

| 主题                                    | 文档                                                                   |
| --------------------------------------- | ---------------------------------------------------------------------- |
| SSH 设备工具、fleet、风险分级和闭环边界 | [能力地图：真实设备与机器人闭环](capabilities.md#真实设备与机器人闭环) |
| 设备注册、连接与常用命令                | [命令与配置索引](cli-reference.md#设备与-mcp)                          |
| RDK Model Zoo 分支、推理接口与板端依赖  | [RDK 板端依赖](rdk-board-deps.md)                                      |
| 设备任务基准与真机验收口径              | [设备任务基准](bench/device-bench.md)                                  |

## 扩展与 SDK

| 主题                                              | 文档                                                      |
| ------------------------------------------------- | --------------------------------------------------------- |
| Skills、commands、agents、hooks、MCP 与本地能力包 | [能力地图：扩展能力](capabilities.md#扩展能力)            |
| Hooks 配置、事件、阻塞语义与技能 hooks            | [Hooks](hooks.md)                                         |
| 自定义工具、审批、宿主执行、设备端口与 MCP        | [SDK 宿主集成](sdk-host-integration.md)                   |
| 工具挂起、重启恢复和 durable 提问                 | [工具挂起与恢复](tool-continuation.md)                    |
| 可恢复的 steering 与消息投递回执                  | [Durable steering](sdk-durable-steering.md)               |
| 用户纠正、任务修订与 versioned context            | [Task intent revisions](sdk-task-intent-revisions.md)     |
| 验收裁决、持久化屏障与取消竞态                    | [Task acceptance protocol](studio-sdk-task-acceptance.md) |
| 可运行的离线嵌入示例                              | [`examples/`](../examples/)                               |

SDK 的公共入口是包根 `@rdk-moss/agent`，对应源码 [`src/index.ts`](../src/index.ts)。不要从内部 workspace 的私有路径建立新的公共依赖。

## 贡献与工程

| 主题                                 | 文档                                                       |
| ------------------------------------ | ---------------------------------------------------------- |
| 工作区规则、结构导航、验证与安全纪律 | [AGENTS.md](../AGENTS.md)                                  |
| 当前验证门和 CI 的覆盖边界           | [CI 与验证设计](design/ci-and-verify.md)                   |
| npm workspace 与单包发布结构         | [包结构设计](design/2026-12-01-package-layout.md)          |
| 规划期技能/MCP 能力发现              | [Capability layer](capability-layer.md)                    |
| 变更记录                             | [CHANGELOG](../CHANGELOG.md)                               |
| 问题与建议                           | [GitHub Issues](https://github.com/D-Robotics/moss/issues) |

开发检出中的最短验证路径：

```bash
npm ci
npm run verify
```

真实模型 benchmark、真机验收、发布打包与跨平台 deep workflow 是不同证据层；离线 `verify` 通过不代表这些外部路径已经执行。

## 历史资料与阅读边界

以下目录主要保存**有日期的决策、研究、审计或实施记录**，不是当前用户手册：

- [`research/`](research/)：调研、产品审计、实验与历史数据。
- [`superpowers/plans/`](superpowers/plans/)：实施计划和阶段验收记录。
- [`design/`](design/)：设计决策；其中部分文件同时包含后续实现现状，阅读时先看日期与状态。
- [`cli-parity/`](cli-parity/)：与历史版本 CLI 的对照材料。
- [`bench/`](bench/)：基准方法及有日期的结果；一次结果不是当前版本的普遍性能承诺。
- [`release-history.md`](release-history.md)：旧版本当时的发布证据，保留原始语境。

这些文件中的 `src/core/`、`src/tools/` 等旧目录、`test/*.spec.mjs`、工具数量、版本号或“当前”表述可能描述当时的树。当前代码采用 `packages/*/src/` workspace 布局；当前验证入口是 `npm run verify`，不存在旧的完整行为 spec 跑器。
