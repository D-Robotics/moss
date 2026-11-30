/**
 * SKILL.md parsing: a deliberately small YAML subset.
 *
 * The previous parser split each frontmatter line on the first `:` and called it
 * a day. A later patch bolted a second regex pass on top to recover block lists
 * (`globs:\n  - src/**`) after the first pass had reported them as unsupported.
 * Two passes over the same text disagreed about what a line meant, and the
 * delimiter check required `---` at byte 0, so a UTF-8 BOM or one blank line
 * before it erased the whole header. A skill lost that way was skipped as
 * `empty` with a `missing-frontmatter` note, which names the wrong problem.
 *
 * This version parses in one pass and accepts the shapes real skills use:
 * a BOM, leading blank lines, block scalars (`|`, `>` with chomping), inline
 * lists (`[a, b]`), block lists (`- item`), and one level of nested map
 * (`metadata:`).
 *
 * Not supported, reported as `unsupported-yaml` and never fatal: nesting deeper
 * than one level, anchors/aliases, multi-document files, tabs for indentation.
 */

export interface FrontmatterIssue {
  code: 'malformed-frontmatter' | 'unsupported-yaml';
  message: string;
}

export interface ParsedFrontmatter {
  /** Scalar strings; lists joined with ", "; maps are not included. Compatibility view. */
  flat: Record<string, string>;
  /** Typed view used by the skill loader. */
  fields: Record<string, string | string[] | Record<string, string>>;
  body: string;
  issues: FrontmatterIssue[];
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

/** `[a, b]` → ['a','b']; `[a]` → ['a']; anything else → undefined. */
function parseInlineList(value: string): string[] | undefined {
  const trimmed = value.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return undefined;
  return trimmed
    .slice(1, -1)
    .split(',')
    .map((item) => unquote(item))
    .filter((item) => item.length > 0);
}

/**
 * Index just past the opening `---` line, or -1 when the file has no header.
 * A BOM and leading blank lines are tolerated: editors write them, and a
 * header that only fails on them is a tooling accident, not a skill problem.
 */
function frontmatterOpenIndex(normalized: string): number {
  const match = /^(?:[ \t]*\n)*---[ \t]*\n/.exec(normalized);
  return match ? match[0].length : -1;
}

/**
 * Collect the indented lines that belong to the value of `key`, plus the index
 * of the first line that does not. Blank lines inside the block are kept for
 * block scalars and trimmed from the end.
 */
function collectBlock(lines: readonly string[], start: number): { lines: string[]; next: number } {
  const collected: string[] = [];
  let index = start;
  while (index < lines.length) {
    const line = lines[index] ?? '';
    if (!line.trim()) {
      collected.push('');
      index += 1;
      continue;
    }
    if (!/^\s/.test(line)) break;
    collected.push(line);
    index += 1;
  }
  while (collected.length > 0 && (collected[collected.length - 1] ?? '').trim() === '') {
    collected.pop();
  }
  return { lines: collected, next: index };
}

function stripIndent(line: string): string {
  return line.replace(/^\s{1,4}/, '');
}

function parseHeader(
  header: string,
  issues: FrontmatterIssue[]
): {
  flat: Record<string, string>;
  fields: Record<string, string | string[] | Record<string, string>>;
} {
  const flat: Record<string, string> = {};
  const fields: Record<string, string | string[] | Record<string, string>> = {};
  const lines = header.split('\n');
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? '';
    index += 1;
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    if (/^\s/.test(line)) {
      issues.push({
        code: 'unsupported-yaml',
        message: `unexpected indented line without a parent key: ${line.trim().slice(0, 80)}`,
      });
      continue;
    }
    const colon = line.indexOf(':');
    if (colon <= 0) {
      issues.push({
        code: 'malformed-frontmatter',
        message: `frontmatter line is not "key: value": ${line.trim().slice(0, 80)}`,
      });
      continue;
    }
    const key = line.slice(0, colon).trim();
    const rawValue = line.slice(colon + 1).trim();

    // Block scalars: `|` keeps newlines, `>` folds them. The chomping
    // indicators (`|-`, `>-`, `|+`, `>+`) are common and the trailing-newline
    // difference is not worth preserving.
    if (/^[|>][+-]?$/.test(rawValue)) {
      const block = collectBlock(lines, index);
      index = block.next;
      const textValue =
        rawValue[0] === '|'
          ? block.lines.map(stripIndent).join('\n').trim()
          : block.lines.map(stripIndent).join(' ').replace(/\s+/g, ' ').trim();
      fields[key] = textValue;
      flat[key] = textValue;
      continue;
    }

    // `key:` with nothing after it: a block list or a one-level map.
    if (!rawValue) {
      const block = collectBlock(lines, index);
      index = block.next;
      const content = block.lines.filter(
        (entry) => entry.trim() && !entry.trimStart().startsWith('#')
      );
      const isList = content.filter((entry) => entry.trimStart().startsWith('-')).length;
      if (content.length === 0) {
        fields[key] = '';
        flat[key] = '';
        continue;
      }
      if (isList === content.length) {
        const items = content
          .map((entry) => unquote(entry.trim().slice(1).trim()))
          .filter((item) => item.length > 0);
        fields[key] = items;
        flat[key] = items.join(', ');
        continue;
      }
      if (isList > 0) {
        issues.push({
          code: 'unsupported-yaml',
          message: `"${key}" mixes list items and map entries; only one shape is supported`,
        });
        continue;
      }
      const nested: Record<string, string> = {};
      for (const entry of content) {
        const nestedLine = entry.trim();
        const nestedColon = nestedLine.indexOf(':');
        if (nestedColon <= 0) {
          issues.push({
            code: 'malformed-frontmatter',
            message: `nested line under "${key}" is not "k: v": ${nestedLine.slice(0, 80)}`,
          });
          continue;
        }
        const nestedKey = nestedLine.slice(0, nestedColon).trim();
        nested[nestedKey] = unquote(nestedLine.slice(nestedColon + 1));
      }
      if (Object.keys(nested).length > 0) fields[key] = nested;
      continue;
    }

    const inlineList = parseInlineList(rawValue);
    if (inlineList) {
      fields[key] = inlineList;
      flat[key] = inlineList.join(', ');
      continue;
    }

    // A scalars may still open an indented continuation; report it rather than
    // folding it into the value, because that is where nested maps live.
    const scalar = unquote(rawValue);
    fields[key] = scalar;
    flat[key] = scalar;
    const nextLine = lines[index] ?? '';
    if (nextLine && /^\s/.test(nextLine) && !nextLine.trimStart().startsWith('-')) {
      const block = collectBlock(lines, index);
      index = block.next;
      issues.push({
        code: 'unsupported-yaml',
        message: `"${key}" has both a scalar and indented lines; the indented lines are ignored`,
      });
    }
  }

