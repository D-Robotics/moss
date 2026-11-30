import type { Context as PiContext, Model } from '@rdk-moss/ai/provider/pi-ai-types.js';
import type { MiniAgentEvent } from '../subagent/agent-events.js';
import { notifyReadContextDropped } from '@rdk-moss/context/read-context-events.js';
import type { Message } from '@rdk-moss/contracts/messages.js';
import type { Tool } from '../tools/tool-types.js';
import type { CompactHookRegistry } from './compact-hooks.js';
import type { ContextPruningSettings, PruneResult } from '@rdk-moss/context/pruning.js';
import type { AgentLoopMutableState } from './agent-loop-state.js';
import type { AgentLoopCompactionOutcome } from './agent-loop-compaction.js';
import type { AgentLoopLlmUsage } from './agent-loop-types.js';
import {
  estimateMessageChars,
  estimateMessageTokens,
  estimatePromptUnitsForContextWindow,
  estimateMessagesChars,
} from '@rdk-moss/context/tokens.js';
import { pruneContextMessages } from '@rdk-moss/context/pruning.js';
import { getRootLogger } from '@rdk-moss/foundation/logger.js';
import { runPerTurnContextManagement } from './per-turn-context-management.js';
import {
  isSmallContextWindow,
  shouldProactiveCompactByWindowEconomics,
} from '@rdk-moss/context/window-economics.js';
import { repairMissingToolResults } from '../tools/tool-result-roundtrip-guard.js';
import { runProactiveWindowCompaction, runPromptPruneCompaction } from './agent-loop-compaction.js';
import { lastMessageNeedsToolFollowUp } from '@rdk-moss/ai/provider/reasoning-policy.js';
import { hasAssistantThinkingHistory } from './agent-loop-assistant-turn.js';
import { convertMessagesToPi } from '../tools/message-convert.js';
import { compactToolSchema } from '../tools/tiny-window-tools.js';
import { TURN_DECISION_TOOL } from '@rdk-moss/contracts/task-intent.js';
import {
  checkPromptPrefixStable,
  checkToolOrderConsistency,
  snapshotMessagesForPrefixCheck,
} from '@rdk-moss/ai/llm/prompt-prefix-cache.js';

const log = getRootLogger().child('agent:context-prep');

function modelRoundTripsThinkingHistory(modelDef: Model<any>): boolean {
  const reasoning = (modelDef as { reasoning?: unknown }).reasoning;
  return reasoning !== undefined && reasoning !== null && reasoning !== false && reasoning !== '';
}

export function shouldIncludeThinkingInBudget(
  currentMessages: Message[],
  modelDef: Model<any>
): boolean {
  return (
    modelRoundTripsThinkingHistory(modelDef) ||
    (lastMessageNeedsToolFollowUp(currentMessages) && hasAssistantThinkingHistory(currentMessages))
  );
}

export interface ProviderToolDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/**
 * Property descriptions that change what the model does. Defaults, aliases,
 * and "max N" blurbs are enforced by the tool; the wire keeps prohibitions
 * and preferences. `Tool.inputSchema` still validates the call.
 */
const BEHAVIOR_PROPERTY_DESCRIPTION = /\b(?:do not|don't|never|must|unless|instead|only|prefer)\b/i;

function compactSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map((item) => compactSchemaNode(item));
  if (!node || typeof node !== 'object') return node;
  const source = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (
      key === 'description' &&
      typeof value === 'string' &&
      !BEHAVIOR_PROPERTY_DESCRIPTION.test(value)
    ) {
      continue;
    }
    out[key] = compactSchemaNode(value);
  }
  return out;
}

const TRUTHY_ENV = new Set(['1', 'true', 'yes', 'on']);
const FALSEY_ENV = new Set(['0', 'false', 'no', 'off']);

const envFlag = (value: string | undefined): boolean | undefined => {
  const normalized = String(value ?? '')
    .trim()
    .toLowerCase();
  if (TRUTHY_ENV.has(normalized)) return true;
  if (FALSEY_ENV.has(normalized)) return false;
  return undefined;
};

/** Context window at or below which the lean surface turns on by itself. */
export const LEAN_TOOL_AUTO_CONTEXT_TOKENS = 64_000;

/**
 * Cursor/Claude Code ship reduced tool descriptions for small windows rather
 * than relying on users to set a flag: every declaration is paid per turn, so a
 * 32k/64k window feels the cost much more than a 200k one.
 */
