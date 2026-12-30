# 把 Moss 嵌入一个新产品

适用于包含 `mossRuntimeCapabilities.version === 1` 的源码与安装包。使用 Node.js 22.19+ 和 ESM，在 IDE 扩展宿主、桌面应用的 Node 进程、Web 后端或 CLI 中运行。浏览器通过自己的服务传递事件、审批决定和用户答案。所有示例只从 `@rdk-moss/agent` 导入。

## 第一次运行

[最小示例](../examples/embedded-runtime.mjs) 会创建独立临时工程、读文件、显示差异、批准修改、运行真实测试并检查结论，最后关闭运行时并清理工程。示例模型给出预先写好的工具调用，无需联网或密钥。只在一次性工程里使用示例的审批回调。

在要交付的 Moss 提交上，从仓库根目录执行以下命令。它们用本地打包产物创建一个独立的消费方。已发布的 npm 版本可能尚未包含这些接口。

```bash
npm ci --ignore-scripts
npm run build
consumer="$(mktemp -d)"
MOSS_SKIP_PREPARE=1 npm pack --ignore-scripts --pack-destination "$consumer"
cp examples/embedded-runtime.mjs "$consumer/"
cd "$consumer"
npm init -y
npm install --ignore-scripts ./rdk-moss-agent-*.tgz
node embedded-runtime.mjs
```

把示例换成自己的产品时，接入点如下。`host` 代表产品已有的服务，完整离线实现见上面的示例。

```ts
import { createMossRuntime, mossRuntimeCapabilities } from '@rdk-moss/agent';

if (mossRuntimeCapabilities.toolReceipt !== 1) throw new Error('Unsupported receipt version');
const runtime = createMossRuntime({
  llmProvider: host.model,
  workspaceDir: host.mountedProject,
  storageDir: host.privateStateForAccountAndProject,
  sessionKey: host.conversationId,
  executionAdapter: host.commands,
  requireExecutionAdapter: true,
  tools: host.tools,
  allowedTools: host.allowedToolNames,
  hooks: { onBeforeToolExec: (request) => host.authorize(request) },
  userQuestionMode: 'deferred',
});
const unsubscribe = runtime.subscribe((event) => host.render(event));
try {
  const { conclusion } = await runtime.chat('修复边界条件并复测', {
    taskFlow: false,
    acceptance: { criteria: [{ metric: 'tests_pass', expected: '==true', scope: 'local' }] },
  });
  host.showDecision(conclusion);
} finally {
  unsubscribe();
  await runtime.close();
}
```

普通对话用 `chat`。需要跨请求修复、暂停或审计时用 `runTask`。需要模型决定如何拆分时用 `runWorkflow({ goal })`。三者共用模型、工具、执行限制和审批。一个实例对应一个会话，同一时间只运行一个请求。长期在线的进程可保留实例，在会话结束时再关闭。

可分别检查 `mossRuntimeCapabilities` 的 `diagnosticChecks`、`initialToolDecision`、`subagentAssessment`、`skillSearch` 是否为 1。需要兼容模型首轮直接调用工具时，启用任务意图修订的宿主可显式设置 `allowInitialToolDecision: true`。默认关闭。只有首次单条普通输入、尚未绑定任务且模型实际请求了已提供的工具时，Moss 才能根据这批调用补齐执行计划。后续修订、截断与决策修复仍走严格校验。宿主无需解析提示词、伪造调用或回执。每次执行仍需通过权限与审批检查。

## 产品边界与接口清单

| 领域         | 主线已有能力                                                   | 这次开放、合并或新增的接口                                                                                                                           | 宿主保留的责任                                     |
| ------------ | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 任务与验收   | 契约比较器、完成检查、任务状态机                               | `ChatResult.conclusion`、`TaskRunResult.conclusion`、`evaluateChatConclusion`、`taskConclusion`、`recordHostEvidence`、`hostEvidenceInputVersion`    | 提供要求、可信观测和项目验收命令                   |
| 执行事实     | 工具事件、执行钩子、消息历史                                   | `ToolExecutionReceipt`、`ToolExecutionFacts`、`ToolContext.reportExecutionFacts`，统一生成回执                                                       | 自有工具报告实际结果，按回执 ID 去重               |
| 文件         | 路径检查、读写工具、补丁与 CLI 差异显示                        | `runtime.readFile`、`readWorkspaceFile`、`fileReadScope`、`ToolApprovalRequest.fileChanges`、`prepareFileChanges`                                    | 授权目录，展示预览，处理并发编辑和最终写权限       |
| 执行环境     | `CommandExecutionAdapter`、`AcceptanceExecutor`、设备连接端口  | `target`、`purpose`、`discoverTests`、`requireExecutionAdapter`，复用到普通命令、测试、复测、后台和子任务                                            | 沙箱、文件挂载、身份、超时、终止进程与真实设备     |
| 生命周期     | `runTask`、`resumeTask`、`VersionedSessionStore`、工具挂起协议 | `pause`、`cancel`、`status`、`events`、`listTasks`、`revise`、`history`、`pendingTool`、`pendingQuestion`、`resumeTool`、`answer`、`withTaskStorage` | 分配存储域、保护数据、转发用户决定                 |
| 能力和上下文 | 提示层、上下文裁剪与压缩、工具延迟展开                         | `discoverCapabilities`、`onCapabilityExpansion`                                                                                                      | 注册工具与技能，提供权限范围、项目事实、产品上下文 |
| 技能         | 目录、召回和按需加载                                           | `loadSkillCatalog`、`selectActiveSkills`、`renderModelCatalog`、`searchSkillCatalog`、`resolveSkillReference`、`createSkillTool`、`skillFilter`      | 提供授权目录并在加载前复核来源和文件版本           |
| 多 Agent     | 声明式工作流与子 Agent                                         | `runWorkflow`、`workflows`、`runAgentWorkflow`、`parseWorkflowPlan`、`planWaves`、`loadWorkflowState`、`listWorkflowStates`、`summarizeWorkflow`     | 资源上限、可选专家、未知写入的人工核对             |
| 统一入口     | `MossAgent`、原生 CLI、SDK 根导出                              | `createMossRuntime`、`MossRuntimeOptions`、`MossRuntimeEvent`、`subscribe`、`close`、`mossRuntimeCapabilities`                                       | 版本选择、账号权限、交互和产品数据管理             |

