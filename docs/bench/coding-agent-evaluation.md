# Coding agent 评测与体验方向

> 研究快照：2026-11-03。目的：确定 Moss 的下一轮工程优先级，不把模拟调度或单次测试当成产品排名。

## 目标与比较方法

Moss 的目标是让用户更快拿到**独立验证过、可继续修改的结果**，同时保持交互顺畅、任务可中断恢复、权限与证据可追溯。要判断是否追上或超过 Claude Code / Codex，需要两条分开的比较轨道：

1. **Harness 轨道：**同一模型及可核对的版本、相同任务和验收、尽可能对齐工具、权限、环境、预算与采样设置，比较 harness 自身的影响。提示和协议无法完全一致时要如实记录。
2. **产品体验轨道：**使用各产品支持的默认或推荐模型、设置和权限，比较实际用户从提交任务到验收完成的体验；订阅配额与按 API 估算的成本分开报告。

记录 CLI / 模型版本、操作系统、硬件、终端与尺寸、网络和缓存状态、推理预算、权限 / 沙箱、并发、工具及任务数据版本。Moss 的 `workspace-write` 不是 shell 的操作系统沙箱；比较审批次数时必须同时说明这一差异。每个任务保留失败、超时、跳过与基础设施异常的分母；独立验收通过率、人工复核及代码可合并性分开报告。配对重复实验并提供样本量和不确定区间，样本不足时不宣称 p95 或胜负具有统计意义。

## Harness 污染与发布口径（2026-11-03 起强制）

编码基准为每次尝试、重试和独立检查分别创建主目录和临时文件目录。每次启动 CLI 都会重新生成模型配置，避免上一次失败写入的设置影响重试。启用 `MOSS_BENCH_WITH_SKILLS=1` 时，每次尝试都会从仓库重新复制技能。报告中的 `protocol.homePolicy` 为 `isolated-home-tmp-config-v2`，会计入 `protocolId`。比较历史版本时应按同一协议重跑两组。设备题显式传入的 `MOSS_DEVICE_KEY` 路径若以 `~/` 开头，会先按启动者的主目录展开。

`--keep` 保留工作区。CLI 退出后会在独立检查前清理模型配置，评测结束时移除临时主目录及其临时文件。强制结束进程可能中断清理。更换目录不限制绝对路径访问或网络访问，执行不受信任的任务时应使用独立的系统环境。

交替评测脚本 `scripts/interleave-bench.mjs` 会核对单次运行的模型、协议和样本编号，再按合并后的任务列表和样本数计算协议标识。两组使用不同的模型、目录策略、温度或新旧协议混用时，合并会报错。全部缺少协议的旧数据仍能通过 `--merge-only` 汇总，但没有协议标识。此类结果只用于诊断。

`scripts/compare-bench-results.mjs` 先列出两组的缺样本和交付成本。如果两份报告都有协议，脚本会重算并核对协议，同时核对模型名。冲突时退出码为 2，不输出配对统计。缺少协议、缺少题库指纹或配对不全时，统计只用于诊断。

部分设备题跨目录共用评分器，因此 `protocol.suiteSha256` 覆盖整棵 `bench/tasks/` 的相对路径和文件内容，包括题目、预算、初始文件和验收脚本。即使只测一道题，修改其他题也需要重新建立基线。启动前和结束时指纹不同会使报告失去协议标识，进程以 2 退出。请勿在题库下放临时产物或符号链接。指纹不覆盖目录外的依赖、服务端模型版本或两次检查之间被还原的改动，这些条件仍需单独核对。

- **0-turn 空跑分类**：`pass=false`、`subtype=error_during_execution`、`numTurns≤1`、`toolCalls=0`、`tokensIn=tokensOut=0` 且未超时的样本标记 `harness_flake`。runner 自动重跑最多 2 次；重跑恢复的样本计入总分但保留 `harnessFlake` 诊断。三次仍是 0-turn 空跑的样本 `excludedAsHarnessFlake=true`，不进入 capability/release 分母，只在 `summary.harnessFlakes.exhausted` 与 rows 中单列。
- **内部回归与能力门**要求使用新的输出标签。指定 `--baseline` 或 `--capability-gate` 时，启动模型前会校验参考报告的协议、模型名、执行题目、样本编号及从原始行重算的得分。双方都因环境缺失跳过的题目不计分。每个可执行题目在两侧都要有至少 3 个有效评分样本。默认每题尝试 3 个样本，出现重试耗尽时可增加两侧的采样数重测。
- 无可执行题目、缺少协议、覆盖不足或报告不一致时，门以 2 退出。候选运行后才发现样本不足时，保留报告供排查。可比但发生超出噪声带的回退，或困难题得分增幅不足 10 分时，对应的门以 1 退出。两种门仍使用独立检查通过率，联合交付率单列。
- `npm run bench:noise -- <标签一> <标签二>` 要求同一提交、同一协议、同一模型和相同的可执行题目。重试耗尽的空跑不参与通过率计算。若存在 `bench/results/noise-band.json`，`--baseline` 在运行前会核对它与参考报告的来源及各题采样率。旧文件缺少协议标识时需按当前协议重新测量。未提供噪声带时不允许回退。普通回归门使用单题最大摆幅，RSI 仍按聚合摆幅判定。
- **同协议对外对照**：Moss 与 Claude Code / Codex 的 harness 轨道必须使用同一 task id 集合、验收 check、模型与版本、预算、超时、重跑规则和 flake 分类。summary 记录 `protocol.taskSetSha256`；协议哈希不一致的运行不可合并为胜负结论。
- **后台进程**：agent 通过 tracked background 工具启动的进程必须携带 id/pid，并在交卷前 `exec_stop` 确认停止（或 `exec_wait` 取得必要完成证据）。foreground shell 的 `&` / `nohup` / `disown` / `start /b` 绕过注册表，直接拒绝执行；会话关闭路径等待停止确认，不把 SIGTERM 已发出误报为已停止。
- **冲突 spec**：请求把 docs / 注释 / requirements 当权威时，先对照 locked tests 产出 `SPEC-AUDIT.md`，再决定是否改代码；stale doc 与真实矛盾不改源码，审计是成功产物。
- **DeepSWE / Terminal-Bench**：在 Robogo 提供 privileged/cgroup 等公平运行条件前，Pier 数字只作内部诊断，不进入对外对照表。DeepSWE 发布口径仍为 8 样本；Terminal-Bench 内部回归至少 3 样本或使用同一 flake-aware 规则。

