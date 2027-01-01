import type {
  Context as PiContext,
  Model,
  SimpleStreamOptions,
  StopReason,
  StreamFunction,
  ThinkingLevel,
} from '@rdk-moss/ai/provider/pi-ai-types.js';
import type { MiniAgentEvent } from './agent-events.js';
import type { ContentBlock, Message } from '@rdk-moss/contracts/messages.js';
import type { Tool } from '../tools/tool-types.js';
import { retryAsync } from '@rdk-moss/ai/provider/errors.js';
import { abortable, combineAbortSignals } from '@rdk-moss/foundation/utils/abort-signals.js';
import {
  createInlineThinkingRouter,
  splitThinkingTagsFromAssistantText,
} from '@rdk-moss/ai/llm/inline-thinking-stream.js';
import { normalizeToolCallInput } from './agent-loop-tool-helpers.js';
import {
  classifyLlmError,
  LlmRetriesExhaustedError,
  retryDelayForLlmError,
} from '@rdk-moss/ai/provider/llm-error-classifier.js';
import { parseEnvBoundedInt } from '@rdk-moss/foundation/utils/env-compat.js';
import {
  MossError,
  ErrorCode,
  mossErrorFromOutcome,
  type MossErrorOutcome,
} from '@rdk-moss/foundation/errors.js';

interface PiStreamEventExt {
  type: string;
  delta?: string;
  text?: string;
  error?: {
    errorMessage?: string;
    message?: string;
    errorDetails?: MossErrorOutcome;
    /** In-memory only (non-enumerable), set by llm-provider-stream-adapter. */
    originalError?: unknown;
  };
  reason?: string;
}

/**
 * `splitThinkingTagsFromAssistantText` trims the visible piece. A cutoff such
 * as "Hello " needs that trailing space so the next fragment can be concatenated.
 * Expand back over spaces and tabs only; newlines stay trimmed.
 */
function preserveInlineEdgeSpace(raw: string, trimmed: string): string {
  if (!trimmed) return trimmed;
  const start = raw.lastIndexOf(trimmed);
  if (start < 0) return trimmed;
  let from = start;
  let to = start + trimmed.length;
  while (from > 0 && (raw[from - 1] === ' ' || raw[from - 1] === '\t')) from -= 1;
  while (to < raw.length && (raw[to] === ' ' || raw[to] === '\t')) to += 1;
  return raw.slice(from, to);
}

export function resolveLlmFirstChunkTimeoutMs(): number {
  return parseEnvBoundedInt('MOSS_LLM_FIRST_CHUNK_TIMEOUT_MS', 45_000, 0, 3_600_000);
}

export class LlmFirstChunkTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmFirstChunkTimeoutError';
  }
}

export function chainTopPOnPayload(
  topP: number,
  existing?: SimpleStreamOptions['onPayload']
): SimpleStreamOptions['onPayload'] {
  return (payload: unknown) => {
    if (payload && typeof payload === 'object') {
      (payload as Record<string, unknown>).top_p = topP;
    }
    existing?.(payload);
  };
}

export interface AgentLoopLlmTurnParams {
  /** v0.12 routing: per-turn model override (same gateway). */
  requestModel?: string;
  stream: { push: (event: MiniAgentEvent) => void };
  modelDef: Model<any>;
  piContext: PiContext;
  streamFn: StreamFunction;
  apiKey?: string;
  temperature?: number;
  reasoning?: ThinkingLevel;
  maxLLMRetries?: number;
  topP?: number;
  abortSignal: AbortSignal;
  messagesForModel: Message[];
  toolsForRun: Tool[];
  sessionKey: string;
  turn: number;
  runStartMs: number;
  firstTokenMs: number | null;
  suppressVisibleDeltas?: boolean;
  /** Per-call output cap. Overrides modelDef.maxTokens when recovery escalates. */
  maxTokens?: number;
  logDebug: (message: string, meta?: Record<string, unknown>) => void;
}

export interface AgentLoopLlmTurnResult {
  invalidToolCall?: boolean;
  assistantContent: ContentBlock[];
  messageThinkingChunks: string[];
  toolCalls: { id: string; name: string; input: Record<string, unknown> }[];
  turnTextParts: string[];
  streamStopReason: StopReason | undefined;
  responseModel?: string;
  firstTokenMs: number | null;
  ttftMs?: number;
  generationMs?: number;
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
  };
}

