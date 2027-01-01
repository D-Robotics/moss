import { randomUUID } from 'node:crypto';
import { TURN_DECISION_TOOL } from '@rdk-moss/contracts/task-intent.js';
import type { LLMRequestOptions, LLMResponse, LLMToolDeclaration } from './llm-provider.js';

/** JSON.parse keeps the last duplicate, including escaped spellings. Each key
 * in valid JSON has exactly one colon outside strings. Count nested keys too. */
export function parseDecisionJson(text: string): unknown {
  let keys = 0;
  let value: unknown;
  try {
    value = JSON.parse(text, (_, part: unknown) => {
      if (part && typeof part === 'object' && !Array.isArray(part))
        keys += Object.keys(part).length;
      return part;
    });
  } catch {
    return;
  }
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    if (quoted && text[i] === '\\') i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ':') keys--;
  }
  return keys === 0 ? value : undefined;
}

/** Only the wire encoding changes. All user messages and the repair budget stay intact. */
export function requireDecisionEnvelope(request: LLMRequestOptions, tool: LLMToolDeclaration) {
  const { tools: _tools, toolChoice: _choice, extraBody, ...wire } = request;
  const { tools: _override, tool_choice: _choiceOverride, ...extensions } = extraBody ?? {};
  const note =
    '\n\nReturn one JSON object {"turn_decision": <arguments>} without commentary. Arguments schema: ' +
    JSON.stringify(tool.input_schema);
  const parts = request.systemPromptParts;
  return {
    ...wire,
    ...(extraBody && { extraBody: extensions }),
    systemPrompt: wire.systemPrompt + note,
    ...(parts && { systemPromptParts: { ...parts, dynamic: (parts.dynamic ?? '') + note } }),
  };
}

export function decodeToolEnvelope(
  response: LLMResponse,
  toolName: string,
  strict: boolean
): LLMResponse {
  const rejected = strict ? { ...response, content: [] } : response;
  if (
    response.incomplete ||
    (response.stopReason !== 'end_turn' && response.stopReason !== 'stop_sequence') ||
    !response.content.every((part) => part.type === 'text')
  )
    return rejected;
  const text = response.content.map((part) => part.text).join('');
  let envelope: unknown;
  try {
    envelope = toolName === TURN_DECISION_TOOL ? parseDecisionJson(text) : JSON.parse(text);
  } catch {
    return rejected;
  }
  if (
    !envelope ||
    typeof envelope !== 'object' ||
    Object.keys(envelope).length !== 1 ||
    !Object.hasOwn(envelope, toolName)
  )
    return rejected;
  const input = (envelope as Record<string, unknown>)[toolName];
  if (!input || typeof input !== 'object' || Array.isArray(input)) return rejected;
  return {
    ...response,
    stopReason: 'tool_use',
    content: [
      {
        type: 'tool_use',
        id: randomUUID(),
        name: toolName,
        input: input as Record<string, unknown>,
      },
    ],
  };
}
