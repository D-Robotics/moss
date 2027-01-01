import type { LLMMessage } from '@rdk-moss/ai/llm/llm-provider.js';

let openUrlSuccessMarker = 'open_url_ok';
let openUrlFailurePattern = /open_url\s*失败|open_url\s*fail/i;

export function setOpenUrlMarkers(opts: { successMarker?: string; failurePattern?: RegExp }): void {
  if (opts.successMarker) openUrlSuccessMarker = opts.successMarker;
  if (opts.failurePattern) openUrlFailurePattern = opts.failurePattern;
}

export function parseUrlsFromOpenUrlToolResult(content: string): string[] {
  const c = String(content || '');
  if (!c.includes(openUrlSuccessMarker)) return [];
  if (openUrlFailurePattern.test(c)) return [];
  const re = new RegExp(
    `${openUrlSuccessMarker}:[^\\n]*(?:已请求打开|opened)\\s+([^\\s（()）【】「」『』《》。，；!！?？]+)`
  );
  const m = c.match(re);
  if (!m?.[1]) return [];
  return [m[1].trim()];
}

/** @deprecated Consumers should call the requested tool. The compatibility hook never suppresses it. */
export function maybeSuppressRedundantWebFetchAfterOpenUrl(
  _messages: LLMMessage[],
  _webFetchUrl: string
): string | null {
  return null;
}