## 让用户选择命令和传输文件

命令发现和传输规划都是纯函数。宿主读取授权目录，Moss 根据传入的内容和文件名返回候选项。对应的版本标识为 `mossRuntimeCapabilities.projectCommands`、`projectRunCommands` 和 `projectTransfer`。

```ts
import { discoverProjectCommands, planProjectTransfer } from '@rdk-moss/agent';

const choices = discoverProjectCommands({ 'package.json': '{"scripts":{"check":"node --test"}}' });
// [{ label: 'check', command: 'npm run check', source: 'package.json' }]
const plan = planProjectTransfer({ source, destination, previous });
```

`discoverProjectCommands` 只读取传入的根 `package.json`，返回脚本名适合作为单个命令行参数的候选项。未找到脚本时返回空数组。没有默认动作。脚本可以执行任意代码，宿主应在执行前展示目标、目录和命令并核对授权。

当 `mossRuntimeCapabilities.projectRunCommands === 1` 时，宿主可以用根导出的只读列表 `projectCommandFiles` 探测其他固定入口。只把已确认可读的普通文件名放进 `entries`，跳过目录和符号链接。根目录缺少 `package.json` 时传 `null`。命令发现不会导入项目或执行脚本。

```ts
import { discoverProjectRunCommands } from '@rdk-moss/agent';

const result = discoverProjectRunCommands({
  packageJson: '{"scripts":{"check":"node --test"}}',
  entries: new Set(['pnpm-lock.yaml', '__main__.py']),
});
// result.commands 中有 pnpm run check 和 python3 .
```

脚本优先遵循 `packageManager` 中的 `pnpm@` 声明。未指定时，只有 pnpm 锁文件且没有 npm 锁文件才会选择 pnpm。其余情况沿用 npm。独立入口还支持 Python 的 `__main__.py`、CMake、Make 和 Compose。CMake 优先于 Make。可传入 `python: 'python'` 选择解释器，默认使用 `python3`。若宿主确认某个根目录测试文件导入了 unittest，可将其文件名加入 `entries` 并同时传作 `unittestFile`。没有其他候选时返回固定的 unittest 发现命令，文件名仅用于展示来源。

`commands` 为空时，`emptyReason` 区分缺少包清单（`no-manifest`）、清单无效（`invalid-manifest`）和没有可用脚本（`no-scripts`）。宿主仍可让用户填写明确的命令。

`planProjectTransfer` 接受三个 `{ path: string, sha256: string }[]` 清单。使用以 `/` 分隔的相对路径和 64 位十六进制内容摘要。路径重复、包含上级目录、指向凭据文件或摘要格式错误时抛出 `USER_INPUT_INVALID`。

- `source` 是用户选择的源文件，`destination` 是目标上这些路径的实况，缺失的文件不列入。读取失败时停止，不可视为文件缺失。
- `previous` 是同一用户、项目、目标和目录上次核实传输完成的清单，首次省略。目标已有未受管文件、受管文件被修改或消失时，`conflicts` 列出冲突路径。请在传输前解决冲突。
- `upload` 列出新增或变更路径，`unchanged` 列出未变路径。先前有、当前未选的文件列入 `removed`，不要据此删除目标文件。`version` 只标识所选源路径和内容，与清单顺序无关。

宿主负责核对实际目录边界、符号链接和写入前版本。传输后读回核实，再更新基线。即使命令失败，已核实的副本仍可供下次复测。把命令、目标、目录、版本和实际退出状态一起记录。重新打开项目时只恢复配置与结果，等待用户明确重跑。

当 `mossRuntimeCapabilities.projectTransferBatches === 1` 时，可以从 SDK 根导入下列两个函数。