## 应当记录的时间与结果

### Headless 实测字段

对 `scripts/run-benchmark.mjs` 或 `scripts/interleave-bench.mjs` 设置 `MOSS_BENCH_TIMING=1`，每次尝试的 `timing` 会记录从启动子进程前到收到完整 JSONL 记录的毫秒数。未收到对应记录时字段为 `null`。关闭采集时省略该对象。

- `initMs`、`firstToolMs` 和 `firstTextMs` 分别对应初始化、第一条工具调用和第一条非空助手文本。文本时间包含上游缓冲，不能代替 TUI 屏幕回显。
- `resultMs` 为收到最终结果的时刻，`closeMs` 为进程关闭回调时刻。两者之差可用于观察退出等待。用 `resultMs - durationMs` 估计 CLI 内部计时开始前的耗时，差值也包含输出传输和调度误差。
- `firstTokenMs` 和 `promptReadyMs` 来自 CLI 的内部计时，起点不同，不与上述时间相加。
- `delivery` 同时列出独立检查通过、正常退出和联合交付数量。每次交付耗时包含失败与重试。`usageSamples` 表示输入、输出 token 均可计量的样本数。缺报会使相应的每次交付 token 统计为 `null`。明确的零回合、无工具且无用量执行错误按零用量处理。

### 其他体验指标

- `submit → acknowledged`：用户提交到屏幕出现可靠的接收状态。
- `submit → first meaningful content`、`submit → first tool`、`model request → first byte`：分别衡量可用反馈和模型响应，不能把 spinner 当作实质内容。
- 按键 → 屏幕回显，区分空闲、流式输出、工具运行、窄屏与中英文输入。
- steer 提交 → 可见排队 → 实际生效；取消 → 工具和副作用停止；审批弹窗 → 用户决定 → 继续运行。人工等待与机器耗时分开。
- 请求 → 独立验收结果；记录成功率、失败原因、复测次数、子代理冲突、后台进程和恢复结果。
- 压缩耗时、压缩前后任务目标 / 约束 / 权限 / 失败及待办的保留情况、额外 token；成本分别统计缓存读写、未缓存输入、输出、子代理、重试及失败。

本轮在 macOS、Node 22 与本地 stub 下运行 `python3 scripts/tui-feel/assert-layout.py`，观察到 **82/82** 项通过，覆盖 fullscreen / inline、四种尺寸、流式输出、滚动、审批与运行中 steer。它不是延迟基准，也不能证明超过其他产品。

## DeepSeek Super-agent 的参考价值

[DeepSeek Harness 团队的研究原型](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc823ce20251c8de8085948165c81aaa701e/README.md)于 2026-10-31 公开。官方说明它仅供研究参考、不是正式产品，公开实现也不等于内部版本或文章中的全部设计。可核对的设计包括：隔离 worker session、任务授权与订阅、持久队列 / 恢复、限制并发，以及优先展示需要人处理的工作。默认 `observe` 不自动执行从事件推断出的主动请求；明确允许的用户请求仍可执行。参见 [领域模型](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc823ce20251c8de8085948165c81aaa701e/docs/001-domain.md)、[授权](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc823ce20251c8de8085948165c81aaa701e/docs/002-authorization.md)和[执行](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/6337fc823ce20251c8de8085948165c81aaa701e/docs/003-execution.md)。

