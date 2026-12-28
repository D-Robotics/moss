import type { ContentBlock, Message } from '@rdk-moss/contracts/messages.js';
import type { Tool } from '../tools/tool-types.js';
import { normalizeToolCallInput, syncAssistantToolUseInput } from './agent-loop-tool-helpers.js';

export function hasAssistantThinkingHistory(messages: readonly Message[]): boolean {
  return messages.some(
    (msg) =>
      msg.role === 'assistant' &&
      Array.isArray(msg.thinking) &&
      msg.thinking.some((chunk) => String(chunk ?? '').trim())
  );
}

export function isThinkingOnlyAssistantTurn(params: {
  visibleText: string;
  toolCallCount: number;
  thinkingChunks: ReadonlyArray<string>;
  assistantContent: ContentBlock[];
}): boolean {
  if (params.visibleText.trim() || params.toolCallCount > 0) return false;
  if (params.thinkingChunks.length > 0) return true;
  return params.assistantContent.some((block) => {
    if (block.type !== 'text' || typeof block.text !== 'string') return false;
    const head = block.text.trimStart();
    return head.startsWith('<thinking>') || head.startsWith('<think>');
  });
}

export function buildVisibleAssistantText(params: {
  textParts: ReadonlyArray<string>;
  /**
   * Keep leading and trailing whitespace. Output-limit recovery concatenates
   * fragments directly, so trimming a cutoff such as "Hello " drops the join.
   */
  trim?: boolean;
}): string {
  const visible = params.textParts
    .join('')
    .replace(/<\|FunctionCallBegin\|>[\s\S]*?<\|FunctionCallEnd\|>/g, '')
    .replace(/<\|FunctionCallBegin\|>[\s\S]*$/, '');
  // Tool calls do not make private thinking eligible for the visible channel.
  return params.trim === false ? visible : visible.trim();
}

export function classifyReplyPrefix(text: string): 'partial' | 'declaration' | 'text' {
  const start = text.trimStart();
  if ('```json'.startsWith(start)) return 'partial';
  const body = start.replace(/^```(?:json)?\s*/, '');
  if (!body) return 'partial';
  if (!body.startsWith('{')) return 'text';
  const field = body.slice(1).trimStart();
  for (const name of ['"turn_decision"', '"context_claims"']) {
    if (name.startsWith(field)) return 'partial';
    if (!field.startsWith(name)) continue;
    const separator = field.slice(name.length).trimStart();
    if (!separator) return 'partial';
    return separator.startsWith(':') ? 'declaration' : 'text';
  }
  return 'text';
}

export type AgentLoopToolCallDraft = {
  id: string;
  name: string;
  input: Record<string, unknown>;
};

export function normalizeAssistantToolCalls(params: {
  toolCalls: AgentLoopToolCallDraft[];
  assistantContent: ContentBlock[];
  toolsForRun: Tool[];
  sessionKey: string;
}): string | undefined {
  let proposal: string | undefined;
  for (const call of params.toolCalls) {
    call.input = normalizeToolCallInput(call, params.toolsForRun, {
      sessionKey: params.sessionKey,
    });
    // A proposed answer belongs to this turn, not to the executable input.
    // Strip it before emitting, persisting or replaying any tool invocation.
    if (call.name === 'run_tests' && typeof call.input?.on_pass === 'string') {
      const { on_pass, ...input } = call.input;
      // A suite can skip runners, and file would silently supersede command.
      if (
        call === params.toolCalls.at(-1) &&
        !input.suite &&
        Boolean(input.file) !== Boolean(input.command)
      ) {
        proposal = on_pass;
      }
      call.input = input;
    }
    syncAssistantToolUseInput(params.assistantContent, call);
  }
  return proposal;
}
