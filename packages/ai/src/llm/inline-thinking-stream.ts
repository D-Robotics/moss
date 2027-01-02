import type { LLMContentBlock } from '@rdk-moss/contracts/llm-messages.js';

/** Route provider text independently of its delta boundaries. Only a possible
 * tag prefix is buffered. Hidden payloads never need to be replayed as prose. */
const names = ['think', 'thinking', 'redacted_thinking'];
const markers = names.flatMap((name) => ['<' + name + '>', '</' + name + '>']);
const longest = Math.max(...markers.map((marker) => marker.length));
const tags = new RegExp('<(/?)(' + names.join('|') + ')>', 'gi');

function incompleteTagLength(text: string): number {
  const at = text.lastIndexOf('<');
  if (at < 0 || text.length - at >= longest) return 0;
  const suffix = text.slice(at).toLowerCase();
  return markers.some((tag) => tag.length > suffix.length && tag.startsWith(suffix))
    ? suffix.length
    : 0;
}

type Routed = { thinking: string[]; message: string[] };

export type InlineThinkingRouter = {
  push: (delta: string) => Routed;
  reset: () => void;
  end: () => Routed;
};

/** The same scanner handles live frames, final content and history. A closing
 * marker must match the innermost opener. Stray closes are never user text. */
function route(text: string, stack: string[], collectThinking = true): Routed {
  if (!text.includes('<')) {
    const hidden = stack.length > 0;
    return {
      thinking: hidden && text && collectThinking ? [text] : [],
      message: !hidden && text ? [text] : [],
    };
  }
  const thinking: string[] = [];
  const message: string[] = [];
  let start = 0;
  const hidden: string[] = [];
  const append = (end: number) => {
    if (end <= start) return;
    if (!stack.length) message.push(text.slice(start, end));
    else if (collectThinking) hidden.push(text.slice(start, end));
  };
  const flushHidden = () => {
    if (hidden.length) thinking.push(hidden.join(''));
    hidden.length = 0;
  };
  for (const match of text.matchAll(tags)) {
    append(match.index);
    const name = match[2]!.toLowerCase();
    if (!match[1]) stack.push(name);
    else if (stack.at(-1) === name) stack.pop();
    if (!stack.length) flushHidden();
    start = match.index + match[0].length;
  }
  append(text.length);
  flushHidden();
  return { thinking, message };
}

export function createInlineThinkingRouter(): InlineThinkingRouter {
  return createInlineThinkingCursor();
}

// A provider can send both deltas and a complete copy of the same text block.
// Start live deltas at the last committed boundary without scanning that copy twice.
export function createInlineThinkingCursor(
  stack: string[] = [],
  carry = ''
): InlineThinkingRouter & { fork(): InlineThinkingRouter } {
  function reset() {
    carry = '';
    stack.length = 0;
  }
  return {
    push(delta) {
      const text = carry + delta;
      const end = text.length - incompleteTagLength(text);
      carry = text.slice(end);
      return route(text.slice(0, end), stack);
    },
    reset,
    fork: () => createInlineThinkingCursor(stack.slice(), carry),
    end() {
      const tail = route(carry, stack);
      reset();
      return tail;
    },
  };
}

// One state per assistant message. Keep tool identity and position even when
// the opening or closing markup spans adjacent text blocks.
export function routeInlineThinkingBlocks(content: LLMContentBlock[]) {
  if (!content.some((b) => b.type === 'text' && b.text.includes('<')))
    return { content, thinking: [] as string[] };
  const router = createInlineThinkingRouter();
  const thinking: string[] = [];
  const visible: LLMContentBlock[] = [];
  let last = content.length - 1;
  while (last >= 0 && content[last]?.type !== 'text') last--;
  for (const [index, block] of content.entries()) {
    if (block.type !== 'text') {
      visible.push(block);
      continue;
    }
    const parts = router.push(block.text);
    if (index === last) {
      const end = router.end();
      parts.message.push(...end.message);
      parts.thinking.push(...end.thinking);
    }
    for (const value of parts.thinking) if (value.trim()) thinking.push(value.trim());
    const text = parts.message.join('');
    if (text) visible.push(text === block.text ? block : { type: 'text', text });
  }
  return { content: visible, thinking };
}

export function splitThinkingTagsFromAssistantText(raw: string): {
  thinkingBodies: string[];
  visible: string;
} {
  const { thinking, message } = route(raw, []);
  // Preserve spaces and tabs across output-limit continuations.
  return {
    thinkingBodies: thinking.map((body) => body.trim()).filter(Boolean),
    visible: message.join('').replace(/^\n+/, '').replace(/\n+$/, ''),
  };
}

export function stripThinkingTagsKeepVisible(raw: string): string {
  const text = String(raw ?? '');
  return text.includes('<') ? route(text, [], false).message.join('') : text;
}