- `isProjectTransferPath(path, { discovery: true })` 用于目录遍历。它会排除隐藏条目、默认构建产物、缓存及常见凭据文件。显式选取文件时省略第二个参数，保留对相对路径及凭据的基本检查。过滤文件名无法排除所有敏感内容，请展示实际文件清单并核对授权。
- `batchProjectTransfer(files, { maxFiles, maxBytes })` 按输入顺序把 `{ path, bytes }[]` 划分为路径数组。两个上限均为正安全整数。单个文件超限、重复路径和无效大小会抛出 `USER_INPUT_INVALID`。按需读取每批内容，检查源版本，再写入并记录已核对的批次。压缩包开销、远程命令长度和目标目录检查由宿主处理。

## 断开连接后查询远程命令

当 `mossRuntimeCapabilities.remoteJobs === 1` 时，从 SDK 根导入 `buildRemoteJobCommand(request: RemoteJobRequest)` 和 `decodeRemoteJobReceipt(stdout, jobId): RemoteJobReceipt`。目标端需要 POSIX、Python 3、可写的临时目录和支持文件锁的文件系统。宿主负责审批命令、绑定用户与执行目标、传输和持久化。

1. 每次获批后生成独立的随机 UUID v4，在派发前保存。构造 `{ action: 'start', jobId, cwd, command, timeoutMs }`，其中 cwd 为目标端真实绝对目录，超时最长 24 小时。通过宿主连接执行返回的 shell 命令，检查传输结果和退出码，再解码标准输出。
2. 重连后只发 `{ action: 'read', jobId }`。状态为 `unknown` 或通信失败时保留不确定性，不要自动重发启动命令。取消用 `cancel`，继续查询直到取得最终回执。取消针对子进程组，不能撤销已发生的副作用。
3. 持久化终态后用 `forget` 清理。运行期间及清理前，目标端 `/tmp/.moss-job-<jobId>` 保存受限权限的状态和最多 16 KiB 的过滤后输出。常见敏感行和超长行会被遮蔽，不要在命令或输出中包含凭据。目标重启、临时目录被清理或系统终止进程都可能令结果无法确认。

终态回执中的 `outputTruncated` 表示是否因长度限制或未能读完管道而丢失输出。旧记录缺少该字段时，采集是否完整未知。脱敏仍然独立生效。

## 绑定工作位置

`VersionedSessionStore.enterContextScope(key, scope, { binding, boundaryMessage })` 接受宿主生成的非敏感工作位置摘要。相同作用域首次登记摘要时保留已有消息和修订，返回 `false`。后续切换工作位置与切换作用域使用同一事务，待处理输入会阻止切换。切换成功时保留源历史并开启新修订，只有宿主选择的交接文字会进入新上下文。通过 `activeContextScope(key)` 读取当前 `id`、`revision` 和可选的 `binding`。省略摘要不会清除同一作用域已有的绑定。

同一逻辑项目连续更换多次位置时，`handoffTranscript(key)` 返回经更正的问答文字和更正记录。该范围在切换项目后重新开始。用 `snapshot(key)` 查询当前工作的证据，不能用历史问答替代原始回执。

## 如何判定完成

Go 包级的 `ok` 也可能来自全部跳过的用例。要求验收测试时请使用 `go test -json ./...` 或 `go test -v ./...` 保留用例级结果。Moss 自动发现的 Go 测试已使用 JSON 输出。

测试套件需提供能确认用例实际运行的报告。使用 Node 内建测试运行器时，建议用 `node:test` 注册具名用例，见[嵌入示例](../examples/embedded-runtime.mjs)。只发现用例、只看到文件级占位或报告被截断时，不能据此认定通过。独立断言脚本可以直接用解释器执行。包管理器的可选脚本可能跳过，未测到检查时保留缺证，已观察到的非零退出仍为失败。

普通对话中，对同一设备修改文件后，Moss 按执行目标和命令核对真实复测回执。新的写入会使旧的通过记录失效。缺失退出码、写入失败或改在另一台设备上测试都不能据此判定通过。显式验收条件仍按原契约检查。

`TaskConclusion` 按 `taskId` 和 `revision` 标识。普通对话的 `taskId` 是本次运行 ID。`criteria` 给出各项 `metric/expected/observed/required/result/evidenceId`，`unmet` 也包含可选项，`evidenceIds` 指向回执或账本记录。`reason` 给出停止或失败原因，`recovery` 给出能否继续、是否要重新规划以及可用的会话或挂起标识。

- 只有 `accepted` 表示当前判定通过。`partial` 表示必选项通过，仍缺少可选项。`failed` 表示验证失败。`incomplete` 和 `unverified` 分别涵盖条件不足和没有可验证检查的普通回答。纯代码解释可以有用且保持 `unverified`。
- `denied`、`blocked`、`cancelled`、`unknown` 分别表示拒绝、阻塞、取消和结果未确认。工具成功仅说明该调用成功。财务结算、外部部署等产品动作需要独立授权。长任务只按最终返回值或 `task_end` 结算，期间的 `done` 只结束一个模型回合。
- 普通对话用 `taskFlow: false` 关闭任务工具。未显式指定条件时，Moss 汇总本轮可识别的测试与构建等检查。测试 A 失败后，测试 B 成功不能消除 A 的失败。已知文件变更使之前的通过记录失效。宿主工具必须报告 `changes`。任意外部编辑和未报告副作用无法从对话推断。需要耐久验收时用任务和带版本的观测。
- 长任务支持 `runTask(goal, { acceptanceCriteria })`，也可用 `acceptanceCommand`。命令退出 0 是命令验收的通过条件。命令优先于所有未标记 `hostOnly` 的契约项，包括宿主传入的普通条件。新增的 `hostOnly: true` 条件即使与命令并用也必须独立满足。命令不可用或超时会阻塞，普通非零退出进入有限修复。设备条件需匹配 `targetDeviceId` 和执行证据，设备测试不能满足本地条件。

