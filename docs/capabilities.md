# Moss 能力地图

[文档中心](README.md) · [命令索引](cli-reference.md) · [任务运行时](runtime.md) · [SDK 接入](sdk-host-integration.md)

工具和扩展会随模型配置、权限、已安装扩展和设备目标变化。先检查当前安装提供的能力。

```bash
moss capabilities
moss capabilities --json
moss capabilities --kind tools
```

## 能力总览

| 能力域       | 已提供的能力                                                                  | 主要入口                                   |
| ------------ | ----------------------------------------------------------------------------- | ------------------------------------------ |
| Agent loop   | 多轮模型/工具调用、流式输出、结构化工具结果、取消、预算、输出上限与空响应恢复 | TUI / REPL / headless / SDK                |
| 编码工具     | 文件读写与补丁、目录/代码搜索、shell、后台进程、Web、测试、诊断、评审         | 内置工具；`moss capabilities --kind tools` |
| 目标与验收   | 验收命令、任务契约、证据、验证、诊断、修复、复验与阻塞原因                    | `moss goal`、`/goal`、SDK task runtime     |
| 运行管理     | 统一运行账本、时间线、导出、汇总、实时跟随、暂停与续跑                        | `moss runs`、`moss task`                   |
| 会话与上下文 | 持久会话、搜索、导出、恢复、分叉、压缩、token/成本统计                        | `moss sessions`、`moss resume`、`/compact` |
| 子代理       | 前台/后台子代理、并行 fan-out、状态/停止/续跑、可选 worktree 隔离与补丁合并   | 子代理工具、`/agents`、`/tasks`            |
| 模型接入     | 多 provider、流式适配、推理档、故障分类与可配置 fallback                      | `moss setup`、`moss config`、`/model`      |
| 扩展         | Skills、MCP、自定义命令、文件定义子代理、hooks、本地能力包                    | `moss skill`、`moss mcp`、`moss plugins`   |
| 真实设备     | SSH 观测、持久 shell、文件、工作区同步、部署、风险审批、多机只读巡检          | `moss device`、设备工具、SDK 设备端口      |
| 宿主集成     | 自定义工具与审批、宿主 shell/验收执行、MCP、设备连接、工具挂起和 durable 提问 | `@rdk-moss/agent` SDK                      |

## 四种使用方式

| 使用方式       | 适合                       | 入口与特点                                                                                         |
| -------------- | -------------------------- | -------------------------------------------------------------------------------------------------- |
| 全屏 TUI       | 日常交互式编码、长任务观察 | `moss`；流式 transcript、审批、队列、搜索、键位管理与状态栏                                        |
| Readline REPL  | 轻量终端、兼容环境         | `MOSS_NO_TUI=1 moss`；保留斜杠命令与交互审批                                                       |
| Headless CLI   | 脚本、CI、自动化           | `moss -p` 可选 `--output-format json` 或 `--output-format stream-json`。有验收条件时用 `moss goal` |
| TypeScript SDK | 桌面应用、服务、自定义宿主 | `import { MossAgent } from '@rdk-moss/agent'`；同一内核与持久化契约                                |

全屏 TUI 依赖兼容的 TTY。矮终端、dumb 终端及部分 tmux/screen 配置会回退 inline 形态；Windows 使用 readline REPL。非交互自动化应显式使用 `-p` 或任务命令，不要依赖终端自动探测。

## 编码与工具

当前构建包含 **52 个内置工具**，按用途分为：

