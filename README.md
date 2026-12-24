# Moss

**一个可嵌入、可验证、能连接真实设备的 coding agent harness。**

Moss 把模型、工具、上下文、权限、会话和任务运行时组合成一个跨平台 Agent 内核。你既可以在终端里直接使用，也可以通过 SDK 把它嵌入自己的应用；对于需要明确完成条件的任务，还可以让外部验收命令而不是模型自述决定 `PASS`。

[![npm](https://img.shields.io/npm/v/@rdk-moss/agent.svg)](https://www.npmjs.com/package/@rdk-moss/agent)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.19.0-339933.svg)](https://nodejs.org)
[![Platforms](https://img.shields.io/badge/Linux%20%7C%20macOS%20%7C%20Windows-supported-lightgrey.svg)](#支持矩阵)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[快速开始](#快速开始) · [能力地图](docs/capabilities.md) · [文档中心](docs/README.md) · [English](README.en.md)

## 核心能力

| 能力               | 说明                                                                                                   |
| ------------------ | ------------------------------------------------------------------------------------------------------ |
| **可验证执行**     | 用 `--accept` 指定验收命令；任务经过计划、执行、验证、诊断与修复，只有真实裁决能产生 `PASS`。          |
| **完整编码工具链** | 52 个内置工具覆盖文件、补丁、搜索、shell、后台进程、测试、诊断、Web、评审与任务记录。                  |
| **真实设备闭环**   | 14 个设备工具通过 SSH 连接 RDK / Linux，支持观测、同步、执行、部署和证据记录；fleet 提供多机只读巡检。 |
| **长任务与恢复**   | 统一任务状态机、运行账本、失败/修复记录、暂停续跑、上下文压缩、会话搜索与分叉。                        |
| **四种使用方式**   | 全屏 TUI、readline REPL、headless CLI 和 TypeScript SDK 共享同一套 Agent 与任务语义。                  |
| **可扩展**         | MCP、skills、自定义斜杠命令、文件定义子代理、生命周期 hooks 和本地能力包。                             |
| **可嵌入、可接管** | 宿主可提供模型、工具、审批策略、命令执行器、设备目标与连接，以及可持久恢复的工具挂起。                 |

查看当前环境实际加载的工具、技能、命令、子代理、hooks、MCP 和设备：

```bash
moss capabilities
moss capabilities --json
```

## 快速开始

前提：**Node.js ≥ 22.19.0**。

```bash
npm install -g @rdk-moss/agent@latest
moss setup
```

进入一个项目并启动交互界面：

```bash
cd your-project
moss init   # 可选：检测项目入口，生成最小 AGENTS.md
moss
```

`moss setup` 配置模型服务商、模型和凭据。已有配置时可以直接提问：

```bash
moss "总结这个仓库的架构，并指出启动入口"
```

运行第一个带外部验收的目标：

```bash
moss goal "创建 hello.txt，内容为 MOSS_OK" \
  --accept "grep -qx MOSS_OK hello.txt"

moss runs show latest
moss task status latest --json
```

验收命令退出 `0` 才会让任务通过。失败或阻塞返回非零状态并保留下一步信息；被中断的目标可以续跑：

```bash
moss goal --resume
# 或指定任务，并在需要时修正验收命令
moss task resume <task_id> --accept "grep -qx MOSS_OK hello.txt"
```

安装排错、其他 provider、自定义 OpenAI 兼容网关、代理和卸载见[安装与配置](docs/install.md)。

## 从目标到可验证结果

普通聊天适合探索、阅读和即时修改；`moss goal` 适合“必须满足某个外部条件才算完成”的工作。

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
                    Failed / Blocked，保留原因与续跑入口
```

- 有 `--accept` 时，命令裁决优先于任务契约裁决；模型文字不能替代命令结果。
- 没有验收命令时，可使用任务契约与结构化证据；缺少证据不等于完成。
- 验收命令不可用或超时会被标成阻塞，不与普通验收失败混为一谈。
- 任务、证据、部署、验收和运行记录保存在工作区 `.moss/`，可用 CLI 离线读取或交给 SDK 宿主处理。

## 常见工作流

| 场景                       | 命令                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------ |
| 交互式编码                 | `moss`                                                                               |
| 单次提问 / 管道            | `moss -p "检查这个项目" --output-format json`                                        |
| 跑到验收命令通过           | `moss goal "修复失败测试" --accept "npm test"`                                       |
| 每轮全新会话的闭环         | `moss goal "修复失败测试" --until "npm test"`                                        |
| 执行有依赖关系的 JSON 计划 | `moss goal --workflow plan.json`                                                     |
| 查看、导出和汇总运行       | `moss runs show latest` · `moss runs export latest` · `moss runs summary --by model` |
| 查看任务与闭环工件         | `moss task timeline latest` · `moss artifacts evidence`                              |
| 独立评审与 CI 门禁         | `moss review list` · `moss review check --json`                                      |

### 连接 RDK / Linux 设备

设备凭据只保存为环境变量引用。先设置对应的密码或密钥环境变量，再注册设备：

```bash
moss device add rdk-01 192.168.1.10 \
  --user root --kind rdk --password-env MOSS_DEVICE_PASSWORD
moss device test rdk-01
moss device fleet resources --devices rdk-01,rdk-02 --concurrency 4
```

之后可以在对话或目标中要求 Moss 观测设备、同步工作区、执行命令、部署并记录证据。敏感读取和毁灭性设备操作有独立审批边界；fleet 只做只读巡检。详见[设备能力与边界](docs/capabilities.md#真实设备与机器人闭环)和[RDK 板端依赖](docs/rdk-board-deps.md)。

### 嵌入自己的应用

包根导出 `MossAgent`、provider、会话存储、任务运行时、工具、MCP 和设备接口。`examples/` 提供离线可运行的嵌入示例。在源码检出中构建并运行：

```bash
npm run examples
node examples/headless-run.mjs
node examples/tool-continuation.mjs
```

自定义工具、审批、宿主命令执行、设备连接、MCP 和 durable tool continuation 见[SDK 宿主集成](docs/sdk-host-integration.md)。

## 架构

用户只安装一个 `@rdk-moss/agent` 包；内部 workspace 包随主包打包，不要求分别安装。

| 层           | 位置                                                  | 职责                                          |
| ------------ | ----------------------------------------------------- | --------------------------------------------- |
| 交互与装配   | `src/cli/`、`src/index.ts`                            | TUI / REPL / headless、配置和 SDK 公共出口    |
| Agent 产品层 | `packages/core/src/`                                  | loop、任务、会话、子代理、skills、MCP、完成门 |
| 工具         | `packages/tools/src/`                                 | 内置编码、任务、评审和设备等工具              |
| 设备与上下文 | `packages/device/src/`、`packages/context/src/`       | SSH 连接与部署；压缩、token 和输出管理        |
| 模型接入     | `packages/ai/src/`                                    | provider 预设、HTTP 传输、流式适配和错误分类  |
| 共享基础     | `packages/contracts/src/`、`packages/foundation/src/` | 契约、错误、日志、安全与通用工具              |

依赖方向由 workspace 边界和 ESLint 共同约束。更详细的包划分见[包结构说明](docs/design/2026-12-01-package-layout.md)。

## 支持矩阵

| 维度     | 当前支持                                                                                                     |
| -------- | ------------------------------------------------------------------------------------------------------------ |
| Node.js  | ≥ 22.19.0                                                                                                    |
| 操作系统 | Linux、macOS、Windows                                                                                        |
| Provider | DeepSeek、Qwen、OpenAI、Anthropic、OpenAI-compatible；另提供 D-Robotics 网关预设                             |
| 交互面   | TTY 默认全屏 TUI，兼容场景回退 inline；`MOSS_NO_TUI=1` / Windows 使用 readline REPL；脚本与 CI 使用 headless |
| 验证矩阵 | Linux Node 22.19 快速门；夜间/tag 覆盖三平台 Node 22.19 与 Linux Node 24，Windows 跑支持的子集               |

未列出的 Node 版本、provider 协议或终端组合不代表已经验证。真实模型效果和真机能力需要相应环境下的额外验收，不能由离线构建门替代。

## 文档

| 主题               | 入口                                                                                                                                    |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| 文档总览与能力地图 | [文档中心](docs/README.md) · [能力地图](docs/capabilities.md)                                                                           |
| 安装、命令与交互   | [安装与配置](docs/install.md) · [命令索引](docs/cli-reference.md) · [逐命令说明](docs/cli-commands.md)                                  |
| 扩展与自动化       | [Hooks](docs/hooks.md) · [Super-agent](docs/superagent.md)                                                                              |
| SDK 与宿主协议     | [宿主集成](docs/sdk-host-integration.md) · [工具挂起与恢复](docs/tool-continuation.md)                                                  |
| 设备与机器人       | [设备能力](docs/capabilities.md#真实设备与机器人闭环) · [RDK 板端依赖](docs/rdk-board-deps.md) · [设备基准](docs/bench/device-bench.md) |
| 安全、版本与变更   | [安全与隐私](docs/safety.md) · [发布策略](docs/release-policy.md) · [CHANGELOG](CHANGELOG.md)                                           |

`docs/research/`、`docs/superpowers/plans/`、`docs/design/` 和 `docs/cli-parity/` 主要保存有日期的研究、方案与设计记录；其中的旧命令、目录或数字不代表当前产品面。

## 开发与验证

```bash
git clone https://github.com/D-Robotics/moss.git
cd moss
npm ci
npm run verify
```

常用命令：

```bash
npm run check         # Prettier + ESLint + TypeScript
npm run verify:quick  # static + smoke
npm run examples      # 离线 SDK 示例
npm run bench         # 需要模型配置的能力基准，不属于离线验证门
```

仓库约定见 [AGENTS.md](AGENTS.md)，发布证据口径见[发布策略](docs/release-policy.md)。问题与建议请提交到 [GitHub Issues](https://github.com/D-Robotics/moss/issues)。

## 安全与隐私

- 默认 `full` 表示减少普通写操作的逐次询问，不代表关闭 deny 规则、本机硬拦截或设备风险检查。
- `--read-only` 是压过其他模式的只读上限；`workspace-write` 只约束 Moss 自己的文件工具，默认不是 shell 的操作系统沙箱。
- Provider 凭据可由 setup 保存到用户配置，也可通过环境变量或 `.env` 提供；设备清单只保存凭据引用。不要把真实密钥写入日志或提交到仓库。
- Moss 不要求 Moss 账号，任务和会话默认保存在本地；模型请求和 Web/MCP 集成可能访问外部服务。Jev 判定默认关闭，显式配置服务后才会发送判定请求。具体范围与关闭方式见[安全与隐私](docs/safety.md)。

## License

Moss 使用 [MIT License](LICENSE)。第三方组件声明见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
