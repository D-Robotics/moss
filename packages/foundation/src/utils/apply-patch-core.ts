export interface PatchHunk {
  type: 'add' | 'update' | 'delete';
  path: string;
  lines: PatchLine[];
}

export interface PatchLine {
  op: '+' | '-' | ' ' | 'context_marker';
  text: string;
}

export interface ParsedPatch {
  hunks: PatchHunk[];
  errors: string[];
}

export function parsePatch(raw: string): ParsedPatch {
  const lines = raw.split('\n');
  const hunks: PatchHunk[] = [];
  const errors: string[] = [];
  let currentHunk: PatchHunk | null = null;
  let inPatch = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith('*** Begin Patch')) {
      inPatch = true;
      continue;
    }
    if (line.startsWith('*** End Patch')) {
      if (currentHunk) {
        hunks.push(currentHunk);
        currentHunk = null;
      }
      inPatch = false;
      continue;
    }
    if (!inPatch) continue;

    if (line.startsWith('*** Add File: ')) {
      if (currentHunk) hunks.push(currentHunk);
      currentHunk = {
        type: 'add',
        path: line.slice('*** Add File: '.length).trim(),
        lines: [],
      };
      continue;
    }
    if (line.startsWith('*** Update File: ')) {
      if (currentHunk) hunks.push(currentHunk);
      currentHunk = {
        type: 'update',
        path: line.slice('*** Update File: '.length).trim(),
        lines: [],
      };
      continue;
    }
    if (line.startsWith('*** Delete File: ')) {
      if (currentHunk) hunks.push(currentHunk);
      currentHunk = {
        type: 'delete',
        path: line.slice('*** Delete File: '.length).trim(),
        lines: [],
      };
      hunks.push(currentHunk);
      currentHunk = null;
      continue;
    }
    if (line === '*** End of File') continue;

    if (!currentHunk) continue;

    if (line.startsWith('@@')) {
      currentHunk.lines.push({ op: 'context_marker', text: line.slice(2).trimStart() });
      continue;
    }
    if (line.startsWith('+')) {
      currentHunk.lines.push({ op: '+', text: line.slice(1) });
    } else if (line.startsWith('-')) {
      currentHunk.lines.push({ op: '-', text: line.slice(1) });
    } else if (line.startsWith(' ')) {
      currentHunk.lines.push({ op: ' ', text: line.slice(1) });
    }
  }

  if (currentHunk) hunks.push(currentHunk);
  if (hunks.length === 0 && raw.trim().length > 0) {
    errors.push(
      'no patch block recognized: use *** Begin Patch / *** End Patch around ' +
        '*** Update File: <path>, *** Add File: <path> or *** Delete File: <path>'
    );
  }
  return { hunks, errors };
}

/**
 * Why a hunk could not be placed, in terms the model can act on. The previous
 * message was Chinese-only and printed `[]` for a hunk with no context lines,
 * which said nothing about what to change.
 */
function describeAnchorMiss(contextLines: string[], removes: string[], offset: number): string {
  const where = `hunk could not be placed after line ${String(offset + 1)}`;
  if (contextLines.length === 0) {
    return (
      `${where}: the hunk has no context lines to anchor it. ` +
      'Add 2-3 unchanged lines around the change (each prefixed with a space) so the location is unambiguous.'
    );
  }
  const shown = contextLines
    .slice(0, 3)
    .map((line) => `"${line}"`)
    .join(', ');
  const removed = removes.length > 0 ? ` (first removed line: "${removes[0] ?? ''}")` : '';
  return (
    `${where}: context ${shown} does not match the file${removed}. ` +
    'Re-read the file and rebuild the hunk from its exact text.'
  );
}

export function applyUpdateHunk(
  original: string,
  hunk: PatchHunk
): { result: string; error?: string } {
  const origLines = original.split('\n');
  const patchLines = hunk.lines;

  if (patchLines.length === 0) return { result: original };

  const contextGroups: { contextLines: string[]; removes: string[]; adds: string[] }[] = [];
  let currentGroup: { contextLines: string[]; removes: string[]; adds: string[] } = {
    contextLines: [],
    removes: [],
    adds: [],
  };

  for (const pl of patchLines) {
    if (pl.op === 'context_marker') {
      if (
        currentGroup.contextLines.length > 0 ||
        currentGroup.removes.length > 0 ||
        currentGroup.adds.length > 0
      ) {
        contextGroups.push(currentGroup);
        currentGroup = { contextLines: [], removes: [], adds: [] };
      }
      if (pl.text.trim()) currentGroup.contextLines.push(pl.text);
      continue;
    }
    if (pl.op === ' ') {
      if (currentGroup.removes.length > 0 || currentGroup.adds.length > 0) {
        contextGroups.push(currentGroup);
        currentGroup = { contextLines: [], removes: [], adds: [] };
      }
      currentGroup.contextLines.push(pl.text);
    } else if (pl.op === '-') {
      currentGroup.removes.push(pl.text);
    } else if (pl.op === '+') {
      currentGroup.adds.push(pl.text);
    }
  }
  if (
    currentGroup.contextLines.length > 0 ||
    currentGroup.removes.length > 0 ||
    currentGroup.adds.length > 0
  ) {
    contextGroups.push(currentGroup);
  }

  const result = [...origLines];
  let offset = 0;

  for (const group of contextGroups) {
    if (group.removes.length === 0 && group.adds.length === 0) continue;

    const anchor = findContextAnchor(result, group.contextLines, group.removes, offset);
    if (anchor.error) {
      return {
        result: original,
        error: anchor.error,
      };
    }
    if (anchor.index < 0) {
      return {
        result: original,
        error: describeAnchorMiss(group.contextLines, group.removes, offset),
      };
    }

    const insertAt = anchor.index + group.contextLines.length;
    const removeCount = group.removes.length;

    // Anchors match the entire deletion at or beyond the previous splice end.
    const adds = normalizeAddsForAnchor(group.adds, anchor);
    result.splice(insertAt, removeCount, ...adds);
    offset = insertAt + adds.length;
  }

  return { result: result.join('\n') };
}