| 类别         | 代表能力                                                                                                                                |
| ------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| 阅读与修改   | `read_file`、`read_image`、`read_pdf`、`write_file`、`edit_file`、`multi_edit`、`move_file`、`apply_patch`                              |
| 发现与理解   | `list_directory`、`search_files`、`search_code`、`diagnostics`、`tool_search`                                                           |
| 执行         | `exec`、`run_tests`、`exec_background`、`exec_logs`、`exec_wait`、`exec_input`、`exec_stop`                                             |
| 计划与交互   | `todo_write`、`ask_user_question`、`exit_plan`                                                                                          |
| 外部信息     | `web_fetch`、`web_search`                                                                                                               |
| 子代理与评审 | `create_subagent`、`fan_out_subagents`、`subagent_resume`、`subagent_status`、`subagent_stop`、`merge_subagent_patch`、`review_changes` |
| 任务与证据   | `task_define`、`task_plan_update`、`record_evidence`、`record_failure`、`record_repair`、`task_acceptance`                              |
| 设备         | `device_probe`、`device_exec`、`device_sync`、`device_file_*`、`device_deploy` 及兼容探针                                               |

工具总数不等于每次模型请求都暴露相同数量的工具。任务工具组、子代理工具和设备工具会按运行上下文、配置与权限过滤；MCP 和 skill 相关工具还可以动态注册。新工具的 side-effect 元数据参与审批，名称本身不授予权限。

## 任务、验收与运行账本

### `goal`：带状态的可修复任务

```bash
moss goal "修复登录超时，并让登录测试通过" --accept "npm test -- login-timeout"
moss goal --resume
moss task resume <task_id> --max-repairs 2
```

`--accept` 指定验收命令。任务通过需要命令退出 `0` 且裁决成功提交。普通非零退出可以进入修复和复验。命令不可用或超时会阻塞任务，不消耗修复预算。

