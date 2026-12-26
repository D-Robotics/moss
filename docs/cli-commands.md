# 逐命令说明

[文档中心](README.md) · [命令与配置索引](cli-reference.md) · [任务与验收](#goal-与-task) · [运行记录](#runs) · [工作流](#workflow) · [设备](#device)

本页解释执行、恢复、退出码和记录的含义。具体拼写和参数以当前安装的 `moss <command> --help` 为准。

## chat 与一次性请求

```bash
moss
moss "总结这个项目"
moss -p "总结这个项目"
echo "列出目录" | moss -p --output-format json
```

- 裸 `moss` 在兼容 TTY 中打开全屏 TUI，在 `MOSS_NO_TUI=1`、Windows 或其他回退条件下使用 readline REPL。
- `moss "…"` 是单次请求；`-p/--print` 明确选择 headless 输出。
- `--output-format json` 输出结构化结果，`stream-json` 输出事件流。脚本应同时检查退出码和结构化状态，不要只匹配模型文本。
- 修改后仍未检查、计划未提交或审查仍不通过，且已用完对应的补救次数时，进程退出 9，结构化错误码为 `EXECUTION_INCOMPLETE`。SDK 的 `chat()` 抛出同码的 `MossError`。新定义任务的验收也必须与该任务匹配，不能拿另一项任务的通过记录结案。
- 普通交互聊天不属于自主运行账本；headless chat、task、loop、workflow 和 superagent 会写入统一 runs 账本。
- `--mock` 用于离线协议/界面检查，不证明真实模型行为。

Headless chat 可能以 `unverified` 或其他未完成状态结束。只有任务验收通过才代表对应 goal 完成，不能把一次正常模型回复等同于任务验收。

### 常驻 headless 会话

```bash
printf '%s\n' '{"prompt":"分析当前改动"}' '{"prompt":"列出仍需验证的地方"}' | moss -p --input-format stream-json --output-format stream-json
```

进程固定使用启动时的工作区、配置和会话，后续请求能看到之前的对话。不同用户或独立任务请使用独立进程和会话。每次请求单独计算 `--max-turns`，沿用原有的审批、完成门和运行账本。

在 `moss -p` 中显式指定 `--max-turns N` 时，工具返回后继续调用模型也计入这 N 轮。已有的运行预算更严格时取较小值。耗尽轮次仍未完成的请求会报告未完成。

- 读取首行 `{"type":"ready","session_id":"…"}` 后发送请求。每行只能有一个非空字符串字段 `prompt`，以 UTF-8 编码、换行结束，行长上限 10 MiB。不接受斜杠命令和命令行提示词。
- 请求依次执行。每次读取原有事件流，直到 `{"type":"request_end","request_id":1,"exit_code":0}`。序号从 1 开始，包含格式错误的行。务必等到这个事件再判断结果，Stop 钩子仍可否决先前的 `result`。只有成功的 `result` 和终态码 0 同时出现才能视为请求成功。
- 关闭标准输入结束会话。错误行和末尾缺换行的片段不执行，返回 2。后续请求可继续，进程最终保留首个非零退出码。缺失终态视为请求未完成。

## goal 与 task

```bash
moss goal "<intent>" [--accept "<cmd>"] [--max-repairs N] [--max-turns N]
moss goal --resume [<task_id>] [--accept "<cmd>"]
moss task run "<goal>" [--accept "<cmd>"]
moss task resume <task_id> [--accept "<cmd>"]
```

`moss goal` 是推荐的验证式入口；`moss task run` 是同一任务运行时的完整入口；`moss run` 是兼容别名。

### 验收与修复

- `--accept` 指定外部验收命令。命令退出 `0` 才能通过，模型说“已完成”不能替代它。
- 未指定 `--accept` 时，`task_acceptance` 按当前任务修订与验收项评估证据。工具使用本轮绑定的任务，未绑定时显式传入 `task_id`。另一次运行的验收结果不会自动记到最近活跃的任务上。
- 指定 `target_device` 后，验收项默认要求目标设备的执行回执。用 `device_exec` 传入 `task_id`、`metric` 和输出实测值的命令。重新部署后需要重新测量。手填 `source` 和 `device_id` 无法替代设备执行回执。
- 设备任务中的主机检查要显式声明 `scope: "local"`。本地 `tests_pass` 由绑定任务的 `run_tests` 产生，`record_evidence` 拒绝手填这一项。更改被检查的输入后要重新测试，旧的通过记录仍可查阅。见[输入版本与验收范围](runtime.md#task-runtime-如何判定完成)。
- 同时存在命令与契约时，命令裁决优先；契约结果仍保留在审计记录中。
- 普通非零验收结果可进入诊断、修复和复验；修复次数和模型轮次分别受 `--max-repairs`、`--max-turns` 约束。
- 命令退出 126/127、进程启动返回 `ENOENT` 或超时，任务进入阻塞状态。`moss task verify <task_id>` 复验时遵循同一规则，返回非零状态并保留历史验收记录，不记回归或消耗修复预算。

### 中断与恢复

- 交互任务中按界面提示使用 `Esc` / `Ctrl+C` 暂停；headless 首次 SIGINT 以 `130` 退出并保留可恢复任务。
- `moss goal --resume` 默认选择最新可恢复任务；`moss task resume <task_id>` 明确选择任务。
- 恢复通常先按当前工作区执行验收。通过时可以直接完成，无需额外模型回合。需要重新规划或有待处理输入时，先处理新要求。
- 恢复摘要中的本地测试状态描述的是恢复前的检查。输入仍匹配时也要看本次最终裁决。输入已改变、缺少检查或无法确认时，请重新测量。
- 若提示上次写入结果未知，请回到原会话核对文件、进程或设备的实际状态。在版本化上下文中用 `/context unsettled` 查看调用 ID，确认实际效果后用 `/context reconcile <invocation-id> <observed outcome>` 登记。无法确认时不要重发写入。
- `--accept "<new command>"` 在恢复时追加验收命令修正，历史中的原命令不被改写。
- `--max-repairs` / `--max-turns` 是本次恢复的预算，不会静默重置历史记录。

### 查看任务

```bash
moss task status latest
moss task status <task_id> --json
moss task timeline latest
moss task list --status blocked --json
```

这些查询读取本地记录，无需配置模型。`status` 显示阶段、尝试/修复/失败/证据计数、验收命令、最近失败、阻塞原因和是否可恢复。`timeline` 读取任务事件时间线。`list` 汇总跨运行的目标。`moss artifacts contracts` 列出任务契约。

任务相关文件位于工作区 `.moss/`，包括任务、事件、证据、部署、验收、失败和修复记录。写入使用工作区锁和持久化屏障；底层取消/崩溃语义见 [Task acceptance protocol](studio-sdk-task-acceptance.md)。

## runs

```bash
moss runs
moss runs show latest
moss runs show <run_id> --json
moss runs export latest > run.md
moss runs summary --since 7d --by model
moss runs follow --timeout 10m
moss runs prune --keep 50 --dry-run
```

每次自主运行在 `.moss/runs/<run_id>/run.json` 有一条统一记录。主要字段包括：

- `kind`：task、loop、workflow、superagent 或 chat；
- `status`：completed、incomplete、verify_failed、blocked、unverified、interrupted、running；
- 目标、任务 id、验收命令、开始/结束时间、退出码、尝试/修复/失败/轮次；
- 模型、token 用量、有费率时的估算费用；
- 停止原因、完成门 `gates[]`、下一步和相关工件。

`interrupted` 表示可恢复的中断，不是失败。`running` 记录包含进程信息；本机进程消失后，读取路径可把它识别为 interrupted。

常用过滤：

```bash
moss runs --kind task --status blocked
moss runs --kind workflow --since 24h
moss runs export --since 7d --kind task --format md
```

`export` 默认写 stdout，也可用 `--out <file>`；文件输出被限制在工作区内。`prune` 默认保留最新 50 条已结束运行，进行中的运行不删除；先使用 `--dry-run` 查看计划。

## loop

```bash
moss loop --until "npm test" "修复失败测试"
moss goal "修复失败测试" --until "npm test" --max 5
```

Loop 的每次 attempt 都启动一个**全新 headless 会话**，然后执行 `--until` 命令。检查退出 `0` 时整个 loop 通过；失败输出尾部进入下一次 attempt。它与 `goal --accept` 的持续任务状态机不同。

| 旗标                   | 语义                                                             |
| ---------------------- | ---------------------------------------------------------------- |
| `--max N`              | 最大尝试次数，默认 3                                             |
| `--every 5m`           | 失败尝试之间的固定等待                                           |
| `--max-duration 30m`   | 整轮墙钟预算，在两次尝试之间检查；不切断已在运行的一轮           |
| `--until-timeout 10m`  | 单次检查命令上限；挂起按 `check_timeout` 收尾，不伪装成普通 FAIL |
| `--watch <path\|glob>` | 失败后等待外部文件/匹配签名变化再进入下一轮                      |
| `--watch-recursive`    | 将字面目录递归为 `<dir>/**`，须与 `--watch` 同用                 |
| `--watch-timeout 10m`  | 等不到变化时以 `watch_timeout` 结束，不继续烧尝试次数            |

读取与清理不构造 agent：

```bash
moss loop list --json
moss loop show latest
moss loop follow latest
moss loop prune --keep 20 --dry-run
```

每轮记录写入 `.moss/loops/<runId>.jsonl`，并同时投影到统一 runs 账本。

## workflow

```bash
moss workflow run plan.json --dry-run
moss workflow run plan.json
moss workflow status latest
moss workflow resume latest
# 确认原进程已退出且下面两步均可安全重试后
moss workflow resume wf-20261105-abc123 --retry-running=scan,report
# 统一入口
moss goal --workflow plan.json
```

计划示例：

```json
{
  "name": "fix-and-report",
  "description": "Fix one module, then summarize the result.",
  "concurrency": 2,
  "steps": [
    {
      "id": "scan",
      "task": "Inspect the parser and identify the failing path.",
      "dependsOn": [],
      "writePaths": []
    },
    {
      "id": "fix",
      "task": "Fix the identified parser failure and run its tests.",
      "dependsOn": ["scan"],
      "writePaths": ["src/parser.ts"],
      "maxTurns": 12
    }
  ]
}
```

约束与语义：

- `name` 和步骤 `id` 使用小写字母/数字及 `._-`，最长 64 字符；id 必须唯一。
- 计划最多 50 步，`concurrency` 为 1–4；默认 2。
- `dependsOn` 引用已存在步骤，不允许循环依赖。
- `writePaths` 是传给子会话的协调提示，不是文件系统强制边界。
- `maxTurns` 为 1–200 的步骤级模型轮次上限。
- 每个可运行步骤使用全新 headless 会话，不共享对话历史。
- 失败步骤只阻塞依赖它的下游；状态保存在 `.moss/workflows/<runId>/state.json`。
- 中断时若某步仍为 `running`，它可能已产生外部效果。普通 `resume` 会在派发前停止。用 `workflow status <runId>` 核对步骤和实际结果，确认所有未决步骤均可重做后，再指定具体运行 ID 和全部未决步骤 ID。重试时不能用 `latest`。无法确认时保留现场。
- `resume` 校验规范化计划与已保存步骤，跳过已通过的步骤。修改过步骤、依赖或其他计划字段，或历史运行缺少计划摘要时，需要重新 `run`。历史状态仍可查看。新运行会从头执行，请先核对已有副作用。
- `resume latest` 遇到无法读取的运行记录会停止。可以指定已确认的完整运行 ID。`--dry-run` 只校验并展示计划。
- Workflow 文件表达“做什么和依赖关系”，不是可导入模块或任意代码沙箱。

## artifacts 与 review

```bash
moss artifacts contracts
moss artifacts evidence --json
moss artifacts deployments
moss artifacts acceptance
moss artifacts failures
moss review list
moss review check --json
```

`moss artifacts` 是不需要模型配置的只读巡检入口，kind 包括 `contracts/list/tasks/snapshots/history/evidence/deployments/acceptance/device/failures`。`moss tasks …` 是旧别名。

`/review` 或 `review_changes` 生成独立评审记录，写入 `.moss/review.jsonl`。`moss review check` 将最新记录用于 CI：退出 `0` 通过、`1` 有未解决 critical/important 等问题、`2` 没有评审或 verdict 未知。它与 goal 的命令验收是不同门禁。

## sessions、resume 与 fork

```bash
moss sessions list
moss sessions search "parser"
moss sessions export --last --out=session.md
moss sessions export <key> --json
moss resume --last
moss fork --last
```

- 会话恢复的是对话历史；task resume 恢复的是验收任务；workflow resume 恢复的是 DAG 中未完成步骤。三者不要混淆。
- `sessions export` 输出 Markdown 或 `moss_sessions_export.v1` JSON；`--out=-` 写 stdout。
- `fork` 创建独立分支，不改写源会话。SDK 可按稳定消息边界 fork 并读取父子会话树。
- 交互中的 `/rewind` 是检查点恢复，会同时回退文件和对应对话；它不是会话 fork，也不回滚外部副作用。

## device

```bash
moss device add rdk-01 192.168.1.10 --user root --kind rdk --password-env MOSS_DEVICE_PASSWORD
moss device list
moss device test rdk-01
moss device remove rdk-01
moss device fleet info --devices rdk-01,rdk-02 --concurrency 4
```

- 注册表在工作区 `.moss/devices.json`；密码只保存环境变量引用，也可使用 `--key <path>` 指定私钥。
- `test` 真实建立 SSH 连接并读取设备身份，不是只校验 JSON。
- `fleet` 支持 info/processes/resources/temperature/robotics/network/cameras/file_read/file_list 等只读探针，按输入设备顺序汇总；任一失败则整体非零。
- Fleet 不执行写操作，也不做自动设备发现或健康摘除。
- Agent 内的设备工具还包含持久 shell、工作区同步、写文件与部署；敏感/毁灭性操作见[安全与隐私](safety.md)。

## skill、plugins、rules 与 remember

```bash
moss skill create <name>
moss skill list --json
moss skill validate <path>
moss skill install <source>
moss skill update <name>
moss skill lock <name>

moss plugins validate <packDir>
moss plugins install <packDir> --yes
moss plugins list
moss plugins remove <name> --yes

moss rules list --json
moss remember "项目的验收命令是 npm run verify"
```

- Skill 安装/更新支持 hash 锁与规范校验；`list` 同时显示目录预算信息。
- 本地能力包目录包含 `plugin.json`，可组合 skills/commands/agents/hooks/mcp。安装会修改项目 `.moss/`，hooks 和 stdio MCP 后续可能执行命令；非交互安装/删除必须显式 `--yes`。
- `rules` 显示 always/globs/manual 等激活方式；manual 规则用 `@rule:<name>` 触发。
- `remember` 先预览再写项目 `AGENTS.md`，重复事实幂等；`--dry-run` 不写文件。它不是自动跨会话记忆系统。

## config、trust、doctor 与安装维护

```bash
moss config show
moss config set model <model>
moss config set apiKeyEnv <variable>
moss config unset <key>
moss config validate
moss trust list --json
moss doctor --json
moss update
moss uninstall
```

- `config show/env/--help` 分别查看当前配置、环境变量和配置键；写配置前可用 `validate` 检查。
- 工作区信任控制项目 hooks、项目 stdio MCP、写 agents 和插件等能力；`--trust-workspace` 只作用于本进程。
- `doctor` 提供配置和运行时诊断，但不能替代真实模型、MCP 或设备的端到端请求。
- `update` 只打印升级命令；`uninstall` 只打印相关路径，二者都不执行修改。
- `auth status/logout` 查看或删除已存 key；`logout` 不等于卸载，也不删除项目会话。

## 仓库开发命令

```bash
npm run build
npm run check
npm run verify:quick
npm run verify
npm run examples
npm run bench
npm run bench:device -- --dry
```

- `build` 清理并构建 workspace 到各自 `dist/`。
- `check` 并行执行 Prettier、ESLint 和 TypeScript 静态检查。
- `verify:quick` 是 static + smoke；`verify` 是完整交付门，包含 build、smoke、离线 examples 和已注册探针。
- `examples` 运行[已注册的离线示例](../scripts/verify/stages/examples.mjs)及 uncapped-agent 协议探针。
- 修改命令、旗标或环境变量时，同步更新帮助、[命令索引](cli-reference.md)和本页，并运行 `npm run verify -- --stage readme-parity`。
- Benchmark 需要模型或设备条件，不属于离线验证门。设备基准见[设备任务基准](bench/device-bench.md)。

仓库没有旧的 `test/*.spec.mjs` 行为套件或对应跑器。新回归检查应加入现有 `scripts/verify/stages/`、可执行探针或 bench，不要假设 `npm test` 存在。CI 设计和证据边界见 [CI 与验证](design/ci-and-verify.md)。