export function shouldLeanToolDescriptions(params: {
  contextWindowTokens?: number;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const forced = envFlag((params.env ?? process.env).MOSS_LEAN_TOOLS);
  if (forced !== undefined) return forced;
  const window = params.contextWindowTokens;
  return typeof window === 'number' && window > 0 && window <= LEAN_TOOL_AUTO_CONTEXT_TOKENS;
}

export function toolDescriptionForModel(
  tool: Pick<Tool, 'description'> & {
    metadata?: Pick<NonNullable<Tool['metadata']>, 'leanDescription'>;
  },
  lean: boolean
): string {
  if (lean && tool.metadata?.leanDescription) return tool.metadata.leanDescription;
  return tool.description;
}

export function buildProviderToolDeclarations(
  toolsForRun: Tool[],
  options: { contextWindowTokens?: number } = {}
): ProviderToolDeclaration[] {
  const lean = shouldLeanToolDescriptions(options);
  return [...toolsForRun].sort(compareToolName).map((tool) => {
    const schema = tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : {};
    // B76: a lean window also drops the one-step-only parameters from the wire
    // declaration (the tool still accepts them). The tiny tier already pruned
    // the Tool object, so this is idempotent there.
    const pruned = lean ? (compactToolSchema(tool.name, schema) ?? schema) : schema;
    return {
      name: tool.name,
      description: toolDescriptionForModel(tool, lean),
      // Decision field guidance defines whether the run continues or ends. It is
      // protocol, not optional tool prose, even in a small context window.
      parameters:
        tool.name === TURN_DECISION_TOOL
          ? schema
          : (compactSchemaNode(pruned) as Record<string, unknown>),
    };
  });
}

export function selectMessagesForModel(params: {
  pendingToolResultFollowUp: boolean;
  currentMessages: Message[];
  prunedMessages: Message[];
  droppedMessages: Message[];
  compactionSummary?: Message;
  promptPruneCompactionSucceeded: boolean;
}): Message[] {
  const shouldAvoidUnsummarizedDrop =
    !params.pendingToolResultFollowUp &&
    params.droppedMessages.length > 0 &&
    !params.compactionSummary &&
    !params.promptPruneCompactionSucceeded;
  const selected = shouldAvoidUnsummarizedDrop ? params.currentMessages : params.prunedMessages;
  return params.compactionSummary ? [params.compactionSummary, ...selected] : selected;
}

export function summarizeDroppedMessages(messages: Message[]): {
  savedChars: number;
  savedTokens: number;
} {
  return {
    savedChars: Math.max(
      0,
      messages.reduce((sum, message) => sum + estimateMessageChars(message), 0)
    ),
    savedTokens: Math.max(
      0,
      messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0)
    ),
  };
}

function compareToolName(a: Tool, b: Tool): number {
  if (a.name === b.name) return 0;
  return a.name < b.name ? -1 : 1;
}

export type LoopControlSignal = 'continue' | 'break' | 'retry';

export interface PrepareTurnContextResult {
  messagesForModel: Message[];
  toolsForRun: Tool[];
  piContext: PiContext;
  control: LoopControlSignal;
  promptCacheTelemetry: {
    prefixChecks: number;
    prefixChanges: number;
    toolOrderChecks: number;
    toolOrderChanges: number;
  };
  updatedSnapshots: {
    previousPrefixSnapshot: Message[] | null;
    previousToolNames: string[] | null;
  };
}

export interface PrepareTurnContextParams {
  state: AgentLoopMutableState;
  currentMessages: Message[];
  systemPrompt: string;
  systemPromptParts?: { stable: string; dynamic?: string };
  effectiveContextTokens: number;
  charsPerUnit: number;
  modelDef: Model<any>;
  getToolsForRun: () => Tool[];
  sessionKey: string;
  runId: string;
  prepareCompaction: (params: {
    messages: Message[];
    sessionKey: string;
    runId: string;
    forceCompaction?: boolean;
    includeThinking?: boolean;
    skipLlmCompaction?: boolean;
    abortSignal?: AbortSignal;
  }) => Promise<{
    summary?: string;
    summaryMessage?: Message;
    messages?: Message[];
    droppedMessages?: number;
    checkpointOutline?: string[];
    usage?: AgentLoopLlmUsage[];
  }>;
  compactHooks?: CompactHookRegistry;
  persistCurrentMessages: (messages?: Message[]) => Promise<void>;
  push: (event: MiniAgentEvent) => void;
  abortSignal: AbortSignal;
  pruningSettings?: Partial<ContextPruningSettings>;
  hardCapMessageCount: number;
  hardCapTotalTokens: number;
  /** Agent-loop turn budget. The fold horizon does not use it. */
  maxTurns?: number;
  previousPrefixSnapshot: Message[] | null;
  previousToolNames: string[] | null;
  prefixDebugEnabled: boolean;
}

