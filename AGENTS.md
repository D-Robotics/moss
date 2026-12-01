# AGENTS.md

本文件是 Moss 仓库对所有 coding agent 的项目指令（被 git 跟踪、可审查）。

## 仓库身份

Moss 是一个精简的跨平台 coding agent harness：TypeScript / ESM npm workspace（根 `package.json`
发布单包 `@rdk-moss/agent`，bin 为 `dist/cli.js`；内部包在 `packages/`，私有并随主包打包），
Node ≥ 22.19.0，运行于 Linux / macOS / Windows。

核心能力（也是唯一应当存在的范围）：agent loop、工具框架（`packages/tools/src/`）、上下文管理
（`packages/context/src/`）、provider（`packages/ai/src/provider/`）、安全（`packages/foundation/src/safety/`）、会话
（`packages/core/src/session/`）、子代理（`packages/core/src/subagent/`）与 CLI（`src/cli/`、`src/cli-main.ts`）、
设备抽象（`packages/device/src/` + `packages/contracts/src/device.ts` + `packages/tools/src/device-tools.ts`，SSH 连 RDK /
Linux 真机，目标是机器人闭环 Goal→…→Deploy→Verify→Repair→Physical Acceptance）。
共享契约在 `packages/contracts/src/`（npm workspace 包 `@rdk-moss/contracts`，私有，随主包打包发布）；
错误、日志、通用工具与安全分类在 `packages/foundation/src/`（`@rdk-moss/foundation`）。

范围变更（2026-09-30 v0.14–v0.20 路线图冻结决策，见
`docs/superpowers/plans/2026-09-30-moss-v014-v020-roadmap.md`；同日机器人闭环总指令为
更高优先级的产品方向，两线共存）：

- **解冻**：MCP 客户端（仅客户端；stdio + streamable HTTP 双传输、工具懒加载、
  `packages/core/src/mcp/`，v0.16）与轻量 skills（SKILL.md 渐进披露、`packages/core/src/skills/`，v0.16）。
- **翻案**：v0.17 起引入可选全屏 TUI（ink，严格圈禁 `src/cli/tui/` 动态 import，
  无 TTY 或 `--no-tty` 回退 readline REPL；REPL 永久保留）。
- **本次定向解冻（2026-11-02）**：可选 Super-agent 本地/SDK 接单、授权和工单协调；范围与验收以 `docs/specs/moss-superagent.md` 为准，不引入 DSH 或 Web UI。
- **维持冻结**：memory（跨会话自动记忆）/ mesh / observability / orchestration /
  web-ui / 插件市场。不要重新引入这些子系统。
- **2026-11-04 owner 定向解冻**（原话"我觉得都可以做，没有不能做的"）：解除 memory
  **写路径**（仅显式 `/remember` + diff 确认，不做自动写入）与 **orchestration**（先声明式/脚本式
  编排，范围与验收见 `docs/specs/2026-11-04-moss-next-capabilities-brainstorm.md` §5.1）；允许
  **本地**能力包（skills+commands+agents+hooks+MCP 的本地安装/信任/版本），仍不做托管
  marketplace/registry；web-ui / mesh / observability 维持冻结。

## 代码规范（必须遵守）

- Prettier 负责格式；TypeScript/JavaScript/MJS 文件名用 kebab-case；Node 内置模块用
  `node:` 前缀；仅类型导入用 `import type`；ESM 相对导入带 `.js` 后缀。
- 禁止 `any`；不要留下未处理的 Promise；跨工具 / provider / CLI 边界的错误转换为
  `MossError`（`packages/foundation/src/errors.ts`）并保留原始 cause；禁止 `catch (err: any)`。
- 所有子进程必须经 `packages/foundation/src/utils/run-process.ts`（`runProcess` / `spawnProcess` /
  `runProcessSync`），工具执行路径禁用 `execFileSync` / `execSync`。