export async function runAgentLoopLlmTurn(
  params: AgentLoopLlmTurnParams
): Promise<AgentLoopLlmTurnResult> {
  const {
    stream,
    modelDef,
    piContext,
    streamFn,
    apiKey,
    temperature,
    reasoning,
    maxLLMRetries,
    topP,
    abortSignal,
    toolsForRun,
    sessionKey,
    runStartMs,
    suppressVisibleDeltas,
  } = params;
  let firstTokenMs = params.firstTokenMs;
  const callStartMs = Date.now();
  let ttftMs: number | undefined;
  const generationStartMs = Date.now();
  let usage:
    | {
        inputTokens: number;
        outputTokens: number;
        cacheReadTokens: number;
        cacheCreationTokens: number;
      }
    | undefined;
  const assistantContent: ContentBlock[] = [];

  const messageThinkingChunks: string[] = [];
  const toolCalls: { id: string; name: string; input: Record<string, unknown> }[] = [];
  const turnTextParts: string[] = [];
  let invalidToolCall = false;
  let streamStopReason: StopReason | undefined;
  let responseModel: string | undefined;

  const catchUpDelta = async (type: 'message_delta' | 'thinking_delta', text: string) => {
    const step = type === 'message_delta' ? 96 : 72;
    for (let i = 0; i < text.length && !abortSignal.aborted; i += step) {
      stream.push({ type, delta: text.slice(i, i + step) });
      if (i + step < text.length) await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };

  const totalAttempts = Math.max(1, Math.floor(maxLLMRetries ?? 2) + 1);
  try {
    await retryAsync(
      async () => {
        assistantContent.length = 0;
        messageThinkingChunks.length = 0;
        toolCalls.length = 0;
        turnTextParts.length = 0;
        streamStopReason = undefined;
        responseModel = undefined;
        const currentThinkingParts: string[] = [];
        const inlineThinking = createInlineThinkingRouter();
        let streamedVisibleAccum = '';
        let thinkingStreamedToClient = false;
        const pushThinking = (delta: string) => {
          if (delta) thinkingStreamedToClient = true;
          stream.push({ type: 'thinking_delta', delta });
          currentThinkingParts.push(delta);
        };
        const pushVisible = (delta: string) => {
          firstTokenMs ??= Date.now() - runStartMs;
          ttftMs ??= Date.now() - callStartMs;
          if (!suppressVisibleDeltas) stream.push({ type: 'message_delta', delta });
          streamedVisibleAccum += delta;
        };

        const firstChunkBudgetMs = resolveLlmFirstChunkTimeoutMs();
        const firstChunkCtrl = new AbortController();
        let firstChunkTimer: ReturnType<typeof setTimeout> | null = null;
        let firstChunkTimedOut = false;
        const clearFirstChunkTimer = () => {
          if (firstChunkTimer != null) {
            clearTimeout(firstChunkTimer);
            firstChunkTimer = null;
          }
        };
        if (firstChunkBudgetMs > 0) {
          firstChunkTimer = setTimeout(() => {
            firstChunkTimedOut = true;
            clearFirstChunkTimer();
            try {
              firstChunkCtrl.abort();
            } catch {}
          }, firstChunkBudgetMs);
        }
        const streamSignal = combineAbortSignals(abortSignal, firstChunkCtrl.signal) ?? abortSignal;

        try {
          const streamOpts: SimpleStreamOptions = {
            maxTokens: params.maxTokens ?? modelDef.maxTokens,
            signal: streamSignal,
            apiKey,
            ...(temperature !== undefined ? { temperature } : {}),
            ...(reasoning ? { reasoning } : {}),
            ...(topP !== undefined ? { onPayload: chainTopPOnPayload(topP) } : {}),
          };
          const effectiveModelDef = params.requestModel
            ? ({ ...modelDef, id: params.requestModel } as typeof modelDef)
            : modelDef;
          const eventStream = streamFn(effectiveModelDef, piContext, streamOpts);

          const iterator = eventStream[Symbol.asyncIterator]();
          while (true) {
            const next = await abortable(iterator.next(), streamSignal);
            if (next.done) break;
            const event = next.value;
            if (abortSignal.aborted) break;
            clearFirstChunkTimer();
            if (ttftMs === undefined) ttftMs = Date.now() - callStartMs;

            switch (event.type) {
              case 'thinking_delta':
                pushThinking(event.delta ?? '');
                break;

              case 'thinking_end': {
                const thinkingText = currentThinkingParts.join('');
                if (thinkingText.trim()) messageThinkingChunks.push(thinkingText);
                currentThinkingParts.length = 0;
                break;
              }

              case 'text_delta': {
                const routed = inlineThinking.push(event.delta);
                if (routed.thinking.length) firstTokenMs ??= Date.now() - runStartMs;
                routed.thinking.forEach(pushThinking);
                routed.message.forEach(pushVisible);
                break;
              }

              case 'text_end': {
                const raw = String(event.content ?? '');
                const { thinkingBodies, visible: trimmedVisible } =
                  splitThinkingTagsFromAssistantText(raw);
                const visible = preserveInlineEdgeSpace(raw, trimmedVisible);

                for (const body of thinkingBodies) {
                  const t = body.trim();
                  if (t) messageThinkingChunks.push(t);
                }

                if (!thinkingBodies.length && currentThinkingParts.length) {
                  const thinkingText = currentThinkingParts.join('').trim();
                  if (thinkingText) messageThinkingChunks.push(thinkingText);
                }
                currentThinkingParts.length = 0;

                if (visible.trim()) {
                  assistantContent.push({ type: 'text', text: visible });
                }
                turnTextParts.push(visible);

                if (
                  !thinkingStreamedToClient &&
                  thinkingBodies.length > 0 &&
                  !abortSignal.aborted
                ) {
                  for (const body of thinkingBodies) {
                    if (!body || abortSignal.aborted) continue;
                    await catchUpDelta('thinking_delta', body);
                    thinkingStreamedToClient = true;
                  }
                }

                let catchUp = '';
                if (visible === streamedVisibleAccum) {
                  catchUp = '';
                } else if (visible.startsWith(streamedVisibleAccum)) {
                  catchUp = visible.slice(streamedVisibleAccum.length);
                } else if (!streamedVisibleAccum.trim()) {
                  catchUp = visible;
                } else {
                  const accTrimmed = streamedVisibleAccum.trimStart();
                  const visTrimmed = visible.trimStart();
                  if (accTrimmed && visTrimmed.startsWith(accTrimmed)) {
                    catchUp = visTrimmed.slice(accTrimmed.length);
                  }
                }

                if (catchUp && !abortSignal.aborted && !suppressVisibleDeltas) {
                  if (firstTokenMs == null) firstTokenMs = Date.now() - runStartMs;
                  if (ttftMs === undefined) ttftMs = Date.now() - callStartMs;
                  await catchUpDelta('message_delta', catchUp);
                }

                streamedVisibleAccum = '';
                inlineThinking.reset();
                thinkingStreamedToClient = false;
                break;
              }

              case 'toolcall_start':
                break;

              case 'toolcall_delta':
                // Incremental argument chunks are assembled by the provider
                // stream and consumed from the final toolcall_end event.
                break;

              case 'toolcall_end': {
                const tc = event.toolCall;
                const rawArgs = tc.arguments as Record<string, unknown>;
                const tcArgs = normalizeToolCallInput(
                  { name: tc.name, input: rawArgs },
                  toolsForRun,
                  { sessionKey }
                );
                assistantContent.push({
                  type: 'tool_use',
                  id: tc.id,
                  name: tc.name,
                  input: tcArgs,
                });
                toolCalls.push({
                  id: tc.id,
                  name: tc.name,
                  input: tcArgs,
                });
                break;
              }

              case 'error': {
                const ext = event as unknown as PiStreamEventExt;
                const errObj = ext.error;
                // O114: rethrow a mid-stream stall as-is so the retry policy
                // can classify it (phase 'inter' → retryable timeout).
                const orig = errObj?.originalError;
                if (
                  orig instanceof Error &&
                  orig.name === 'PiAiFirstEventTimeoutError' &&
                  (orig as { phase?: unknown }).phase === 'inter'
                ) {
                  throw orig;
                }
                if (errObj?.errorDetails) throw mossErrorFromOutcome(errObj.errorDetails);
                const errMsg =
                  errObj?.errorMessage ??
                  (errObj instanceof Error ? errObj.message : null) ??
                  'unknown stream error';
                throw new MossError({
                  code: ErrorCode.PROVIDER_UPSTREAM_ERROR,
                  message: `LLM stream error: ${errMsg}`,
                  hint:
                    'Retry the turn. If it keeps failing, check the provider base URL and API key ' +
                    '(`moss config get`), the network/proxy (HTTP(S)_PROXY / NO_PROXY), and run `moss doctor` ' +
                    'for the provider reachability report.',
                });
              }

              case 'done':
                // Iterator completion remains the authoritative loop exit.
                break;
            }
          }

          const orphan = inlineThinking.end();
          orphan.thinking.forEach(pushThinking);
          orphan.message.forEach(pushVisible);
          const thinkingTail = currentThinkingParts.join('').trim();
          if (thinkingTail) messageThinkingChunks.push(thinkingTail);
          if (streamedVisibleAccum.trim()) {
            assistantContent.push({ type: 'text', text: streamedVisibleAccum });
            turnTextParts.push(streamedVisibleAccum);
          }
          streamedVisibleAccum = '';

          clearFirstChunkTimer();
          const piAssistant = await abortable(eventStream.result(), streamSignal);
          invalidToolCall = piAssistant.invalidToolCall === true;
          streamStopReason = piAssistant.stopReason;
          responseModel = piAssistant.responseModel;
          usage = {
            inputTokens: piAssistant.usage.input,
            outputTokens: piAssistant.usage.output,
            cacheReadTokens: piAssistant.usage.cacheRead ?? 0,
            cacheCreationTokens: piAssistant.usage.cacheWrite ?? 0,
          };

          const llmTail = (piAssistant as { content?: unknown[] }).content;
          if (
            toolCalls.length === 0 &&
            assistantContent.length === 0 &&
            Array.isArray(llmTail) &&
            llmTail.length > 0 &&
            !abortSignal.aborted
          ) {
            for (const raw of llmTail) {
              const block = raw as { type?: string; text?: string };
              if (block?.type !== 'text' || typeof block.text !== 'string' || !block.text.trim()) {
                continue;
              }
              const { thinkingBodies, visible } = splitThinkingTagsFromAssistantText(block.text);
              for (const body of thinkingBodies) {
                if (!body.trim()) continue;

                messageThinkingChunks.push(body.trim());
                await catchUpDelta('thinking_delta', body);
              }
              if (visible.trim()) {
                assistantContent.push({ type: 'text', text: visible });
                turnTextParts.push(visible);
                if (!suppressVisibleDeltas) {
                  await catchUpDelta('message_delta', visible);
                }
              }
            }
          }
        } catch (streamErr) {
          clearFirstChunkTimer();
          // Preserve explicit caller reasons. Keep abortable()'s typed USER_ABORTED
          // for the default AbortController cancellation instead of its DOM text.
          if (
            abortSignal.aborted &&
            abortSignal.reason !== undefined &&
            !(
              abortSignal.reason instanceof DOMException && abortSignal.reason.name === 'AbortError'
            )
          )
            throw abortSignal.reason;
          if (firstChunkTimedOut && !abortSignal.aborted) {
            throw new LlmFirstChunkTimeoutError(
              `No response from the model within ${Math.round(firstChunkBudgetMs / 1000)}s (no streaming output, including thinking). Check network/proxy, Base URL, API Key, and that the gateway is reachable.`
            );
          }
          throw streamErr;
        } finally {
          clearFirstChunkTimer();
        }
      },
      {
        attempts: totalAttempts,
        minDelayMs: 300,
        maxDelayMs: 30_000,
        jitter: 0.25,
        label: 'llm-call',
        shouldRetry: (err, attempt) => {
          if (abortSignal.aborted) return false;
          if (err instanceof LlmFirstChunkTimeoutError) {
            // O67: a blackhole HTTPS_PROXY yields zero bytes forever — retrying
            // only multiplies the hang. One recovery retry is enough without a proxy.
            const proxySet = Boolean(
              process.env.HTTPS_PROXY ||
              process.env.HTTP_PROXY ||
              process.env.https_proxy ||
              process.env.http_proxy
            );
            if (proxySet || attempt >= 2) return false;
          }
          return classifyLlmError(err).retryable;
        },
        retryDelayMs: (err, attempt, _computed) => {
          const classification = classifyLlmError(err);
          return retryDelayForLlmError(classification, attempt);
        },
        onRetry: ({ attempt, delay, error }) => {
          const classification = classifyLlmError(error);
          stream.push({
            type: 'retry',
            attempt,
            delay,
            error: classification.message,
            category: classification.category,
          });
        },
      }
    );
  } catch (error) {
    throw new LlmRetriesExhaustedError(error, totalAttempts);
  }

  const generationMs: number | undefined = Date.now() - generationStartMs;
  return {
    assistantContent,
    messageThinkingChunks,
    toolCalls,
    turnTextParts,
    streamStopReason,
    invalidToolCall,
    ...(responseModel ? { responseModel } : {}),
    firstTokenMs,
    ttftMs,
    generationMs,
    usage,
  };
}
