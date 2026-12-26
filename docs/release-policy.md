# Moss 发布策略

本文只描述**当前**版本、tag、npm 发布和证据口径。旧版本当时跑过什么、没跑什么，保留在[历史发布记录](release-history.md)，不与现行规则混写。

## 版本与公共 API

1. **main 是滚动开发线。** `package.json` 的版本号表示当前能力级别，不自动证明每个中间提交都单独发布或打过 tag。
2. 用户安装的是单包 `@rdk-moss/agent`；内部 `packages/*` 是私有 workspace，并随主包打包。
3. SDK 公共入口是 `src/index.ts`，发布产物为 `dist/index.js` / `dist/index.d.ts`。
4. 新增导出、向后兼容扩展按 minor；删除/重命名导出或破坏参数/行为属于破坏性变更，必须在提交与变更说明中明确列出。
5. `examples/` 是 SDK 契约的可运行文档。仓库没有旧的 `test/*.spec.mjs` 快照套件，不得把“类型能编译”写成完整行为兼容证明。

## 当前验证层

| 层            | 命令 / workflow              | 证明什么                                                                              |
| ------------- | ---------------------------- | ------------------------------------------------------------------------------------- |
| 静态检查      | `npm run check`              | Prettier、ESLint、TypeScript                                                          |
| 快速交付门    | `npm run verify`             | static、build、CLI smoke、离线 examples 与当前注册的 verify stages                    |
| 快速 CI       | `.github/workflows/ci.yml`   | Linux Node 22.19.0，一片静态检查、三片构建与探针，由 `Fast gate` 聚合，每片 60 秒预算 |
| 深度矩阵      | `.github/workflows/deep.yml` | 夜跑、tag、手动触发；Linux/macOS/Windows Node 22.19.0 + Linux Node 24                 |
| SDK 示例      | `npm run examples`           | [离线示例及协议探针](../scripts/verify/stages/examples.mjs)，无需真实模型密钥         |
| 模型/设备基准 | `npm run bench*`             | 需要单独模型、数据或设备环境；不是离线 verify 的隐式组成部分                          |

Deep matrix 中，Linux/macOS 跑完整门并启用指定 PTY 交互探针；Windows 跑 `static,build,smoke,examples` 支持子集。Windows 没有 Unix PTY smoke，也不能把 POSIX 工具探针结果算作原生 Windows 行为证据。

当前 `scripts/verify/stages/` 的准确数量与名称以运行输出为准。不要在 README 或发布说明中写一个需要手工维护的“探针总数”。

## Tag 的最低证据

一个版本 tag 至少应满足：

- [ ] tag 指向的确切 commit 在干净工作区运行 `npm run verify` 全绿；
- [ ] 该 commit 的 `Deep verification` 四个矩阵 leg 与 `Deep gate` 全绿；
- [ ] SDK 公共面变化已在提交/变更说明中列出，离线 examples 全绿；
- [ ] tag 说明明确列出**跑了什么、没跑什么**，并给出对应 CI run；
- [ ] 不为从未验收的中间版本补造“已通过”记录。

Tag 不自动证明真实模型质量、真实 RDK/机器人闭环、所有终端手感或所有安装网络环境。若发布说明涉及这些能力，必须另附对应实测。

## npm 发布前检查

除了 tag 证据，发布 npm 包还应核对：

```bash
npm run verify
npm pack
```

`prepublishOnly` 会再次运行 build + verify。`publish-contract` 等探针检查 tarball 文件面，但这不等于完整安装 e2e；发布前应在隔离 HOME/prefix 或空项目中实装 tarball，并至少运行：

```bash
moss --version
moss --help
moss capabilities
```

检查 `package.json` / lockfile 版本一致、bin 可用、内部包被正确 bundled、source map/build state 不进入产物。真实 provider 冒烟若未执行，应在发布记录中写明，不能由 `--help` 成功替代。

## 证据写作规则

推荐格式：

```text
Commit: <full-sha>
Local verify: <PASS/FAIL + date + environment>
CI fast gate: <run URL + result>
Deep verification: <run URL + matrix result>
Package install: <what was installed + commands + result>
Model benchmark: <task/model/samples + result, or not run>
Real device: <board/OS/tasks + result, or not run>
Known limits: <remaining failures and unsupported combinations>
```

规则很简单：**没有观察到 post-condition，就不写成功。** 历史单次数据不得删除日期和条件后变成当前承诺；旧 spec 数量不得写成当前测试覆盖；模型自述不得替代验收命令或证据。

## 历史边界

- v0.14.0–v0.20.0 等未验收中间版本不因后来补文字而获得发布证据。
- 2026-11-04 删除的旧行为 spec 套件只存在于 Git 历史；当前回归保护来自可执行 verify stages、探针、examples 和按需 bench。
- 旧版本的详细通过/失败与未执行项见[历史发布记录](release-history.md)。阅读时必须保留其日期和当时代码树语境。