export function prepareProjectionWire(params: {
  systemPrompt: string;
  systemPromptParts?: PrepareTurnContextParams['systemPromptParts'];
  modelDef: PrepareTurnContextParams['modelDef'];
  tools: Tool[];
  effectiveContextTokens: number;
}) {
  const tools = buildProviderToolDeclarations(params.tools, {
    contextWindowTokens: params.effectiveContextTokens,
  });
  return (history: Message[]): PiContext => {
    const { messages } = repairMissingToolResults(history);
    const model = shouldIncludeThinkingInBudget(messages, params.modelDef)
      ? { ...params.modelDef, reasoning: true }
      : params.modelDef;
    return {
      systemPrompt: params.systemPrompt,
      systemPromptParts: params.systemPromptParts,
      messages: convertMessagesToPi(messages, model),
      ...(tools.length ? { tools } : {}),
    };
  };
}

export async function prepareTurnContext(
  params: PrepareTurnContextParams
): Promise<PrepareTurnContextResult> {
  const {
    state,
    currentMessages,
    systemPrompt,
    systemPromptParts,
    effectiveContextTokens,
    charsPerUnit,
    modelDef,
    getToolsForRun,
    sessionKey,
    runId,
    prepareCompaction,
    compactHooks,
    persistCurrentMessages,
    push,
    abortSignal,
    pruningSettings,
    hardCapMessageCount,
    hardCapTotalTokens,
  } = params;
  let { previousPrefixSnapshot, previousToolNames } = params;
  const prefixDebugEnabled = params.prefixDebugEnabled;
  const promptCacheTelemetry = {
    prefixChecks: 0,
    prefixChanges: 0,
    toolOrderChecks: 0,
    toolOrderChanges: 0,
  };
  const pendingToolResultFollowUp = lastMessageEndsWithToolResult(currentMessages);
  const includeThinkingInBudget = shouldIncludeThinkingInBudget(currentMessages, modelDef);

  let estPromptTokens = estimatePromptUnitsForContextWindow({
    messages: currentMessages,
    systemPrompt,
    charsPerTokenUnit: charsPerUnit,
    effectiveContextWindowTokens: effectiveContextTokens,
    includeThinking: includeThinkingInBudget,
  });

  if (state.lastReportedPromptTokens > 0) {
    estPromptTokens = Math.max(estPromptTokens, state.lastReportedPromptTokens);
  }
  {
    const retainTools = new Set(
      getToolsForRun()
        .filter((tool) => tool.metadata?.retainResult === true)
        .map((tool) => tool.name)
    );
    const ctxMgmt = runPerTurnContextManagement({
      currentMessages,
      estPromptTokens,
      effectiveContextWindowTokens: effectiveContextTokens,
      pendingToolResultFollowUp,
      turns: state.turns,
      ...(params.maxTurns !== undefined ? { maxTurns: params.maxTurns } : {}),
      ...(retainTools.size > 0 ? { retainTools } : {}),
      push,
    });
    state.overflowState.microcompactTotalSavedChars += ctxMgmt.savedChars;
    // Folds (and the stale-read pass beside them) only live in this array
    // until they are written back. The next user turn reloads the store, so
    // the write-back waits for the end of the run: one session rewrite per run
    // instead of one per turn that re-reads an unchanged file.
    if (ctxMgmt.durableChars > 0) {
      state.overflowState.contextWritebackChars += ctxMgmt.durableChars;
    }
  }

  const toolsForBudget = getToolsForRun();
  const toolsChars = toolsForBudget.reduce(
    (n, tool) =>
      n +
      JSON.stringify({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema,
      }).length,
    0
  );
  let promptUnitsForWindow = estimatePromptUnitsForContextWindow({
    messages: currentMessages,
    systemPrompt,
    charsPerTokenUnit: charsPerUnit,
    effectiveContextWindowTokens: effectiveContextTokens,
    includeThinking: includeThinkingInBudget,
    toolsChars,
  });
  if (state.lastReportedPromptTokens > 0) {
    promptUnitsForWindow = Math.max(promptUnitsForWindow, state.lastReportedPromptTokens);
  }
  const rawTotalChars =
    estimateMessagesChars(currentMessages, { includeThinking: includeThinkingInBudget }) +
    systemPrompt.length;
  const pruneCharsPerUnit = rawTotalChars / effectiveContextTokens >= 0.85 ? 1 : charsPerUnit;
  const systemPromptUnitsForPrune = Math.ceil(
    estimatePromptUnitsForContextWindow({
      messages: [],
      systemPrompt,
      charsPerTokenUnit: pruneCharsPerUnit,
      effectiveContextWindowTokens: effectiveContextTokens,
      includeThinking: includeThinkingInBudget,
    })
  );

  const effectiveHardCapTotalTokens =
    hardCapTotalTokens > 0 ? hardCapTotalTokens : Math.floor(effectiveContextTokens * 0.9);
  const hardCapExceeded =
    currentMessages.length >= hardCapMessageCount ||
    (promptUnitsForWindow >= effectiveHardCapTotalTokens && !state.promptPruneCompactionSucceeded);

  if (
    !state.proactiveCompactionAttempted &&
    state.turns >= 2 &&
    !abortSignal.aborted &&
    (hardCapExceeded ||
      (shouldProactiveCompactByWindowEconomics({
        estimatedPromptTokens: promptUnitsForWindow,
        effectiveContextWindowTokens: effectiveContextTokens,
      }) &&
        !pendingToolResultFollowUp))
  ) {
    state.proactiveCompactionAttempted = true;
    if (hardCapExceeded) {
      log.info('hard cap triggered compaction', {
        messageCount: currentMessages.length,
        estimatedPromptTokens: promptUnitsForWindow,
      });
    }
    const compaction = await runProactiveWindowCompaction({
      sessionKey,
      runId,
      currentMessages,
      rawTotalChars,
      promptUnitsForWindow,
      prepareCompaction,
      compactHooks,
      persistCurrentMessages,
      push,
      onWarn: (message, meta) => log.warn(message, meta),
      abortSignal,
      includeThinking: includeThinkingInBudget,
    });
    const decision = applyCompactionOutcomeToState(compaction, state);
    if (decision !== 'continue') {
      return emptyResult(decision, previousPrefixSnapshot, previousToolNames);
    }
  }

  const sessionRoundtripRepair = repairMissingToolResults(currentMessages);
  if (sessionRoundtripRepair.changed) {
    currentMessages.splice(0, currentMessages.length, ...sessionRoundtripRepair.messages);
    await persistCurrentMessages();
    log.debug('repaired dangling tool_use/tool_result pairs in session before provider call', {
      insertedMissingToolResults: sessionRoundtripRepair.insertedCount,
      synthesizedToolUses: sessionRoundtripRepair.synthesizedToolUseCount,
      orphanResultIds: sessionRoundtripRepair.orphanResultIds,
      runId,
      sessionKey,
      turn: state.turns,
    });
  }

  // B71: on a small window a tool-call chain grows the prompt every turn, and a
  // tool-result follow-up used to skip pruning entirely -- the 5th tool call was
  // then rejected by the provider. Pruning is a local sliding window, so it can
  // run during a follow-up; adding a summary there would cost more than it saves.
  const pruneDuringFollowUp =
    pendingToolResultFollowUp && isSmallContextWindow(effectiveContextTokens);
  let pruneResult: Pick<PruneResult, 'messages' | 'droppedMessages'> =
    pendingToolResultFollowUp && !pruneDuringFollowUp
      ? { messages: currentMessages, droppedMessages: [] }
      : pruneContextMessages({
          messages: currentMessages,
          contextWindowTokens: effectiveContextTokens,
          systemPromptTokens: systemPromptUnitsForPrune,
          charsPerTokenUnit: pruneCharsPerUnit,
          includeThinking: includeThinkingInBudget,
          settings: pruningSettings,
        });
  if (
    !pendingToolResultFollowUp &&
    pruneResult.droppedMessages.length > 0 &&
    !state.promptPruneCompactionAttempted &&
    !abortSignal.aborted
  ) {
    state.promptPruneCompactionAttempted = true;
    const compaction = await runPromptPruneCompaction({
      sessionKey,
      runId,
      currentMessages,
      droppedMessagesForStats: pruneResult.droppedMessages,
      prepareCompaction,
      compactHooks,
      persistCurrentMessages,
      push,
      onWarn: (message, meta) => log.warn(message, meta),
      abortSignal,
      includeThinking: includeThinkingInBudget,
    });
    const decision = applyCompactionOutcomeToState(compaction, state);
    if (decision !== 'continue') {
      return emptyResult(decision, previousPrefixSnapshot, previousToolNames);
    }

    if (compaction.succeeded) {
      pruneResult = { messages: currentMessages, droppedMessages: [] };
    }
  }

  // O86: pruned history drops earlier read bodies from what the model sees.
  if (pruneResult.droppedMessages.length > 0) notifyReadContextDropped(null);

  let messagesForModel = selectMessagesForModel({
    pendingToolResultFollowUp: pendingToolResultFollowUp && !pruneDuringFollowUp,
    currentMessages,
    prunedMessages: pruneResult.messages,
    droppedMessages: pruneResult.droppedMessages,
    compactionSummary: state.compactionSummary,
    promptPruneCompactionSucceeded: state.promptPruneCompactionSucceeded,
  });

  const repairedRoundtrip = repairMissingToolResults(messagesForModel);
  if (repairedRoundtrip.changed) {
    messagesForModel = repairedRoundtrip.messages;
    log.debug('repaired dangling tool_use/tool_result pairs in provider window', {
      insertedMissingToolResults: repairedRoundtrip.insertedCount,
      synthesizedToolUses: repairedRoundtrip.synthesizedToolUseCount,
      orphanResultIds: repairedRoundtrip.orphanResultIds,
      runId,
      sessionKey,
      turn: state.turns,
    });
  }

  if (prefixDebugEnabled) {
    promptCacheTelemetry.prefixChecks++;
    const issue = checkPromptPrefixStable(previousPrefixSnapshot, messagesForModel);
    if (issue) {
      promptCacheTelemetry.prefixChanges++;
      log.warn('prompt prefix changed before provider call', {
        sessionKey,
        runId,
        turn: state.turns,
        ...issue,
      });
    }
    previousPrefixSnapshot = snapshotMessagesForPrefixCheck(messagesForModel);
  }

  const toolsForRun = getToolsForRun();
  const toolFollowupNeedsThinkingHistory =
    lastMessageNeedsToolFollowUp(messagesForModel) && hasAssistantThinkingHistory(messagesForModel);
  const modelDefForMessageConversion = toolFollowupNeedsThinkingHistory
    ? ({ ...(modelDef as object), reasoning: true } as typeof modelDef)
    : modelDef;
  const piMessages = convertMessagesToPi(messagesForModel, modelDefForMessageConversion);
  const piTools = buildProviderToolDeclarations(toolsForRun, {
    contextWindowTokens: effectiveContextTokens,
  });

  if (prefixDebugEnabled) {
    const currentToolNames = piTools.map((t) => t.name);
    promptCacheTelemetry.toolOrderChecks++;
    const toolOrderCheck = checkToolOrderConsistency(previousToolNames, currentToolNames);
    if (!toolOrderCheck.consistent) {
      promptCacheTelemetry.toolOrderChanges++;
      log.warn('tool order changed between turns (causes prompt cache miss)', {
        sessionKey,
        runId,
        turn: state.turns,
        detail: toolOrderCheck.detail,
      });
    }
    previousToolNames = currentToolNames;
  }

  const piContext = {
    systemPrompt,
    messages: piMessages,
    ...(piTools.length > 0 ? { tools: piTools } : {}),
    ...(systemPromptParts ? { systemPromptParts } : {}),
  } as PiContext;

  return {
    messagesForModel,
    toolsForRun,
    piContext,
    control: 'continue',
    promptCacheTelemetry,
    updatedSnapshots: { previousPrefixSnapshot, previousToolNames },
  };
}