- 新工具必须声明 side-effect 元数据（readonly vs mutating 驱动审批）。
- 非流式 LLM provider 必须声明 `capabilities: { streaming: false }`。
- 面向用户的成功消息必须来自真实结果（probe / exit code / post-condition），不得是固定字符串。
- 凭据只从 `.env` 或环境变量读；不硬编码、不写日志、不传给外部服务。
- 内部包（`packages/*`）的清单只声明兄弟包 `@rdk-moss/*`，第三方运行时依赖只在根 `package.json` 声明一次。
  npm 会把 bundled 包清单里的依赖连同其依赖一起打进主包；在内部包里写 `ssh2` 曾让 tarball 多出 1,587 个文件。
  各包 `files` 自带 `!dist/**/*.map` 与 `!dist/.tsbuildinfo`，根的排除规则管不到 bundled 包。

## 常用命令

命令细节不在本文件维护。索引见 `docs/cli-reference.md`，逐命令说明见 `docs/cli-commands.md`。改动子命令、旗标或环境变量后跑 `npm run verify -- --stage readme-parity`，探针会用 `src/cli/command-surface.ts` 的常量比对帮助文本与这两页。

日常最常用的 8 条：

| 目的                   | 命令                                    |
| ---------------------- | --------------------------------------- |
| 构建（清 dist 后重编） | `npm run build`                         |
| 格式、lint、类型       | `npm run check`                         |
| 交付前轻检             | `npm run verify:quick`                  |
| 交付门                 | `npm run verify`                        |
| 带验收的长任务         | `moss goal "<intent>" --accept "<cmd>"` |
| 续跑任务               | `moss task resume <id>`                 |
| 看最近一次运行         | `moss runs show latest`                 |
| 列技能                 | `moss skill list --json`                |

## SDK 公共面与 semver（v0.13 起）

`src/index.ts` 的导出面（`dist/index.js` / `dist/index.d.ts`）是受 semver 保护的产品契约：

- **minor**：新增导出、既有导出行为向后兼容扩展。
- **major（0.x 期间 = 明确的破坏性变更说明）**：删除 / 重命名导出、参数或行为破坏。
- 2026-11-04 起不再有 `test/sdk-contract.spec.mjs` 快照（全部 spec 已删除）；改公共面必须在提交说明
  里显式列出，并保证 `examples/` 五个嵌入示例实跑通过（`npm run verify` 会跑）。
- `examples/` 下五个嵌入示例是契约的活文档，发版前必须全绿。
- **发布口径（2026-10-01 起）**：见 [`docs/release-policy.md`](docs/release-policy.md)——main 是滚动线，
  版本号表示**当前能力级别**；tag 只在 `npm run verify` 全绿（static + build + smoke + examples）+ 该 commit 的 deep workflow 全绿后打，
  tag 说明必须写清"跑了什么、没跑什么"；**不为从未验收的中间版本补打 tag**（v0.14.0–v0.20.0 永久不补）。

## 支持矩阵

| 维度     | 支持                                                                                                                                                                                                        | 验证方式                                   |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| Node     | ≥ 22.19.0（快车道钉 22.19.0；deep 矩阵覆盖 22.19 三平台 + 24 Linux）                                                                                                                                        | CI `Fast gate` + `Deep verification`       |
| 平台     | Linux / macOS / Windows（Windows 无 PTY smoke）                                                                                                                                                             | deep 矩阵（同一 verify 命令）              |
| provider | deepseek / qwen / openai / anthropic / openai-compatible                                                                                                                                                    | 冒烟 + examples；真实 key 回归按需人工     |
| 交互面   | TTY：全屏渲染器为默认（备用屏 + 鼠标 + 应用内滚动）；`MOSS_TUI_RENDERER=inline`、矮终端、dumb、tmux 鼠标关闭或 GNU screen 回退为 primary screen 内联形态；非 TTY / `MOSS_NO_TUI=1` / Windows：readline REPL | PTY smoke（macOS/Linux）+ `bench:tui-feel` |

不在表内的组合（其他 Node 大版本、其他 provider 协议）未验证，不支持。

## 结构导航

