import { tokenize } from '../safety/shell-write-detect.js';

/**
 * Simple foreground commands whose successful exit proves every step ran.
 * Only use this projection for classifying receipts. Never execute its output.
 * Keep quoted arguments intact while recognizing real shell operators.
 */
export function verificationCommands(command: string): string[] {
  const { balanced, tokens } = tokenize(command);
  if (!balanced) return [];
  const steps: string[] = [];
  let words: string[] = [];
  const finish = () => {
    const step = words.join(' ').replace(/^(?:\w+=\S+\s+)*(?:npx\s+(?:--no-install\s+)?)?/, '');
    if (step) steps.push(step);
    words = [];
  };
  for (const token of tokens) {
    if (token.kind === 'word') words.push(token.text);
    else if (token.text === '&&') finish();
    else return [];
  }
  finish();
  return steps;
}

export function informationalCommand(step: string): boolean {
  return /(?:^|\s)(?:--(?:version|help|showConfig|listFilesOnly)|-[hv])(?:\s|$)/.test(step);
}
