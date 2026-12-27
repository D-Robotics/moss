import type { MiniAgentEvent } from './agent-events.js';

/** Undefined while a split fence or first key could still introduce a declaration. */
export function isIntentEnvelope(text: string): boolean | undefined {
  let body = text.trimStart();
  if ('```'.startsWith(body)) return;
  if (body.startsWith('```')) {
    body = body.slice(3).trim();
    if ('json'.startsWith(body.toLowerCase())) return;
    body = body.replace(/^json\s*/i, '');
  }
  if (!body.startsWith('{')) return false;
  const field = body.slice(1).trim();
  for (const key of ['"turn_decision"', '"context_claims"']) {
    if (key.startsWith(field)) return;
    if (!field.startsWith(key)) continue;
    const value = field.slice(key.length).trimStart();
    if (value === ':') return;
    return /^:\s*\{/.test(value);
  }
  return false;
}

/** A provisional view of one model attempt. Never used by the canonical response or store. */
export function createVersionedTextDraft(
  publish: (event: MiniAgentEvent) => void,
  assertCurrent: () => void,
  signal: AbortSignal,
  taskIntent = false
) {
  let closed = false;
  let active = false;
  let prefix: string | undefined = '';
  let watcher: ReturnType<typeof setInterval> | undefined;

  const end = (accepted: boolean) => {
    if (!active) return;
    active = false;
    if (watcher) clearInterval(watcher);
    watcher = undefined;
    publish({ type: 'message_draft_end', accepted });
  };

  const current = () => {
    if (closed || signal.aborted) return false;
    try {
      assertCurrent();
      return true;
    } catch {
      return false;
    }
  };

  const dispose = () => {
    closed = true;
    signal.removeEventListener('abort', dispose);
    end(false);
  };
  signal.addEventListener('abort', dispose, { once: true });

  return {
    push(event: MiniAgentEvent) {
      if (event.type !== 'message_delta') {
        if (event.type === 'retry') {
          end(false);
          prefix = '';
        }
        publish(event);
        return;
      }
      if (prefix === undefined) return;
      if (!current()) {
        dispose();
        return;
      }
      let delta = event.delta;
      if (!active && taskIntent) {
        prefix += delta;
        const declaration = isIntentEnvelope(prefix);
        if (declaration === undefined) return;
        if (declaration) {
          prefix = undefined;
          return;
        }
        delta = prefix;
        prefix = '';
      }
      if (!active) {
        active = true;
        // An external store correction can occur while the provider is silent.
        watcher = setInterval(() => {
          if (!current()) dispose();
        }, 75);
        watcher.unref();
      }
      publish({ type: 'message_draft_delta', delta });
    },
    settle(accepted: boolean) {
      end(accepted && current());
      dispose();
    },
    dispose,
  };
}
