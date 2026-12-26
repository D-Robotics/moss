import path from 'node:path';
import { defaultMaxTurnsForScope } from './subagent-defaults.js';
import { compactChildHistory, summarizeFromStreamFn } from './child-compaction.js';
import { TOOL_SEARCH_NAME } from '../tools/deferred-tool-offer.js';
import type { ProtectedPathChangeReport, SubagentRunProgress, Tool } from '../tools/tool-types.js';
import type { Model, StreamFunction, ThinkingLevel } from '@rdk-moss/ai/provider/pi-ai-types.js';
import type { AgentLoopPlatformConfig } from '../loop/agent-loop-types.js';
import type { Message } from '@rdk-moss/contracts/messages.js';
import type { LLMSystemPromptParts } from '@rdk-moss/ai/llm/llm-provider.js';
import type { SubAgentConfig, SubAgentResult, SubAgentRunner } from './subagent-orchestrator.js';
import { canonicalAgentTool } from './agent-file-loader.js';
import { resolveSpawnToolSet, buildSubagentPromptAddon } from './spawn-profile.js';
import type { SpawnProfileRegistry } from './spawn-profile.js';
import {
  createWorktree,
  collectWorktreePatch,
  type WorktreeLease,
  type WorktreePatch,
} from './worktree-isolation.js';
import { runAgentLoop } from '../loop-hooks/run-agent-loop.js';
import { EMPTY_MODEL_RESPONSE } from '../loop/agent-loop-response.js';
import { listBackgroundProcessSnapshots } from '../tools/background-process-registry.js';
import { getRootLogger } from '@rdk-moss/foundation/logger.js';
import { errorMessage } from '@rdk-moss/foundation/errors.js';
import { PROTECTED_PATH_MOD_MARKER } from '@rdk-moss/foundation/safety/protected-path-snapshot.js';
import type { HarnessAdapterReceipt } from '../agent/harness-adapter.js';
import type { ToolContext } from '../tools/tool-types.js';

const log = getRootLogger().child('subagent-runner');

const FORCED_FINALIZATION_PROMPT = [
  '[System recovery] The investigation phase is over and no tools are available.',
  'Using only the evidence already present in this conversation, return a concise visible final summary now.',
  'Follow the output schema from the original SUBTASK_CONTRACT exactly, including its final verdict line when required.',
  'State clearly when a conclusion is partial or uncertain. Do not request or call tools.',
].join(' ');

function subtaskSummaryNeedsContractRepair(task: string, summary: string): boolean {
  if (!/SUBTASK_CONTRACT\s+v1/i.test(task)) return false;
  const normalized = summary.replace(/\*\*/g, '');
  if (/VERDICT:\s*PASS\|FAIL\|PARTIAL/i.test(task)) {
    return (
      !/(?:^|\n)\s*#{0,6}\s*CHECKS\s*:/i.test(normalized) ||
      !/(?:^|\n)\s*#{0,6}\s*EVIDENCE\s*:/i.test(normalized) ||
      !/\bVERDICT\s*[:=]\s*(?:PASS|FAIL|PARTIAL)\b/i.test(normalized)
    );
  }
  if (/CONCLUSION:/i.test(task) && /CONFIDENCE:\s*high\|medium\|low/i.test(task)) {
    return (
      !/(?:^|\n)\s*#{0,6}\s*EVIDENCE\s*:/i.test(normalized) ||
      !/(?:^|\n)\s*#{0,6}\s*(?:CONCLUSION\s*:|.*\bVERDICT\s*[:=]\s*PASS\b)/i.test(normalized)
    );
  }
  return false;
}

async function prepareWorkspaceDir(
  parentWorkspaceDir: string,
  config: SubAgentConfig
): Promise<{ workspaceDir: string; isolated: boolean; lease?: WorktreeLease; parentDir: string }> {
  const parent = path.resolve(parentWorkspaceDir);
  if (!config.worktree) return { workspaceDir: parent, isolated: false, parentDir: parent };
  const lease = await createWorktree({ parentWorkspace: parent, runId: config.runId });
  return { workspaceDir: lease.worktreePath, isolated: true, lease, parentDir: parent };
}