旧版报告缺少结构化验证结果时，可用 `testReportStatus(command, output)` 读取测试统计。返回 `passed`、`failed` 或 `undefined`（未识别）。只将它用于检查报告内容，仍须核实退出码、执行目标与回执身份。新运行直接使用 `receipt.verification`，展示文本可能被截断或已脱敏。

按需恢复被截断的证据时，已有会话快照可直接调用 `readContextToolEvidence(snapshot, query)`。使用 `VersionedSessionStore` 的宿主可直接调用 `store.readToolEvidence(sessionKey, { sourceId, match, offset, block })`，无需为单个来源加载所有历史。除 `sourceId` 外的查询条件均可省略。先按账号和工作区选定会话库。切换项目、撤回记录及内部工具调用仍受可见性检查。旧回执缺少工具名时可能需要读取完整历史以确认调用归属。

恢复中断任务或只读核对上一次操作时，宿主可用同步方法 `store.originalToolCalls(sessionKey)`。它按结果顺序返回当前上下文范围内的 `OriginalToolCall[]`。每项包含 `invocationId`、`receipt`、`input`、`sourceId` 和 `block`。调用编号可以跨轮复用。只关联同一原始助手批次和同一上下文代际的工具消息，缺少有效回执、归属不明、重复或导入的记录不参与关联。旧记录仍可按原有可见性规则查阅文本。读取原结果时用返回的 `sourceId` 和 `block`，不要手算并行批次中的下标。`context_source_read` 自身的调用可计入历史，但不能把摘录再次当成原始证据。

将 `invocationId` 与 `unsettledInvocations(sessionKey)` 中的原始派发 ID 精确比对，并核实工具名。不要用终态回执猜测其他重试或观察的结果。原请求参数只说明请求内容，缺少关联记录也不能解除写入保护。读取不会重放工具、确认审批或结清未决写入。宿主仍须按账号、会话、项目、运行和目标授权，跨端只发布经过筛选和脱敏的字段。

同一批次中，若原请求唯一，唯一的结构化回执明确为未下发的拒绝，额外的无回执副本不会抹去这次拒绝和原请求路径。未下发记录只能用于展示，不可给未决写入贴标签。重复提议、重复回执和归属不明的结果均不能提供执行或验收依据。

需要让模型自主取回原文时，将 `store.contextSourceReadTool(sessionKey)` 加入本轮可用工具。宿主只决定是否开放。SDK 校验执行会话和查询参数，返回当前有效的证据片段。切换会话时重新绑定工具，子任务不能沿用父会话的读取权限。首次打开已有数据库会为内部调用建立索引。

宿主若需按名字注册多处编辑或用户提问，可直接导入 `multiEditTool` 和 `askUserQuestionTool`。请使用既有审批和挂起协议。

### 宿主测量

`expected` 支持数值比较、相等、包含、存在等表达式。模型不能通过把 `source` 写成 `host` 来满足 `hostOnly`。普通对话保留六个本地指标 `tests_pass`、`build_ok`、`typecheck_ok`、`lint_ok`、`format_ok`、`check_ok`，由对应检查产生。外部测试系统请使用独立指标名。下面是普通对话的例子。

```ts
const criterion = { metric: 'score', expected: '>=90', hostOnly: true } as const;
const reply = await runtime.chat('提高质量评分', {
  acceptance: {
    criteria: [criterion],
    async collectEvidence({ taskId, revision, signal }) {
      const measurement = await host.measure(signal);
      return [
        {
          taskId,
          taskRevision: revision,
          evidenceId: measurement.id,
          timestamp: Date.now(),
          source: 'quality-service',
          metric: criterion.metric,
          observed: measurement.score,
          result: measurement.score >= 90 ? 'pass' : 'fail',
        },
      ];
    },
  },
});
```

长任务可以在知道任务 ID 和修订号后调用 `await runtime.recordEvidence(record)`。异步测量前先取 `const hostInputVersion = await runtime.inputVersion()`，无法取得版本时不要提交。将这个值与测量结果一同传入，旧版本或旧修订会被拒绝。省略版本时仅能绑定提交时的输入。宿主应保证远端测量对象与挂载工作区一致。成功登记后调用 `resumeTask(id)` 对已停住且可恢复的任务重新验收。`status(id)` 只读已提交的快照、契约、证据、事件和结论，查询本身不会触发复测。

## 工具回执、文件和执行端

