# 命令与配置索引

[文档中心](README.md) · [结果与评审](#结果工件与评审) · [设备与 MCP](#设备与-mcp) · [全局旗标](#常用全局旗标) · [交互命令](#交互命令) · [配置](#配置与环境变量)

查具体参数时使用当前安装的帮助。关于退出码、任务接续和运行记录，参见[逐命令说明](cli-commands.md)。

```bash
moss --help
moss --help --all
moss <command> --help
moss capabilities
```

## 开始与运行

| 命令                                                                                         | 用途                                                                                 |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `moss` 或 `moss "prompt"`                                                                    | 打开交互界面，或执行一次自然语言请求；管道输入也可使用                               |
| `moss setup`                                                                                 | 配置 provider、模型和 API key                                                        |
| `moss init [--dry-run] [--json]`                                                             | 无模型检测项目入口，按需写最小 `AGENTS.md`，打印下一条验证式运行                     |
| `moss goal "<intent>" [--accept "<cmd>"]`                                                    | 运行可验收任务；`--resume [<id>]` 续跑；`moss run` 是兼容别名                        |
| `moss goal "<intent>" --until "<cmd>"`                                                       | 进入每轮全新会话的 run → check → fix 闭环                                            |
| `moss goal --workflow <plan.json>`                                                           | 从同一 goal 入口运行声明式计划                                                       |
| `moss task run` / `moss task resume` / `moss task verify`                                    | 启动、恢复或复验指定任务。见[中断与恢复](cli-commands.md#中断与恢复)                 |
| `moss task list` / `moss task status` / `moss task timeline`                                 | 无需模型的本地查询。status 和 timeline 支持 `latest` 和 `--json`                     |
| `moss loop --until "<cmd>" "<prompt>"`                                                       | 独立 loop 入口；支持 `list/show/follow/prune` 离线读取与清理                         |
| `moss workflow run` / `moss workflow resume` / `moss workflow status` / `moss workflow list` | 依赖与失败隔离。核实中断步骤可重试后用 `resume <runId> --retry-running=<id[,id...]>` |
| `moss superagent init` / `submit` / `work` / `status`                                        | 可选本地工单协调与隔离 worker；完整控制命令见其 `--help`                             |

## 结果、工件与评审

| 命令                                                                                                                        | 用途                                                                                 |
| --------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `moss runs list` / `show` / `export` / `follow` / `summary` / `prune`                                                       | 统一运行账本：list/show 查询，export 导出，follow 实时跟随，summary 汇总，prune 清理 |
| `moss runs summary [--since 7d] [--by day\|week\|model] [--json]`                                                           | 按日、ISO 周或模型汇总运行次数、通过率、token 与可计算费用                           |
| `moss runs export [<id>\|latest] [--format md\|json] [--out <file\|->]`                                                     | 导出单条或合并报告；`--out=-` 写 stdout，文件路径限制在工作区内                      |
| `moss task status [<id>\|latest] [--json]`                                                                                  | 任务快照、当前阶段、失败原因、是否可恢复与验收命令                                   |
| `moss artifacts [contracts\|list\|tasks\|snapshots\|history\|evidence\|deployments\|acceptance\|device\|failures] [--json]` | 无模型读取闭环工件；`moss tasks …` 是旧别名                                          |
| `moss review list [--limit N] [--json]`                                                                                     | 查看独立评审记录，schema 为 `moss_review_list.v1`                                    |
| `moss review check [--json]`                                                                                                | 将最新评审作为 CI 门禁：0 通过、1 有未解决问题、2 无评审或未知                       |
| `moss capabilities [--json] [--kind <section>]`                                                                             | 查看工具、命令、技能、子代理、hooks、MCP 和设备；schema 为 `moss_capabilities.v1`    |

## 设备与 MCP

| 命令                                                                     | 用途                                                                              |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------- |
| `moss device add` / `list` / `remove` / `test` / `fleet`                 | 注册设备、查看清单、删除、真实连接测试和多机只读巡检                              |
| `moss device add <id> <host> --user <u> --kind rdk --password-env <var>` | 注册 RDK；只保存凭据变量引用，不保存密码值                                        |
| `moss device fleet <probe> --devices <ids> [--concurrency N]`            | 并行执行 info/processes/resources/temperature/robotics/network/cameras 等只读探针 |
| `moss mcp add` / `list` / `remove` / `test`                              | 管理 stdio 或 streamable HTTP MCP 服务器并做真实连接检查                          |
| `moss mcp add <name> <command> [args…]`                                  | 注册 stdio MCP；HTTP 形式与 `--header` 见 `moss mcp --help`                       |

`moss mcp list --json` 输出 `moss_mcp_list.v1`；`moss device list --json` 输出 `moss_devices_list.v1`。

通用 Linux 目标的持久 SSH 会话不会自动加载 ROS。选用 `--kind rdk` 注册的目标，或设置 `MOSS_DEVICE_HOST` 和 `MOSS_DEVICE_KIND=rdk` 后，持久会话首次启动时会尝试加载板端 ROS 环境。成功加载时首条命令结果会标明 `ROS_ENV_SOURCED` 和实际路径。

内置 rdk-docs MCP 在当前目标为 RDK、启用 `moss config set rdkDocs true` 或明确指定 `rdkDocs.package` / `MOSS_RDK_DOCS_PACKAGE` 时注册。服务在首次调用工具、读取资源或查询提示词时启动。普通对话、查看 `/mcp` 和退出都不会启动它。用 `moss mcp test rdk-docs` 可主动检查连接。设置 `MOSS_NO_RDK_DOCS=1` 或 `rdkDocs: false` 可关闭内置服务。同名的用户配置仍按用户服务器的方式连接。

读写代码、搜索仓库、运行命令和测试仍可直接调用。`tool_search` 按需加载网页（`web`）、图片和 PDF（`media`）、后台进程管理（`background`）、代码审查（`review`）和清单（`checklist`）。启用自动审查时直接提供 `review_changes`。分组在本次运行内有效。后台命令启动后，当前会话可直接查看日志和停止进程。实际可用的工具仍受权限、宿主和模型窗口限制。

## 扩展、规则与会话

| 命令                                                                      | 用途                                                   |
| ------------------------------------------------------------------------- | ------------------------------------------------------ |
| `moss skill create` / `list` / `validate` / `install` / `update` / `lock` | 创建、校验、安装、升级与锁定技能                       |
| `moss plugins validate` / `install` / `list` / `remove`                   | 校验和管理本地能力包；不提供托管市场                   |
| `moss rules list [--json]`                                                | 查看 `AGENTS.md` / `.moss/rules/*.md` 等规则及激活方式 |
| `moss remember "<fact>" [--dry-run]`                                      | 预览后向项目 `AGENTS.md` 显式追加事实；不自动写记忆    |
| `moss sessions list` / `delete` / `search` / `export`                     | 管理已保存会话；list/search/export 提供 JSON 契约      |
| `moss resume [--last]` / `moss fork [--last]`                             | 恢复或分叉会话                                         |
| `moss config show` / `env` / `init` / `set` / `unset` / `validate`        | 读写和校验配置；`moss config --help` 是配置键参考      |
| `moss trust list [--json]` / `moss trust remove`                          | 查看或移除工作区信任                                   |
| `moss auth status [--json]` / `moss auth logout`                          | 查看已存 API key 状态或删除 key                        |
| `moss doctor [--json]`                                                    | 检查配置、凭据、工作区与运行时；`moss status` 是旧别名 |
| `moss update [--json]`                                                    | 只打印升级命令，不执行升级                             |
| `moss uninstall [--json]`                                                 | 只打印卸载和本地数据路径，不自动删除                   |

常用 JSON schema：`moss_skill_list.v1`、`moss_skill_validate.v1`、`moss_sessions_list.v1`、`moss_sessions_search.v1`、`moss_sessions_export.v1`、`moss_auth_status.v1`、`moss_trust_list.v1`、`moss_update.v1`、`moss_uninstall.v1`、`moss_doctor.v1`、`moss_artifacts.v1`、`moss_task_timeline.v1`。

`migrate`、`web`、`agent` 是已移除子系统；当前构建会明确报错，不会静默回退到聊天。

## 常用全局旗标

| 旗标                                                                 | 作用                                                                  |
| -------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `-m, --model <m>` · `--provider <p>` · `--base-url <url>`            | 仅本次覆盖模型接入配置                                                |
| `-C, --cd <dir>` · `-c, --config k=v`                                | 更换工作区或覆盖支持的配置项                                          |
| `--session <key>` · `--last`                                         | 指定会话或选择最近会话                                                |
| `--add-dir <dir>`                                                    | 添加本次文件工具可读写的目录，可重复；不从该目录加载 AGENTS.md/skills |
| `--read-only` · `--workspace-write` · `--full-access`                | 本次安全模式覆盖；deny 和硬拦截仍有效                                 |
| `--accept-edits` · `--plan` · `--ask-for-approval <never\|prompt>`   | 其他交互/审批覆盖，互斥使用                                           |
| `--allowed-tools <rules>` · `--disallowed-tools <rules>`             | 本次工具 allow/deny 规则；deny 始终优先                               |
| `--trust-device` · `--trust-workspace`                               | 本进程信任毁灭性设备操作 / 信任项目 hooks、MCP、写 agents 与插件      |
| `-p, --print` · `--json` · `--output-format text\|json\|stream-json` | 非交互和机器可读输出                                                  |
| `--input-format stream-json`                                         | 搭配 `--output-format stream-json`，同一会话常驻并逐行处理 JSON       |
| `--mock` · `--quiet` · `--verbose` · `--debug` · `--no-color`        | 离线 mock 与输出控制                                                  |

`workspace-write` 只约束 Moss 自己的文件工具；默认不对 shell 子进程提供操作系统沙箱。设备信任和工作区信任是不同授权，不能互相替代。

## 交互命令

### 工作与恢复

- `/model` 切换模型；`/thinking` 查看或设置推理档；TUI 中 `Alt+T` 循环档位。
- `/goal <条件>` 启动可验收任务，`/goal resume` 恢复，`/goal clear` 取消；`/run` 是兼容别名。
- `/plan` 进入只读规划；`/review` 评审工作区 diff 或支持的 PR 输入。
- `/diff` 查看工作区差异；`/rewind [seq]` 回退文件与对应对话，`/undo` 回退最近检查点。
- `/resume` 恢复会话；`/clear` 开始新会话；`/compact` 压缩上下文。
- `/todos` 查看当前清单；`/tasks` 查看后台进程和子代理。

### 状态与排错

- `/runs` 查看统一运行账本；`/capabilities` 查看当前能力面。
- `/status` 查看模型、工作区和模式，`--verbose` 显示完整诊断。
- `/usage` 查看 token 和 API 用时；`/context` 查看上下文占用与预算。
- 版本化上下文中，`/context unsettled` 列出结果未知的写入。核实实际结果后用 `/context reconcile <invocation-id> <observed outcome>` 登记。
- `/session` 查看会话 id、消息数、模型调用和费用；`/doctor` 做会话内体检。
- `/permissions` 查看安全与审批设置，`--verbose` 显示完整开关。
- `/export [path]` 导出 Markdown 会话，`-` 写 stdout；`/debug` 导出排错日志，分享前先检查敏感内容。
- `/changelog` 查看更新记录顶部；`/language` 切换界面语言；`/style` 切换回答风格。
- `/help` 查看帮助；`Esc` 中断当前回复；`Ctrl+C` / `Ctrl+D` 的具体行为以当前界面帮助为准。

### 扩展与输入

- `/skills`、`/agents`、`/mcp`、`/hooks` 分别查看技能、子代理、MCP 和 hooks。
- `/rules` 查看作用域规则；`/remember` 显式追加项目事实。
- `/paste` 粘贴文本或支持的剪贴板图片/文件附件。
- 运行中直接发送消息会优先尝试 steering，无法 steering 时进入可见队列。
- 全屏界面另有 `/queue`、`/hotkeys`、`/copy`；`Ctrl+F` 搜索 transcript。inline 回退形态不提供全屏搜索。

快捷键可在 `~/.config/moss/keybindings.json` 中按命令 id 改绑。`/hotkeys` 显示实际生效值；输入区保留键以及中断/退出键不能任意占用。

## 配置与环境变量

```bash
moss config --help
moss config env
moss config show --json
moss config validate
```

常见变量包括 `MOSS_PROFILE`、`MOSS_WORKSPACE`、`MOSS_CONFIG_FILE`、`MOSS_SAFETY_MODE`、`MOSS_APPROVAL_POLICY`、`MOSS_MAX_AGENT_TURNS`、`MOSS_CONTEXT_TOKENS`、`MOSS_BUDGET_MAX_*`、`MOSS_DEVICE_*`、`MOSS_NO_RDK_DOCS` 和 `MOSS_LANG`。

模型设置只从配置和显式 CLI 覆盖读取；`MOSS_MODEL`、`MOSS_PROVIDER`、`MOSS_BASE_URL`、`MOSS_API_KEY` 会被忽略。项目 `.env` 不能覆盖 process-only 的安全、信任、配置位置或界面语言设置。

### 会话存储与任务意图

CLI 默认使用版本化会话。可用 `MOSS_CONTEXT_ENGINE=legacy` 切换到 JSONL，旧开关 `MOSS_VERSIONED_CONTEXT` 的优先级较低。选择版本化存储不会开启额外的任务意图协议。原来依靠显式选择版本化存储开启该协议的用户，升级后请同时设置 `MOSS_TASK_INTENT=1`。该协议只在版本化存储上生效。

## Jev 运行时判定

Jev 默认关闭。需要时在启动进程的环境中选择一种服务。项目 `.env` 不能启用它。

- 设置 `MOSS_JEV_PROVIDER=typesafe|openrouter|opencode`，分别使用 `TYPESAFE_API_KEY`、`OPENROUTER_API_KEY`、`OPENCODE_API_KEY`。OpenCode 的免费模型允许省略密钥。
- 自建网关使用以 `/v1/systemone` 结尾的完整 HTTPS 地址 `MOSS_JEV_SYSTEMONE_URL` 和专用 `MOSS_JEV_RELAY_KEY`。网关优先，地址或密钥无效时不回退到其他服务。可用 `MOSS_JEV_MODEL` 覆盖网关模型。

单独设置 API key、判定模式或 `MOSS_JEV_ENABLED=1` 不会选择服务。`MOSS_JEV_ENABLED=0` 可停用已配置的适配器。

配置服务后，`MOSS_JEV_INTENT=active` 处理运行中追加的指令。普通首条请求无需意图分类。需要观察输入时设为 `shadow`。审批、约束和大段工具输出筛选默认关闭。启用后会发送脱敏且限长的相关文本或状态，详见[安全与隐私](safety.md)。

原 `MOSS_JEV_COMPLETION` 和 `MOSS_JEV_PROGRESS` 已停用。旧配置不会触发独立收尾评判、重复故障建议或额外模型请求。需要自动验收时，使用明确的任务条件或 SDK 的 `acceptance`。真实失败会作为工具结果返回模型。

判定不可用、超时或低置信时按本地降级路径处理；shadow 只观察。诊断日志记录分类元数据与耗时，不应记录密钥。SDK 宿主也可以注入自己的观察器、steering 判定器或 runtime judge。

## 按需调优

| 变量                       | 用途                                                                                                         |
| -------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `MOSS_LEAN_TOOLS=1`        | 默认使用短说明并保留完整参数，小窗口自动精简参数。1 强制精简，0 恢复长说明和完整参数（极小窗口仍受独立限制） |
| `MOSS_STARTUP_TIMING=1`    | 输出启动各阶段耗时                                                                                           |
| `MOSS_NO_TUI=1`            | 强制 readline REPL                                                                                           |
| `MOSS_TUI_RENDERER=inline` | 强制 primary-screen inline 形态                                                                              |
| `MOSS_OS_SANDBOX=1`        | 对适用的本地 exec 开启可选 OS sandbox；默认关闭                                                              |
| `VERIFY_CONCURRENCY=1`     | 将仓库 verify stage 调度器改为串行，便于排查并发抖动                                                         |

这些开关默认不需要设置。修改后应运行对应的真实命令或 verify stage，而不是只检查配置文本。