export interface SubAgentRunnerDeps extends Pick<
  ToolContext,
  | 'executionAdapter'
  | 'requireExecutionAdapter'
  | 'acceptanceExecutor'
  | 'acceptanceLocation'
  | 'execWriteRoots'
  | 'fileWriteRoots'
  | 'osSandbox'
> {
  harnessAdapterReceipt?: HarnessAdapterReceipt;
  parentTools: Tool[];

  streamFn: StreamFunction;

  modelDef: Model<any>;

  systemPrompt: string;

  systemPromptParts?: LLMSystemPromptParts;

  maxOutputTokens: number;

  /** Child work and final synthesis share the parent provider retry budget. */
  maxLLMRetries?: number;

  contextTokens: number;

  temperature?: number;

  reasoning?: ThinkingLevel;

  platform?: AgentLoopPlatformConfig;

  maxSpawnDepth?: number;

  toolHooks?: import('../tools/tool-hooks.js').ToolHookRegistry;

  spawnRegistry?: SpawnProfileRegistry;

  workspaceDir?: string;
  taskId?: string;

  protectedConfigPaths?: readonly string[];

  /**
   * Optional host completion gate (e.g. CLI coding gates). When set, child
   * agent loops inherit the same end-of-turn honesty checks as the parent
   * so fan_out_subagents / create_subagent cannot false-complete coding work.
   */
  completionGate?: import('../loop/agent-loop-types.js').AgentLoopExtensions['completionGate'];
  onAgentLoopEvent?: import('../loop/agent-loop-types.js').AgentLoopExtensions['onAgentLoopEvent'];

  /**
   * Optional host approval gate. When set, every child tool call is checked
   * against the SAME approval policy as the parent before execution, so a
   * non-interactive denial stays denied inside sub-agents. Scope filters tools;
   * writePaths is a coordination hint and does not enforce a filesystem boundary.
   * The runner injects the
   * child's sessionKey/runId into each call.
   */
  checkToolApproval?: (call: {
    id: string;
    name: string;
    input: unknown;
    abortSignal: AbortSignal;
    sessionKey: string;
    runId: string;
    tool?: Tool;
  }) => Promise<{ approved: boolean; decision: string; reason?: string } | null>;
}

/**
 * Resolve the model definition a sub-agent run will use. If `config.model` is
 * set, clone the parent's modelDef with the overridden id/name — the provider's
 * stream function routes by `model.id` (see llm-provider-stream-adapter.ts:
 * `request.model = model.id`), so the sub-agent actually runs on the
 * overridden model. Without an override, the parent's modelDef is used as-is.
 *
 * Context-window re-detection for the override is a known follow-up — the
 * parent's contextTokens is used as a fallback, which is wrong if the
 * overridden model has a different window, but the model swap itself works.
 * @internal
 */
export function resolveSubagentModelDef(
  deps: SubAgentRunnerDeps,
  config: SubAgentConfig
): Model<any> {
  return config.model ? { ...deps.modelDef, id: config.model, name: config.model } : deps.modelDef;
}

function isToolDenied(toolName: string, denied: readonly string[] | undefined): boolean {
  if (!denied || denied.length === 0) return false;
  const name = toolName.toLowerCase();
  for (const raw of denied) {
    const canonical = canonicalAgentTool(raw);
    if (!canonical) continue;
    if (canonical.startsWith('mcp__')) {
      if (name === canonical || name.startsWith(canonical)) return true;
      continue;
    }
    if (name === canonical) return true;
  }
  return false;
}

/** Apply the spawn-profile boundary, the allowlist, and any denied tools. */
export function selectSubagentTools(
  parentTools: readonly Tool[],
  config: Pick<SubAgentConfig, 'scope' | 'allowedTools' | 'deniedTools'>,
  spawnRegistry?: SpawnProfileRegistry
): Tool[] {
  const scopeTools = resolveSpawnToolSet(config.scope, spawnRegistry);
  const exactTools = config.allowedTools ? new Set(config.allowedTools) : null;
  const requiresReadonlyMetadata =
    config.scope === 'read-only' || config.scope === 'device-read' || config.scope === 'explore';
  return parentTools.filter(
    (tool) =>
      tool.name !== 'create_subagent' &&
      tool.name !== 'fan_out_subagents' &&
      tool.name !== TOOL_SEARCH_NAME &&
      (!scopeTools || scopeTools.has(tool.name)) &&
      (!exactTools || exactTools.has(tool.name)) &&
      !isToolDenied(tool.name, config.deniedTools) &&
      (!requiresReadonlyMetadata || tool.metadata?.sideEffectClass === 'readonly')
  );
}

