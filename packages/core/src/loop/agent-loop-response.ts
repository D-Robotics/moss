import { MossError, ErrorCode } from '@rdk-moss/foundation/errors.js';
import type { StopReason } from '@rdk-moss/ai/provider/pi-ai-types.js';
import type { MiniAgentEvent } from './agent-events.js';
import type { ContentBlock, Message } from '@rdk-moss/contracts/messages.js';
import { MAX_CLAIM_RECOVERY_TURNS } from './agent-loop-state.js';
import type { LoopControlSignal } from './agent-loop-context-prep.js';
import type { AgentLoopExtensions, AgentLoopToolInput } from './agent-loop-types.js';
import {
  normalizeAssistantToolCalls,
  isThinkingOnlyAssistantTurn,
  buildVisibleAssistantText,
} from './agent-loop-assistant-turn.js';
import { stripThinkingTagsKeepVisible } from '@rdk-moss/ai/llm/inline-thinking-stream.js';
import {
  THINKING_ONLY_RETRY_BUDGET,
  decidePostLlmAction,
  nextThinkingOnlyRetryAttempts,
  thinkingOnlyReasoningOverride,
} from './agent-loop-post-llm.js';
import {
  escalateOutputTokens,
  isOutputLimitStopReason,
  stitchTruncatedOutput,
} from './output-limit.js';
import {
  executeAgentLoopToolCalls,
  type ExecuteAgentLoopToolCallsParams,
} from './agent-loop-tool-execution.js';
import type { TaskIntentTurn } from '../session/task-intent-turn.js';
import { validateToolInputObject } from '../tools/tool-pipeline.js';

export const EMPTY_MODEL_RESPONSE =
  'The model returned an empty response twice without a visible answer.';

const GUARDED_DELTA_CHUNK = 96;
const MAX_COMPLETION_GATE_ATTEMPTS = 2;

function pushGuardedMessageDeltas(push: (event: MiniAgentEvent) => void, text: string): void {
  for (let i = 0; i < text.length; i += GUARDED_DELTA_CHUNK) {
    push({ type: 'message_delta', delta: text.slice(i, i + GUARDED_DELTA_CHUNK) });
  }
}

function replaceAssistantVisibleText(content: ContentBlock[], text: string): void {
  const first = content.findIndex((block) => block.type === 'text');
  const next: ContentBlock[] = content.filter((block) => block.type !== 'text');
  if (text) next.splice(Math.max(0, first), 0, { ...content[first], type: 'text', text });
  content.splice(0, content.length, ...next);
}

export interface ProcessLlmResponseParams extends Omit<
  ExecuteAgentLoopToolCallsParams,
  | 'initialToolResults'
  | 'assertExecutionCurrent'
  | 'registerToolInvocation'
  | 'turnIndex'
  | 'metrics'
> {
  offeredTools: ReturnType<ExecuteAgentLoopToolCallsParams['resolveToolsForRun']>;
  taskIntentTurn?: TaskIntentTurn;
  assertContextCurrent?: () => void;
  registerToolInvocation?(
    id: string,
    name: string,
    mutates: boolean,
    assertIntent: () => void
  ): () => void;
  messageThinkingChunks: string[];
  turnTextParts: string[];
  streamStopReason: StopReason | undefined;
  invalidToolCall?: boolean;
  /** Gateway-reported model for this turn, recorded on the assistant message. */
  responseModel?: string;
  /** O13: provider id of the active model, for per-provider thinking-only recovery. */
  provider?: string;
  modelId?: string;
  maxTurns: number | null;
  maxOutputContinuations: number;
  assistantBuffer: Message[];
  prepareToolBatch?: AgentLoopToolInput['prepareToolBatch'];
  guardAssistantOutput?: AgentLoopExtensions['guardAssistantOutput'];
  completionGate?: AgentLoopExtensions['completionGate'];
  delayedVisibleDeltas?: boolean;
  settleTextDraft?: (accepted: boolean) => void;
  buildCorrectionMessage: (systemText: string) => Message;
}

export interface ProcessLlmResponseResult {
  control: LoopControlSignal;
}

