import { shellScriptSections, tokenize } from '../safety/shell-write-detect.js';
import { foregroundCommandOffset } from '../safety/exec-capable-read.js';

/**
 * Only simple foreground commands can prove every step ran. Parse the steps
 * once, propagating a masked exit through nested launchers.
 * Only use this projection for classifying receipts. Never execute its output.
 * Keep quoted arguments intact while recognizing real shell operators.
 */
export function verificationSteps(command: string) {
  const status = { masked: false };
  const [head, source, trailing] = shellScriptSections(command);
  const stdin = source?.program && source.text.trim() && !head!.output && !trailing;
  const parts = parseSteps(
    stdin ? head!.text.slice(0, head!.text.lastIndexOf('<<')).trim() : command,
    status
  );
  if (stdin) {
    // Only a direct program read from stdin. Flags may select eval, help or syntax-only modes.
    const [step, extra] = parts;
    if (step && !extra && (step.words.length === 1 || step.words[1] === '-'))
      step.identity = [step.words, [source.text]];
    else status.masked = true;
  }
  return { parts, masked: status.masked || (!!command && !parts.length) };
}

type Step = {
  text: string;
  optional?: number;
  words: string[];
  identity?: string[][];
  reporter?: 'ctest' | 'unittest' | 'pytest' | 'nodeSelection' | 'npm' | 'go' | 'cargo' | 'auto';
};

const FILTER_ARGUMENTS = new Set(['--test-name-pattern', '--test-skip-pattern', '--test-shard']);
const NODE_ARGUMENTS = new Set([
  ...FILTER_ARGUMENTS,
  '-r',
  '--require',
  '--import',
  '--loader',
  '--experimental-loader',
  '--test-concurrency',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-timeout',
]);
const PACKAGE_ARGUMENTS = new Set(['--workspace', '-w', '--prefix', '--dir', '-C', '--filter']);

/** Direct and forwarded Node selections require case-level evidence. */
function jsReporter(args: readonly string[]): Step['reporter'] {
  const node = args[0] === 'node';
  const options = node ? NODE_ARGUMENTS : PACKAGE_ARGUMENTS;
  const selected = args.some(
    (arg) => arg === '--test-only' || FILTER_ARGUMENTS.has(arg.split('=', 1)[0]!)
  );
  const reporter = selected ? 'nodeSelection' : 'npm';
  let run = false;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') return;
    if (node && arg === '--test') return reporter;
    if (arg.startsWith('-')) {
      if (options.has(arg)) i++;
      continue;
    }
    if (node) return;
    if (!run && (arg === 'run' || arg === 'run-script')) {
      run = true;
      continue;
    }
    if (args[0] === 'npm' && arg === 't') return reporter;
    return /^(?:[\w-]+:)*(?:test|verify)(?::[\w-]+)*$/.test(arg) ? reporter : undefined;
  }
}

function requiredReporter(args: readonly string[]): Step['reporter'] {
  const [program, flag, module] = args;
  if (program === 'ctest' || program === 'pytest') return program;
  if (program === 'python' && flag === '-m' && (module === 'unittest' || module === 'pytest'))
    return module;
  if (program && ['node', 'npm', 'yarn', 'pnpm', 'bun'].includes(program)) return jsReporter(args);
  if ((program === 'go' || program === 'cargo') && flag === 'test') return program;
  if (program && ['vitest', 'jest', 'mocha'].includes(program)) return 'auto';
  if (program && ['make', 'mvn', 'gradle', 'playwright'].includes(program) && flag === 'test')
    return 'auto';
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
    const runner =
      /(?:^|[\\/])(ctest|pytest|node|npm|yarn|pnpm|bun|vitest|jest|mocha|go|cargo|make|mvn|gradle|playwright)(?:\.exe|\.cmd)?$/i.exec(
        executable
      );
    if (runner) args[0] = runner[1]!.toLowerCase();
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
    } else {
      const reporter = requiredReporter(args);
      const end = args.indexOf('--');
      const option = args.findIndex((arg) => arg === '--if-present' || arg === '--if-present=true');
      const optional =
        ['npm', 'yarn', 'pnpm', 'bun'].includes(args[0]!) &&
        option > 0 &&
        (end < 0 || option < end);
      if (optional) args.splice(option, 1);
      steps.push({
        text: args.join(' '),
        words,
        reporter,
        ...(optional && { optional: start + option }),
      });
    }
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
  return (
    /(?:^|\s)-v(?:\s|$)/.test(step) &&
    reporter !== 'pytest' &&
    reporter !== 'unittest' &&
    reporter !== 'go' &&
    reporter !== 'cargo'
  );
}
