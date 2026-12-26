# Planning-time capability discovery

Moss 有两层容易混淆的“能力”入口：

- `moss capabilities` / `/capabilities`：给人看的当前安装能力清单。
- 本文的 capability layer：在 **task 规划前**，从目标文本中筛选相关 skills 和 MCP 工具，给规划模型一小段附加上下文。

后者不决定是否执行任务，不替代模型推理，也不授予工具权限。

## 当前实现

| 位置                                                   | 职责                                                        |
| ------------------------------------------------------ | ----------------------------------------------------------- |
| `packages/core/src/task/capability.ts`                 | 纯匹配、评分、候选排序和 prompt layer 渲染                  |
| `src/cli/task-run.ts` 的 `buildCapabilityLayerForGoal` | 加载真实 skills/MCP 清单，揭示选中 MCP 工具，注入规划上下文 |
| `packages/core/src/mcp/registry.ts`                    | MCP catalog、懒加载 reveal、连接状态与真实工具注册          |

运行流程：

```text
Goal
  │
  ├─ Load workspace + user skills
  ├─ Read MCP catalog + registered MCP meta-tools
  │
  ▼
Lexical matching and ranking
  │
  ├─ Reveal selected MCP tools; drop names that could not be revealed
  ├─ Keep MCP server search entries as a fallback
  └─ Add device guidance only when the goal matches and a target exists
  │
  ▼
Bounded planning prompt layer
```

## 输入与选择规则

### Skills

读取工作区 `.moss/skills/` 和用户配置目录下的 skills。技能名、description 和可选 `when` 参与匹配。隐藏的技能不参与评分。模型仍需通过正常 skill 工具加载正文。

SDK 的 [`searchSkillCatalog` 和 `resolveSkillReference`](embedded-runtime.md#恢复能力装配与编排) 也可用于宿主提供的目录。目录检索和规划共用词法匹配。规划允许部分关键词命中。目录检索优先精确名称和别名，其次是明确提及的技能名，其他候选需要命中触发词或全部有效查询词。

### MCP tools

CLI 合并两种视图：

- MCP registry 的完整 catalog：包含尚未向模型揭示的真实服务器工具；
- 已注册的 MCP 工具：包含每个服务器的 search meta-tool。

选中的真实 MCP 工具会先调用 registry 的 `reveal`，只有实际注册成功的名字才进入“directly callable”提示。未匹配时仍保留服务器 search 入口，让模型先搜索，而不是直接断言“服务器没有这个能力”。

MCP 工具被 reveal 不改变其审批策略；正常工具管线和宿主审批仍然生效。

### Builtin tools

`builtinTools` 字段为兼容输入保留，但当前不会作为候选评分或渲染。内置工具本来就在 provider 工具列表中，再复述一次只会占用上下文并挤掉更相关的 skill/MCP 候选。

## 文本匹配与预算

当前匹配是确定性的词法匹配，不是 embedding 或独立意图模型：

- 英文按 token、常见词干和有限的后缀变化匹配；
- 中文使用重叠 bigram，并用一个小型领域 glossary 连接部分中英文术语；
- 通用文档词、短前缀和无信息词形被过滤；
- glossary 单独产生的一个弱命中不足以选中候选；
- 候选按命中数排序，同分保持输入顺序，并避免同一类候选完全挤掉另一类。

输出预算：

- 最多 6 个候选；
- 每个名称和描述都有长度上限；描述默认最多 140 字符；
- 没有相关 skill、MCP 工具或 MCP server 时返回空字符串，不为了“显示能力”而重复内置工具清单；
- 设备提示同时要求目标像设备/机器人任务，并且当前确实解析到设备目标。

这些是有界的启发式规则，不是相关性、成功率或安全性的普遍证明。

## 失败与关闭

加载 skills、读取 MCP 或渲染过程中出现异常时，CLI 记录 warning 并返回空 layer，让任务继续。能力发现失败不应成为任务失败，但也不应静默吞掉问题。

做 A/B 或临时排除误导性选择：

```bash
MOSS_CAPABILITY_LAYER=off moss goal "<intent>" --accept "<command>"
```

`off` 只关闭这层附加上下文，不卸载技能、不关闭 MCP 服务器，也不改变权限。

## 验证边界

旧的 `task-capability-mcp.spec.mjs`、`capability-scoring.spec.mjs` 和 `mcp-capability-selection.spec.mjs` 已随仓库行为 spec 套件删除，不能再作为当前回归证据引用。

当前应区分：

```bash
npm run verify -- --stage capabilities
```

这个 stage 检查的是 `moss capabilities` 用户清单，**不是**规划期匹配算法。修改 `packages/core/src/task/capability.ts` 或 CLI wiring 时，应增加/运行针对本次行为的 `scripts/verify/` 可执行探针，并真实覆盖：

1. 相关与不相关 skill/MCP 的选择；
2. 选中 MCP 工具确实 reveal，reveal 失败的名字不出现在提示中；
3. 无匹配时的 server search fallback；
4. 无设备目标时不生成设备执行指引；
5. 异常降级有 warning，任务仍继续；
6. prompt 候选数与描述长度上限。

离线探针只能证明这些结构行为，不能证明真实模型在任意领域都能选中正确能力。

## 历史测量

早期 Task OS A/B 记录曾观察到：重复内置工具名称的 layer 在三个小样本任务上反而增加轮次，因此当前实现不再渲染 builtin 候选；MCP catalog → select → reveal 的价值路径也在当时的小样本中做过测量。

这些数字属于旧树和特定样本，不是当前版本的性能承诺。需要重新评价时，使用相同任务、模型、样本数分别运行 `MOSS_CAPABILITY_LAYER=off` 与默认 arm，并保留完整账本；不要把单次成功或单次耗时当作普遍收益。