export async function processLlmResponse(
  params: ProcessLlmResponseParams
): Promise<ProcessLlmResponseResult> {
  const {
    state,
    runId,
    assistantContent,
    messageThinkingChunks,
    toolCalls: generatedToolCalls,
    turnTextParts,
    streamStopReason,
    responseModel,
    maxTurns,
    maxOutputContinuations,
    abortSignal,
    sessionKey,
    currentMessages,
    assistantBuffer,
    resolveToolsForRun,
    toolCtx,
    toolHooks,
    toolTimeoutMs,
    toolHeartbeatIntervalMs,
    skipHeartbeatToolNames,
    parallelSafeTools,
    loadToolsMetaName,
    toolLoopGuard,
    maxToolCalls,
    checkToolApproval,
    guardAssistantOutput,
    completionGate,
    delayedVisibleDeltas,
    toolAbortSignalFor,
    enrichToolContext,
    appendMessage,
    push,
    buildCorrectionMessage,
    pendingToolAborts,
  } = params;
  const toolCalls = [...generatedToolCalls];
  const outputLimited = isOutputLimitStopReason(streamStopReason);
  const persistMessage = async (message: Message) => {
    await appendMessage(sessionKey, message);
    currentMessages.push(message);
  };
  const flushBuffered = async () => {
    while (assistantBuffer.length) {
      await persistMessage(assistantBuffer[0]!);
      assistantBuffer.shift();
    }
  };
  const pushTurnEnd = (stopReason: StopReason | undefined = streamStopReason) => {
    push({
      type: 'turn_end',
      turn: state.turns,
      ...(stopReason ? { stopReason } : {}),
      totalToolCalls: state.toolExecutionMetrics.totalToolCalls,
    });
    state.lastTurnEndMs = Date.now();
  };
  const retrySuperseded = (instruction: string): ProcessLlmResponseResult => {
    state.claimRecovery = undefined;
    state.finalText = '';
    state.hasMoreToolCalls = true;
    state.pendingMessages = [buildCorrectionMessage(instruction)];
    pushTurnEnd();
    return { control: 'continue' };
  };

  const replyText =
    params.taskIntentTurn?.needsDecision && streamStopReason === 'stop'
      ? buildVisibleAssistantText({
          textParts: [stripThinkingTagsKeepVisible(turnTextParts.join(''))],
        })
      : '';
  const intentResponse = await params.taskIntentTurn?.process(
    toolCalls,
    outputLimited,
    abortSignal,
    runId,
    Boolean(
      replyText &&
      !/^(?:```(?:json)?\s*)?\{\s*"(?:turn_decision|context_claims)"\s*:/.test(replyText)
    )
  );
  if (intentResponse?.retry || intentResponse?.superseded) {
    if (intentResponse.superseded) state.claimRecovery = undefined;
    const repair = params.taskIntentTurn?.repair;
    const exhausted = Boolean(repair?.exhausted);
    state.hasMoreToolCalls = !exhausted;
    pushTurnEnd();
    if (exhausted) {
      abortSignal.throwIfAborted();
      repair?.assertCurrent();
      repair?.record(runId, 'rounds_exhausted');
      state.taskIntentHalted = true;
      push({ type: 'turn_transition', turn: state.turns, reason: 'task_intent_unresolved' });
      return { control: 'break' };
    }
    return { control: 'continue' };
  }

  const claim = intentResponse?.claim;
  if (claim === 'recorded' || intentResponse?.hold) {
    state.claimRecovery = undefined;
  } else if (claim) {
    const { id, name, message } = claim;
    const timestamp = Date.now();
    state.claimRecovery = [
      {
        role: 'assistant',
        timestamp,
        content: [{ type: 'tool_use', id, name, input: { claims: [] } }],
      },
      {
        role: 'user',
        timestamp,
        content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: message }],
      },
    ];
  }
  const results = intentResponse?.results ?? [];
  const recoveringClaim = Boolean(state.claimRecovery);
  if (recoveringClaim) {
    state.finalText = '';
    state.carriedAssistantText = '';
    turnTextParts.length = 0;
    replaceAssistantVisibleText(assistantContent, '');
    if (state.claimRecoveryTurns >= MAX_CLAIM_RECOVERY_TURNS) {
      for (const { id } of toolCalls.splice(0)) {
        results.push({
          type: 'tool_result',
          tool_use_id: id,
          is_error: true,
          outcome: 'suppressed',
          content: 'Not executed: context claim recovery did not complete.',
        });
      }
    }
  }

  const plainReply = intentResponse?.plainReply;
  const truncatedToolCall =
    outputLimited && (toolCalls.length > 0 || params.invalidToolCall === true);
  if (plainReply || truncatedToolCall) {
    toolCalls.length = 0;
    for (let index = assistantContent.length - 1; index >= 0; index--) {
      if (assistantContent[index]?.type === 'tool_use') assistantContent.splice(index, 1);
    }
  }

  const proposal = normalizeAssistantToolCalls({
    toolCalls,
    assistantContent,
    toolsForRun: params.offeredTools,
    sessionKey,
  });

  // A host may rewrite any action at approval time. The reply only applies
  // to the original batch, even if the replacement command passes.
  const proposedCalls = proposal && JSON.stringify(toolCalls);

  if (intentResponse?.answer && !turnTextParts.some((part) => part.trim())) {
    turnTextParts.push(intentResponse.answer);
    assistantContent.push({ type: 'text', text: intentResponse.answer });
  }
  const turnText = outputLimited
    ? stripThinkingTagsKeepVisible(turnTextParts.join(''))
    : turnTextParts.join('');

  const hasThinkingOnly = isThinkingOnlyAssistantTurn({
    visibleText: turnText,
    toolCallCount: toolCalls.length,
    thinkingChunks: messageThinkingChunks,
    assistantContent,
  });

  const servedModel = responseModel?.trim();
  const assistantMsg: Message = {
    role: 'assistant',
    content: assistantContent,
    timestamp: Date.now(),
    ...(messageThinkingChunks.length > 0 ? { thinking: [...messageThinkingChunks] } : {}),
    ...(servedModel ? { model: servedModel } : {}),
    ...(outputLimited ? { outputLimit: 'truncated' as const } : {}),
  };

  // A discarded batch has no matching receipts. Replaying even an empty
  // assistant here breaks thinking-mode history on the next tool follow-up.
  if (!truncatedToolCall && !hasThinkingOnly && (!recoveringClaim || assistantContent.length)) {
    assistantBuffer.push(assistantMsg);
  }

  let visibleAssistantText = buildVisibleAssistantText({
    textParts: [turnText],
    // A cutoff fragment, and the piece that continues one, must keep the
    // whitespace the model actually emitted so the stitch has no extra gap
    // and does not eat the gap the model already wrote.
    trim: !(outputLimited || state.carriedAssistantText.length > 0),
  });
  // Live first fragments use the same absolute leading trim as a completed
  // answer. Continuations still preserve the whitespace at their join.
  if (!delayedVisibleDeltas && !state.carriedAssistantText) {
    visibleAssistantText = visibleAssistantText.trimStart();
  }
  if (guardAssistantOutput && !hasThinkingOnly && !recoveringClaim) {
    let decision:
      | { approved: true; response?: string }
      | { approved: false; reason: string; response?: string };
    try {
      decision = await guardAssistantOutput({
        sessionKey,
        runId,
        turn: state.turns,
        response: visibleAssistantText,
        ...(streamStopReason ? { stopReason: streamStopReason } : {}),
      });
    } catch {
      decision = { approved: false, reason: 'output guardrail failed' };
    }
    if (decision.approved) {
      if (typeof decision.response === 'string') {
        visibleAssistantText = decision.response;
      }
    } else {
      visibleAssistantText =
        typeof decision.response === 'string'
          ? decision.response
          : `Output blocked by host policy: ${decision.reason || 'no reason provided'}`;
    }
    replaceAssistantVisibleText(assistantContent, visibleAssistantText);
  }

  let stitchedAssistantText = stitchTruncatedOutput(
    state.carriedAssistantText,
    visibleAssistantText
  );
  state.hasMoreToolCalls = toolCalls.length > 0;
  const continueAfterIntentResults = Boolean(
    intentResponse?.results.length && !intentResponse.hold && !state.hasMoreToolCalls
  );
  // These receipts still need a model turn, even when rejected calls left visible text.
  const canComplete =
    plainReply !== 'pending' &&
    !state.hasMoreToolCalls &&
    !outputLimited &&
    !continueAfterIntentResults &&
    !recoveringClaim;
  if (!state.hasMoreToolCalls && stitchedAssistantText.trim()) {
    state.finalText = stitchedAssistantText;
  }

  if (
    completionGate &&
    canComplete &&
    !params.toolStartGuard?.superseded() &&
    state.finalText.trim().length > 0 &&
    !abortSignal.aborted
  ) {
    const decision = await completionGate({
      ...(params.taskIntentTurn
        ? { taskIntentBinding: params.taskIntentTurn.bindingSnapshot() }
        : {}),
      sessionKey,
      runId,
      turn: state.turns,
      response: state.finalText,
      ...(streamStopReason ? { stopReason: streamStopReason } : {}),
      messages: currentMessages,
      totalToolCalls: state.toolExecutionMetrics.totalToolCalls,
      toolCallsByName: state.toolExecutionMetrics.toolCallsByName,
    });
    const retryLimit = decision.ok
      ? MAX_COMPLETION_GATE_ATTEMPTS
      : Math.max(0, Math.floor(decision.retryLimit ?? MAX_COMPLETION_GATE_ATTEMPTS));
    if (!decision.ok && state.completionGateAttempts < retryLimit) {
      state.completionGateAttempts += 1;
      state.finalText = '';
      if (assistantBuffer.at(-1) === assistantMsg) assistantBuffer.pop();
      state.pendingMessages = [
        buildCorrectionMessage(
          decision.correction ??
            `[System] Completion rejected: ${decision.reason}. Continue the task and only finish when the required evidence is available.`
        ),
      ];
      pushTurnEnd();
      return { control: 'continue' };
    }
    state.completionGateAttempts = 0;
    if (!decision.ok) {
      state.finalText = '';
      if (assistantBuffer.at(-1) === assistantMsg) assistantBuffer.pop();
      pushTurnEnd();
      throw new MossError({
        code: ErrorCode.EXECUTION_INCOMPLETE,
        message: `Completion rejected: ${decision.reason}`,
        recoverable: false,
      });
    }
  }

  if (canComplete && delayedVisibleDeltas && params.runtimeJudge?.needsSteeringBeforeCompletion()) {
    if (assistantBuffer.at(-1) === assistantMsg) assistantBuffer.pop();
    state.finalText = '';
    pushTurnEnd();
    return { control: 'continue' };
  }

  if (canComplete && params.runtimeJudge && state.finalText.trim()) {
    const verified = params.runtimeJudge.verifiedAnswer(state.finalText);
    if (verified !== state.finalText) {
      state.finalText = verified;
      visibleAssistantText = verified;
      stitchedAssistantText = verified;
      replaceAssistantVisibleText(assistantContent, verified);
    }
  }

  try {
    params.assertContextCurrent?.();
    if (plainReply) {
      abortSignal.throwIfAborted();
      if (stitchedAssistantText.trim()) params.taskIntentTurn!.settlePlainReply(plainReply);
    } else {
      params.taskIntentTurn?.assertCurrent(toolCalls.length === 0);
    }
  } catch (error) {
    if (!state.ports.taskGuard.isSuperseded(error)) throw error;
    if (plainReply && assistantBuffer.at(-1) === assistantMsg) assistantBuffer.pop();
    await flushBuffered();
    const supersededResults: Message = {
      role: 'user',
      timestamp: Date.now(),
      content: [
        ...results,
        ...toolCalls.map(
          (call): ContentBlock => ({
            type: 'tool_result',
            tool_use_id: call.id,
            is_error: true,
            outcome: 'suppressed',
            content:
              '[Task intent superseded] Not executed: a newer user input arrived before response publication.',
          })
        ),
      ],
    };
    if (Array.isArray(supersededResults.content) && supersededResults.content.length)
      await persistMessage(supersededResults);
    return retrySuperseded(
      '[Runtime] A newer user input superseded the response. Process the latest pending input before continuing.'
    );
  }
  if (toolCalls.length === 0 && results.length) {
    await flushBuffered();
    await persistMessage({ role: 'user', content: results, timestamp: Date.now() });
    try {
      params.taskIntentTurn?.assertCurrent(true);
    } catch (error) {
      if (!state.ports.taskGuard.isSuperseded(error)) throw error;
      return retrySuperseded(
        '[Runtime] A newer user input arrived before publication. Process it before answering.'
      );
    }
  }
  params.settleTextDraft?.(!outputLimited && !hasThinkingOnly && !recoveringClaim);
  if (delayedVisibleDeltas && !hasThinkingOnly) {
    pushGuardedMessageDeltas(push, visibleAssistantText);
  }
  push({
    type: 'message_end',
    message: assistantMsg,
    text: stitchedAssistantText.trim() ? stitchedAssistantText : visibleAssistantText,
    ...(streamStopReason ? { stopReason: streamStopReason } : {}),
  });

  if (recoveringClaim && !toolCalls.length) {
    state.hasMoreToolCalls = true;
    pushTurnEnd();
    return { control: 'continue' };
  }

  if (continueAfterIntentResults) {
    state.finalText = '';
    state.hasMoreToolCalls = true;
    state.pendingMessages = [
      buildCorrectionMessage(
        '[Runtime] The task update and plan are committed. Continue with the next actual tool action using that plan; do not submit another turn_decision without new user input.'
      ),
    ];
    pushTurnEnd();
    return { control: 'continue' };
  }

  const postLlmAction = decidePostLlmAction({
    hasThinkingOnly,
    toolCallCount: toolCalls.length,
    postToolThinkingOnlyRetryAttempts: state.postToolThinkingOnlyRetryAttempts,
    emptyResponseRetryAttempts: state.emptyResponseRetryAttempts,
    totalToolCalls: state.toolExecutionMetrics.totalToolCalls,
    streamStopReason,
    truncatedToolCall,
    outputContinuationCount: state.outputContinuationCount,
    maxOutputContinuations,
    finalText: state.finalText,
    maxTurns,
    turns: state.turns,
    abortAborted: abortSignal.aborted,
    provider: params.provider,
    modelId: params.modelId,
  });

  state.postToolThinkingOnlyRetryAttempts = nextThinkingOnlyRetryAttempts(
    postLlmAction,
    state.postToolThinkingOnlyRetryAttempts
  );

  switch (postLlmAction.kind) {
    case 'thinking_retry':
      state.pendingMessages = [buildCorrectionMessage(postLlmAction.systemText)];
      // O13: the retry must change the request, not just repeat it with a nudge.
      state.reasoningOverrideNextTurn = postLlmAction.reasoningOverride;
      pushTurnEnd();
      return { control: 'continue' };

    case 'thinking_only_complete':
      throw new Error(
        `The model returned private reasoning ${THINKING_ONLY_RETRY_BUDGET + 1} times in a row without a visible answer or tool call.`
      );

    case 'continuation': {
      state.outputContinuationCount++;
      const raised = escalateOutputTokens(state.outputTokenBudget, state.outputTokenCeiling);
      state.outputTokenBudget = raised;
      if (postLlmAction.mode === 'thinking' || messageThinkingChunks.length > 0) {
        state.reasoningOverrideNextTurn = thinkingOnlyReasoningOverride(
          params.provider,
          state.outputContinuationCount - 1,
          params.modelId
        );
      }
      if (postLlmAction.mode === 'text') {
        state.carriedAssistantText = stitchedAssistantText;
      }
      // Flush the truncated assistant (stop length → max_tokens) before the
      // notice so stream-json hosts see the cutoff on that message.
      state.pendingMessages = [
        { ...buildCorrectionMessage(postLlmAction.systemText), outputLimit: 'continuation' },
      ];
      pushTurnEnd();
      push({
        type: 'output_continuation',
        attempt: state.outputContinuationCount,
        maxAttempts: maxOutputContinuations,
      });
      return { control: 'continue' };
    }

    case 'output_limit_exhausted': {
      state.outputLimitHalted = true;
      state.carriedAssistantText = '';
      if (stitchedAssistantText.trim()) state.finalText = stitchedAssistantText;
      // Keep the output_limit transition after turn_end so it wins in the adapter.
      pushTurnEnd('length');
      push({
        type: 'output_continuation',
        attempt: state.outputContinuationCount,
        maxAttempts: maxOutputContinuations,
        exhausted: true,
      });
      push({ type: 'turn_transition', turn: state.turns, reason: 'output_limit' });
      state.pendingMessages = [];
      return { control: 'break' };
    }

    case 'empty_retry':
      // Ask for an answer without using the prioritized steering channel.
      state.emptyResponseRetryAttempts += 1;
      state.pendingMessages = [
        buildCorrectionMessage(
          "[System] Your previous response was empty. Please answer the user's question again."
        ),
      ];
      pushTurnEnd();
      return { control: 'continue' };

    case 'empty_complete':
      throw new Error(EMPTY_MODEL_RESPONSE);

    case 'complete':
      state.carriedAssistantText = '';
      pushTurnEnd();
      state.pendingMessages = [];
      if (intentResponse?.hold || intentResponse?.plainReply === 'pending') {
        state.taskIntentHalted = true;
        push({ type: 'turn_transition', turn: state.turns, reason: 'task_intent_hold' });
      }
      // Give the engine its final delivery check before ending an ordinary reply.
      return { control: 'break' };

    case 'tool_execute':
      state.carriedAssistantText = '';
      break;
  }

  await flushBuffered();
  const intentGuard = params.taskIntentTurn?.executionGuard();
  let supersededPreparation: unknown;
  const assertExecutionCurrent = () => {
    if (supersededPreparation) throw supersededPreparation;
    params.assertContextCurrent?.();
    intentGuard?.();
  };
  let dispatchContext = toolCtx;
  if (params.prepareToolBatch && toolCalls.length > 0) {
    const availableTools = new Map(resolveToolsForRun().map((tool) => [tool.name, tool]));
    const calls = toolCalls.flatMap((call) => {
      const tool = availableTools.get(call.name);
      if (!tool) return [];
      const input = validateToolInputObject(tool, call.input);
      return input.ok ? [{ ...call, input: input.value, tool }] : [];
    });
    if (calls.length > 0) {
      const assertCurrent = () => {
        abortSignal.throwIfAborted();
        assertExecutionCurrent();
      };
      try {
        assertCurrent();
        const prepared = await params.prepareToolBatch({
          calls,
          context: toolCtx,
          abortSignal,
          assertCurrent,
        });
        assertCurrent();
        if (prepared) dispatchContext = prepared;
      } catch (error) {
        // The ordinary per-call guard records suppressed results for the stale batch.
        if (!state.ports.taskGuard.isSuperseded(error)) throw error;
        supersededPreparation = error;
      }
    }
  }
  const toolExecution = await executeAgentLoopToolCalls({
    initialToolResults: intentResponse?.results,
    registerToolInvocation: params.registerToolInvocation
      ? (id, name, mutates) =>
          params.registerToolInvocation!(id, name, mutates, intentGuard ?? (() => {}))
      : undefined,
    assertExecutionCurrent:
      params.assertContextCurrent || intentGuard || supersededPreparation
        ? assertExecutionCurrent
        : undefined,
    state,
    runId,
    sessionKey,
    turnIndex: state.turns,
    currentMessages,
    assistantContent,
    toolCalls,
    resolveToolsForRun,
    toolCtx: dispatchContext,
    toolHooks,
    abortSignal,
    toolTimeoutMs,
    toolHeartbeatIntervalMs,
    skipHeartbeatToolNames,
    checkToolApproval,
    toolStartGuard: params.toolStartGuard,
    runtimeJudge: params.runtimeJudge,
    buildCorrectionMessage,
    toolAbortSignalFor,
    enrichToolContext,
    parallelSafeTools,
    loadToolsMetaName,
    toolLoopGuard,
    maxToolCalls,
    metrics: state.toolExecutionMetrics,
    appendMessage,
    push,
    pendingToolAborts,
  });

  // The model may supply its final answer with the last test. Only consume
  // it on a fresh, successful receipt for every call, with no pending work.
  const receipts = currentMessages.at(-1)?.content;
  if (
    proposal?.trim() &&
    proposedCalls === JSON.stringify(toolCalls) &&
    !params.taskIntentTurn &&
    !state.claimRecovery &&
    !state.taskAcceptanceCommitted &&
    !state.suspendedTool &&
    !state.taskWaitTimeout &&
    !toolExecution.pendingMessages.length &&
    !abortSignal.aborted &&
    !params.toolStartGuard?.superseded() &&
    Array.isArray(receipts) &&
    receipts.length === toolCalls.length &&
    receipts.every(
      (r, i) =>
        r.type === 'tool_result' &&
        r.tool_use_id === toolCalls[i]?.id &&
        r.outcome === 'ok' &&
        !r.aborted &&
        !r.is_error &&
        !r._synthetic
    ) &&
    receipts.at(-1)?.verification === 'passed'
  ) {
    // Process the proposed text through the normal output guard, completion
    // gates and persistence. No tool calls remain, so this can run only once.
    assertExecutionCurrent();
    return processLlmResponse({
      ...params,
      toolCalls: [],
      turnTextParts: [proposal],
      messageThinkingChunks: [],
      assistantContent: [{ type: 'text', text: proposal }],
      streamStopReason: 'stop',
      delayedVisibleDeltas: true,
      settleTextDraft: undefined,
    });
  }
  pushTurnEnd();
  state.pendingMessages = toolExecution.pendingMessages;

  if (state.taskAcceptanceCommitted || state.suspendedTool || state.taskWaitTimeout) {
    state.hasMoreToolCalls = false;
    state.pendingMessages = [];
    return { control: 'break' };
  }

  return { control: 'continue' };
}