- `moss goal` 通过时退出 `0`，失败或阻塞退出 `1`，中断退出 `130`。
- 恢复时通常先复验。任务需要重新规划、用户有新输入或上次写入结果未知时，先处理这些情况。见[中断与恢复](cli-commands.md#中断与恢复)。
- 续跑时可以用 `--accept` 修正验收命令，历史记录保留原命令。
- 未指定命令时按任务契约评估结构化证据。本地 `tests_pass` 需要与任务修订和当前输入匹配的实测结果。见[验收依据](runtime.md#task-runtime-如何判定完成)。

### `loop`：每轮全新会话的外部检查闭环

```bash
moss goal "修复构建" --until "npm run build" --max 5
# 等价的独立入口
moss loop --until "npm run build" --max 5 "修复构建"
```

`--until` 每轮启动新的 headless 会话，将失败检查输出反馈给下一轮；支持尝试上限、间隔、文件变化等待与墙钟预算。它与 `goal --accept` 的任务内状态机不同，不要混用两者的恢复语义。

### Workflow：声明式依赖计划

```bash
moss goal --workflow plan.json
moss workflow status latest
moss workflow resume latest
```

每个步骤使用新的 headless 会话，失败只阻塞依赖它的下游。恢复会跳过已通过的步骤。如果中断时仍有 `running` 步骤，先核对实际效果，普通恢复不会直接重发。见[计划格式、预演与未决步骤处理](cli-commands.md#workflow)。

### 统一运行账本

```bash
moss runs
moss runs show latest
moss runs --kind task --since 7d
moss runs summary --by model
moss runs export latest > run.md
moss runs follow --timeout 10m
```

task、loop、workflow、superagent 和 headless chat 共用 `.moss/runs/` 账本。记录包含状态、退出码、目标、模型、用量、停止原因、下一步和相关工件。普通交互式聊天不是一条自主运行记录。

`moss artifacts` 离线读取任务契约、证据、部署、验收、设备和失败记录，不需要模型配置。`moss review check` 则读取独立评审账本：退出 `0` 通过、`1` 有未解决问题、`2` 没有可用评审或 verdict 未知。

## 会话、上下文与子代理

- **会话**：`moss sessions list/search/export`、`moss resume --last`、`moss fork`；SDK 支持按消息边界 fork 和读取真实会话树。
- **上下文**：自动/手动压缩、工具输出截断与落盘、上下文窗口保护；`/context` 和 `/compact` 提供交互入口。
- **检查点**：`/rewind [seq]` 恢复文件并回滚对应对话；shell、子代理或后台任务造成的外部副作用不因此被撤销。
- **显式项目记忆**：`moss remember "<fact>"` / `/remember` 预览后写入 `AGENTS.md`；不是自动跨会话记忆系统。
- **子代理**：支持独立上下文、并行 fan-out、后台状态、停止与续跑；写类子代理可在独立 worktree 工作，再通过补丁合并。
- **实时纠正**：运行中输入可 steering 或排队；具体可用性取决于当前回合与界面。SDK 另有 durable inbox 和任务修订协议。

## 模型与配置

| Provider 预设       | 说明                                                 |
| ------------------- | ---------------------------------------------------- |
| `deepseek`          | DeepSeek API                                         |
| `qwen`              | 阿里云 DashScope 的 OpenAI 兼容接口                  |
| `openai`            | OpenAI API                                           |
| `anthropic`         | Anthropic API                                        |
| `openai-compatible` | 自定义兼容网关，由配置提供模型、baseUrl 与密钥变量名 |
| `d-robotics`        | D-Robotics 网关预设                                  |

模型设置使用 `moss setup` 或 `moss config set`。不要用 `MOSS_MODEL`、`MOSS_PROVIDER`、`MOSS_BASE_URL`、`MOSS_API_KEY` 代替配置；这些变量会被忽略。单次运行可使用 `--model`、`--provider`、`--base-url` 覆盖。

`/model` 切换会话模型，`/thinking` 查看或设置推理档，`/session` 和 `moss runs summary` 查看 token 与可计算费用。只有存在费率配置或已知价格时才估算费用，不凭空生成成本。

## 扩展能力

| 扩展           | 用途与位置                                                  | 管理入口                                                         |
| -------------- | ----------------------------------------------------------- | ---------------------------------------------------------------- |
| Skills         | `SKILL.md` 渐进披露；用户或项目 `.moss/skills/`             | `moss skill create/list/validate/install/update/lock`、`/skills` |
| MCP 客户端     | stdio 与 streamable HTTP；工具懒加载、资源与 prompt         | `moss mcp add/list/remove/test`、`/mcp`                          |
| 自定义命令     | `.moss/commands/<name>.md`，可复用 prompt 模板              | 会话内 `/<name>`                                                 |
| 文件定义子代理 | `.moss/agents/*.md`；兼容 `.claude/agents/*.md`             | `/agents`、子代理工具                                            |
| Hooks          | 在工具、会话、压缩和停止等生命周期执行命令或 HTTP handler   | `hooks` 配置、`/hooks`；见 [Hooks](hooks.md)                     |
| 本地能力包     | 一次安装/校验/撤回 skills、commands、agents、hooks 与 MCP   | `moss plugins validate/install/list/remove`                      |
| 项目规则       | `AGENTS.md` 与 `.moss/rules/*.md`，支持 always/globs/manual | `/rules`、`moss rules list`                                      |
| Persona        | `.moss/soul.md` 或全局 soul 配置                            | 配置与提示词装配                                                 |

选择 RDK 目标或显式配置文档服务后，Moss 会按需连接 `rdk-docs` MCP，查询官方手册。没有设备也可以用 `moss config set rdkDocs true` 启用它。可用 `MOSS_NO_RDK_DOCS=1` 或 `rdkDocs: false` 关闭。项目 hooks、项目 stdio MCP、写类 agents 和插件受工作区信任控制。本地能力包不是托管插件市场。

规划期能力发现是另一层机制：它从目标和 skill/MCP 描述中选出少量相关候选，不替模型决定执行，也不绕过审批。实现与验证见 [Capability layer](capability-layer.md)。

## 真实设备与机器人闭环

当前有 **14 个设备工具**，包含通用探针和为旧 transcript/SDK 保留的兼容探针。

| 类别       | 能力                                                                                       |
| ---------- | ------------------------------------------------------------------------------------------ |
| 只读观测   | `device_probe`：info、processes、resources、temperature、network、cameras、robotics_status |
| 文件读取   | `device_file_read`、`device_file_list`                                                     |
| 执行与变更 | `device_exec`、`device_sync`、`device_file_write`、`device_deploy`                         |
| 多机巡检   | `moss device fleet <probe> --devices <ids>`，有限并发、逐台结果；不写设备                  |
| 证据与验收 | 设备观测进入 evidence；部署/运行结果可进入任务验收与时间线                                 |

```bash
moss device add rdk-01 192.168.1.10 \
  --user root --kind rdk --password-env MOSS_DEVICE_PASSWORD
moss device test rdk-01
moss device fleet info --devices rdk-01,rdk-02
```

`device_exec` 默认使用每设备一个持久 shell，保留 `cd`、`export` 和 `source` 状态；超时后重建。`device_sync` 将本地工作区做增量 tar 同步到明确的远端目录，再由 `device_exec` 运行板端命令。

设备操作分为 readonly、reversible、sensitive 和 destructive 风险层。敏感读取与毁灭性操作需要显式信任、匹配规则或交互确认；非交互环境无法确认时拒绝。deny 规则始终优先。完整边界见[安全与隐私](safety.md)。

SDK 宿主可以逐次解析设备目标、提供自己的 `DeviceConnection`，并交接宿主已经完成的设备审批。这支持多账号、中继传输和每设备资源锁，而不要求宿主复刻 CLI 的 SSH 注册表。见 [SDK 宿主集成](sdk-host-integration.md)。

## SDK 与可运行示例

公共导入路径是 `@rdk-moss/agent`；仓库示例在构建后直接从 `../dist/index.js` 导入。示例使用 scripted provider，不需要真实 API key。

| 示例                                                               | 演示内容                                         |
| ------------------------------------------------------------------ | ------------------------------------------------ |
| [`headless-run.mjs`](../examples/headless-run.mjs)                 | 自定义工具、流式事件与 headless agent            |
| [`repl-host.mjs`](../examples/repl-host.mjs)                       | 同一 session key 的多轮会话                      |
| [`custom-tool-approval.mjs`](../examples/custom-tool-approval.mjs) | 自定义写/毁灭性工具与宿主审批审计                |
| [`skill-catalog.mjs`](../examples/skill-catalog.mjs)               | 宿主提供 skill catalog，核心注册并加载 skill     |
| [`tool-continuation.mjs`](../examples/tool-continuation.mjs)       | 工具挂起、进程重启、恢复、去重与不重放已完成工具 |
| [`joint-acceptance.mjs`](../examples/joint-acceptance.mjs)         | 宿主联合验收，使用真实本地命令与离线设备输入     |

```bash
npm run build
npm run examples
```

额外协议文档：[工具挂起与恢复](tool-continuation.md)、[durable steering](sdk-durable-steering.md)、[任务修订](sdk-task-intent-revisions.md)、[验收持久化](studio-sdk-task-acceptance.md)。`src/index.ts` 的公共导出面受版本策略约束；内部包路径不是独立的稳定公共 API。

## 当前边界

- **离线验证不等于模型质量证明。** `npm run verify` 验证静态规范、构建、CLI smoke、离线示例和注册探针；真实模型与真机需要各自 benchmark/验收。
- **Shell 默认没有操作系统沙箱。** `workspace-write` 的文件工具边界不能约束任意子进程；可选 OS sandbox 只覆盖 macOS seatbelt / Linux bubblewrap 的本地 exec 路径。
- **Worktree 隔离不是安全沙箱。** 它避免并发编辑，不阻止进程访问系统资源。
- **回滚有范围。** `/rewind` 不回滚 shell、外部服务、设备或其他进程的副作用。
- **设备知识不等于设备能力。** rdk-docs 提供文档检索，不证明相机、ROS、NPU 或具体板型在当前环境可用。
- **外部服务有独立数据边界。** 模型、Web、MCP、Jev 和用户配置的 webhook 可能发送数据；按[安全与隐私](safety.md)逐项配置。
