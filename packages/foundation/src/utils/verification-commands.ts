import { tokenize } from '../safety/shell-write-detect.js';

/**
 * Simple foreground commands whose successful exit proves every step ran.
 * Only use this projection for classifying receipts. Never execute its output.
 * Keep quoted arguments intact while recognizing real shell operators.
 */
export function verificationCommands(command: string) {
  return parseSteps(command, false);
}

/** Classification only: a pipeline or trailing command cannot prove success. */
export function blockedVerificationCommands(command: string): string[] {
  return parseSteps(command, true).map((step) => step.text);
}

type Step = { text: string; words: string[] };

function parseSteps(command: string, includeMasked: boolean, depth = 0): Step[] {
  const { balanced, tokens } = tokenize(command);
  if (!balanced || depth > 4) return [];
  const steps: Step[] = [];
  const commands: string[][] = [[]];
  for (const token of tokens) {
    if (token.text.startsWith('#')) return [];
    if (token.kind === 'word') commands.at(-1)!.push(token.text);
    else if (
      token.text === '&&' ||
      (includeMasked && ['|', '|&', ';', '||', '\n'].includes(token.text))
    )
      commands.push([]);
    else return [];
  }
  for (const words of commands) {
    if (!words.length) continue;
    let start = 0;
    while (/^\w+=|(?:^|[\\/])env(?:\.exe)?$/i.test(words[start] ?? '')) start++;
    if (words[start] === 'npx') start += words[start + 1] === '--no-install' ? 2 : 1;
    const args = words.slice(start);
    const executable = args[0] ?? '';
    if (executable.startsWith('-')) return [];
    if (/^(?:!|exit|return|exec)(?:\s|$)/.test(executable)) return [];
    if (/(?:^|[\\/])tsc(?:\.cmd|\.exe)?$/.test(executable)) args[0] = 'tsc';
    // Classify the script, but retries must still match the original launcher and arguments.
    let inline = false;
    let index = 1;
    if (/(?:^|[\\/])(?:sh|bash|dash|ash|zsh|ksh)(?:\.exe)?$/i.test(executable)) {
      while (/^[-+]/.test(args[index] ?? '')) {
        const flag = args[index++]!;
        if (flag === '--') break;
        if (flag === '--noprofile' || flag === '--norc') continue;
        if (flag === '-o' && args[index++] === 'pipefail') continue;
        if (!/^-[celux]+$/.test(flag)) return [];
        if (flag.includes('c')) inline = true;
      }
      if (!args[index] || /[$`]/.test(args[index]!)) return [];
    }
    if (inline) {
      const nested = parseSteps(args[index] ?? '', includeMasked, depth + 1);
      if (!nested.length) return [];
      for (const { text } of nested) steps.push({ text, words });
    } else steps.push({ text: args.join(' '), words });
  }
  return steps;
}

export function isPythonTestRunner(step: string): boolean {
  return /^(?:python3?(?: -B)? -m (?:unittest|pytest)|pytest)(?:\s|$)/.test(step);
}

export function informationalCommand(step: string): boolean {
  // Keep the launcher's original spelling for retry identity, including local .bin paths.
  if (/(?:^|[\s\\/])vitest(?:\.cmd|\.exe)? list(?: |$)/i.test(step)) return true;
  if (
    /(?:^|\s)(?:--(?:version|help|showConfig|listFilesOnly|dry-run|listTests|list|collect-only)(?:=\S*)?|-[hV])(?:\s|$)/.test(
      step
    )
  )
    return true;
  // Only these test runners use -v for verbosity here. Keep version probes
  // (e.g. tsc -v, vitest -v) out of the evidence ledger.
  return (
    /(?:^|\s)-v(?:\s|$)/.test(step) && !isPythonTestRunner(step) && !/^go test(?:\s|$)/.test(step)
  );
}