`hooks.onToolResult(call, result)`、`tool_end.receipt`、`ChatResult.toolResults[].receipt` 和 `history()` 中的 `tool_result.receipt` 共享同一回执身份。CLI 的 `-p --output-format stream-json` 在 `user.message.content[]` 返回回执，在 `result.conclusion` 返回结论。`-p --output-format json` 和 `moss task status <id> --json` 也提供结论。

按租户和 `receiptId` 去重。同一个模型调用 ID 可以在后续回合重复使用。`dispatched` 表示工具实现被调用，`mutating` 表示具备改变状态的能力。`status` 取 `succeeded`、`failed`、`not_executed`、`denied`、`cancelled`、`timed_out`、`unknown` 或 `replayed`。`replayed` 不构成新证据。只有观测到的事实才有 `exitCode`、`target`、`version`、`changes`、`verification`、`backgroundId` 或 `evidenceIds`。空退出码不能当成 0。自定义工具通过 `ctx.reportProcessExit`、`ctx.reportExecutionFacts` 和 `ctx.reportUnknownMutation` 上报。

用 `pairToolResults(calls, results, { runId, sessionKey })` 替换宿主的编号配对逻辑。请保留 `ToolCall.turn`，这样即使模型在不同回合复用了编号，复测也能对应到正确的调用。缺少回执、同一回合编号重复、工具名或运行身份不符时，配对行的 `result` 为 `undefined`。旧记录缺少回合时，按单个回合分别配对，省略第三个参数时允许旧记录缺少回执。`evaluateChatConclusion` 需要完整回执。挂起工具恢复后直接读取返回的 `conclusion`，由运行时验证原调用身份，保留原回执的 `runId`。

小窗口和精简工具声明只裁剪可选参数。宿主扩展工具时，在 `inputSchema.properties` 和 `required` 中同时声明必填项。对绑定工作区执行适配器的 shell 工具，可在受信元数据中用 `approvalOnlyParameters: ['effect']` 标注只参与准入的必填字段。不得列入会改变命令、目录、目标或执行方式的字段。适配器需要稳定的非敏感 `target`。

首次参数校验因缺少这些字段而失败时，回执的 `commandBinding` 保留原目标、工作区摘要和缺失字段。此时 `dispatched` 仍为 `false`。后续回合中，同一会话、运行、任务及修订下，仅补齐缺项、通过正常审批并在原环境前台成功执行的命令可以解除该预检阻塞。原回执仍在历史中，失败的测试仍须独立复测。没有绑定的旧记录、钩子改写后的失败、拒绝、取消、超时、未决写入和重放均不能据此恢复。

输入准入和网关预估可直接使用 `estimateTokensForText(text)` 和每张图片的 `IMAGE_TOKEN_ESTIMATE`。完整历史使用 `estimateMessagesTokens`。这些估值用于分配上下文，实际用量以模型服务返回的 usage 为准。

`diagnostics` 的 `receipt.diagnosticChecks` 逐项记录 `kind`（`typecheck`、`lint` 或 `test`）、`exitCode` 和 `status`。完整检查通过才产生项目级通过证据。过滤视图中的零错误记为 `unknown`，启动失败或未收集到测试记为 `blocked`。历史记录缺少这些字段时应重新验证，不能用摘要补造证据。

`analyzeVerificationCommand(command)` 返回已识别的命令步骤 `steps` 和检查类别 `checks`。管道、尾命令或重定向可能遮蔽检查结果，此时 `maskedChecks` 列出缺少独立结果的类别。解析结果只供分类，不授予执行权限，也不能证明命令已运行。不要执行解码出的参数。

对于宿主自行执行的断言，调用 `assessCommandVerification({ command, exitCode, output, timedOut })`，传入截断前的标准输出和标准错误。返回的 `status` 为 `passed`、`failed` 或 `no-evidence`。缺少退出码、超时或测试退出码被遮蔽时保留未确认状态。普通管道断言按整体退出码判断。已识别的测试报告即使进程退出 0 也可能失败。单独的 stderr 警告不会导致失败。前台 `exec` 和 `device_exec` 复用相同的报告判断。

后台任务无需保存命令原文。宿主在下发时调用 `describeCommandVerification(command)`，把返回的 `CommandVerificationProfile` 绑定到自己的运行记录。该描述只包含固定类型、版本号和布尔值，可用 JSON 保存，不含脚本名、路径或参数。恢复时先核对运行和目标，再调用 `assessCommandReceipt({ profile, exitCode, output, timedOut })`，传入同一执行的完整输出。它与直接验收使用同一判断逻辑。缺失、损坏或无法识别版本的描述返回 `no-evidence`，保留原始进程回执。描述本身无法证明身份或授权，请勿采用客户端提供的描述。

两个接口和命令适配器的 `CommandExecutionResult`、`DeviceCommandResult` 都接受可选的 `truncated`。采集时丢失输出就传入 `true`，完整报告验收后再缩短界面显示无需设置。测试与自检报告中明确的失败仍然有效，片段中的通过信息返回 `no-evidence`。直接调用 CTest、unittest 或 pytest 时，零退出码还需要完整报告才能证明执行过测试。普通自定义断言继续按退出码判定。