| 想改什么                                                        | 去哪                                                                                                                                                                             |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent loop / 轮次控制 / 截断续写与空响应恢复                    | `packages/core/src/loop/`                                                                                                                                                        |
| 产品完成门（验收 / 验证 / 计划 / 审查账本 / best-of-n 修复）    | `packages/core/src/loop-hooks/`（经 `completionGate` 注入引擎；引擎不得反向依赖，见 `docs/design/2026-12-01-loop-engine-hooks.md`）                                              |
| 运行 loop（SDK 的 `runAgentLoop`、端口绑定、后台完成提醒读取）  | `packages/core/src/loop-hooks/run-agent-loop.ts`（引擎入口是 `runTurnEngine`，产品实现只经 `LoopPorts` 传入；见 `docs/design/2026-12-01-loop-engine-hooks.md`）                  |
| 达标驱动自主执行（/goal 验收门）                                | `packages/core/src/task/task-engine.ts`、`packages/core/src/task/acceptance-command.ts`                                                                                          |
| MossAgent / 配置 / 事件                                         | `packages/core/src/agent/`                                                                                                                                                       |
| 工具注册与执行管线                                              | `packages/tools/src/builtin.ts`、`packages/core/src/tools/`                                                                                                                      |
| 内置工具实现                                                    | `packages/tools/src/*.ts`（`read_pdf` 在 `packages/tools/src/read-pdf.ts`，仅 Node 内置；`diagnostics` 在 `packages/tools/src/diagnostics.ts`）                                  |
| 设备契约 / SSH 连接 / 观测解析                                  | `packages/contracts/src/device.ts`、`packages/device/src/`、`packages/tools/src/device-tools.ts`                                                                                 |
| 上下文 / 压缩 / token                                           | `packages/context/src/`                                                                                                                                                          |
| LLM provider / LLM 端口                                         | `packages/ai/src/provider/`、`packages/ai/src/llm/`（`@rdk-moss/ai`）                                                                                                            |
| CLI / REPL / 命令                                               | `src/cli/`、`src/cli-main.ts`                                                                                                                                                    |
| 不需要 agent 的命令（phase None / ConfigOnly / WorkspaceReady） | `src/cli/command-phase.ts` 的 `runCommandWithoutAgent`；启动时的上下文窗口探测在 `src/cli/context-window-probe.ts`                                                               |
| CLI 壳（v0.22 起对齐 Claude Code / codex，动态 import）         | `src/cli/tui/`（app.ts 外壳 + transcript.ts 语法投影 + help.ts 键位表）；与 CLI 共享的文案和文本工具在 `src/cli/ui-copy.ts`、`ui-text.ts`、`tool-label.ts`                       |
| MCP 客户端（v0.16 起）                                          | `packages/core/src/mcp/`                                                                                                                                                         |
| 轻量 skills（v0.16 起）                                         | `packages/core/src/skills/`                                                                                                                                                      |
| 斜杠命令                                                        | `src/cli/commands/registry.ts` 只做分发；命令按子系统分文件（`session-commands`、`permission-commands` 等），契约在 `command-types.ts`                                           |
| 配置                                                            | `src/cli/config.ts`（`resolveCliConfig`）；`config-types`、`config-env`、`config-file`、`config-project-rules`、`config-values`、`config-audit`、`config-notices`                |
| `moss config` 子命令                                            | `src/cli/config-commands.ts`（入口）、`config-set.ts`、`config-help.ts`、`config-init.ts`、`config-serialize.ts`                                                                 |
| 拆分巨型模块                                                    | `node scripts/split/cli.mjs <source.ts> <plan.json>`，见 `docs/design/2026-12-01-cli-split.md`                                                                                   |
| 设备风险分级 / 信任 / 审批文案 / 宿主审批端口                   | `packages/foundation/src/safety/device-risk.ts`、`packages/foundation/src/safety/device-trust.ts`、`src/cli/device-safety-prompt.ts`、`packages/contracts/src/device.ts`         |
| Hooks（事件 / 阻塞语义 / Stop 完成门 recipe / 技能自带）        | `src/cli/hooks.ts`、`docs/hooks.md`、`docs/hooks/stop-verified-completion.mjs`、`packages/core/src/skills/skill-hooks.ts`                                                        |
| 显式记忆写路径（`/remember`）                                   | `src/cli/remember-command.ts`（写 `AGENTS.md`）                                                                                                                                  |
| 设备任务基准                                                    | `bench/device-tasks/`、`scripts/bench-device.mjs`、`scripts/lib/device-bench*.mjs`                                                                                               |
| 审批纯策略（allow/ask/deny，无 TTY/UI 依赖）                    | `packages/core/src/agent/approval-policy.ts`、`packages/core/src/agent/permission-rules.ts`、`packages/foundation/src/safety/readonly-command.ts`                                |
| 会话树读模型（消息父子、pathTo、descendantsOf）                 | `packages/core/src/session/session-tree.ts`                                                                                                                                      |
| 命令要读写会话                                                  | `src/cli/session-store.ts` 的 `createWorkspaceSessionStore`，不要自己 `new JsonlSessionStore`；见 `docs/design/2026-12-01-session-context-map.md`                                |
| 模型元数据                                                      | `src/cli/model-metadata.ts` 读 `model-catalog-snapshot.ts`（`scripts/generate-model-catalog.mjs` 刷新，`--check` 查过期）；见 `docs/design/2026-12-01-model-catalog-snapshot.md` |
| 统一 Task Runtime 协议（状态机/事件/快照）                      | `packages/contracts/src/task-runtime.ts`                                                                                                                                         |
| 统一 Task Runtime 引擎/存储/裁决/能力发现                       | `packages/core/src/task/`（engine、store、verdict、capability、agent-turn）                                                                                                      |
| TUI 任务投影层（CLI 壳的读路径）                                | `packages/core/src/task-runtime/`（artifacts + runtime 视图模型）                                                                                                                |
| 契约（prompt、soul、async-task）                                | `packages/contracts/src/`（`@rdk-moss/contracts`）                                                                                                                               |
| 错误 / 日志                                                     | `packages/foundation/src/errors.ts`、`packages/foundation/src/logger.ts`                                                                                                         |

