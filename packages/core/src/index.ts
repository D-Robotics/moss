export { VersionedSessionStore } from './session/versioned-session-store.js';
export {
  CONTEXT_TOOL_EVIDENCE_TOOL,
  projectContextHandoff,
  readContextToolEvidence,
} from './session/versioned-context.js';
export type { ContextToolEvidenceQuery } from './session/versioned-context.js';
export type {
  ContextCorrection,
  ContextSourceMessage,
  CommittedContextCorrection,
} from '@rdk-moss/contracts/versioned-context.js';
export { combineAbortSignals, abortable } from '@rdk-moss/foundation/utils/abort-signals.js';
export { wrapToolWithAbortSignal } from './tools/tool-hooks.js';
export { createToolFailureGuard } from './tools/tool-loop-guard.js';
export * from './agent/index.js';
export type { ToolContinuation } from './agent/continuation.js';
export { createJevIntentRuntime } from './agent/jev-intent.js';

export * from '@rdk-moss/ai/llm/index.js';

export {
  runTurnEngine,
  lastMessageNeedsToolFollowUpLlm,
  resolveEffectiveCaps,
  PendingToolAbortStore,
  resolveRoutedModel,
} from './loop/index.js';
// Completion gates are the product layer that hooks the loop; the package
// barrel exposes them, the loop itself never imports them.
export { runAgentLoop } from './loop-hooks/run-agent-loop.js';
export {
  analyzeVerificationCommand,
  type VerificationCheck,
} from './loop-hooks/verification-evidence.js';
export {
  createAcceptanceCompletionGate,
  evaluateAcceptanceCompletionGate,
} from './loop-hooks/acceptance-completion-gate.js';
export type { AcceptanceGateDecision } from './loop-hooks/acceptance-completion-gate.js';
export { recordAcceptanceVerdict } from './loop-hooks/acceptance-verdict-ledger.js';
export type {
  AcceptanceVerdictReceipt,
  RecordedAcceptanceVerdict,
} from './loop-hooks/acceptance-verdict-ledger.js';
export type {
  AgentLoopDeps,
  AgentLoopExtensions,
  AgentLoopEventObserver,
  AgentLoopHardCaps,
  AgentLoopIdentity,
  AgentLoopParams,
  AgentLoopPlatformConfig,
  AgentLoopPolicy,
  AgentLoopPromptInput,
  AgentLoopProviderInput,
  AgentLoopToolInput,
  ModelTiers,
} from './loop/index.js';
export { CompactHookRegistry, buildCompactionCheckpointOutline } from './loop/index.js';
export type {
  CompactReason,
  PreCompactContext,
  PostCompactContext,
  PreCompactHook,
  PostCompactHook,
} from './loop/index.js';
export { planContextBudgetActions } from './loop/index.js';
export type {
  ContextBudgetAction,
  ContextBudgetActionKind,
  ContextBudgetActionReason,
  ContextBudgetPlan,
  ContextBudgetPlannerInput,
} from './loop/index.js';
export { lastMessageNeedsToolFollowUp, hasToolResultAfterLastAssistant } from './loop/index.js';

export * from './session/index.js';

export { MINI_AGENT_EVENT_VERSION, createMiniAgentStream } from './loop/agent-events.js';
export type {
  ContextActionSummary,
  MiniAgentEvent,
  MiniAgentResult,
  RunMetrics,
} from './loop/agent-events.js';
export type {
  ProviderErrorAction,
  ProviderErrorCategory,
  ProviderErrorSurface,
} from '@rdk-moss/ai/provider/index.js';
export type { SpawnToolScope } from './subagent/index.js';
export { assessSubagentResult } from './subagent/subagent-orchestrator.js';
export {
  SpawnProfileRegistry,
  SPAWN_TOOL_SCOPE_SETS,
  createSpawnProfileRegistryFromDefaults,
  getDefaultSpawnProfileRegistry,
  resolveSpawnToolSet,
  buildSubagentPromptAddon,
  registerSpawnToolExtensions,
} from './subagent/index.js';
export {
  SubagentExpertRegistry,
  type SubagentExpertContributor,
  type SubagentExpertDefinition,
} from './subagent/index.js';

export * from './tools/index.js';

export { ErrorCode } from '@rdk-moss/foundation/errors.js';
export type { MossErrorOutcome } from '@rdk-moss/foundation/errors.js';

// Shared task-artifact IO + CLI-shell projection layer.
export {
  appendAcceptanceVerdict,
  loadTaskArtifacts,
  recordHostEvidence,
} from './task-runtime/artifacts.js';
export { hostEvidenceInputVersion } from './task/acceptance-inputs.js';
export type { TaskArtifacts } from './task-runtime/artifacts.js';
export { TaskRuntime, classifyTaskKind, describeToolCall } from './task-runtime/runtime.js';
export type {
  MissionState,
  MissionResult,
  TaskKind,
  TaskSummary,
  TaskDetail,
  FailureItem,
  RepairCycle,
  TaskHistoryEntry,
  DeviceObservation,
  TaskDeviceContext,
  RuntimeLiveState,
  TaskRuntimeOptions,
} from './task-runtime/runtime.js';