function lastMessageEndsWithToolResult(messages: Message[]): boolean {
  const last = messages[messages.length - 1];
  if (!last || last.role !== 'user') return false;
  const c = last.content;
  if (!Array.isArray(c)) return false;
  return c.some(
    (b) => b && typeof b === 'object' && (b as { type?: string }).type === 'tool_result'
  );
}

function emptyResult(
  control: LoopControlSignal,
  previousPrefixSnapshot: Message[] | null,
  previousToolNames: string[] | null
): PrepareTurnContextResult {
  return {
    messagesForModel: [],
    toolsForRun: [],
    piContext: { systemPrompt: '', messages: [] } as PiContext,
    control,
    promptCacheTelemetry: {
      prefixChecks: 0,
      prefixChanges: 0,
      toolOrderChecks: 0,
      toolOrderChanges: 0,
    },
    updatedSnapshots: { previousPrefixSnapshot, previousToolNames },
  };
}

function applyCompactionOutcomeToState(
  compaction: AgentLoopCompactionOutcome,
  state: AgentLoopMutableState
): LoopControlSignal {
  if (compaction.succeeded) {
    state.overflowState.contextCompactions++;
    state.compactionSummary = compaction.compactionSummary;
    state.promptPruneCompactionSucceeded = true;

    state.lastReportedPromptTokens = 0;
    state.lastReportedMessageCount = 0;
  }
  if (compaction.retrySameTurn) {
    if (state.compactionRetries >= 2) return 'break';
    return 'retry';
  }
  return 'continue';
}