  return { flat, fields };
}

/**
 * Parse `---`-delimited frontmatter and the body after it. Lenient: a malformed
 * header returns whatever fields it could read plus an issue; the body still
 * loads.
 */
export function parseFrontmatter(text: string): ParsedFrontmatter {
  const issues: FrontmatterIssue[] = [];
  // A BOM is not whitespace to the delimiter regex; strip it before anything.
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const open = frontmatterOpenIndex(normalized);
  if (open === -1) {
    return { flat: {}, fields: {}, body: normalized, issues };
  }
  const close = normalized.indexOf('\n---', open);
  if (close === -1) {
    issues.push({
      code: 'malformed-frontmatter',
      message: 'frontmatter starts with "---" but has no closing "---" line',
    });
    return { flat: {}, fields: {}, body: normalized, issues };
  }
  const header = normalized.slice(open, close);
  const body = normalized.slice(close + 4).replace(/^\n+/, '');
  const { flat, fields } = parseHeader(header, issues);
  return { flat, fields, body, issues };
}

export function asString(
  value: string | string[] | Record<string, string> | undefined
): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.join(' ');
  return undefined;
}

export function asStringList(
  value: string | string[] | Record<string, string> | undefined
): string[] {
  if (typeof value === 'string') {
    return value
      .split(/[,\s]+/)
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (Array.isArray(value)) return value;
  return [];
}