**分层规则**：依赖只能指向内层（@rdk-moss/contracts → @rdk-moss/foundation → @rdk-moss/ai → @rdk-moss/device/@rdk-moss/context → @rdk-moss/core → @rdk-moss/tools → cli）。ESLint `moss/boundary-*` 规则（`eslint.config.mjs`）强制执行——新增 import 前先看边界规则，不要申请豁免除非是新的合法端口。
`packages/core/src/loop/` 是 turn 引擎：运行时不得 import session / subagent / task / agent / skills / prompts、工具执行器或后台进程注册表，
这些经 `LoopPorts` 注入（类型导入可以）；结构预算的 `loopForbiddenDeps` 统计同一件事。

## 设备子系统（robotics closed loop P0）

- 设备目标来源 0（按次、宿主拥有）：`MossAgentConfig.deviceTargetResolver`（契约 `DeviceTargetResolver`，
  `packages/contracts/src/device.ts`，经 agent 配置进入每个 ToolContext）为每次设备工具调用回答
  `{ toolName, workspaceDir } → DeviceTarget | null`（可异步）。一旦提供就是唯一来源，`null` 为最终答案（工具返回既有的
  missing-target 帮助），绝不回退到进程级来源——多租户宿主（一个进程、多个账号、每次运行一块板）靠它隔离；CLI 不设置。
  设备工具因它而被提供（`deviceTargetConfigured`；显式 `deviceConfigured: false` 仍然隐藏）。探针 `scripts/verify/device-target-resolver.mjs`。
- 设备连接端口（按次、宿主拥有）：`MossAgentConfig.deviceConnectionFactory`（契约 `DeviceConnectionFactory`，与 resolver 相邻，
  同样经 agent 配置进入每个 ToolContext）接收刚解析出的 `DeviceTarget` 与同一个 `{ toolName, workspaceDir }`，返回
  `DeviceConnection | Promise<DeviceConnection>`。提供后设备工具的全部命令 / 文件 / 部署都跑在它返回的连接上，绝不进入 SSH
  注册表（`getDeviceConnection`）——自带传输的宿主（WebSocket 中继、有序凭据候选、每设备队列与资源锁）靠它接入；抛错走既有
  `Error: <tool>: …` 结果约定（与连接失败相同），resolver 答 `null` 时仍先返回 missing-target 帮助、不询问工厂。它不改变工具
  是否被提供（仍由 resolver / 进程级目标决定）；未提供时 SSH 路径与从前完全一致。moss 每次工具调用都询问工厂，想要持久 shell
  的宿主对同一 target 返回同一连接。同一探针 `scripts/verify/device-target-resolver.mjs` 覆盖。