export function createSubAgentRunner(deps: SubAgentRunnerDeps): SubAgentRunner {
  return async (config: SubAgentConfig, signal: AbortSignal): Promise<SubAgentResult> => {
    const startedAt = Date.now();
    const childRunId = config.runId;
    const childSessionKey = `subagent:${childRunId}`;

    const filteredTools = selectSubagentTools(deps.parentTools, config, deps.spawnRegistry);

    const promptAddon = buildSubagentPromptAddon(config.scope);
    const expertAddon = config.expertPrompt
      ? `## Selected expert profile\n${config.expertPrompt}`
      : undefined;
    const prevStepAddon = config.previousStepResult
      ? `[Previous pipeline step result]\nrunId: ${config.previousStepResult.runId}\nsuccess: ${config.previousStepResult.success}\nsummary:\n${config.previousStepResult.summary}`
      : undefined;
    // systemPromptOverride: per-call replacement of the parent's system prompt
    // (e.g. plan-critic injecting its critique prompt). When set, the override
    // replaces the base prompt as a single block — childSystemPromptParts is
    // undefined so prefix-cache does not try to split it into stable/dynamic.
    const childDynamicSystemPrompt = deps.systemPromptParts
      ? [deps.systemPromptParts.dynamic, expertAddon, promptAddon, prevStepAddon]
          .filter(Boolean)
          .join('\n\n')
      : undefined;
    const childSystemPrompt = config.systemPromptOverride
      ? [config.systemPromptOverride, expertAddon, promptAddon, prevStepAddon]
          .filter(Boolean)
          .join('\n\n')
      : deps.systemPromptParts
        ? [deps.systemPromptParts.stable, childDynamicSystemPrompt].filter(Boolean).join('\n\n')
        : [deps.systemPrompt, expertAddon, promptAddon, prevStepAddon].filter(Boolean).join('\n\n');
    const childSystemPromptParts = config.systemPromptOverride
      ? undefined
      : deps.systemPromptParts
        ? { stable: deps.systemPromptParts.stable, dynamic: childDynamicSystemPrompt ?? '' }
        : undefined;
    // A replacement prompt did not receive the parent's selected instructions.
    const harnessAdapterReceipt = config.systemPromptOverride
      ? undefined
      : deps.harnessAdapterReceipt;

    // subagent_resume seeds the persisted transcript here: the child continues
    // from what it already saw instead of re-reading the task from zero.
    const childMessages: Message[] = [
      ...(config.priorMessages ?? []),
      { role: 'user', content: config.task, timestamp: Date.now() },
    ];

    const inMemoryMessages: Message[] = [...childMessages];
    /** Every result carries the transcript so the tool layer can persist it. */
    const transcript = (): { messages: Message[] } => ({ messages: [...inMemoryMessages] });
    let toolResultCount = 0;
    let turnCount = 0;
    let lastTool: string | undefined;
    let partialText = '';
    let worktreeLease: WorktreeLease | undefined;
    const emitProgress = (partial: Partial<SubagentRunProgress>): void => {
      config.onProgress?.({
        runId: childRunId,
        scope: config.scope,
        task: config.task,
        status: 'running',
        maxTurns: config.maxTurns ?? defaultMaxTurnsForScope(config.scope),
        turn: turnCount || undefined,
        toolResults: toolResultCount,
        ...(lastTool ? { lastTool } : {}),
        elapsedMs: Date.now() - startedAt,
        ...(worktreeLease ? { workspacePath: path.resolve(worktreeLease.worktreePath) } : {}),
        ...partial,
      });
    };

    let workspaceDir: string;
    let isolated = false;
    let parentWorkspaceDir: string;
    {
      const prepared = await prepareWorkspaceDir(deps.workspaceDir ?? process.cwd(), config);
      workspaceDir = prepared.workspaceDir;
      isolated = prepared.isolated;
      worktreeLease = prepared.lease;
      parentWorkspaceDir = prepared.parentDir;
    }
    const protectedChanges: ProtectedPathChangeReport[] = [];
    const existingBackgroundIds = new Set(listBackgroundProcessSnapshots().map((proc) => proc.id));
    const collectBackgroundChanges = (): string[] => {
      const running: string[] = [];
      for (const proc of listBackgroundProcessSnapshots()) {
        if (proc.sessionKey !== childSessionKey || existingBackgroundIds.has(proc.id)) continue;
        if (proc.status === 'running') running.push(proc.id);
        for (const change of proc.protectedPathChanges ?? []) {
          if (!protectedChanges.some((item) => item.path === change.path)) {
            protectedChanges.push({ ...change });
          }
        }
      }
      return running;
    };
    // A Git patch cannot represent every byte or metadata change. Retain the
    // worktree even after a successful handoff so it remains recoverable.
    const worktreePreservedMessage = (): string =>
      worktreeLease ? `\n[worktree preserved: ${path.resolve(worktreeLease.worktreePath)}]` : '';
    const protectedChangeMessage = (): string => {
      const names = protectedChanges
        .slice(0, 5)
        .map((change) => change.path)
        .join(', ');
      return `Protected paths modified by subagent: ${names}\n${PROTECTED_PATH_MOD_MARKER} paths=${names}${worktreePreservedMessage()}`;
    };
    const protectedFailure = (): SubAgentResult | undefined => {
      if (protectedChanges.length === 0) return undefined;
      const message = protectedChangeMessage();
      emitProgress({ status: 'failed', phase: 'failed', summaryPreview: message });
      return {
        runId: childRunId,
        ...transcript(),
        summary: message,
        toolResults: toolResultCount,
        turns: turnCount,
        durationMs: Date.now() - startedAt,
        success: false,
        error: message,
        protectedPathChanges: protectedChanges,
        ...(worktreeLease
          ? {
              workspaceLeaseId: worktreeLease.leaseId,
              workspacePath: path.resolve(worktreeLease.worktreePath),
            }
          : {}),
      };
    };
    // Reserve the tail of every bounded child run for tool-free synthesis.
    // Without this, a diligent verifier can consume the entire wall-clock
    // budget on tool follow-ups and be aborted while streaming an otherwise
    // valid final report. The parent then sees useful evidence but no contract
    // verdict and must reject the node.
    const configuredTimeoutMs = Math.max(10_000, config.timeoutMs ?? 120_000);
    const synthesisReserveMs = Math.min(
      45_000,
      Math.max(5_000, Math.floor(configuredTimeoutMs * 0.3)),
      configuredTimeoutMs - Math.min(10_000, Math.floor(configuredTimeoutMs * 0.5))
    );
    const workPhaseTimeoutMs = Math.max(10_000, configuredTimeoutMs - synthesisReserveMs);
    const workPhaseController = new AbortController();
    let workPhaseTimedOut = false;
    const abortWorkPhase = () => workPhaseController.abort(signal.reason);
    signal.addEventListener('abort', abortWorkPhase, { once: true });
    if (signal.aborted) abortWorkPhase();
    const workPhaseTimer = setTimeout(() => {
      workPhaseTimedOut = true;
      workPhaseController.abort(
        new Error(
          `sub-agent work phase ended; ${synthesisReserveMs}ms reserved for final synthesis`
        )
      );
    }, workPhaseTimeoutMs);
    workPhaseTimer.unref?.();

    log.info('starting child agent', {
      runId: childRunId,
      scope: config.scope,
      maxTurns: config.maxTurns ?? defaultMaxTurnsForScope(config.scope),
      toolCount: filteredTools.length,
      parentRunId: config.parentRunId,
      isolatedWorkspace: isolated,
    });
    // Approval inheritance (F23): the child loop must consult the same gate as
    // the parent; capture once so the work pass sees a stable reference.
    const inheritedApprovalGate = deps.checkToolApproval;

    try {
      emitProgress({ status: 'started', phase: 'starting' });
      if (signal.aborted) throw signal.reason ?? new Error('Sub-agent cancelled');
      const childStream = runAgentLoop({
        ...(harnessAdapterReceipt ? { harnessAdapterReceipt } : {}),
        runId: childRunId,
        sessionKey: childSessionKey,
        agentId: `subagent:${config.scope}`,
        currentMessages: childMessages,
        compactionSummary: undefined,
        systemPrompt: childSystemPrompt,
        systemPromptParts: childSystemPromptParts,
        toolsForRun: filteredTools,
        getToolsForRun: () => filteredTools,
        toolCtx: {
          workspaceDir,
          executionAdapter: deps.executionAdapter,
          requireExecutionAdapter: deps.requireExecutionAdapter,
          acceptanceExecutor: deps.acceptanceExecutor,
          acceptanceLocation: deps.acceptanceLocation,
          execWriteRoots: deps.execWriteRoots,
          fileWriteRoots: deps.fileWriteRoots,
          osSandbox: deps.osSandbox,
          ...(!isolated && deps.taskId ? { taskId: deps.taskId } : {}),
          ...(deps.protectedConfigPaths
            ? {
                protectedConfigPaths: [
                  ...deps.protectedConfigPaths,
                  path.join(workspaceDir, '.moss', 'config.json'),
                  path.join(workspaceDir, '.moss', 'mcp.json'),
                ],
              }
            : {}),
          runId: childRunId,
          sessionKey: childSessionKey,
          agentId: `subagent:${config.scope}`,
          abortSignal: workPhaseController.signal,
          maxSpawnDepth: deps.maxSpawnDepth ?? 1,
          currentSpawnDepth: 1,
        },
        modelDef: resolveSubagentModelDef(deps, config),
        streamFn: deps.streamFn,
        temperature: deps.temperature,
        reasoning: deps.reasoning,
        maxTurns: config.maxTurns ?? defaultMaxTurnsForScope(config.scope),
        contextTokens: config.contextTokens ?? deps.contextTokens,
        appendMessage: async (_key, msg) => {
          inMemoryMessages.push(msg);
        },
        replaceMessages: async (_key, msgs) => {
          inMemoryMessages.splice(0, inMemoryMessages.length, ...msgs);
        },
        // A child now compacts like the parent: same summarizer, same keep
        // policy, over its in-memory transcript. Before this it returned {} and
        // a long child grew until the provider rejected it.
        prepareCompaction: async ({
          messages: compactMessages,
          forceCompaction,
          includeThinking,
          skipLlmCompaction,
          abortSignal: compactAbortSignal,
        }) =>
          compactChildHistory({
            messages: compactMessages,
            summarize: summarizeFromStreamFn(deps.streamFn, resolveSubagentModelDef(deps, config)),
            contextWindowTokens: config.contextTokens ?? deps.contextTokens,
            systemPrompt: childSystemPrompt,
            ...(forceCompaction ? { forceCompaction: true } : {}),
            ...(includeThinking ? { includeThinking: true } : {}),
            ...(skipLlmCompaction ? { skipLlmCompaction: true } : {}),
            abortSignal: compactAbortSignal ?? workPhaseController.signal,
          }),
        abortSignal: workPhaseController.signal,
        maxOutputTokens: deps.maxOutputTokens,
        maxLLMRetries: deps.maxLLMRetries,
        platform: deps.platform,
        toolHooks: deps.toolHooks,
        // Inherit parent coding completion gates (verify / todo / false-complete).
        ...(deps.completionGate ? { completionGate: deps.completionGate } : {}),
        onAgentLoopEvent: deps.onAgentLoopEvent,
        // Inherit the parent's approval gate (F23): without it the child loop
        // executes mutating tools the parent was denied. Child identity is
        // injected so approval audit/UI sees the sub-agent context.
        ...(inheritedApprovalGate
          ? {
              checkToolApproval: (call: {
                id: string;
                name: string;
                input: unknown;
                abortSignal: AbortSignal;
                tool?: Tool;
              }) =>
                inheritedApprovalGate({
                  ...call,
                  sessionKey: childSessionKey,
                  runId: childRunId,
                }),
            }
          : {}),
      });

      let miniResult: { turns: number; finalText: string } | undefined;
      let childLoopError: string | undefined;
      let outputLimited = false;
      let providerFailed = false;
      const noteOutputLimit = (event: { type: string; reason?: string }): void => {
        if (event.type === 'turn_transition' && event.reason === 'output_limit') {
          outputLimited = true;
        }
      };
      try {
        for await (const event of childStream) {
          noteOutputLimit(event);
          if (event.type === 'agent_error') {
            const reservedSynthesisStop =
              workPhaseTimedOut &&
              !signal.aborted &&
              event.error.includes('sub-agent work phase ended;');
            if (!reservedSynthesisStop) {
              // Default empty-response repair remains available; a zero retry budget forbids it.
              providerFailed = true;
              if (event.error !== EMPTY_MODEL_RESPONSE) childLoopError = event.error;
            }
          }
          if (event.type === 'message_delta') {
            partialText = `${partialText}${event.delta}`.slice(-400);
          }
          if (event.type === 'turn_start') {
            turnCount = event.turn;
            emitProgress({ phase: 'turn', turn: event.turn });
          }
          if (event.type === 'tool_execution_start') {
            lastTool = event.toolName;
            emitProgress({ phase: 'tool', lastTool });
          }
          if (event.type === 'tool_execution_end') {
            toolResultCount++;
            lastTool = event.toolName;
            for (const change of event.protectedPathChanges ?? []) {
              if (!protectedChanges.some((item) => item.path === change.path)) {
                protectedChanges.push({ ...change });
              }
            }
            emitProgress({ phase: 'tool', lastTool, toolResults: toolResultCount });
          }
          if (event.type === 'turn_end') {
            turnCount = event.turn;
            emitProgress({ phase: 'turn', turn: event.turn });
          }
        }
        miniResult = await childStream.result();
        turnCount = Math.max(turnCount, miniResult.turns);
      } catch (err) {
        if (!workPhaseTimedOut || signal.aborted) throw err;
        log.info('child work phase stopped to preserve final synthesis budget', {
          runId: childRunId,
          turns: turnCount,
          toolResults: toolResultCount,
          synthesisReserveMs,
        });
      }
      if (childLoopError) throw new Error(childLoopError);
      collectBackgroundChanges();
      const earlyProtectedFailure = protectedFailure();
      if (earlyProtectedFailure) return earlyProtectedFailure;
      if (signal.aborted) throw signal.reason ?? new Error('Sub-agent cancelled');
      let finalSummary = miniResult?.finalText.trim() ?? '';
      const needsContractRepair = subtaskSummaryNeedsContractRepair(config.task, finalSummary);

      // A child can legitimately spend its last allowed turn executing tools.
      // The main loop then stops at the bounded post-limit follow-up cap with
      // useful evidence in the message history but no visible finalText. Give
      // that evidence exactly one tool-free synthesis pass. This is deliberately
      // outside the child completion gate: it may report partial work, but it
      // cannot claim verified coding completion or perform additional changes.
      // A cutoff already ended the child. Another synthesis call would replace
      // the fragment with prose the parent could read as a finished report.
      if (
        (!finalSummary || needsContractRepair) &&
        !signal.aborted &&
        !outputLimited &&
        !(deps.maxLLMRetries === 0 && providerFailed)
      ) {
        const finalizationMessages: Message[] = [
          ...inMemoryMessages,
          { role: 'user', content: FORCED_FINALIZATION_PROMPT, timestamp: Date.now() },
        ];
        const finalizationMaxTurns = (config.maxTurns ?? defaultMaxTurnsForScope(config.scope)) + 1;
        emitProgress({
          phase: 'finalizing',
          turn: turnCount + 1,
          maxTurns: finalizationMaxTurns,
        });
        log.info('forcing tool-free child finalization', {
          runId: childRunId,
          turns: turnCount,
          toolResults: toolResultCount,
          reason: finalSummary ? 'output_contract_repair' : 'missing_final_text',
        });

        const finalizationStream = runAgentLoop({
          ...(harnessAdapterReceipt ? { harnessAdapterReceipt } : {}),
          runId: `${childRunId}/finalize`,
          sessionKey: childSessionKey,
          agentId: `subagent:${config.scope}:finalize`,
          currentMessages: finalizationMessages,
          compactionSummary: undefined,
          systemPrompt: childSystemPrompt,
          systemPromptParts: childSystemPromptParts,
          toolsForRun: [],
          getToolsForRun: () => [],
          toolCtx: {
            workspaceDir,
            sessionKey: childSessionKey,
            abortSignal: signal,
            maxSpawnDepth: 0,
            currentSpawnDepth: 0,
          },
          modelDef: resolveSubagentModelDef(deps, config),
          streamFn: deps.streamFn,
          temperature: deps.temperature,
          // This pass has one job: turn already-collected evidence into a
          // visible report before the hard child deadline. Extended thinking
          // can consume the entire reserved synthesis window and leave the
          // parent with no expert output.
          reasoning: 'off',
          maxTurns: 1,
          contextTokens: config.contextTokens ?? deps.contextTokens,
          appendMessage: async (_key, msg) => {
            finalizationMessages.push(msg);
          },
          replaceMessages: async (_key, msgs) => {
            finalizationMessages.splice(0, finalizationMessages.length, ...msgs);
          },
          prepareCompaction: async () => ({}),
          abortSignal: signal,
          maxOutputTokens: deps.maxOutputTokens,
          maxLLMRetries: deps.maxLLMRetries,
          platform: deps.platform,
          toolHooks: deps.toolHooks,
          onAgentLoopEvent: deps.onAgentLoopEvent,
        });

        for await (const event of finalizationStream) {
          noteOutputLimit(event);
          if (event.type === 'agent_error' && event.error !== EMPTY_MODEL_RESPONSE) {
            throw new Error(event.error);
          }
          if (event.type === 'message_delta') {
            partialText = `${partialText}${event.delta}`.slice(-400);
          }
        }
        const finalizationResult = await finalizationStream.result();
        turnCount += finalizationResult.turns;
        finalSummary = finalizationResult.finalText.trim();
      }

      const runningBackgroundIds = collectBackgroundChanges();
      const finalProtectedFailure = protectedFailure();
      if (finalProtectedFailure) return finalProtectedFailure;
      if (runningBackgroundIds.length > 0) {
        throw new Error(
          `Sub-agent background processes still running: ${runningBackgroundIds.join(', ')}`
        );
      }
      if (signal.aborted) throw signal.reason ?? new Error('Sub-agent cancelled');
      if (outputLimited) {
        const message =
          (finalSummary
            ? `Sub-agent output was cut off before it finished.\n${finalSummary}`
            : `Sub-agent output was cut off before a visible answer (${turnCount} turn${turnCount === 1 ? '' : 's'}, ${toolResultCount} tool result${toolResultCount === 1 ? '' : 's'}).`) +
          worktreePreservedMessage();
        log.warn('child agent hit output limit', {
          runId: childRunId,
          turns: turnCount,
          toolResults: toolResultCount,
          durationMs: Date.now() - startedAt,
        });
        emitProgress({
          status: 'failed',
          phase: 'failed',
          error: message,
          ...(finalSummary ? { summaryPreview: finalSummary.slice(0, 240) } : {}),
        });
        return {
          runId: childRunId,
          ...transcript(),
          summary: message,
          toolResults: toolResultCount,
          turns: turnCount,
          durationMs: Date.now() - startedAt,
          success: false,
          error: message,
          ...(worktreeLease
            ? {
                workspaceLeaseId: worktreeLease.leaseId,
                workspacePath: path.resolve(worktreeLease.worktreePath),
              }
            : {}),
        };
      }

      if (!finalSummary) {
        const message = `Sub-agent completed without a final response (${turnCount} turn${turnCount === 1 ? '' : 's'}, ${toolResultCount} tool result${toolResultCount === 1 ? '' : 's'}).${worktreePreservedMessage()}`;
        log.warn('child agent completed without final text', {
          runId: childRunId,
          turns: turnCount,
          toolResults: toolResultCount,
          durationMs: Date.now() - startedAt,
        });
        emitProgress({
          status: 'failed',
          phase: 'failed',
          error: message,
          ...(partialText ? { summaryPreview: partialText.trim().slice(0, 240) } : {}),
        });
        return {
          runId: childRunId,
          ...transcript(),
          summary: message,
          toolResults: toolResultCount,
          turns: turnCount,
          durationMs: Date.now() - startedAt,
          success: false,
          error: message,
          ...(worktreeLease
            ? {
                workspaceLeaseId: worktreeLease.leaseId,
                workspacePath: path.resolve(worktreeLease.worktreePath),
              }
            : {}),
        };
      }

      // Worktree lease: collect the child's changes as a patch artifact and
      // attach lease metadata so the parent can merge it (merge_subagent_patch).
      let leasePatch: WorktreePatch | undefined;
      if (worktreeLease) {
        try {
          leasePatch = await collectWorktreePatch({
            parentWorkspace: parentWorkspaceDir,
            lease: worktreeLease,
          });
          log.info('worktree lease collected', {
            runId: childRunId,
            leaseId: worktreeLease.leaseId,
            changedPaths: leasePatch.changedPaths.length,
            empty: leasePatch.empty,
          });
        } catch (err) {
          throw new Error(`Worktree patch collection failed: ${errorMessage(err)}`, { cause: err });
        }
      }

      if (signal.aborted) throw signal.reason ?? new Error('Sub-agent cancelled');
      emitProgress({
        status: 'completed',
        phase: 'completed',
        summaryPreview: finalSummary.slice(0, 240),
      });
      if (signal.aborted) throw signal.reason ?? new Error('Sub-agent cancelled');
      log.info('child agent completed', {
        runId: childRunId,
        turns: turnCount,
        toolResults: toolResultCount,
        durationMs: Date.now() - startedAt,
        finalTextLength: finalSummary.length,
      });

      return {
        runId: childRunId,
        ...transcript(),
        summary: worktreeLease
          ? `${finalSummary}\n[worktree lease=${worktreeLease.leaseId} patch=${
              leasePatch?.patchId ?? 'unavailable'
            } changed=${leasePatch?.changedPaths.length ?? 0}]${worktreePreservedMessage()}\n[The patch reflects Git's view; inspect the worktree for other changes.]`
          : finalSummary,
        toolResults: toolResultCount,
        turns: turnCount,
        durationMs: Date.now() - startedAt,
        success: true,
        ...(worktreeLease
          ? {
              workspaceLeaseId: worktreeLease.leaseId,
              workspacePath: path.resolve(worktreeLease.worktreePath),
            }
          : {}),
        ...(leasePatch
          ? {
              patchId: leasePatch.patchId,
              patchRef: leasePatch.patchPath,
              patchDigest: leasePatch.patchDigest,
              changedPaths: leasePatch.changedPaths,
            }
          : {}),
      };
    } catch (err) {
      collectBackgroundChanges();
      const errorMsg = errorMessage(err);
      const summary = `Sub-agent failed: ${errorMsg}${protectedChanges.length > 0 ? `\n${protectedChangeMessage()}` : worktreePreservedMessage()}`;
      log.warn('child agent failed', {
        runId: childRunId,
        error: errorMsg,
        durationMs: Date.now() - startedAt,
      });
      try {
        emitProgress({
          status: 'failed',
          phase: 'failed',
          error: errorMsg,
          ...(partialText ? { summaryPreview: partialText.trim().slice(0, 240) } : {}),
        });
      } catch {
        // A failing progress observer must not suppress the protected-path result.
      }

      return {
        runId: childRunId,
        ...transcript(),
        summary,
        toolResults: toolResultCount,
        turns: turnCount,
        durationMs: Date.now() - startedAt,
        success: false,
        error: errorMsg,
        ...(protectedChanges.length > 0 ? { protectedPathChanges: protectedChanges } : {}),
        ...(worktreeLease
          ? {
              workspaceLeaseId: worktreeLease.leaseId,
              workspacePath: path.resolve(worktreeLease.worktreePath),
            }
          : {}),
      };
    } finally {
      clearTimeout(workPhaseTimer);
      signal.removeEventListener('abort', abortWorkPhase);
    }
  };
}
