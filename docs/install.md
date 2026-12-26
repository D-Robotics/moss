# 安装与配置

[文档中心](README.md) · [安装](#使用-npm-安装) · [离线检查](#离线检查) · [模型配置](#配置模型服务) · [代理排查](#代理与网络排查) · [升级](#升级) · [卸载](#卸载与本地数据)

如果只想先跑通一项任务，安装后可以直接做离线检查。让模型阅读和修改项目时，再选择服务商并配置凭据。

## 环境要求

| 项目     | 要求                                                                     |
| -------- | ------------------------------------------------------------------------ |
| Node.js  | **≥ 22.19.0**；安装脚本会检查版本                                        |
| 操作系统 | Linux、macOS、Windows                                                    |
| Git      | 使用项目检测、会话分叉、子代理 worktree 等功能时需要                     |
| 模型服务 | 真实模型请求需要相应配置和凭据。`--mock`、任务状态查询和离线示例无需密钥 |

检查环境：

```bash
node -v
git --version
```

没有合格 Node 时：

- macOS：`brew install node@22`，或使用 `nvm install 22 && nvm use 22` / `fnm install 22 && fnm use 22`。
- Ubuntu / Debian：使用 [NodeSource](https://github.com/nodesource/distributions) 或版本管理器。
- Windows PowerShell：`winget install OpenJS.NodeJS.LTS`。
- 国内网络可按需设置 npm 镜像：`npm config set registry https://registry.npmmirror.com`。镜像只影响 npm 下载，不代替模型网关或代理配置。

macOS 缺少 Git 时运行 `xcode-select --install`。Windows 建议安装 Git for Windows；如果 PowerShell 拦截 `moss.ps1`，可仅对当前用户设置 `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned`，并确认 `%APPDATA%\npm` 在 PATH 中。

## 使用 npm 安装

```bash
npm install -g @rdk-moss/agent@latest
moss --version
```

如果以前安装过未加 scope 的旧 `moss` 包，先运行：

```bash
npm uninstall -g moss
npm install -g @rdk-moss/agent@latest
```

两个包会争用同一个 `moss` 命令；不要用 `--force` 掩盖冲突。

全局目录出现 EACCES 时，优先使用安装在家目录的 Node 版本管理器，或设置用户级 npm prefix：

```bash
npm config set prefix ~/.npm-global
```

然后把 `~/.npm-global/bin` 加入 PATH 并重新打开终端。

## 离线检查

在一个空目录中运行。`--mock` 使用模拟模型，验收命令仍在本机真实执行，任务记录会写到当前工作区的 `.moss/`。

```bash
moss --mock goal "检查 Node.js 是否可用" --accept "node --version"
moss task status latest --json
moss runs show latest
```

任务通过时，状态对象包含 `"phase": "accepted"` 和 `"status": "completed"`。运行记录中可以核对验收命令和退出码。这一步不需要也不会验证模型服务。

### 练习恢复一个被阻塞的任务

下面故意给出一个不存在的检查命令。正常情况下，第一条命令会显示 `BLOCKED` 并以 `1` 退出。请逐行执行，看到阻塞原因后再修正命令。

```bash
moss --mock goal "检查运行环境" --accept "missing-check-moss-example" --max-repairs 0
moss task status latest
moss --mock goal --resume --accept "node --version"
moss task timeline latest
```

在同一空目录中没有其他任务时，恢复会沿用原任务 ID。时间线保留原来的阻塞原因和新的检查结果。真实项目应改回能验证原目标的命令，例如项目测试脚本。

## 配置模型服务

### 交互式向导

```bash
moss setup
```

向导选择 provider、模型和凭据。密钥输入不会回显。完成后：

```bash
moss doctor
moss --read-only -p "总结当前项目"
```

### 使用凭据环境变量

`apiKeyEnv` 保存的是**环境变量名**。以 DeepSeek 为例，先由 shell、CI secret 或凭据管理器提供 `DEEPSEEK_API_KEY`，再执行以下命令。

```bash
moss config set provider deepseek
moss config set apiKeyEnv DEEPSEEK_API_KEY
moss doctor
```

不要把真实密钥写进命令历史、项目配置或 Git。

内置预设：

| Provider 值         | 用途                   | 常见凭据变量                                            |
| ------------------- | ---------------------- | ------------------------------------------------------- |
| `d-robotics`        | D-Robotics 地瓜网关    | 通过 `apiKeyEnv` 指定                                   |
| `deepseek`          | DeepSeek               | `DEEPSEEK_API_KEY`                                      |
| `qwen`              | 阿里云 / Qwen          | `DASHSCOPE_API_KEY`、`ALIYUN_API_KEY` 或 `QWEN_API_KEY` |
| `openai`            | OpenAI                 | `OPENAI_API_KEY`                                        |
| `anthropic`         | Anthropic              | `ANTHROPIC_API_KEY`                                     |
| `openai-compatible` | 自定义 OpenAI 兼容服务 | 通过 `apiKeyEnv` 指定                                   |

可用 `moss config set model <model>` 选择模型。单次运行也可以用 `--provider`、`--model` 和 `--base-url` 覆盖。

### 自定义 OpenAI 兼容网关

```bash
moss config set provider openai-compatible
moss config set model your-model-name
moss config set baseUrl https://gw.example
moss config set apiKeyEnv MY_GATEWAY_API_KEY
moss doctor
```

`baseUrl` 末尾可带 `/v1`；Moss 会规范化并拼接 `/chat/completions`，不要重复写完整路径。`moss doctor` 只核对配置和凭据是否存在；一次真实 `moss -p "say hi"` 才能证明当前端点可完成模型请求。

> 模型设置是配置项。`MOSS_MODEL`、`MOSS_PROVIDER`、`MOSS_BASE_URL` 和 `MOSS_API_KEY` 会被忽略，不要用它们代替 `moss setup` / `moss config set`。

## 第一次进入项目

```bash
cd your-project
moss init
moss
```

`moss init` 不需要模型配置：它检测 test/build/lint 等入口，已有 `AGENTS.md` 时不覆盖，并打印下一条带验收的运行命令。会话中的 `/init` 可以让模型在相同检测基础上生成更丰富的项目说明。

常用入口：

```bash
moss                                      # TUI / REPL
moss "检查这个目录"                       # 单次提问
moss -p "检查这个目录" --output-format json
moss goal "修复测试" --accept "npm test"
moss resume --last                        # 恢复最近会话
MOSS_NO_TUI=1 moss                        # 强制 readline REPL
```

## 配置文件与优先级

默认使用用户配置，并合并工作区 `.moss/config.json` 的项目默认值：

- Linux / macOS：`~/.config/moss/config.json`；设置 `XDG_CONFIG_HOME` 时使用其下的 `moss/`。
- Windows：`%APPDATA%\moss`。
- 兼容位置：`~/.moss`。
- 项目配置：`<workspace>/.moss/config.json`。

常用检查：

```bash
moss config show
moss config --help       # 配置键参考
moss config env          # 已登记的环境变量及来源限制
moss config validate
```

`--config-file <path>` 或 `MOSS_CONFIG_FILE` 指定本次使用的配置文件。项目 `.env` 不能设置界面语言、工作区信任或其他明确标为 process-only 的安全项。完整规则以 `moss config env` 和对应帮助为准。

界面语言默认跟随系统区域，可显式设置：

```bash
moss --lang zh
moss config set language zh
moss config set language auto
```

优先级为 `--lang` > `MOSS_LANG` > 用户配置 `language` > 系统区域。它只改变 Moss 界面文案，不强制模型回答语言。

## 从源码开发

```bash
git clone https://github.com/D-Robotics/moss.git
cd moss
npm ci
npm run verify
```

`npm ci` 的 `prepare` 会构建 `dist/`。需要把当前检出装成全局命令时：

```bash
npm install -g --install-links .
moss --version
```

也可以不安装，直接运行：

```bash
node dist/cli.js --help
node dist/cli.js capabilities
```

仓库规则见 [AGENTS.md](../AGENTS.md)，验证覆盖边界见[发布策略](release-policy.md)。

## 升级

npm 全局安装：

```bash
npm install -g @rdk-moss/agent@latest
moss --version
```

源码检出：

```bash
git pull
npm ci
npm install -g --install-links .
```

`moss update` 只根据检测到的安装方式打印建议命令，不会自行升级。可用 `moss update --dir <checkout>` 指定源码位置。

## 卸载与本地数据

```bash
npm uninstall -g @rdk-moss/agent
```

这只移除命令，不自动删除用户数据：

- 用户配置目录和其中的凭据/设置；
- 各项目的 `.moss/` 会话、任务、证据、运行账本和项目配置；
- `~/.moss/cache/npx` 等缓存；
- 源码检出和 npm 缓存。

`moss uninstall` 只打印相关路径，不执行删除。删除配置或项目 `.moss/` 前请先备份；其中可能有仍需保留的凭据引用、任务历史与未收尾工作。

## 代理与网络排查

需要显式代理时，在启动 Moss 的进程中设置：

```bash
export HTTPS_PROXY=http://127.0.0.1:1080
export HTTP_PROXY=http://127.0.0.1:1080
export NO_PROXY=localhost,127.0.0.1,::1
```

地址、端口和认证方式以你的代理为准。Node fetch、模型网关、Web 工具和 MCP 是不同网络路径，不能只凭代理日志中的一次 `CONNECT` 判定全部可用。

建议按层排查：

1. `moss doctor` 核对 provider、model、baseUrl、凭据引用和运行时信息。
2. `moss -p "say hi"` 验证真实模型端到端响应。
3. `moss mcp list` / `moss mcp test <name>` 单独检查 MCP。
4. `moss device test <id>` 单独检查 SSH 设备。
5. 启动较慢时设置 `MOSS_STARTUP_TIMING=1`，定位到具体阶段。
6. 如需排除内置 RDK 文档服务，使用 `MOSS_NO_RDK_DOCS=1` 做对照。

连接失败时先检查 DNS、代理、防火墙、TLS、流式响应和超时，不要把网络故障当成“模型不够快”。

### 板卡不能访问外网

通常不需要在板卡上安装 Moss：Moss 运行在开发机，通过 SSH 设备工具连接 RDK / Linux。模型请求和文档检索发生在运行 Moss 的一端，板端只需满足任务自身的运行时依赖。

只有要在板卡本地运行 Moss 时，才需要为板卡配置 Node、npm、Git 和出网代理。RDK 推理运行时与 Moss 安装是两件事，见 [RDK 板端依赖](rdk-board-deps.md)。
