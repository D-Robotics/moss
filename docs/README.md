# Moss 文档

[中文首页](../README.md) · [English](../README.en.md) · [命令索引](cli-reference.md) · [能力地图](capabilities.md) · [问题反馈](https://github.com/D-Robotics/moss/issues)

第一次使用，从[安装与配置](install.md)开始。已有项目遇到问题，可以直接按下面的现象定位。

| 我现在想做什么           | 先试这条命令                     | 继续阅读                                                                        |
| ------------------------ | -------------------------------- | ------------------------------------------------------------------------------- |
| 安装后确认能否运行       | `moss --version`                 | [无需密钥的本地验收练习](install.md#离线检查)                                   |
| 模型连不上，检查配置     | `moss doctor`                    | [模型配置](install.md#配置模型服务) · [代理排查](install.md#代理与网络排查)     |
| 查本机能用的工具和扩展   | `moss capabilities`              | [能力地图](capabilities.md)                                                     |
| 找出任务卡在哪里         | `moss task status latest --json` | [查看任务](cli-commands.md#查看任务) · [中断与恢复](cli-commands.md#中断与恢复) |
| 分辨会话、任务和运行记录 | `moss runs show latest`          | [从一次请求读懂运行时](runtime.md)                                              |
| 核对项目能读写哪些内容   | 交互界面输入 `/permissions`      | [权限、沙箱与数据范围](safety.md)                                               |

## 命令与日常使用

[命令索引](cli-reference.md)适合查拼写、选项和环境变量。[逐命令说明](cli-commands.md)解释执行过程、退出码和恢复规则。安装版本与文档有差异时，用 `moss --help --all` 和 `moss <command> --help` 核对。

- **交互和脚本**　[单次请求与常驻进程](cli-commands.md#chat-与一次性请求) · [交互命令](cli-reference.md#交互命令) · [恢复与分叉对话](cli-commands.md#sessionsresume-与-fork)
- **执行任务**　[给目标设置验收条件](cli-commands.md#goal-与-task) · [每轮新建会话](cli-commands.md#loop) · [编排有依赖的步骤](cli-commands.md#workflow)
- **检查结果**　[查询和导出运行记录](cli-commands.md#runs) · [证据、部署与评审](cli-commands.md#artifacts-与-review)
- **扩展能力**　[Skills、MCP 和能力包](capabilities.md#扩展能力) · [Hooks](hooks.md) · [多工单协调](superagent.md)

## RDK 与 Linux 设备

1. [注册并测试 SSH 连接](cli-commands.md#device)，按[设备安全策略](safety.md#设备安全)检查审批范围。
2. [了解探针、持久 Shell、部署和同步](capabilities.md#真实设备与机器人闭环)，使用 RDK 时查阅[板端依赖](rdk-board-deps.md)。
3. [在目标设备上复测](bench/device-bench.md)，核对[设备证据与部署的关系](studio-sdk-task-acceptance.md#device-measurements)。

## SDK 集成

新产品从[统一运行时、公开接口和迁移步骤](embedded-runtime.md)开始，按指南安装本地打包产物并运行[最小示例](../examples/embedded-runtime.mjs)。

从 [SDK 接入指南](sdk-host-integration.md)选择宿主接口。公开导入路径为 `@rdk-moss/agent`，可在[离线示例](../examples/)中查看完整调用。

| 接入场景                     | 接口与示例                                                                                      |
| ---------------------------- | ----------------------------------------------------------------------------------------------- |
| 配置模型、注册工具和审批     | [无界面会话](../examples/headless-run.mjs) · [自定义审批](../examples/custom-tool-approval.mjs) |
| 等待用户或外部系统返回       | [工具挂起与继续](tool-continuation.md) · [跨请求恢复示例](../examples/tool-continuation.mjs)    |
| 在任务执行中处理用户纠正     | [输入投递与去重](sdk-durable-steering.md) · [任务修订与上下文](sdk-task-intent-revisions.md)    |
| 接管验收、处理提交期间的取消 | [验收协议](studio-sdk-task-acceptance.md) · [联合验收示例](../examples/joint-acceptance.mjs)    |

## 源码与维护

- **阅读代码**　[Agent Loop 与 Task Runtime](runtime.md) · [工作区与单包发布](design/2026-12-01-package-layout.md) · [规划期能力发现](capability-layer.md) · [SDK 公共导出](../src/index.ts)
- **提交改动**　[贡献约定](../AGENTS.md) · [从源码开发](install.md#从源码开发) · [CI 与验证设计](design/ci-and-verify.md)
- **核对版本**　[变更记录](../CHANGELOG.md) · [发布策略](release-policy.md) · [历史发布记录](release-history.md)

## 历史资料与阅读边界

以下内容保留了当时的设计、实验环境和取舍。旧目录名、工具数量和基准耗时可能已经改变。查当前命令请回到[命令索引](cli-reference.md)，查当前验证范围请看[发布策略](release-policy.md#当前验证层)。

- [设计决策](design/) · [实施计划](superpowers/plans/) · [早期 CLI 对照](cli-parity/)
- [调研和产品审计](research/) · [基准方法及历次结果](bench/)