- 设备审批端口（按次、宿主拥有，信任而非传输）：`MossAgentConfig.deviceApprovalPolicy`（契约 `DeviceApprovalPolicy`，与前两个端口相邻，
  同样经 agent 配置进入每个 ToolContext）是宿主对敏感 / 毁灭性两档的**既有决定交接**：`true` 放行两档，谓词只对它返回 `true` 的操作放行，
  收到 `{ toolName, operation: { tier, signal, reason, operand } }`，只有精确的 `true` 算批准。闸门在每一处 `permitDeviceOperation`
  （device_exec / file_read / file_write / deploy / sync）咨询它，且只咨询这两档——readonly / reversible 从不被闸、它也不能撤销任何东西
  （拒绝是审批层的事，在那里赢）。自带审批层（审批卡 + 危险命令闸 + 板端写允许表，已在 `onBeforeToolExec` 里问过用户）的宿主靠它接入，
  不再需要定位私有 `device-trust.js` 复刻一次性 grant——grant 按 toolCallId 与 operand 键控，而 operand 依赖解析出的 target 的 SSH 用户，
  只有工具运行时才知道。未提供时闸门与 CLI 完全一致（fail-closed），hook 发出的 grant 仍先被消费，不留条目。同一探针覆盖。
- 进程级设备目标（CLI 与未提供 resolver 的 SDK 宿主）从 `MOSS_DEVICE_HOST/PORT/USER/KIND` + `MOSS_DEVICE_PASSWORD`（或 `MOSS_DEVICE_KEY`，或
  `MOSS_DEVICE_SSH_AGENT=1` 借用宿主 ssh-agent，可同时给 `MOSS_DEVICE_KEY` 指定密钥文件并优先尝试，`~/` 会展开）解析，
  凭据只在 env/.env，绝不写入 DeviceTarget / 日志。`safeChildEnv` 剥离全部 `MOSS_DEVICE_*`（含 HOST/PORT/USER/KIND/ID 与 PASSWORD/KEY/KEY_PASSPHRASE）。子进程看不到这些值；环境提示和 `printenv` 脚注只列出已设置的变量名。
- `device_probe`（kind=info/processes/resources/temperature/network/cameras/robotics_status）与
  `device_file_read/file_list` 为 readonly（可并行、自动重试）；旧的无参探针名（`device_info` 等）仍注册但
  `hiddenFromModel`，供旧 transcript/SDK 按名调用；
  `device_exec` / `device_sync` / `device_file_write` / `device_deploy` 为 `device_mutation`。`manual` /
  `acceptEdits` 逐次询问（allow 规则可豁免），`plan` 类级拒绝。`full`（默认）放行只读与可逆变更；
  毁灭性档（重启、刷机、`/boot` 与 `/etc`、网络、卸系统包、关键单元的 systemd stop/disable/mask、ssh 与账号）
  与敏感读取档（`/etc/shadow`、私钥、`sshd_config`、`authorized_keys`）在 TTY 上确认，headless 拒绝，
  除非 `--trust-device`、`MOSS_DEVICE_TRUST=full`、`permissions.deviceTrust=full`、
  `permissions.trustedDevices` / `MOSS_DEVICE_TRUST_DEVICES`、匹配的 allow 规则，或宿主经 `deviceApprovalPolicy` 交接的批准。会话里选 `a`
  只信任提示写明的命令范围。deny 规则在任何模式下都赢。分类器在 `packages/foundation/src/safety/device-risk.ts`。
  工具名已被 subagent scope、截断预算、loop-guard 等按保留名引用，改名等于破坏契约。
- `device_exec` 默认跑在**每设备一个持久 shell**（`SshDeviceConnection.execPersistent`，无 PTY；帧协议在
  `packages/device/src/shell-protocol.ts`：`eval '<cmd>' 2>&1` + `<sentinel><exit>` 行，`eval` 让非交互 bash 遇到语法错误只返回 2
  而不是退出；`cd`/`export`/`source` 跨调用保留；打开时自动 source 一次 `/opt/tros/humble/setup.bash`（找不到就不 source），
  首个结果尾部带 `[ROS_ENV_SOURCED …]`；超时即拆 shell 重建，状态归零）。`persistent:false` 走一次性 exec。
  `device_sync` 把本地工作区（默认排除 build/install/log/.git/node_modules 等）按 路径+size 增量打成一条 tar 流上传到板端
  目录（`remote_dir` 必须是 ≥2 层的绝对路径；`delete_removed` 才镜像删除），然后 `device_exec` 在板端跑——
  与 cargo-device / torq 的 rsync+ssh 模型一致，不再逐文件上传。离线探针 `scripts/verify/device-workspace.mjs`。
