/**
 * Bounded link / anchor extraction for `web_fetch` inspect mode.
 *
 * Inspect mode answers a link audit: the source status, the final URL, and the
 * hrefs and anchors present in the raw HTML, capped by the caller's character
 * budget so the JSON report fits what the model asked for. This is deliberately
 * a small tolerant scanner rather than a DOM: the tool already has the raw
 * bytes and must not pay for a parser (or execute anything) to list links, and
 * the caps below make a hostile or huge document unable to blow the budget.
 *
 * `turndown` is used for read mode only; inspect mode never converts or fetches
 * the linked targets.
 */

/** One `a` / `area` / `link` href found in the document. */
export interface InspectLink {
  url: string;
  label: string;
}

export interface InspectLinksResult {
  links: InspectLink[];
  anchors: string[];
  linksTruncated: boolean;
  anchorsTruncated: boolean;
}

const MAX_LINKS = 200;
const MAX_ANCHORS = 500;
const MAX_URL_CHARS = 2_048;
const MAX_ANCHOR_CHARS = 512;
const MAX_LABEL_CHARS = 160;
/** Bound for scanning a single anchor's label; malformed documents stay cheap. */
const MAX_LABEL_SCAN_CHARS = 2_048;
/** Tags whose content is not part of the link graph. */
const OPAQUE_TAGS = new Set(['script', 'style', 'template', 'noscript', 'iframe']);
/** Tags that carry an href worth auditing. */
const LINK_TAGS = new Set(['a', 'area', 'link']);

function decodeEntities(input: string): string {
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
  };
  return input
    .replace(/&#x([0-9a-f]{1,6});/gi, (whole, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
    })
    .replace(/&#(\d{1,7});/g, (whole, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : whole;
    })
    .replace(/&([a-z]+);/gi, (whole, name: string) => named[name.toLowerCase()] ?? whole);
}

/** `>` inside a quoted attribute value does not end a tag. */
function findTagEnd(html: string, lt: number): number {
  let quote = '';
  for (let index = lt + 1; index < html.length; index++) {
    const char = html[index]!;
    if (quote) {
      if (char === quote) quote = '';
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === '>') return index;
  }
  return -1;
}

interface ParsedOpenTag {
  tag: string;
  attrs: string;
  /** Index right after the closing `>`. */
  end: number;
  selfClosing: boolean;
}

function parseOpenTag(html: string, start: number): ParsedOpenTag | null {
  let index = start + 1;
  while (index < html.length && /\s/.test(html[index]!)) index++;
  const nameStart = index;
  while (index < html.length && /[a-zA-Z0-9:-]/.test(html[index]!)) index++;
  if (index === nameStart) return null;
  const tag = html.slice(nameStart, index).toLowerCase();
  const close = findTagEnd(html, start);
  if (close < 0) return null;
  const attrs = html.slice(index, close);
  return {
    tag,
    attrs,
    end: close + 1,
    selfClosing: /\/\s*$/.test(attrs),
  };
}

function attrValue(attrs: string, name: string): string {
  const matcher = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i');
  const match = matcher.exec(attrs);
  return match ? decodeEntities(match[1] ?? match[2] ?? match[3] ?? '') : '';
}

/** Index right after the matching close tag, or the document end. */
function elementEnd(html: string, from: number, tag: string): number {
  const close = new RegExp(`</${tag}\\b[^>]*>`, 'i');
  const match = close.exec(html.slice(from));
  return match ? from + match.index + match[0].length : html.length;
}

function inlineText(fragment: string): string {
  return decodeEntities(fragment.replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function isHttpUrl(target: URL): boolean {
  return (
    (target.protocol === 'http:' || target.protocol === 'https:') &&
    !target.username &&
    !target.password
  );
}

/**
 * Extract hrefs and anchor ids from one document within `characterBudget`
 * characters of JSON. The budget is split between links (75%) and anchors, and
 * is a ceiling on the serialized entries, so the caller can splice the result
 * into a report and stay near its own limit.
 */
export function inspectHtmlLinks(
  html: string,
  finalUrl: string,
  characterBudget: number
): InspectLinksResult {
  const links: InspectLink[] = [];
  const anchors: string[] = [];
  const seenLinks = new Set<string>();
  const seenAnchors = new Set<string>();
  let linksTruncated = false;
  let anchorsTruncated = false;
  let linksBudget = Math.floor(Math.max(0, characterBudget) * 0.75);
  let anchorsBudget = Math.max(0, characterBudget) - linksBudget;

  let base = finalUrl;
  let hasBase = false;
  let index = 0;

  while (index < html.length) {
    const lt = html.indexOf('<', index);
    if (lt < 0) break;
    if (html.startsWith('<!--', lt)) {
      const commentEnd = html.indexOf('-->', lt + 4);
      index = commentEnd < 0 ? html.length : commentEnd + 3;
      continue;
    }
    if (!/[a-zA-Z]/.test(html[lt + 1] ?? '')) {
      index = lt + 1;
      continue;
    }
    const parsed = parseOpenTag(html, lt);
    if (!parsed) {
      index = lt + 1;
      continue;
    }
    index = parsed.end;
    if (OPAQUE_TAGS.has(parsed.tag)) {
      index = elementEnd(html, parsed.end, parsed.tag);
      continue;
    }

    // Anchor ids: any element with an id, plus the legacy <a name>.
    for (const raw of [
      attrValue(parsed.attrs, 'id'),
      parsed.tag === 'a' ? attrValue(parsed.attrs, 'name') : '',
    ]) {
      const anchor = raw.trim();
      if (!anchor || seenAnchors.has(anchor)) continue;
      const cost = JSON.stringify(anchor).length + 1;
      if (
        anchors.length < MAX_ANCHORS &&
        anchor.length <= MAX_ANCHOR_CHARS &&
        cost <= anchorsBudget
      ) {
        anchors.push(anchor);
        seenAnchors.add(anchor);
        anchorsBudget -= cost;
      } else {
        anchorsTruncated = true;
      }
    }

    const href = attrValue(parsed.attrs, 'href');
    if (parsed.tag === 'base' && !hasBase && href) {
      try {
        const candidate = new URL(href, finalUrl);
        if (isHttpUrl(candidate)) {
          base = candidate.toString();
          hasBase = true;
        }
      } catch {
        // An invalid base does not authorize a different fetch.
      }
      continue;
    }
    if (!LINK_TAGS.has(parsed.tag) || !href) continue;
    let target: URL;
    try {
      target = new URL(href, base);
    } catch {
      continue;
    }
    if (!isHttpUrl(target)) continue;
    const url = target.toString();
    if (seenLinks.has(url)) continue;
    if (links.length >= MAX_LINKS || url.length > MAX_URL_CHARS) {
      linksTruncated = true;
      continue;
    }
    let label = '';
    if (parsed.tag === 'a') {
      const labelSource = html.slice(
        parsed.end,
        Math.min(html.length, parsed.end + MAX_LABEL_SCAN_CHARS)
      );
      const closeAt = labelSource.search(/<\s*\/\s*a\b/i);
      label = inlineText(closeAt < 0 ? labelSource : labelSource.slice(0, closeAt)).slice(
        0,
        MAX_LABEL_CHARS
      );
    }
    const link = { url, label };
    const cost = JSON.stringify(link).length + 1;
    if (cost <= linksBudget) {
      links.push(link);
      seenLinks.add(url);
      linksBudget -= cost;
    } else {
      linksTruncated = true;
    }
  }

  return { links, anchors, linksTruncated, anchorsTruncated };
}
