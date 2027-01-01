export * from '@rdk-moss/contracts';
export * from '@rdk-moss/core';
export { createMossRuntime, mossRuntimeCapabilities } from './embedded-runtime.js';
export type { MossRuntime, MossRuntimeOptions, MossRuntimeEvent } from './embedded-runtime.js';
export { shellScriptSections } from '@rdk-moss/foundation/safety/shell-write-detect.js';
export { withTaskStorage } from '@rdk-moss/foundation/utils/task-storage.js';

export {
  sanitizeSecrets,
  containsSecrets,
  isCommandDangerous,
  classifyDeviceOperation,
  isPathProtected,
  registerProtectedPaths,
  matchTextApproval,
  classifyFileKind,
  stripShellPrefixBeforeHeredoc,
} from '@rdk-moss/foundation/safety/index.js';
export type {
  ChannelSource,
  ChannelSafetyResult,
  TextApprovalResult,
} from '@rdk-moss/foundation/safety/index.js';
export type {
  DeviceRiskTier,
  DeviceRiskClassification,
  DeviceOperationInput,
} from '@rdk-moss/foundation/safety/index.js';

export {
  hashSystemPromptForTelemetry,
  hashSystemPromptLayers,
  hashStableDynamicSystemPrompt,
} from '@rdk-moss/core/prompts/index.js';

export {
  buildMossDefaultWorkflowPrompt,
  buildRuntimeCapabilitiesPrompt,
} from '@rdk-moss/context/index.js';
export type {
  RuntimeCapabilitiesPromptOptions,
  RuntimeCapabilityTool,
} from '@rdk-moss/context/index.js';
export { truncateToolOutput, registerToolOutputLimits } from '@rdk-moss/context/index.js';
export {
  CONTEXT_WINDOW_HARD_MIN_TOKENS,
  CONTEXT_WINDOW_WARN_BELOW_TOKENS,
  resolveContextWindowInfo,
  evaluateContextWindowGuard,
} from '@rdk-moss/context/index.js';
export type {
  ContextWindowSource,
  ContextWindowInfo,
  ContextWindowGuardResult,
} from '@rdk-moss/context/index.js';

// Embedded hosts use the same context policy and summarizer as the CLI.
export {
  buildCompactionSummary,
  estimateTokensForText,
  IMAGE_TOKEN_ESTIMATE,
  estimateMessagesTokens,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  getEffectiveContextWindowTokens,
  getProactiveCompactThreshold,
  getContextWarningThreshold,
  shouldProactiveCompactByWindowEconomics,
  AUTOCOMPACT_BUFFER_TOKENS,
  SUMMARY_OUTPUT_CAP_TOKENS,
} from '@rdk-moss/context/index.js';
export type { ContextPruningSettings } from '@rdk-moss/context/index.js';

// Hosts may wrap their own file and shell tools without copying these policies.
export {
  assertSandboxPath,
  resolveSandboxPath,
  redactSecretsInText,
  appendShellContinueHint,
} from '@rdk-moss/foundation/safety/index.js';
export {
  atomicWriteFile,
  parsePatch,
  applyUpdateHunk,
  extractAddContent,
  mossRunTrace,
} from '@rdk-moss/foundation/utils/index.js';
export type { ParsedPatch, PatchHunk } from '@rdk-moss/foundation/utils/index.js';

export * from '@rdk-moss/ai/provider/index.js';

export {
  builtinTools,
  registerBuiltinTools,
  readFileTool,
  editFileTool,
  multiEditTool,
  askUserQuestionTool,
  writeFileTool,
  moveFileTool,
  listDirectoryTool,
  execTool,
  searchFilesTool,
  searchCodeTool,
  todoWriteTool,
  webFetchTool,
  webSearchTool,
  applyPatchTool,
} from '@rdk-moss/tools/builtin.js';

export { readWorkspaceFile } from '@rdk-moss/tools/file-tools.js';
export {
  assessCommandVerification,
  assessCommandReceipt,
  describeCommandVerification,
  testReportStatus,
} from '@rdk-moss/tools/test-runners.js';
export type { CommandVerificationProfile } from '@rdk-moss/tools/test-runners.js';
export {
  discoverProjectCommands,
  discoverProjectRunCommands,
  projectCommandFiles,
} from '@rdk-moss/tools/project-commands.js';
export { buildRemoteJobCommand, decodeRemoteJobReceipt } from '@rdk-moss/device/remote-job.js';
export type { RemoteJobRequest, RemoteJobReceipt } from '@rdk-moss/device/remote-job.js';
export {
  planProjectTransfer,
  isProjectTransferPath,
  batchProjectTransfer,
} from '@rdk-moss/device/project-transfer.js';
export type { FileChangePreview } from '@rdk-moss/core/tools/tool-types.js';
export type { WorkspaceFileContext } from '@rdk-moss/tools/tool-helpers.js';