// Unified task runtime (Task OS M5): one model, four interfaces.
export {
  acceptanceShell,
  runAcceptanceCommand,
  runAcceptanceCommandInWorkspace,
} from './task/acceptance-command.js';
export type {
  AcceptanceExecutor,
  AcceptanceFailureKind,
  AcceptanceLocation,
  AcceptanceResult,
  AcceptanceSpec,
} from './task/acceptance-command.js';
export { runTask, resumeTask, summarizeTaskRun } from './task/task-engine.js';
export {
  taskConclusion,
  evaluateChatConclusion,
  pairToolResults,
  hasSuccessfulToolOutcome,
  verificationMetrics,
  verifiedToolEvidence,
} from './task/conclusion.js';
export type { ChatAcceptance, TaskConclusion } from './task/conclusion.js';
export { applyTaskRevision } from './task/task-revision.js';
export type { ApplyTaskRevisionInput, TaskRevisionChanges } from './task/task-revision.js';
export {
  withTaskExecutionGuard,
  assertTaskExecutionCurrent,
  TaskExecutionSupersededError,
  isTaskExecutionSupersededError,
} from './task/task-execution-guard.js';
export type { TaskEngineDeps, TaskEngineProgress, TaskRunResult } from './task/task-engine.js';
export { createAgentTurnRunner } from './task/agent-turn.js';
export type { AgentTurnRunner, AgentTurnRunnerOptions } from './task/agent-turn.js';
export {
  appendTaskEvent,
  tryAppendTaskEvent,
  createDraftTask,
  emitAcceptanceLifecycle,
  getTaskStateSnapshot,
  listTaskStateSnapshots,
  listTaskEvents,
  listAcceptanceVerdicts,
  recordFailure,
  listFailures,
  recordRepair,
  listRepairs,
  replayTaskPhase,
  findLatestLiveTaskSnapshot,
  buildTaskTimeline,
  formatTaskTimeline,
  isTaskSettled,
} from './task/task-store.js';
export type { TaskTimelineEntry } from './task/task-store.js';
export type {
  TaskEvent,
  TaskEventType,
  TaskPhase,
  TaskStateSnapshot,
  TaskPlanStep,
  FailureRecord,
  RepairRecord,
} from '@rdk-moss/contracts/task-runtime.js';
export {
  createCommandVerdictProvider,
  createContractVerdictProvider,
  createTaskVerdictProvider,
  evaluateContractAcceptance,
} from './task/verdict.js';
export type {
  CommandVerdictProviderOptions,
  VerdictProvider,
  VerdictSource,
  TaskVerdict,
} from './task/verdict.js';
export {
  matchTaskCapabilities,
  buildCapabilityPromptLayer,
  searchSkillCatalog,
  resolveSkillReference,
} from './task/capability.js';
export type {
  SkillCatalogPort,
  SkillManifest,
  SkillScope,
  SkillIssue,
  SkillResources,
} from '@rdk-moss/contracts/skill.js';
export { loadSkillCatalog, selectActiveSkills } from './skills/skill-registry.js';
export type { SkillDir, LoadSkillsOptions, SkillSkip } from './skills/skill-registry.js';
export { renderModelCatalog, skillCatalogBudgetForWindow } from './skills/skill-catalog.js';
export type {
  ModelCatalogOptions,
  SkillCatalogStats,
  SkillCatalogResult,
} from './skills/skill-catalog.js';
export { createSkillTool } from './skills/skill-tool.js';
export type {
  CapabilityExpansion,
  CapabilityDiscovery,
  CapabilityDiscoveryOptions,
} from './agent/moss-agent-types.js';
export type {
  CapabilityCandidate,
  CapabilityInventory,
  SkillSearchEntry,
  TaskCapabilityMatch,
} from './task/capability.js';

// MCP host: hand the host's server configs to moss and get the wire-named
// tools, the prompt layer and per-server status back. The host ports
// (credentials, per-call approval, failure reporting, workspace) are contracts.
export {
  McpToolRegistry,
  buildMcpPromptLayer,
  buildMcpStableIndex,
  mcpToolWireName,
  mcpServerWirePrefix,
  matchesToolPattern,
  capToolDescription,
  MAX_MCP_TOOL_DESCRIPTION_CHARS,
  mcpSearchToolDeclaration,
  mcpResourceToolDeclaration,
  mcpPromptToolDeclaration,
} from './mcp/registry.js';
export type {
  McpRegistryOptions,
  McpServerStatus,
  McpCatalogEntry,
  McpPromptCatalog,
  McpPromptCatalogEntry,
} from './mcp/registry.js';
export { McpClient, resolveMcpClientTimeouts } from './mcp/pi-client.js';
export type {
  McpClientOptions,
  McpListToolsOptions,
  McpToolCallResult,
  McpToolDescriptor,
  McpReadResourceResult,
  McpResourceDescriptor,
  McpPromptContentBlock,
  McpPromptDescriptor,
  McpPromptMessage,
  McpGetPromptResult,
} from './mcp/pi-client.js';

export * from './rsi/index.js';

export { runAgentWorkflow, type AgentWorkflowOptions } from './workflow/agent-workflow.js';
export {
  parseWorkflowPlan,
  planWaves,
  type WorkflowPlan,
  type WorkflowStep,
  type WorkflowPlanParse,
  type WorkflowPlanIssue,
} from './workflow/workflow-plan.js';
export {
  loadWorkflowState,
  listWorkflowStates,
  summarizeWorkflow,
  scheduleWorkflowSteps,
  type WorkflowScheduleOptions,
  type WorkflowAttempt,
  type WorkflowState,
  type WorkflowStepState,
  type WorkflowStepStatus,
} from './workflow/workflow-runner.js';
