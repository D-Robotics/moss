import { tokenize } from '../safety/shell-write-detect.js';

/**
 * Simple foreground commands whose successful exit proves every step ran.
 * Only use this projection for classifying receipts. Never execute its output.
 * Keep quoted arguments intact while recognizing real shell operators.
 */
export function verificationCommands(command: string) {
  return parseSteps(command, false);
}

/** Only for recording outstanding checks. A pipeline can never prove success. */
export function blockedVerificationCommands(command: string): string[] {
  return parseSteps(command, true).map((step) => step.text);
}

type Step = { text: string; words: string[] };

function parseSteps(command: string, includePipelines: boolean, depth = 0): Step[] {
  const { balanced, tokens } = tokenize(command);
  if (!balanced || depth > 4) return [];
  const steps: Step[] = [];
  let words: string[] = [];
  tokens.push({ kind: 'op', text: '&&' });
  for (const token of tokens) {
    if (token.kind === 'word') {
      words.push(token.text);
      continue;
    }
    if (token.text !== '&&' && !(includePipelines && ['|', '|&'].includes(token.text))) return [];
    if (!words.length) continue;
    let start = 0;
    while (/^\w+=/.test(words[start] ?? '')) start++;
    if (words[start] === 'npx') start += words[start + 1] === '--no-install' ? 2 : 1;
    const args = words.slice(start);
    const [executable = '', flag = '', script = ''] = args;
    if (/(?:^|[\\/])tsc(?:\.cmd|\.exe)?$/.test(executable)) args[0] = 'tsc';
    // Classify the script, but retries must still match the original launcher and arguments.
    if (
      /(?:^|[\\/])(?:ba|da|a|z|k)?sh(?:\.exe)?$/i.test(executable) &&
      /^-[a-zA-Z]*c[a-zA-Z]*$/.test(flag)
    ) {
      const nested = parseSteps(script, includePipelines, depth + 1);
      if (!nested.length || flag.includes('n')) return [];
      for (const { text } of nested) steps.push({ text, words });
    } else steps.push({ text: args.join(' '), words });
    words = [];
  }
  return steps;
}

export function informationalCommand(step: string): boolean {
  return /(?:^|\s)(?:--(?:version|help|showConfig|listFilesOnly)|-[hv])(?:\s|$)/.test(step);
}
