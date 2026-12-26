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
  const commands: string[][] = [[]];
  for (const token of tokens) {
    if (token.kind === 'word') commands.at(-1)!.push(token.text);
    else if (token.text === '&&' || (includePipelines && ['|', '|&'].includes(token.text)))
      commands.push([]);
    else return [];
  }
  for (const words of commands) {
    if (!words.length) continue;
    let start = 0;
    while (/^(?:\w+=|(?:\/usr\/bin\/)?env$)/.test(words[start] ?? '')) start++;
    if (words[start] === 'npx') start += words[start + 1] === '--no-install' ? 2 : 1;
    const args = words.slice(start);
    const executable = args[0] ?? '';
    if (/^(?:!|exit|return|exec)(?:\s|$)/.test(executable)) return [];
    if (/(?:^|[\\/])tsc(?:\.cmd|\.exe)?$/.test(executable)) args[0] = 'tsc';
    // Classify the script, but retries must still match the original launcher and arguments.
    let script: string | undefined;
    if (/(?:^|[\\/])(?:sh|bash|dash|ash|zsh|ksh)(?:\.exe)?$/i.test(executable)) {
      for (let i = 1; i < args.length; i++) {
        const flag = args[i]!;
        if (!flag.startsWith('-') || flag === '--') break;
        if (/^-[a-zA-Z]*n/.test(flag)) return [];
        if (/^-[a-zA-Z]*c/.test(flag)) {
          script = args[i + 1] ?? '';
          break;
        }
        if (flag === '-o' || flag === '-O') i++;
      }
    }
    if (script !== undefined) {
      const nested = parseSteps(script, includePipelines, depth + 1);
      if (!nested.length) return [];
      for (const { text } of nested) steps.push({ text, words });
    } else steps.push({ text: args.join(' '), words });
  }
  return steps;
}

export function informationalCommand(step: string): boolean {
  return /(?:^|\s)(?:--(?:version|help|showConfig|listFilesOnly)|-[hv])(?:\s|$)/.test(step);
}
