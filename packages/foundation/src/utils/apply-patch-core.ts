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
    const adds = anchor.indent
      ? group.adds.map((line) => (line.trim() ? anchor.indent + line : line))
      : group.adds;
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
): { index: number; indent: string; error?: string } {
  const block = [...contextLines, ...removeLines].map((line) => line.trimEnd());
  if (!block.length) return { index: startFrom, indent: '' };

  // Never redirect a near miss to a different scope. Only when the first
  // line is absent may a whole block have one missing indentation prefix.
  const first = block[0];
  const exact: { index: number; indent: string }[] = [];
  const shifted: typeof exact = [];
  let sawFirst = false;
  for (let i = startFrom; i <= lines.length - block.length; i++) {
    const actual = lines[i].trimEnd();
    if (actual === first) sawFirst = true;
    else if (!first || sawFirst || !actual.endsWith(first)) continue;
    const indent = actual.slice(0, actual.length - first.length);
    if (/[^ \t]/.test(indent)) continue;
    const matches = block.every(
      (line, j) => lines[i + j].trimEnd() === (line ? indent + line : '')
    );
    if (matches) (indent ? shifted : exact).push({ index: i, indent });
  }

  const matches = sawFirst ? exact : shifted;
  if (matches.length > 1) {
    return {
      index: -1,
      indent: '',
      error: `上下文匹配到 ${matches.length} 处，无法唯一定位；请提供更多上下文行。`,
    };
  }
  return matches[0] ?? { index: -1, indent: '' };
}