- RDK 手册知识（烧录、引脚、TROS / hobot_dnn API、规格）不写进提示或 skill，由 rdk-docs MCP 按需供给
  （`moss mcp add rdk-docs npx -y rdk-docs-mcp@latest`）；提示里只留连接、探测、安全与验收契约。
  落地计划见 `docs/superpowers/plans/2026-10-09-rdk-knowledge-via-mcp.md`。
- 设备链路的能力证明必须打真实设备；进程内 ssh2 夹具随 spec 套件于 2026-11-04 删除，需要时从
  git 历史取回（参照 `scratch/real-device-verify.mjs` 的做法）。

## 任务契约 / 证据 / 验收（robotics closed loop P0-1/2/8 + Task OS）

- 闭环的"完成"判定链：`task_define`（Goal + 可机检 acceptance criteria）→ `device_deploy` /
  `device_exec` / `run_tests` 执行 → `record_evidence`（Expected/Observed/Result 结构化证据）→
  `task_acceptance`（按 metric 匹配最新 evidence 评估；缺证据 = 未完成，latest-wins 支持修复后复测）。
- 工件持久化在工作区 `.moss/`：`tasks.jsonl`、`evidence.jsonl`、`deployments.jsonl`、
  `acceptance.jsonl`，加 Task OS 的 `task-events.jsonl`（生命周期时间线）、
  `task-failures.jsonl`、`task-repairs.jsonl`、`goals.jsonl`（跨运行的 goal 汇总，见 `moss task list`）——这是任务可复现、可追踪、可分析的数据基础。
- **统一 Task Runtime（2026-09-30 Task OS 起）**：一切"完成机制"合一于一个事件驱动状态机
  （`contracts/task-runtime.ts`：draft→…→verifying→diagnosing→repairing→reverifying→accepted/failed；
  非法转移抛 `EXECUTION_STATE_INVALID`，PASS 只能来自 verdict provider，模型散文永远不是事件）。
  - 引擎 `core/task/task-engine.ts`：runTask/resumeTask 驱动 plan→execute→verify→repair→accept；
    命令验收与 robotics 验收统一为 VerdictProvider（命令裁决 > 契约裁决，`core/task/verdict.ts`，命令在 `acceptance-command.ts`）。
  - `task_define` 新建任务即入状态机（task*created→plan_ready）；`task_acceptance` 落
    verification_started/acceptance*\* 事件；`record_failure`/`record_repair`/`task_plan_update`
    是一等公民工具；`record_evidence`/`device_deploy` 落 info 事件到 timeline。
  - 四入口同一行为：`moss task run/resume/status/timeline`（headless，exit 0 仅当 accepted）、
    REPL `/task`、SDK（`runTask` 等，semver 保护）、TUI（读同一份 `.moss/` 工件）。
  - `runtime_state` 类工具不进审批（moss 自身 `.moss/` 记账）；危险类不变。
  - 能力发现：`core/task/capability.ts` 按 goal 匹配 skills/内置工具/MCP，注入 planning 上下文。
- Agent 不得以散文宣布任务成功；成功 = acceptance PASS + 背后 evidence。verify 子代理 scope 已带
  `record_evidence` / `task_acceptance`。
- **验收命令不可用/超时不是失败**：退出码 126/127 或 spawn `ENOENT` 归为 `command_unavailable`，超时归为
  `timeout`；引擎与 `task_acceptance` 工具都会直接写 `blocked_on_user{reason}` 并停止，不消耗修复预算。
  普通非零退出仍是可修复的 FAIL。`moss task list` 的 blocked 行会带原因；修正 oracle 用 `moss task resume <id> --accept "<cmd>"`（追加 note，不改历史）。