[文章的英文译本](https://offloop.org/learn/exploring-deepseek-super-agent-design)描述约 300 条合成消息、约 20 个工作请求，每种方案运行 5 次；编码工作由耗时工具模拟，消息间隔和模拟工作时间缩为原来的四分之一。图中 Super-agent 的请求到结果消息时间 p50 / p95 为 12.4 / 15.7 分钟，中性提示单会话对照为 20.4 / 29.5 分钟；分别报告约 2,323 万与 605 万 token。完整 token 构成、价格、实验轨迹与独立复现材料未获核实，不能将它们折算成美元成本，或当作真实编码速度、正确率和可复现收益的证明。微信原文在本环境触发验证，上述文章数据来自译本及其图表。

对 Moss 的近期借鉴是：先测长工具执行时的 steer 排队和生效延迟；在任务视图突出待人处理、运行中与已验收；只对适合拆分的任务使用现有隔离 worktree 与子代理，最终回到同一验收流程。不要直接照搬 5 秒自动后台化阈值：它可能改变有副作用命令的完成语义。DSH 文档说明其 worker 目录与命令 shim 不是安全隔离，应保留 Moss 已有宿主侧权限约束。

## 公开榜单候选

[SWE-bench-Live Python Lite](https://swe-bench-live.github.io/) 的 300 道题适合作为首个公开目标。2026-11-03 的[榜单数据快照](https://raw.githubusercontent.com/SWE-bench-Live/swe-bench-live.github.io/main/reports-0605.jsonl)显示第三名解决 211/300 题；若榜单和计分规则保持不变，超过该成绩至少需要 212/300。榜单会变化，正式提交前必须重新核对；这不是 Moss 的当前成绩或上榜保证。

按[官方投稿流程](https://github.com/SWE-bench-Live/submission)准备轨迹、预测补丁与评测结果，并保留每题单次运行和全部失败的记录。生成补丁的 agent 不应接触隐藏测试、测试补丁或验收器反馈；数据分离、运行环境和结果必须可复核。正式名次还取决于完整评测和榜单维护者审核。

## 当前评测缺口与推进顺序

- **P0：评测可信度。** 默认 `scripts/tui-feel/driver.py` 的历史版本只观察启动画面，没有执行 JSON 场景步骤或测回显延迟；缺 pyte 时默认 runner 会 skip 并退出 0。`assert-layout.py` 是独立且更完整的屏幕断言，二者不可混为一谈。先使场景、失败、skip 和耗时可观察。
- **P0：网关长尾与首包预算。** CLI 的 first-chunk watchdog 默认 45s（`MOSS_LLM_FIRST_CHUNK_TIMEOUT_MS`）；
  工具输出后模型可能长时间"无流式输出"，45s 会把慢网关记成 `Incomplete`。bench runner 现在为每轮设置
  `MOSS_LLM_FIRST_CHUNK_TIMEOUT_MS=120000`（可用 `MOSS_BENCH_FIRST_CHUNK_TIMEOUT_MS` 覆盖），
  减少把网关抖动误判为能力失败；仍只有零回合样本才按 `harness_flake` 重跑/排除。
- **P0：基准计分。** `scripts/bench-tbench.mjs` 曾被只读检查发现任务对象处理、通过管道获取退出码以及多样本口径的潜在问题；修复并以故意失败的 oracle 验证前，不发布比较分数。仓库的旧版 40 题锁定子集不是官方 Terminal-Bench 2.0 的 89 题榜单。DeepSWE 默认 1 样本 / 80 turns 也不能直接对照供应商的 8 样本 / 500 steps。
- **P1：交互与连续性。** 在本地 stub 和 PTY 下增加输入、粘贴、中文光标、长流、工具等待、审批、steer、Esc 和后台操作的可重复测量；再验证多次压缩、失败修复及中断重启时任务和权限是否保留。
- **P2：任务身份。** 在放开超过 50 个历史任务的内部恢复限制前，贯通当前任务 ID 到 agent turn、自动测试证据、隐式验收及相关子代理路径；不能让任务 A 的结果归到 B。
- **P3：真实任务比较。** 用官方评测器和私有真实任务集进行同模型配对重复，再分别评估默认产品体验；报告成本、独立验收和人工复核。

## 参考资料与限制

- [Claude Code 交互](https://code.claude.com/docs/en/interactive-mode)、[上下文](https://code.claude.com/docs/en/context-window)、[会话恢复](https://code.claude.com/docs/en/sessions)：官方功能说明，不能替代本机性能实测。
- [METR 同模型 scaffold 比较](https://metr.org/notes/2026-02-13-measuring-time-horizon-using-claude-code-and-codex/)：该研究中所比较 scaffold 的差异未达统计显著，结论受任务、预算和适配条件限制。
- [METR 维护者审阅研究](https://metr.org/notes/2026-03-10-many-swe-bench-passing-prs-would-not-be-merged-into-main/)：自动评分与维护者接受判断存在差距；研究中 agent 没有根据维护者反馈再次迭代。
- [METR time-horizon 限制](https://metr.org/notes/2026-01-22-time-horizon-limitations/)：time horizon 指给定成功率下可替代的人类串行劳动时间，不是 agent 实际连续运行时长。
- Codex 官方页面在本环境直接访问返回 403；相关功能描述只能暂用官方搜索索引，后续比较前需重新核对或实测。
