# 安全与隐私

Moss 的安全模型分为四层：**交互模式、allow/ask/deny 规则、本机/设备风险检查、可选操作系统沙箱**。它们解决不同问题，任何一层都不应被理解为“ agent 做的所有事情都可撤销”。

本地优先指会话、任务和运行账本默认保存在工作区或用户配置目录，而不是要求 Moss 账号或托管控制面。它不等于没有网络请求；模型、Web、MCP、hooks 和默认 Jev 判定都有明确的出站边界，见下文。

## 交互模式

`Shift+Tab` 在模式中循环，`/plan` 可直接进入只读规划。

| 模式           | 行为                                                                          |
| -------------- | ----------------------------------------------------------------------------- |
| `manual`       | 写操作与设备变更逐次询问                                                      |
| `acceptEdits`  | 工作区内文件工具编辑自动通过；shell 与设备变更仍按规则询问                    |
| `plan`         | 只读规划；写操作与设备变更被拒绝                                              |
| `full`（默认） | 本地写和可逆设备操作减少逐次询问；deny、本机硬拦截、敏感/毁灭性设备检查仍生效 |

常用单次覆盖：

| 旗标                               | 含义                                         |
| ---------------------------------- | -------------------------------------------- |
| `--read-only`                      | 压过其他模式的只读上限                       |
| `--workspace-write`                | manual 交互并限制 Moss 自有文件工具的写入根  |
| `--full-access`                    | full 模式；不等于允许所有设备风险操作        |
| `--accept-edits`                   | 自动批准工作区文件编辑；不自动批准任意 shell |
| `--plan`                           | 本次只读规划                                 |
| `--ask-for-approval never\|prompt` | 显式选择审批策略                             |

`/permissions` 查看当前实际生效的模式与规则，`--verbose` 显示更多来源和开关。

## 权限规则与硬拦截

规则语法为 `ToolName(pattern)`，支持 `allow`、`ask`、`deny` 三级。例如：

```text
read_file(./.env)
exec(npm run *)
write_file
```

- deny 优先于 ask 和 allow，也优先于 `full`。
- `/permissions add ...` 的会话规则从下一个工具调用起生效；持久化写法以当前 `/permissions` 帮助为准。
- `--allowed-tools` / `--disallowed-tools` 可设置本次运行的规则，不写入配置。
- 子代理继承审批边界；把任务交给子代理不会获得父上下文没有的授权。
- 本机 `exec` 的小集合高危险命令、路径逃逸和受保护路径写入仍有独立硬检查；full 跳过的是普通询问，不是这些检查。

受保护路径和 shell 静态扫描是**尽力拦截**：它们能识别直接重定向、常见文件命令和部分内联脚本，但不能完整理解任意 `node` / `python` / 其他解释器启动的子进程。运行后快照可发现部分间接修改，不等于事前隔离，也不会自动还原所有副作用。

## Hooks 的阻塞边界

项目或用户 hooks 可在工具、提示词、审批和停止等阶段执行命令或 HTTP handler。阻塞事件采用 fail-closed：无法启动、超时、异常或输出不可信时不会静默放行。

- `PreToolUse` 可拒绝调用或要求审批；`PermissionRequest` 的 allow 不会取代用户决定。
- `Stop` 可否决结束，headless 可因此以未完成退出。
- `blocking: false` 只观察，不能收紧权限。
- 项目 hooks 只有工作区受信任后才运行；信任项目就等于信任其中的代码和命令。
- HTTP hooks 会把事件 payload 发到配置的 URL，应把其中的提示词、工具输入和输出当作数据外发审查。

配置和事件详情见 [Hooks](hooks.md)。

## Shell 与可选 OS sandbox

**默认情况下，`workspace-write` 不是 shell 的操作系统沙箱。** 它约束 Moss 的文件工具，并对可静态识别的 shell 写入做检查；普通 shell 子进程仍拥有当前 OS 用户的权限和网络能力。

可显式开启本地 exec 沙箱：

```bash
moss config set permissions.osSandbox true
# 或仅在启动进程中
MOSS_OS_SANDBOX=1 moss --workspace-write
```

当前后端：

| 平台    | 后端与边界                                                                                              |
| ------- | ------------------------------------------------------------------------------------------------------- |
| macOS   | `sandbox-exec` / seatbelt；工作区可写，其他位置默认只读，网络拒绝，`.git/hooks` 与 `.git/config` 写拒绝 |
| Linux   | PATH 中的 `bubblewrap`；工作区 bind 为可写，user/pid/net namespace 隔离，网络拒绝                       |
| Windows | 没有原生内核后端；开启时本地 exec 拒绝并提示使用 WSL2 或关闭开关                                        |

其他重要边界：

- 只包装本地 `exec` / 后台 exec，且只在 `workspace-write` / `read-only` 派生模式下进入；`full-access` 按设计不进入。
- `/tmp` / 临时目录不作为通用可写区；需要联网的 `npm install`、`git fetch` 等会失败。
- 缺少或被拒绝的后端会让命令失败，不会退回普通 shell。
- MCP servers、hooks、Moss 主进程和 SSH 设备工具不被这层沙箱包装。
- SDK 宿主提供自己的命令执行器时，宿主负责实际沙箱执行；Moss 仍保留自身审批与计划逻辑。