- 完成门（acceptance completion gate）在 MossAgent 内置：本 run 定义过 task_define 而无验收裁决时，
  终稿会被拦截一次并注入修正（跑 task_acceptance / 修复 / 诚实报 FAIL），之后放行——不无限劫持。
  runtime 已裁决过（engine 或上一 run 落过 accepted）时直接放行。
- **审查失败以结构化记录为准**：验证完成门（Cursor 式"检查自己的改动"）在 run 内调用过审查工具时，读 `.moss/review.jsonl` 最新记录（与 `moss review check` 同一份 verdict/findings）而不是只靠结果散文——critical/important 计数与 record id 直接进修正文案；早于本次 run 的旧记录不会拦；散文正则只留给没有账本记录的子代理审查。`review_changes` 的结果即使被截断/改写，FAIL 也不会漏。
- Robotics benchmark：`bench/tasks/device-*` 设备任务用 `requiresEnv`（无 MOSS_DEVICE_HOST 时跳过不判负）
  与 `passEnv`（凭据从父进程透传，不进仓库）；真实样本：device-observe-evidence 与
  device-deploy-verify（tier:hard）均已 1/1 PASS（deepseek-flash 驱动真机全链）。
- Task OS benchmark：`bench/tasks/task-os-{a-coding,b-device,c-failure-repair}`；C 类是"故障→诊断→
  修复→复验→验收"全链证明（oracle 必须先 FAIL 再修复）；产品指标聚合
  `node scripts/task-os-metrics.mjs [run-dir...]`。

## Portability

Linux CI 不是 macOS。改 shell 片段、临时目录或 git 路径时按这三条核对：

- **BSD awk / sed**：macOS awk 是 BWK。不要把带真实换行的字符串放进 `awk -v`，也不要在 `-v` 里写 `\n`；不要用 gawk 的 `gensub` / `length(数组)`。`sed -i` 在 BSD 上必须写成 `sed -i ''`。
- **`/tmp` → `/private/tmp`**：`os.tmpdir()` 和 `fs.mkdtemp` 可能给出含 symlink 的路径。git 的 `includeIf gitdir:` 用 git dir 的 realpath 做匹配；子进程的 `cwd` 也要先 `realpath`，否则 macOS `posix_spawn` 会以 `ENOENT` 失败。
- **TMPDIR**：macOS 的 `TMPDIR` 通常是 `/var/folders/...`（`/var` 同样链到 `/private/var`），不是 `/tmp`。临时文件和 `HOME` 下的缓存目录都可能落在这条 symlink 上。

## 验证约定（2026-11-04 起）

- **仓库当前没有行为 spec 套件。** 504 个 `test/*.spec.mjs` 已由 owner 于 2026-11-04 删除（git 历史
  `01a16fd7` 及更早仍保留）。不要假设 `npm test` / `test:filter` / `test:serial` 存在。
- **唯一验证入口是 `scripts/verify/cli.mjs`。** `npm run verify` = static + build + smoke + 五个
  examples；CI 的 `Fast gate`（`.github/workflows/ci.yml`）跑同一条命令，并用
  `VERIFY_BUDGET_SECONDS=60` 强制 60s 预算。
- **全平台 / Node 24 证据走 deep workflow**（`.github/workflows/deep.yml`）：夜跑、tag、手动触发，
  三平台 22.19 + Linux 24 跑同一门，`Deep gate` 聚合为单一状态。tag 发版必须 deep 全绿。
- **改逻辑后必须真实跑这次改动的行为**：那条命令、那次探测、或对应的 bench。`verify` 只证明编译、
  CLI 启动、示例契约与静态规范，不证明行为回归。
- 静态检查（format / lint / typecheck）是交付门的一部分，不是每一轮都跑；每一轮跑它既慢又
  会掩盖真实行为验证。
- **不要新增 spec 套件（owner 2026-11-04 明确要求保持现状）。** 不新建 `test/*.spec.mjs`、不引回
  spec 跑器；需要回归保护时，加 verify stage、可执行探测或 bench 任务。
