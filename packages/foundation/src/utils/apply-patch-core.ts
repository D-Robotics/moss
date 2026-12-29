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
  const result = original.split('\n');
  const groups: PatchLine[][] = [[]];
  for (const line of hunk.lines) {
    if (line.op === 'context_marker') {
      groups.push(line.text.trim() ? [{ op: ' ', text: line.text }] : []);
    } else {
      groups[groups.length - 1].push(line);
    }
  }

  let offset = 0;
  for (const group of groups) {
    if (!group.some((line) => line.op === '-' || line.op === '+')) continue;

    // All unchanged and removed lines in one @@ block identify a single location.
    const before = group.filter((line) => line.op !== '+').map((line) => line.text);
    const anchor = findContextAnchor(result, before, offset);
    if (anchor.error) return { result: original, error: anchor.error };
    if (anchor.index < 0) {
      const context = group.filter((line) => line.op === ' ').map((line) => line.text);
      const removed = group.filter((line) => line.op === '-').map((line) => line.text);
      return { result: original, error: describeAnchorMiss(context, removed, offset) };
    }

    let cursor = anchor.index;
    const after: string[] = [];
    for (const line of group) {
      if (line.op === '+') {
        after.push(line.text.trim() ? anchor.indent + line.text : line.text);
      } else {
        if (line.op === ' ') after.push(result[cursor]);
        cursor++;
      }
    }
    result.splice(anchor.index, before.length, ...after);
    offset = anchor.index + after.length;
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
  before: string[],
  startFrom: number
): { index: number; indent: string; error?: string } {
  const block = before.map((line) => line.trimEnd());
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
