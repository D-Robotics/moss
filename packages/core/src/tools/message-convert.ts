import type { Message } from '@rdk-moss/contracts/messages.js';
import type {
  Message as PiMessage,
  TextContent as PiTextContent,
  ThinkingContent,
  ImageContent as PiImageContent,
  ToolCall as PiToolCall,
} from '@rdk-moss/ai/provider/pi-ai-types.js';
import { shouldRoundTripAssistantThinking } from '@rdk-moss/ai/provider/reasoning-policy.js';
import type {
  ToolContentBlock,
  ToolExecutionFacts,
  ToolExecutionReceipt,
} from '@rdk-moss/contracts/messages.js';
import { pruneHistoricalImages } from '@rdk-moss/context/image-budget.js';
import type {
  ProcessExit,
  ProtectedPathChangeReport,
  ToolResult,
  ToolResultOutcome,
} from './tool-types.js';
import type { SuspendedToolCall } from './tool-suspension.js';
import type { ToolWaitTimeout } from './task-observation.js';

// Moved verbatim to provider/reasoning-policy.ts (T3.2); re-exported to keep
// this module's public surface stable for core consumers.
export { shouldRoundTripAssistantThinking };

export const MAX_STRUCTURED_SIZE = 12_000;

export function structuredContentTruncationNotice(size: number): string {
  return `[structured content truncated: ${size} chars exceeded ${MAX_STRUCTURED_SIZE} limit]`;
}