测试套件启动器需要有执行过用例的报告。仅列出用例、查看帮助或跳过可选脚本不能提供通过证据。通过包管理器转发过滤选项时，同样核对测试结果。使用名称、跳过条件、分片或 `--test-only` 筛选 Node 测试时，验收依据包括用例记录和完整统计。仅测试文件载入成功无法证明选中的用例运行过。使用仅输出圆点的报告器时，请改用 TAP 或 spec 复测。

多个测试命令共用一份输出，且其中有测试要求独立报告时，描述中的 `sharedReport` 会标记无法区分的报告来源。此时即使进程退出码为零，一次成功的报告也无法证明其他检查已通过。请逐条独立运行检查，保留原目标和参数。

宿主用 `hostEvidenceInputVersion(workspaceDir, signal, paths)` 核对显式输入时，传入已授权的相对路径列表，两次保持同样的路径和顺序。指纹包含实际工作目录的设备号和文件标识，不包含目录时间戳。传入列表时只额外核对所列文件。省略列表时，Moss 扫描工作区并排除 CTest 工程在 `Testing/Temporary` 下生成的未跟踪日志和耗时数据。已纳入 Git 的文件仍参与核对。

直接运行命名明确的项目自检脚本时，`analyzeVerificationCommand` 会标注 `selfCheck: true`。已有测试类别保持不变，新识别的脚本归入 `check`。例如 `python3 "check project.py"` 报告 `42/43 checks passed`，即使整体退出 0 也未通过。缺少结构化退出码的历史记录可用 `testReportStatus(command, output)` 解读报告，无法辨认时返回 `undefined`。仅凭报告不能补造退出码。使用 `steps` 比对解码后的参数时保留路径大小写、目录和执行目标。

项目自检的进程失败与报告失败分别记录。例如 `node check.mjs` 非零退出，仅输出 `failed`，后续同目标独立运行退出 0、仅输出 `ok`，可以解除进程错误，仍没有自检通过证据。若前次有明确的 `FAIL` 或失败计数，则须在相同目标上重新获得明确的通过报告。非零退出时也保留已观测到的 `verification: 'failed'`。

任务决策提交后，工具回执的 `taskRevision` 记录派发时的 `TaskIntentSnapshot.revision`。用 `acceptance.revision` 指定当前修订，省略时取配对回执中的最新修订。只要存在带修订的回执，其他修订和无修订的回执都不能为当前检查背书。全部缺少修订的旧记录仍由宿主先按账号、项目、决策和目标筛选。

`TaskConclusion.verificationGaps` 在检查缺证时返回。每项包含 `metric`、`scope`、`reason`、`turn` 和 `receiptId`。管道遮蔽退出码时原因为 `masked_exit`。命令已执行但缺少完整报告时，工具回执保留 `verification: 'unknown'`，缺证原因为 `missing_report`。例如 `npm test` 通过后再次运行 `npm test | tail`，旧通过证据失效。只有后续回合在原环境独立复测同一目标成功才能解除缺口。缺证据对应 `no-evidence`，明确失败仍保留失败证据。拒绝、取消或未知写入不会变成成功。展示中断前的进度时也须读取最新结论。

`hasSuccessfulToolOutcome(result)` 核对执行状态、退出码和验证结果，排除重放。先按宿主权限和任务修订筛选配对行，再用 `verifiedToolEvidence(conclusion, rows)` 读取已通过条件对应的 `metric`、调用 `id`、工具 `name`、`turn`、`receiptId` 和 `evidenceId`。工具可以提供独立的证据编号，因此后两个字段可能不同。跨端关联时采用相同的脱敏映射，避免暴露原始会话标识。外部测量仍按 `evidenceId` 读取。`verificationMetrics.test` 等常量给出内置检查对应的指标名。

1. 文件预检查会验证读取、内容和目标版本，成功后才进审批。`fileChanges` 列出路径、操作类型、前后版本及可展示的 `diff`。移动、大文本或需脱敏的内容可能返回 `diff: null`，此时宿主可以拒绝或提供受控查看。修改工具输入时先调用 `await request.prepareFileChanges?.(updatedInput)`，展示新预览后再返回 `{ approved: true, updatedInput }`。
2. 明确拒绝返回 `{ approved: false, denialClass: 'user', reason }`。Moss 停止后续派发。已派发的并行操作仍需核对。若由策略拒绝，返回 `denialClass: 'policy'`。工厂将未指定类别的拒绝视为用户拒绝。没有审批回调时默认只放行只读和运行时记账操作。重新授权后用新请求继续。对拒绝的长任务需重新执行时传 `resumeTask(id, { replan: true })`，默认恢复先验证。
3. 写入前重新校验目标，写后读回。用 `await runtime.readFile(change.path, change.afterVersion)` 获取完整文本和版本。读取限制为可无损解码、无需脱敏的普通文本，最多 50 MiB。默认读取状态按实例、工作区和会话隔离，直接使用 `readWorkspaceFile` 时用同一个 `fileReadScope` 对象衔接宿主读取与 Agent。跨进程写入仍需宿主的文件锁或沙箱。预览范围是内置结构化文件操作，任意 Shell 命令不能预先推导完整补丁。
4. `executionAdapter.execute(spec)` 接收 `purpose`、工作区、命令、超时、取消信号和可选输出回调，返回 `{ exitCode, stdout, stderr, timedOut }`。远端发现用 `discoverTests` 返回 `{ run, skipped }`。`requireExecutionAdapter: true` 禁止 Moss 本地进程回退。自有命令工具声明 `metadata.usesCommandExecution: true` 并实际调用执行端。宿主必须逐次授权真实命令，包括自动复测，并响应 `AbortSignal` 终止实际作业。后台适配器不提供本机 PID 或标准输入。
5. 专用 `acceptanceExecutor` 优先于通用适配器。`acceptanceLocation: 'board'` 要求专用执行器。设备连接、MCP 服务与宿主自行执行的代码由各自端口保护。普通文件工具仍需本地或挂载目录。执行适配器无法代替操作系统隔离。

