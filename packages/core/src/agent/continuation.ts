import type { Message } from '@rdk-moss/contracts/messages.js';
import { ErrorCode, MossError } from '@rdk-moss/foundation/errors.js';
import type { SessionStore } from '../session/session.js';
import { createToolReceipt } from '../tools/message-convert.js';
import type { ToolResult } from '../tools/tool-types.js';

export interface ToolContinuation {
  continuationId: string;
  toolCallId: string;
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
  for (const [index, message] of history.entries()) {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    const block = message.content.find(
      (b) =>
        b.type === 'tool_use' &&
        b.id === toolCallId &&
        b.continuation?.continuationId === continuationId
    );
    if (!block?.continuation || !block.name) continue;
    const binding = block.continuation;
    if (result.toolUseId !== toolCallId)
      invalid('Continuation does not match the persisted tool call');
    const toolName = block.name;
    const call = { id: toolCallId, name: toolName, input: block.input ?? {} };
    for (const later of history.slice(index + 1)) {
      if (later.role === 'assistant')
        invalid('Continuation has already advanced; reload the session instead of resuming again');
      if (!Array.isArray(later.content)) continue;
      const prior = later.content.find(
        (b) => b.type === 'tool_result' && b.tool_use_id === toolCallId
      );
      if (prior) {
        if (prior.content !== result.content || Boolean(prior.is_error) !== Boolean(result.isError))
          invalid('Continuation result already delivered');
        if (history.slice(index + 1).some((m) => m.role === 'assistant'))
          invalid(
            'Continuation has already advanced; reload the session instead of resuming again'
          );
        return {
          call,
          result: {
            toolUseId: toolCallId,
            content: prior.content,
            receipt: prior.receipt,
            isError: prior.is_error,
            outcome: prior.outcome,
            verification: prior.verification,
          },
          inserted: false,
        };
      }
    }
    const identity = {
      sessionKey,
      toolCallId,
      toolName,
      runId: binding.runId ?? continuationId,
      turn: binding.turn ?? 0,
      ...(binding.taskId ? { taskId: binding.taskId } : {}),
      mutating: binding.mutating ?? true,
      dispatched: true,
    };
    if (
      result.receipt &&
      (result.receipt.runId !== identity.runId ||
        result.receipt.toolCallId !== toolCallId ||
        result.receipt.sessionKey !== sessionKey ||
        result.receipt.toolName !== toolName ||
        result.receipt.taskId !== binding.taskId ||
        result.receipt.turn !== identity.turn)
    )
      invalid('Continuation receipt does not match the persisted tool call');
    const receipt = result.receipt ?? createToolReceipt(identity, result);
    const resolved = {
      ...result,
      receipt,
      outcome: result.outcome ?? (result.isError ? ('error' as const) : ('ok' as const)),
    };
    if (!store.appendMessageOnce) invalid('Continuation requires an idempotent session store');
    const inserted = await store.appendMessageOnce(
      sessionKey,
      `tool-continuation:${continuationId}:${toolCallId}`,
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
