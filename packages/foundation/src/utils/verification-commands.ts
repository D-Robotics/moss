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

function parseSteps(command: string, includePipelines: boolean) {
  const { balanced, tokens } = tokenize(command);
  if (!balanced) return [];
  const steps: { text: string; words: string[] }[] = [];
  let words: string[] = [];
  const finish = () => {
    let start = 0;
    while (/^\w+=/.test(words[start] ?? '')) start++;
    if (words[start] === 'npx') {
      start++;
      if (words[start] === '--no-install') start++;
    }
    // Classify the executable token before joining: a quoted path can
    // contain spaces, and arguments printed by echo must never count.
    const args = words.slice(start);
    const executable = args[0];
    if (executable && /(?:^|[\\/])tsc(?:\.cmd|\.exe)?$/.test(executable)) {
      args[0] = 'tsc';
    }
    // Keep argument boundaries and the actual launcher for retry matching.
    if (words.length) steps.push({ text: args.join(' '), words });
    words = [];
  };
  for (const token of tokens) {
    if (token.kind === 'word') words.push(token.text);
    else if (
      token.text === '&&' ||
      (includePipelines && (token.text === '|' || token.text === '|&'))
    )
      finish();
    else return [];
  }
  finish();
  return steps;
}

export function informationalCommand(step: string): boolean {
  return /(?:^|\s)(?:--(?:version|help|showConfig|listFilesOnly)|-[hv])(?:\s|$)/.test(step);
}