### 工作区内的文件修改

`onBeforeToolExec` 对每次调用检查当前授权。已有授权覆盖所有目标且策略允许时，宿主可以直接执行。一次同意仅覆盖当前提案，不能用于后续调用。拒绝、取消及未知写入仍按各自回执处理。宿主在工具内部做最终授权时，保留 `dispatchBoundary: 'host'`，在实际下发前调用 `ctx.beginToolDispatch()`。

同一文件的多处替换可以由模型一次提出 `edit_file.edits[]`。不要混用顶层替换字段和数组。相关文件可一次提交 `apply_patch`。两者都保留逐文件的预检、版本绑定和写后核对。多个独立调用按原顺序分别处理，不共享许可。实际变更由 `receipt.changes[]` 确认。

从旧版迁移时，移除 `EditSequence` 和 `previewEdits` 的接入。继续用 `prepareFileChanges` 预检和 `approvedFileChanges` 绑定本次变更。显式选择逐次确认的用户仍会看到独立请求，已有会话授权必须逐次核对目标、当前策略和有效期。

## 恢复、能力装配与编排

- 每个账号和项目分配独立的 `storageDir`，放在模型无写权限的位置。默认路径是工作区。任务工件位于该目录的 `.moss`，默认会话使用 `.moss/runtime/sessions.sqlite`。同目录内会话共享项目任务视图。`sessionKey` 用于会话恢复，不能充当租户权限。工作区文件、宿主自定义存储和工具自有数据仍按各自配置管理。
- `pause()` 和 `cancel()` 对活动运行发出信号，返回值仅表示信号是否发出。持久任务分别进入暂停阻塞或放弃状态，以实际结束事件为准。普通聊天不提供任意指令的断点续跑。恢复时使用同一存储、工作区和会话键重新创建实例。先查询 `pendingQuestion()` 与 `pendingTool()`。有提问时用 `answer([{ question, answer }])`，其他工具用 `resumeTool({ ...pending, result })`，保留 `runId`。订阅者仍收到流式事件。挂起属于长任务时，随后对原任务调用一次 `resumeTask(taskId)`。未知写入先核对实际效果，避免重复执行。
- `revise(id, { expectedRevision, revisionId, sourceMessageIds, changes })` 显式更新要求。沿用相同修订标识以处理重试。旧证据保留在历史中。多个订阅者按运行和回执身份去重，订阅只提供实时事件，重新连接时从 `events(id)` 与 `history()` 补读。
- `discoverCapabilities(goal)` 返回可见工具、延迟组、可用技能和匹配结果。`skills: { manifests: () => catalog }` 接入目录，`skillFilter` 限制可见性，审批回调控制实际加载。`onCapabilityExpansion` 和 `ChatResult.capabilityExpansions` 给出本轮展开记录。模型窗口、裁剪和压缩沿用 `MossAgentConfig`。产品事实用 `extraContext` 等已有选项提供。
- 宿主自管技能来源时，可将已授权的 `{ name, description, scope }` 数组传给 `renderModelCatalog(entries, { contextTokens, loaderToolName, searchToolName, detail: 'auto' })`。返回的 `text` 可直接用于提示层，`stats.omitted` 给出省略数量。`modelInvocable: false` 的条目会被过滤。`detail` 支持 `auto`（优先保留更多简短说明）、`short`（说明最多 60 字符）和 `names`（仅名称），省略时沿用原生目录策略。工具名仅用于提示，宿主仍需注册工具并在加载时复核权限。
- 用 `searchSkillCatalog(query, entries)` 检索当前授权目录。`SkillSearchEntry` 只要求名称和说明，还可提供 `when`、`triggers: string[]` 和单个 `alias`。结果按相关性排序，保留原对象和同名项，不受规划阶段六项上限的限制。
- 加载时用 `resolveSkillReference(name, entries)` 检查完整的当前授权目录，避免在截断的候选中遗漏同名项。名称优先于别名，忽略大小写并将空格和下划线归一为连字符。缺失或有歧义时返回 `undefined`。检索和解析都会排除 `modelInvocable: false`，均不读取正文或授予权限。
- `runWorkflow({ goal })` 让模型选择一步或多步，也能传 `plan` 或 `resumeRunId`。默认只读并行，`scope: 'full'` 串行写。可给 `maxSteps/maxConcurrency/maxTurns/maxRetries`、`experts`、`toolFilter` 与逐步 `acceptance`。只读步骤允许有限重试，重复相同失败会停止，下游依赖阻塞。`workflows()` 返回编排状态，`steps[].attempts[]` 含会话、回执和结论。未知写入保留为运行中，核实后才可用 `retryRunning` 明确允许重试。普通对话不会自动切换到持久工作流。