实现位于 `packages/foundation/src/safety/os-sandbox.ts`，设计记录见 [OS sandbox](design/os-sandbox.md)，离线探针为 `scripts/verify/os-sandbox.mjs`。macOS 后端可本机实测；Linux/Windows 的正向行为需要对应平台证据，不能由参数构造测试替代。

## 设备安全

设备工具不使用本地 shell 沙箱。它们通过 SSH/SFTP 或宿主提供的 `DeviceConnection` 直接操作目标设备，并按操作内容分风险：

| 风险层        | 示例                                                                   | 默认边界                                 |
| ------------- | ---------------------------------------------------------------------- | ---------------------------------------- |
| `readonly`    | 系统信息、进程、资源、温度、普通文件列表                               | 按普通只读工具处理                       |
| `reversible`  | 可恢复的工作区同步、普通部署/变更                                      | full 可减少逐次询问，manual 等模式仍询问 |
| `sensitive`   | `/etc/shadow`、私钥、`sshd_config`、`authorized_keys`                  | 需要明确确认或已有授权                   |
| `destructive` | 重启、刷机、`/boot`/`/etc`、网络变更、卸系统包、停止关键服务、账号变更 | TTY 确认；无法交互的 headless 默认拒绝   |

可通过以下方式显式授权，deny 规则仍然优先：

- `--trust-device`：仅本进程；
- `MOSS_DEVICE_TRUST=full` 或 `permissions.deviceTrust=full`；
- `permissions.trustedDevices` / `MOSS_DEVICE_TRUST_DEVICES`：按 host 或 device id 限定；
- 匹配的 allow 规则或一次审批；
- SDK 宿主的 `deviceApprovalPolicy`：只交接宿主已经批准的 sensitive/destructive 操作，不能授予普通审批层没有的权利。

审批框里的持续信任只覆盖提示写明的命令/unit/路径范围，不代表整台设备永久可信。设备策略决定会写入证据记录；不要把日志或证据发布到未脱敏的公共位置。

Worktree 隔离只避免多个 worker 同时改一个 checkout，不是设备或操作系统安全边界。

## 凭据与日志

- `moss setup` 可将 provider 凭据保存到用户配置；也可用 `apiKeyEnv` 只保存环境变量名。
- 设备注册表 `.moss/devices.json` 只保存密码环境变量引用或密钥路径，不应保存密码值。
- 设备凭据从 `MOSS_DEVICE_*` 环境读取；设备相关值会从 Moss 启动的普通子进程环境中剥离。
- 工具输出和会话持久化包含秘密检测/脱敏，但任何自动脱敏都不是任意编码、分片或语义泄漏的绝对保证。
- `/debug` 导出的日志可能包含提示词、工具结果、文件内容和屏幕文本；分享前必须人工检查。
- 不要将 `.env`、私钥、真实设备凭据、provider key 或带敏感数据的运行账本提交到 Git。

## 出站请求与数据范围

| 功能                      | 何时发送                       | 数据与关闭/控制方式                                                                  |
| ------------------------- | ------------------------------ | ------------------------------------------------------------------------------------ |
| 配置模型 provider         | 每次模型请求                   | 发送生成所需的提示词、上下文和工具信息；选择可信 provider 与网关                     |
| Web fetch/search          | 工具被调用时                   | 发送 URL、查询词及宿主配置 headers；可用权限规则和宿主网络策略约束                   |
| 用户配置的 MCP            | 连接或调用时                   | stdio 可启动本地进程，HTTP 可发送工具输入；只信任已审查服务器                        |
| 内置 rdk-docs             | 默认配置存在，按需启动/检索时  | 可通过 `MOSS_NO_RDK_DOCS=1` 或 `rdkDocs: false` 关闭；npm 包源与文档服务各有网络边界 |
| Jev/System One            | 默认输入意图与完成检查启用时   | 发送经秘密脱敏、字符串限长的相关文本/状态；`MOSS_JEV_ENABLED=0` 全部关闭             |
| HTTP hooks / 自定义宿主   | 配置的事件或宿主逻辑触发时     | 由操作者/宿主明确配置并负责目标端的数据策略                                          |
| 更新/benchmark 等显式命令 | 命令实际访问 npm、模型或设备时 | 只按该命令的真实输出判断，不由本地安装推断                                           |

Jev 的 `MOSS_JEV_INTENT` 和 `MOSS_JEV_COMPLETION` 默认 active，其余判定默认关闭。可选择 `MOSS_JEV_PROVIDER` 或自建 HTTPS System One endpoint；设置 `MOSS_JEV_ENABLED=0` 可禁用全部 Jev 判定。CLI 详情见[命令与配置索引](cli-reference.md#jev-运行时判定)。

## 使用前的最小检查

```bash
moss doctor
moss capabilities
moss config show
moss config env
```

在真实项目中再确认：

1. 当前模式和 allow/ask/deny 规则符合预期；
2. 项目 hooks、MCP、plugins 和 agents 来自可信来源；
3. 需要 shell 隔离时显式开启并真实测试 OS sandbox；
4. 设备 destructive/sensitive 操作有独立验收和回滚方案；
5. CI/headless 中无法弹出的审批会拒绝，而不是假定自动批准；
6. 真实模型、外部服务和真机结果由各自实测验证，不由静态检查或模型自述替代。