export function extractAddContent(hunk: PatchHunk): string {
  return hunk.lines
    .filter((l) => l.op === '+')
    .map((l) => l.text)
    .join('\n');
}

function findContextAnchor(
  lines: string[],
  contextLines: string[],
  removeLines: string[],
  startFrom: number
): { index: number; ignoreLeadingWhitespace: boolean; indentPrefix: string; error?: string } {
  // Without leading context, use the first deletion for indentation only.
  // Uniqueness still depends on every line, including deletions at EOF.
  if (!contextLines.length && !removeLines.length)
    return { index: startFrom, ignoreLeadingWhitespace: false, indentPrefix: '' };
  if (!contextLines.length) {
    contextLines = removeLines.slice(0, 1);
    removeLines = removeLines.slice(1);
  }

  const exactMatches: number[] = [];
  for (let i = startFrom; i <= lines.length - contextLines.length; i++) {
    let match = true;
    for (let j = 0; j < contextLines.length; j++) {
      if (lines[i + j].trimEnd() !== contextLines[j].trimEnd()) {
        match = false;
        break;
      }
    }
    if (match && removesMatchAt(lines, i + contextLines.length, removeLines, false)) {
      exactMatches.push(i);
    }
  }
  const exact = uniqueAnchor(exactMatches, false, '');
  if (exact.index >= 0 || exact.error) return exact;

  const looseMatches: { index: number; indentPrefix: string }[] = [];
  for (let i = startFrom; i <= lines.length - contextLines.length; i++) {
    let match = true;
    let indentPrefix = '';
    for (let j = 0; j < contextLines.length; j++) {
      const actual = lines[i + j].trimEnd();
      const expected = contextLines[j].trimEnd();
      if (actual.trim().length === 0 || actual.trimStart() !== expected.trimStart()) {
        match = false;
        break;
      }
      if (!indentPrefix) indentPrefix = leadingWhitespace(lines[i + j]);
    }
    if (match && removesMatchAt(lines, i + contextLines.length, removeLines, true)) {
      looseMatches.push({ index: i, indentPrefix });
    }
  }
  return uniqueAnchor(looseMatches, true, '');
}

function removesMatchAt(
  lines: string[],
  startAt: number,
  removeLines: string[],
  ignoreLeadingWhitespace: boolean
): boolean {
  for (let r = 0; r < removeLines.length; r++) {
    const actual = lines[startAt + r];
    if (actual === undefined) return false;
    const expected = removeLines[r].trimEnd();
    const actualTrimmed = actual.trimEnd();
    if (ignoreLeadingWhitespace) {
      if (expected.trimStart() !== actualTrimmed.trimStart()) return false;
    } else if (expected !== actualTrimmed) {
      return false;
    }
  }
  return true;
}

function uniqueAnchor(
  matches: Array<number | { index: number; indentPrefix: string }>,
  ignoreLeadingWhitespace: boolean,
  defaultIndentPrefix: string
): { index: number; ignoreLeadingWhitespace: boolean; indentPrefix: string; error?: string } {
  if (matches.length === 0) {
    return { index: -1, ignoreLeadingWhitespace: false, indentPrefix: '' };
  }
  if (matches.length > 1) {
    return {
      index: -1,
      ignoreLeadingWhitespace,
      indentPrefix: '',
      error: `上下文匹配到 ${matches.length} 处，无法唯一定位；请提供更多上下文行。`,
    };
  }
  const match = matches[0];
  if (typeof match === 'number') {
    return { index: match, ignoreLeadingWhitespace, indentPrefix: defaultIndentPrefix };
  }
  return { index: match.index, ignoreLeadingWhitespace, indentPrefix: match.indentPrefix };
}

function normalizeAddsForAnchor(
  adds: string[],
  anchor: { ignoreLeadingWhitespace: boolean; indentPrefix: string }
): string[] {
  if (!anchor.ignoreLeadingWhitespace || !anchor.indentPrefix) return adds;
  const nonBlankAdds = adds.filter((line) => line.trim().length > 0);
  if (
    nonBlankAdds.length === 0 ||
    nonBlankAdds.some((line) => leadingWhitespace(line).length > 0)
  ) {
    return adds;
  }
  return adds.map((line) => (line.trim().length > 0 ? `${anchor.indentPrefix}${line}` : line));
}

function leadingWhitespace(line: string): string {
  return line.match(/^[\t ]*/)?.[0] ?? '';
}
