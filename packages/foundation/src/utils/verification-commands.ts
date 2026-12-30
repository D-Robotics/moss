import { tokenize } from '../safety/shell-write-detect.js';
import { foregroundCommandOffset } from '../safety/exec-capable-read.js';

/**
 * Only simple foreground commands can prove every step ran. Parse the steps
 * once, propagating a masked exit through nested launchers.
 * Only use this projection for classifying receipts. Never execute its output.
 * Keep quoted arguments intact while recognizing real shell operators.
 */
export function verificationSteps(command: string) {
  const status = { masked: false };
  const parts = parseSteps(command, status);
  return { parts, masked: status.masked || (!!command && !parts.length) };
}

type Step = {
  text: string;
  words: string[];
  identity?: string[][];
  reporter?: 'ctest' | 'unittest' | 'pytest' | 'nodeSelection';
};

/** Inspect runtime flags only. Arguments after a script path or -- belong to the program. */
function selectedNodeTests(args: readonly string[]) {
  let runner = false;
  let selected = false;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith('-') || arg === '--') break;
    const flag = arg.split('=', 1)[0]!;
    if (flag === '--test') runner = true;
    if (
      ['--test-only', '--test-name-pattern', '--test-skip-pattern', '--test-shard'].includes(flag)
    )
      selected = true;
    if (
      !arg.includes('=') &&
      [
        '-r',
        '--require',
        '--import',
        '--loader',
        '--experimental-loader',
        '--test-concurrency',
        '--test-reporter',
        '--test-reporter-destination',
        '--test-name-pattern',
        '--test-skip-pattern',
        '--test-shard',
        '--test-timeout',
      ].includes(flag)
    )
      i++;
  }
  return runner && selected;
}

function requiredReporter(args: readonly string[]): Step['reporter'] {
  const [program, flag, module] = args;
  if (program === 'ctest' || program === 'pytest') return program;
  if (program === 'python' && flag === '-m' && (module === 'unittest' || module === 'pytest'))
    return module;
  if (program === 'node' && selectedNodeTests(args)) return 'nodeSelection';
}

/** Strip interpreter options only for module invocation. Keep the original words for retries. */
function pythonModule(args: readonly string[]) {
  let index = 1;
  while (index < args.length) {
    const option = args[index++]!;
    if (option === '-m') return ['python', '-m', ...args.slice(index)];
    if (option === '-W' || option === '-X' || option === '--check-hash-based-pycs') index++;
    else if (!/^-(?:[bBdEiIOPqRsStuvx]+|[WX].+)$/.test(option)) break;
  }
}

function parseSteps(command: string, status: { masked: boolean }, depth = 0): Step[] {
  const { balanced, tokens } = tokenize(command);
  if (!balanced || depth > 4) return [];
  const steps: Step[] = [];
  const commands: string[][] = [[]];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    // An opaque suffix cannot certify execution or erase a preceding check.
    if (token.text.startsWith('#')) {
      status.masked = true;
      break;
    }
    if (token.kind === 'word') commands.at(-1)!.push(token.text);
    else if (/^(?:\d*|&)>(?:>|\|)?$/.test(token.text)) {
      // An output target is not a test argument. Only the non-certifying
      // projection may discard it, never the foreground success path.
      status.masked = true;
      if (tokens[++i]?.kind !== 'word') return [];
    } else if (['&&', '|', '|&', ';', '||', '\n'].includes(token.text)) {
      if (token.text !== '&&') status.masked = true;
      commands.push([]);
    } else return [];
  }
  for (const words of commands) {
    if (!words.length) continue;
    let start = 0;
    while (start < words.length) {
      const head = words[start]!;
      if (/^\w+=|(?:^|[\\/])env(?:\.exe)?$/i.test(head)) start++;
      else if (
        /(?:^|[\\/])cmake(?:\.exe)?$/i.test(head) &&
        words[start + 1] === '-E' &&
        ['env', 'time', 'chdir'].includes(words[start + 2] ?? '')
      )
        start += words[start + 2] === 'chdir' ? 4 : 3;
      else {
        const child = foregroundCommandOffset(words, start);
        if (child === start) break;
        start = child;
      }
    }
    if (words[start] === 'npx') start += words[start + 1] === '--no-install' ? 2 : 1;
    const args = words.slice(start);
    const executable = args[0] ?? '';
    if (executable.startsWith('-')) return [];
    if (/^(?:!|exit|return|exec)(?:\s|$)/.test(executable)) {
      status.masked = true;
      break;
    }
    if (/(?:^|[\\/])tsc(?:\.cmd|\.exe)?$/.test(executable)) args[0] = 'tsc';
    if (/(?:^|[\\/])ctest(?:\.exe)?$/i.test(executable)) args[0] = 'ctest';
    if (/(?:^|[\\/])pytest(?:\.exe)?$/i.test(executable)) args[0] = 'pytest';
    if (/(?:^|[\\/])node(?:\.exe)?$/i.test(executable)) args[0] = 'node';
    if (/(?:^|[\\/])python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(executable)) {
      const module = pythonModule(args);
      if (module) {
        steps.push({ text: module.join(' '), words, reporter: requiredReporter(module) });
        continue;
      }
    }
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
      const nested = parseSteps(args[index] ?? '', status, depth + 1);
      if (!nested.length) return [];
      // Keep the launcher and its environment without the obscuring tail.
      // A direct bash -lc retry can match, a bare command cannot.
      const launcher = [...words.slice(0, start + index), ...words.slice(start + index + 1)];
      for (const step of nested)
        steps.push({
          ...step,
          words,
          identity: [launcher, ...(step.identity ?? [step.words])],
        });
    } else steps.push({ text: args.join(' '), words, reporter: requiredReporter(args) });
  }
  return steps;
}

export function informationalCommand({ text: step, reporter }: Step): boolean {
  // CTest uses -V for verbosity and -N for discovery without execution.
  if (/^ctest(?: |$)/.test(step))
    return / (?:-N|--show-only(?:=\S+)?|--list-presets|--print-labels|--version|--help(?:-\S+)?|-h)(?: |$)/.test(
      step
    );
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
  return /(?:^|\s)-v(?:\s|$)/.test(step) && !reporter && !/^go test(?:\s|$)/.test(step);
}