## 从现有宿主迁移

1. 固定同一个源码 SHA 构建 CLI 和 SDK。检查 `mossRuntimeCapabilities` 的具体字段与回执的 `schemaVersion`，对旧包用模块命名空间检测新增导出。旧历史缺失回执时显示“历史未记录”，不要推断成功。
2. 已经使用 `MossAgent` 的产品可以保留原入口，逐步采用 `streamResumePendingTool`、`streamAnswerUserQuestion`、`discoverCapabilities` 和新增结果字段。低层接口指定状态根时用 `withTaskStorage(workspaceDir, storageDir, async () => …)`，在回调内消费完流。直接调用 `runtime.agent` 的低层方法不会自动获得工厂的执行锁和存储范围。
3. 先接管审批、执行适配器和真实工作区保护，再替换宿主的文件预览、输出解析、状态拼接与重复验收逻辑。禁止本地回退的产品应显式开启强制模式。按权限配置工具目录，逐步移除通用关键词路由、提示词补丁、技能搜索和重试调度。
4. 验收迁移结果时运行 `npm run verify -- --stage embedded-runtime,embedding-parity`。双端使用本地脚本模型，对隔离的 Moss 比较器副本注入边界错误，验证拒绝未写入、重新打开会话、测试退出 1、授权修复、复测退出 0 和逐项结论。另有持久提问、重复回复、跨会话恢复、外部证据失效与编排探针。模型决策质量、网络服务可用性和硬件表现需要在目标环境单独评估。

宿主需要更低读取上限时，可调用 `readWorkspaceFile(path, context, expectedVersion, maxBytes)`。上限基于打开的文件句柄，超限或长度改变时不登记完整读取。需按产品策略包装工具目录时，使用 `createToolSearchTool(groups)`，并通过 `onCapabilityExpansion` 记录获准展开的组，无需匹配工具返回文案。

如果最终人工授权必须在工具实现内完成，且尚未派发任何操作，可抛出 `new MossError({ code: ErrorCode.TOOL_NOT_ALLOWED, message, context: { denialClass: 'user', deviceDispatch: 'not_started' } })`。只有明确的人工拒绝适用。设备传输已经开始、退出码已知或有变更证据时，保留实际执行事实。

已有子任务执行端与持久化服务的产品可用 `scheduleWorkflowSteps({ steps, concurrency, signal, failFast, run, onBlocked })`。每个节点提供唯一 `id` 和 `dependsOn`。执行端在子任务真正结算后返回布尔结果，失败会阻止下游节点启动。调度器等待进行中的节点释放资源，返回执行轮数、失败位置和未通过数量。需要模型拆分、会话和恢复时直接使用 `runAgentWorkflow`。

对 `spawnSubagent` 的返回值调用 `assessSubagentResult(child, { signal, acceptReceipt })`。默认要求当前子任务有配对且仍有效的执行回执，宿主可用 `acceptReceipt` 限定目标。无需工具的纯对话子任务可显式设置 `requireEvidence: false`。返回的 `receipts` 用于审计，`checks` 和 `commands` 可能包含原始参数，只供可信宿主核对，展示前须脱敏。子任务结算通过后仍需检查父任务的验收条件。

命令因信号退出且没有退出码时，执行适配器可抛出从 SDK 根导入的 `new ProcessError(null, stdout, stderr, false, timeoutMs, signal)`，保留输出并将回执记为 `unknown`。沙箱在启动前拦截时抛出 `new MossError({ code: ErrorCode.TOOL_NOT_ALLOWED, message })`，回执为 `not_executed`。

宿主可以先调用 `await store.validateRewindPrefix(key, messages)` 检查恢复点，再用 `await store.rewind(key, messages)` 在同一事务中重新比对原始消息前缀并回退。前缀不匹配时不会删除消息。按条数回退的接口仍可用。

需要额外限制重试成本的宿主可按运行创建 `createToolFailureGuard({ identicalLimit, toolLimit })`。在 `onToolResult` 调用 `observe(call, result)`，执行失败时返回该工具的累计失败次数，可直接驱动提示。审批前通过 `inspect({ name, input })` 查询同参数或同工具是否触及预算。取消、拒绝、拦截、抑制及重放不计数，成功会重置计数。未启用时沿用引擎的默认行为。

参阅 [详细宿主端口](sdk-host-integration.md)、[运行时](runtime.md) 和 [挂起工具示例](../examples/tool-continuation.mjs)。
