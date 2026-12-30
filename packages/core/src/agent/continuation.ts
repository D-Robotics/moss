import type { ContentBlock, Message } from '@rdk-moss/contracts/messages.js';
import { ErrorCode, MossError } from '@rdk-moss/foundation/errors.js';
import type { SessionStore } from '../session/session.js';
import { createToolReceipt } from '../tools/message-convert.js';
import type { ToolResult } from '../tools/tool-types.js';

export interface ToolContinuation {
  continuationId: string;
  toolCallId: string;
  /** Copy from the pending call to reject stale replies if the model reuses an ID. */
  runId?: string;
  result: ToolResult;
}

function invalid(message: string): never {
  throw new MossError({ code: ErrorCode.TOOL_EXECUTION_FAILED, message });
}

/** Only a persisted call may be answered. A retry after delivery must not replace the answer. */
export async function deliverContinuation(
  store: SessionStore,
  sessionKey: string,
  history: readonly Message[],
  continuation: ToolContinuation
) {
  const { continuationId, toolCallId, result } = continuation;
  // A provider can reuse call IDs. Only the most recent assistant turn can resume.
  let prior: ContentBlock | undefined;
  let advanced = false;
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i]!;
    const blocks = Array.isArray(message.content) ? message.content : [];
    if (message.role === 'user') {
      prior ??= blocks.find((b) => b.type === 'tool_result' && b.tool_use_id === toolCallId);
      continue;
    }
    const block = blocks.find(
      (b) =>
        b.type === 'tool_use' &&
        b.id === toolCallId &&
        b.continuation?.continuationId === continuationId
    );
    if (!block?.continuation || !block.name) {
      advanced = true;
      continue;
    }
    if (advanced)
      invalid('Continuation has already advanced; reload the session instead of resuming again');
    const binding = block.continuation;
    if (
      result.toolUseId !== toolCallId ||
      (continuation.runId !== undefined && continuation.runId !== binding.runId)
    )
      invalid('Continuation does not match the persisted tool call');
    const toolName = block.name;
    const call = {
      id: toolCallId,
      name: toolName,
      input: block.input ?? {},
      turn: binding.turn ?? 0,
    };
    const identity = {
      sessionKey,
      toolCallId,
      toolName,
      runId: binding.runId ?? continuationId,
      turn: binding.turn ?? 0,
      ...(binding.taskId ? { taskId: binding.taskId } : {}),
      ...(binding.taskRevision !== undefined && { taskRevision: binding.taskRevision }),
      mutating: binding.mutating ?? true,
      dispatched: true,
    };
    const expected = createToolReceipt(identity, result);
    if (
      result.receipt &&
      (result.receipt.receiptId !== expected.receiptId ||
        result.receipt.runId !== identity.runId ||
        result.receipt.toolCallId !== toolCallId ||
        result.receipt.sessionKey !== sessionKey ||
        result.receipt.toolName !== toolName ||
        result.receipt.taskId !== binding.taskId ||
        result.receipt.taskRevision !== binding.taskRevision ||
        result.receipt.turn !== identity.turn)
    )
      invalid('Continuation receipt does not match the persisted tool call');
    if (prior) {
      if (prior.content !== result.content || Boolean(prior.is_error) !== Boolean(result.isError))
        invalid('Continuation result already delivered');
      return {
        call,
        result: {
          toolUseId: toolCallId,
          content: prior.content,
          structuredContent: prior.structuredContent,
          receipt: prior.receipt,
          isError: prior.is_error,
          outcome: prior.outcome,
          verification: prior.verification,
        },
        inserted: false,
      };
    }
    const receipt = result.receipt ?? expected;
    const resolved = {
      ...result,
      receipt,
      outcome: result.outcome ?? (result.isError ? ('error' as const) : ('ok' as const)),
    };
    if (!store.appendMessageOnce) invalid('Continuation requires an idempotent session store');
    const inserted = await store.appendMessageOnce(
      sessionKey,
      `tool-continuation:${receipt.receiptId}`,
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            name: toolName,
            tool_use_id: toolCallId,
            content: resolved.content,
            is_error: resolved.isError,
            receipt,
            ...(resolved.structuredContent
              ? { structuredContent: resolved.structuredContent }
              : {}),
            outcome: resolved.outcome,
            verification: resolved.verification,
          },
        ],
      }
    );
    if (!inserted) invalid('Continuation is being delivered by another session');
    return { call, result: resolved, inserted };
  }
  return invalid('Continuation does not match the persisted tool call');
}