- 动态 ESM import 一律 `pathToFileURL(...).href`（Windows 兼容）。
- `tui-interaction` 阶段在 gate 里只跑纯函数半；PTY 半（队列、搜索、`/copy` 的真实按键）要
  `VERIFY_TUI_PTY=1` 才跑（deep 的 Linux/macOS leg 已设）。改这些交互后本地带上这个变量跑一次。
- `npm pack` 探针必须 `--ignore-scripts`，并设置 `MOSS_SKIP_PREPARE=1`。npm 10 在 `--ignore-scripts` 下
  仍会执行 `prepare`（一次 clean build），会与共享 `dist/` 竞态；`prepare` 脚本靠这个变量跳过构建。
- 真实终端检查：`smoke` 覆盖 Unix PTY 启动（Windows 跳过）；tmux / screen / Terminal.app 的体感
  基准走 `npm run bench:tui-feel`（opt-in）。
- **拆模块防两类静默故障。** 结构预算 `importCycles` 统计运行时 import 环（9 个，只降不升）；`load-order` 阶段让环上的模块
  各自在全新进程里最先被加载，兜住类型检查看不见的 `Cannot access … before initialization`。不留 `export { x } from` 式转发。
  `cliIntoTui` 与 `sdkIntoCli` 恒为 0：CLI 只能动态 `import()` TUI，`src/index.ts` 不得引用 `./cli/`；共享模块放 `src/cli/`，不放 `tui/`。

## 纪律

- 改代码前先做结构导航（符号/调用关系），读真实源码确认，不从文件名猜行为。
- 只做必须做的改动，匹配现有风格；修一个 bug 时 grep 同类形状。
- 行为验证优先于静态检查：逻辑改动后跑这次改动的行为。不要用 typecheck、lint 或全量测试代替那次运行，也不要每一轮都跑它们。
- 报告真实命令与结果；没有观察到 post-condition 就不报成功。
- **不用规则指挥模型**（2026-11-26 owner 定调：尽可能发挥大模型能力，不加过多约束）：不要新增按正则读模型散文或用户措辞来注入纠正、提醒、steering，或由宿主从计划文本合成工具调用的机制。harness 只报告结构事实（stop reason、空输出、截断的工具 JSON）和完成门结果，怎么做由模型决定。回归探测 `scripts/verify/harness-injection.mjs`。

## 会话与工作区纪律（2026-10-01）

- **一个工作区同一时间只允许一个写会话**。同一 checkout 里并发跑两个 agent 会话（或"会话 + 未提交的手动编辑"）
  会让"谁的改动"不可判定：2026-10-01 实测，另一个会话正在编辑 `src/cli/tui/panels.ts`/`terminal-text.ts`，
  本会话的 `git status` 出现非本会话改动，`tsc` 在两次相邻运行间给出不同结论（对方瞬时半成品状态）。
- 长任务 / 无人值守运行一律在独立 worktree 开工：`git worktree add ../moss-<topic> -b <topic>`，
  build / test / bench / `dist/` 全部隔离在该 worktree 内；完成后再合并或推送。
- **禁止 `git add -A` / `git add .`**：只按路径暂存本次会话的改动。工作区里可能有他人未提交的改动；
  另注意 worktree 的 `node_modules` 是符号链接时，`.gitignore` 的 `node_modules/` 规则不匹配，它会显示为 untracked。
- 提交前 `git status --short` 必须只剩本次会话预期改动的文件；出现外来改动先停下来确认，不要顺手提交他人半成品。
- 跑 bench / 全量测试前确认没有其他会话在同一 worktree 构建（曾在 bench 期间 `npm run build` 破坏 A/B 对照结果）。
- 收工报告要写清 worktree 与 main 的关系（分支名、commit、是否已 push），不留"离线成果"。
- 工作区 `.moss/` 里，运行时产物由 `.moss/.gitignore` 忽略（sessions、tasks、checkpoints、
  worktrees、evidence、logs、caches）。只在第一次写入运行时工件时、且目录在 git work tree
  里才写：`.moss` 或 `.moss/.gitignore` 是符号链接就跳过，用 `wx` 创建，不改 `.git`。
  `config get` 等只读命令不创建 `.moss/`。`config.json`、`mcp.json`、`skills/`、`agents/`、
  `commands/`、`tools/`、`devices.json`、`soul.md` 仍出现在 `git status`。