/** Stored text is authoritative; only legacy structured-only results need a fallback. */
export function modelToolResultText(
  content: string | undefined,
  structuredContent?: ToolContentBlock[],
  structuredContentTruncated?: number
): string {
  if (content !== undefined) {
    if (
      structuredContentTruncated !== undefined &&
      Number.isSafeInteger(structuredContentTruncated) &&
      structuredContentTruncated > MAX_STRUCTURED_SIZE
    ) {
      const notice = structuredContentTruncationNotice(structuredContentTruncated);
      return content ? `${content}\n${notice}` : notice;
    }
    return content;
  }
  return (structuredContent ?? [])
    .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

/** Only project the observed exit code. Stored output and private receipt fields stay separate. */
export function withProcessExit(
  output: string,
  block: { tool_use_id?: string; name?: string; receipt?: ToolExecutionReceipt }
): string {
  const receipt = block.receipt;
  if (
    !receipt?.dispatched ||
    receipt.toolCallId !== block.tool_use_id ||
    receipt.toolName !== block.name ||
    !['exec', 'shell', 'device_exec', 'run_tests'].includes(receipt.toolName) ||
    !['succeeded', 'failed'].includes(receipt.status) ||
    !Number.isSafeInteger(receipt.exitCode)
  )
    return output;
  return `[Process exit code: ${receipt.exitCode}]\n${output}`;
}

function createEmptyUsage() {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function pushThinkingIfNeeded(
  out: (PiTextContent | ThinkingContent | PiToolCall)[],
  msg: Message,
  includeThinking: boolean
): void {
  if (!includeThinking) return;
  const joined = msg.thinking?.filter(Boolean).join('\n\n').trim();
  if (!joined) return;
  out.push({
    type: 'thinking',
    thinking: joined,
    thinkingSignature: 'reasoning_content',
  });
}

export function convertMessagesToPi(
  messages: Message[],
  modelInfo: { api: string; provider: string; id: string; reasoning?: unknown }
): PiMessage[] {
  const result: PiMessage[] = [];
  const thinkingMode =
    modelInfo.reasoning !== undefined &&
    modelInfo.reasoning !== null &&
    modelInfo.reasoning !== false &&
    modelInfo.reasoning !== '';

  for (let index = 0; index < messages.length; index += 1) {
    const msg = messages[index];
    if (msg.role === 'user') {
      if (typeof msg.content === 'string') {
        result.push({
          role: 'user',
          content: msg.content,
          timestamp: msg.timestamp,
        });
        continue;
      }

      const userContent: (PiTextContent | PiImageContent)[] = [];
      const flushUserContent = (): void => {
        if (userContent.length === 0) return;
        result.push({
          role: 'user',
          content: [...userContent],
          timestamp: msg.timestamp,
        });
        userContent.length = 0;
      };

      for (const block of msg.content) {
        if (block.type === 'text' && block.text) {
          userContent.push({ type: 'text', text: block.text });
        } else if (block.type === 'image' && block.data && block.mimeType) {
          userContent.push({ type: 'image', data: block.data, mimeType: block.mimeType });
        } else if (block.type === 'tool_result') {
          flushUserContent();
          const textContent = modelToolResultText(
            block.content === undefined
              ? undefined
              : typeof block.content === 'string'
                ? block.content
                : '',
            block.structuredContent,
            block._structuredContentTruncated
          );
          result.push({
            role: 'toolResult',
            toolCallId: block.tool_use_id ?? '',
            toolName: block.name ?? '',
            content: [{ type: 'text', text: withProcessExit(textContent, block) }],
            isError: block.is_error ?? false,
            timestamp: msg.timestamp,
          });
          // Tool results are text-only in the provider type. An image a tool
          // observed (read_image) still has to reach the model, so it rides in
          // the user turn right after — the same shape as a pasted image.
          const attachedImages = (block.structuredContent ?? []).filter(
            (item): item is { type: 'image'; data: string; mimeType: string; alt?: string } =>
              item.type === 'image' && typeof item.data === 'string' && Boolean(item.mimeType)
          );
          if (attachedImages.length > 0) {
            result.push({
              role: 'user',
              content: attachedImages.map((image) => ({
                type: 'image' as const,
                data: image.data,
                mimeType: image.mimeType,
              })),
              timestamp: msg.timestamp,
            });
          }
        }
      }
      flushUserContent();
    } else {
      const includeThinking = shouldRoundTripAssistantThinking(messages, index, { thinkingMode });
      if (typeof msg.content === 'string') {
        const parts: (PiTextContent | ThinkingContent)[] = [];
        pushThinkingIfNeeded(parts, msg, includeThinking);
        parts.push({ type: 'text', text: msg.content });
        result.push({
          role: 'assistant',
          content: parts,
          api: modelInfo.api,
          provider: modelInfo.provider,
          model: modelInfo.id,
          usage: createEmptyUsage(),
          stopReason: 'stop',
          timestamp: msg.timestamp,
        });
        continue;
      }

      const piContent: (PiTextContent | ThinkingContent | PiToolCall)[] = [];
      pushThinkingIfNeeded(piContent, msg, includeThinking);
      for (const block of msg.content) {
        if (block.type === 'text' && block.text) {
          piContent.push({ type: 'text', text: block.text });
        } else if (block.type === 'tool_use') {
          piContent.push({
            type: 'toolCall',
            id: block.id ?? '',
            name: block.name ?? '',
            arguments: block.input ?? {},
          });
        }
      }

      result.push({
        role: 'assistant',
        content: piContent,
        api: modelInfo.api,
        provider: modelInfo.provider,
        model: modelInfo.id,
        usage: createEmptyUsage(),
        stopReason: 'stop',
        timestamp: msg.timestamp,
      });
    }
  }

  // B01: the newest images ride along, older ones become a short notice. This is
  // the single place tool-observed images enter provider messages, so the budget
  // is enforced once for loops, sub-agents and replay alike.
  return pruneHistoricalImages(result);
}

/** What one tool call produced, before it is shaped for the model. */
export type ExecuteToolCallOutcome =
  | {
      kind: 'completed';
      suspendedTool?: SuspendedToolCall;
      waitTimeout?: ToolWaitTimeout;
      text: string;
      isError: boolean;
      durationMs: number;
      outcome?: ToolResultOutcome;
      processExit?: ProcessExit;
      dispatched?: boolean;
      mutating?: boolean;
      facts?: ObservedToolFacts;
      verification?: ToolResult['verification'];
      aborted?: { by: 'user' | 'timeout' };
      structuredContent?: ToolContentBlock[];
      error?: ToolResult['error'];
      /** O152 F9b: L3 post-run changes, independent of `text` truncation. */
      protectedPathChanges?: ProtectedPathChangeReport[];
    }
  | {
      kind: 'unknown-tool';
      text: string;
      error?: ToolResult['error'];
    }
  | {
      kind: 'pre-blocked';
      text: string;
      error?: ToolResult['error'];
    }
  | {
      kind: 'hook-blocked';
      text: string;
      error?: ToolResult['error'];
    }
  | {
      kind: 'denied';
      /** A final transport veto can follow the start event without dispatch. */
      dispatched?: false;
      denial?: ToolResult['denial'];
      text: string;
      error?: ToolResult['error'];
    };

/** Ceiling for attached image payload (base64 chars) in one tool result. */
const MAX_STRUCTURED_IMAGE_CHARS = 16_000_000;

/** Derive the one receipt and bounded content shared by events and stored messages. */
export function outcomeToResult(
  outcome: ExecuteToolCallOutcome,
  call: { id: string; name: string },
  ctx: Pick<Invocation, 'runId' | 'sessionKey' | 'turn' | 'taskId'>,
  effect?: string
) {
  const completed = outcome.kind === 'completed' ? outcome : undefined;
  const isError = completed?.isError ?? true;
  const toolOutcome: ToolResultOutcome = completed
    ? (completed.outcome ?? (isError ? 'error' : 'ok'))
    : outcome.kind === 'denied'
      ? 'denied'
      : 'blocked';
  const verification = completed?.verification;
  const execution: ToolResult['execution'] =
    outcome.kind === 'hook-blocked' ? outcome.kind : completed?.processExit;
  const durationMs = completed?.durationMs ?? 0;
  const receipt = createToolReceipt(
    {
      runId: ctx.runId,
      sessionKey: ctx.sessionKey,
      turn: ctx.turn,
      ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
      toolName: call.name,
      toolCallId: call.id,
      dispatched: completed?.dispatched === true,
      mutating: completed?.mutating ?? (effect !== 'readonly' && effect !== 'runtime_state'),
    },
    {
      outcome: toolOutcome,
      execution,
      durationMs,
      isError,
      verification,
      error: outcome.error,
      denial: outcome.kind === 'denied' ? outcome.denial : undefined,
      aborted: completed?.aborted ?? (completed?.waitTimeout ? { by: 'timeout' } : undefined),
    },
    completed?.facts
  );
  const rawStructuredContent = completed?.structuredContent;
  let structuredContent = rawStructuredContent;
  let structuredContentTruncated: number | undefined;
  if (structuredContent && structuredContent.length > 0) {
    // Images are exempt from the text metadata budget: base64 grows ~1.37× the
    // file, so a normal screenshot would always exceed MAX_STRUCTURED_SIZE and
    // be replaced by a notice — silently dropping the picture the tool just read.
    // The tool that produced the image owns its size limit (read_image: 3 MB);
    // this bound is only a last-resort ceiling against a pathological result.
    const imageBlocks = structuredContent.filter((block) => block.type === 'image');
    const textBlocks = structuredContent.filter((block) => block.type !== 'image');
    const imageChars = imageBlocks.reduce((sum, block) => sum + (block.data?.length ?? 0), 0);
    const keptImages = imageChars > MAX_STRUCTURED_IMAGE_CHARS ? [] : imageBlocks;
    let keptText = textBlocks;
    if (textBlocks.length > 0) {
      const serialized = JSON.stringify(textBlocks);
      if (serialized.length > MAX_STRUCTURED_SIZE) {
        structuredContentTruncated = serialized.length;
        keptText = textBlocks.every((block) => block.type === 'text')
          ? []
          : [{ type: 'text', text: structuredContentTruncationNotice(serialized.length) }];
      }
    }
    if (imageBlocks.length > 0 && keptImages.length === 0) {
      keptText = [
        ...keptText,
        {
          type: 'text',
          text: `[image attachment dropped: ${imageChars} base64 chars exceeded ${MAX_STRUCTURED_IMAGE_CHARS}]`,
        },
      ];
    }
    const combined = [...keptText, ...keptImages];
    structuredContent = combined.length > 0 ? combined : undefined;
  }

  return {
    receipt,
    structuredContent,
    structuredContentTruncated,
    toolOutcome,
    execution,
    durationMs,
    verification,
    isError,
    error: outcome.error,
    protectedPathChanges: completed?.protectedPathChanges,
  };
}

export interface ObservedToolFacts extends ToolExecutionFacts {
  mutationOutcome?: 'unknown';
  verificationTarget?: string;
}

type Invocation = Pick<
  ToolExecutionReceipt,
  'runId' | 'sessionKey' | 'turn' | 'taskId' | 'toolName' | 'toolCallId' | 'mutating' | 'dispatched'
>;
type Settlement = Pick<
  ToolResult,
  | 'outcome'
  | 'isError'
  | 'durationMs'
  | 'execution'
  | 'denial'
  | 'aborted'
  | 'error'
  | 'verification'
>;

function receiptStatus(
  invocation: Invocation,
  result: Settlement,
  facts: ObservedToolFacts
): ToolExecutionReceipt['status'] {
  if (result.outcome === 'replayed') return 'replayed';
  if (result.outcome === 'denied' || result.execution === 'hook-blocked') return 'denied';
  if (result.aborted?.by === 'user') return 'cancelled';
  if (result.aborted?.by === 'timeout' || result.execution?.timedOut) return 'timed_out';
  if (facts.mutationOutcome === 'unknown') return 'unknown';
  if (!invocation.dispatched || result.outcome === 'blocked' || result.outcome === 'suppressed')
    return 'not_executed';
  if (result.execution?.exitCode === null) return 'unknown';
  if (
    result.isError ||
    result.outcome === 'error' ||
    result.execution?.exitCode ||
    result.verification === 'failed' ||
    result.verification === 'blocked'
  )
    return 'failed';
  return 'succeeded';
}

export function createToolReceipt(
  invocation: Invocation,
  result: Settlement,
  facts: ObservedToolFacts = {}
): ToolExecutionReceipt {
  const status = receiptStatus(invocation, result, facts);
  const execution = result.execution;
  const changes = facts.changes?.map(({ path, kind, source, beforeVersion, afterVersion }) =>
    Object.freeze({
      path,
      kind,
      ...(source ? { source } : {}),
      ...(beforeVersion ? { beforeVersion } : {}),
      ...(afterVersion ? { afterVersion } : {}),
    })
  );
  return Object.freeze({
    schemaVersion: 1,
    receiptId: JSON.stringify([
      invocation.sessionKey,
      invocation.runId,
      invocation.turn,
      invocation.toolCallId,
    ]),
    ...invocation,
    status,
    durationMs: result.durationMs ?? 0,
    ...(execution && execution !== 'hook-blocked' ? { exitCode: execution.exitCode } : {}),
    ...(result.denial ? { denial: Object.freeze({ ...result.denial }) } : {}),
    ...(result.error ? { errorCode: result.error.code } : {}),
    ...(facts.mutationOutcome ? { mutationOutcome: facts.mutationOutcome } : {}),
    ...(facts.target ? { target: facts.target } : {}),
    ...(facts.backgroundId ? { backgroundId: facts.backgroundId } : {}),
    ...(facts.version ? { version: facts.version } : {}),
    ...(changes?.length ? { changes: Object.freeze(changes) } : {}),
    ...(facts.diagnosticChecks?.length && {
      diagnosticChecks: Object.freeze(
        facts.diagnosticChecks.map(({ kind, status, exitCode }) =>
          Object.freeze({ kind, status, exitCode })
        )
      ),
    }),
    ...(facts.evidenceIds?.length ? { evidenceIds: Object.freeze([...facts.evidenceIds]) } : {}),
    ...(facts.verificationTarget ? { verificationTarget: facts.verificationTarget } : {}),
    ...(result.verification ? { verification: result.verification } : {}),
  });
}