export {
  deviceTools,
  deviceInfoTool,
  deviceExecTool,
  deviceFileReadTool,
  deviceFileListTool,
  deviceFileWriteTool,
  deviceDeployTool,
  deviceProcessesTool,
  deviceResourcesTool,
  deviceTemperatureTool,
  deviceRoboticsStatusTool,
  deviceNetworkTool,
  deviceCamerasTool,
} from '@rdk-moss/tools/device-tools.js';
export {
  evidenceTools,
  recordEvidenceTool,
  appendEvidenceRecord,
  listEvidenceRecords,
  summarizeEvidence,
} from '@rdk-moss/tools/evidence-tools.js';
export {
  taskTools,
  taskDefineTool,
  taskAcceptanceTool,
  appendTaskRecord,
  listTaskRecords,
} from '@rdk-moss/tools/task-tools.js';
export {
  configureDefaultDeviceTarget,
  resolveDefaultDeviceTarget,
  formatDeviceTarget,
} from '@rdk-moss/device/device-target.js';
export {
  getDeviceConnection,
  disconnectAllDevices,
  listDeviceConnections,
} from '@rdk-moss/device/device-registry.js';
export {
  runDeployment,
  appendDeploymentRecord,
  listDeploymentRecords,
  formatDeploymentRecord,
} from '@rdk-moss/device/deployment.js';
export { SshDeviceConnection } from '@rdk-moss/device/ssh-device-connection.js';

export {
  backgroundExecTools,
  execBackgroundTool,
  execLogsTool,
  execStopTool,
} from '@rdk-moss/tools/background-exec.js';
export * from '@rdk-moss/tools/diagnostics.js';
export {
  subscribeBackgroundOutput,
  subscribeBackgroundLifecycle,
  getBackgroundProcessSnapshot,
  getBackgroundProcessOutputTail,
  listBackgroundProcessSnapshots,
  waitForBackgroundProcessesIdle,
  stopBackgroundProcess,
  type BackgroundProcSnapshot,
  type BackgroundOutputChunk,
  type BackgroundOutputListener,
  type BackgroundLifecycleListener,
} from '@rdk-moss/core/tools/background-process-registry.js';

export {
  ensureBackgroundCompletionTracker,
  drainBackgroundCompletionReminders,
  buildBackgroundCompletionSystemText,
  markBackgroundCompletionReported,
  hasPendingBackgroundCompletions,
} from '@rdk-moss/core/loop-hooks/run-agent-loop.js';

export {
  createWebFetchTool,
  type WebFetchOptions,
  type WebFetchHeaders,
  type WebFetchHopRequest,
  type WebFetchInspectReport,
  type WebFetchPrivateNetworkPolicy,
} from '@rdk-moss/tools/web-fetch.js';
export {
  createWebSearchTool,
  bingSearch,
  duckDuckGoSearch,
  duckDuckGoLiteSearch,
  createBraveSearch,
  type WebSearchOptions,
  type WebSearchRetryOptions,
  type WebSearchBackend,
  type WebSearchBackendOptions,
  type WebSearchResult,
} from '@rdk-moss/tools/web-search/index.js';

export { TextDeltaSmoother } from '@rdk-moss/foundation/utils/index.js';
export { parseAtRefs, hasAtRefs } from '@rdk-moss/foundation/utils/index.js';
export {
  MOSS_DEFAULT_MAX_AGENT_TURNS,
  resolveMossMaxAgentTurns,
  resolveToolFollowupBypassCap,
} from '@rdk-moss/foundation/utils/index.js';
export {
  envPreferMoss,
  parseEnvNumberPreferMoss,
  envTruthyUnlessZeroPreferMoss,
} from '@rdk-moss/foundation/utils/index.js';

export {
  createLogger,
  configureRootLogger,
  getRootLogger,
  redactSensitive,
  type LogLevel,
  type LogEntry,
  type Logger,
  type LoggerOptions,
} from '@rdk-moss/foundation/logger.js';

export {
  ErrorCode,
  MossError,
  isMossError,
  throwMoss,
  wrapAsMoss,
  formatMossError,
  isMossErrorRecoverable,
  errorMessage,
  type MossErrorDetails,
  type MossErrorOutcome,
} from '@rdk-moss/foundation/errors.js';

export { ProcessError } from '@rdk-moss/foundation/utils/run-process.js';

/** Per-agent local compaction override and inherited zero-retry provider policy. */
export const mossScopedInferenceVersion = 1;

// Optional proactive admission and coordination. SQLite is loaded only when this runtime is opened.
export { createMossSuperagent } from '@rdk-moss/core/superagent/runtime.js';
export type { MossSuperagent, MossSuperagentOptions } from '@rdk-moss/core/superagent/runtime.js';
export type { SuperagentWorker } from '@rdk-moss/core/superagent/worker.js';
export type * from '@rdk-moss/contracts/superagent.js';
export { suspendToolCall, ToolSuspension } from '@rdk-moss/core/tools/tool-suspension.js';
export type { SuspendedToolCall } from '@rdk-moss/core/tools/tool-suspension.js';
export { readTaskObservation } from '@rdk-moss/core/tools/task-observation.js';
export type {
  TaskObservationPolicy,
  TaskObservation,
  ToolWaitProgress,
} from '@rdk-moss/core/tools/task-observation.js';

export { codeDiagnosticsTool } from '@rdk-moss/tools/code-diagnostics.js';
