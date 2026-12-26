import fs from 'node:fs/promises';
import path from 'node:path';
import { spillToolOutput, SPILL_MAX_BYTES } from '@rdk-moss/context/tool-output-spill.js';
import { presentToolOutput } from '@rdk-moss/foundation/safety/tool-output-redact.js';
import { captureAcceptanceInputs, UNSTABLE_INPUTS } from '@rdk-moss/core/task/acceptance-inputs.js';
import type { ToolContext } from '@rdk-moss/core/tools/tool-types.js';
import { errorMessage, ErrorCode, isMossError } from '@rdk-moss/foundation/errors.js';
import {
  ProcessError,
  runProcess,
  withCommandPolicy,
} from '@rdk-moss/foundation/utils/run-process.js';
import {
  UNITTEST_IMPORT,
  pythonBin,
  pythonTestLayout,
  pytestCommand,
  unittestDiscoverArgs,
} from '@rdk-moss/foundation/utils/python-test-layout.js';
import {
  informationalCommand,
  verificationCommands,
} from '@rdk-moss/foundation/utils/verification-commands.js';
import { pathExists } from '@rdk-moss/foundation/utils/workspace-paths.js';

export interface TestResult {
  testFiles?: number;
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  durationMs: number;
  failures: Array<{ name: string; message: string }>;
  rawOutput: string;
}

export interface PlannedTestRun {
  run: string[];
  skipped: string[];
}

interface SuiteOutcome {
  testInputVersion?: string;
  /** A tool error without an observed test failure cannot prove tests_pass == false. */
  unmeasured?: boolean;
  text: string;
  status: 'passed' | 'failed' | 'blocked';
}

interface Runner {
  cmd: () => string;
  detect: (root: string) => boolean | Promise<boolean>;
  /** Zero passed and zero failed is `no tests`, not an unknown exit 0. */
  emptyNone?: boolean;
  alone?: boolean;
  parse: (output: string, result: TestResult) => boolean;
}

interface DirectSpawn {
  cmd: string;
  args: string[];
}

interface RunPlan {
  commands: string[];
  skipped: string[];
  env: Record<string, string>;
  direct: DirectSpawn | null;
}

type Plan = { message: string } | RunPlan;

const childEnv = (): Record<string, string> => ({ ...process.env }) as Record<string, string>;

function readText(filePath: string): Promise<string | null> {
  return fs.readFile(filePath, 'utf8').then(
    (value) => value,
    () => null
  );
}

export async function readPackageScripts(
  workspaceDir: string
): Promise<Record<string, string> | null> {
  try {
    const raw = await fs.readFile(path.join(workspaceDir, 'package.json'), 'utf8');
    const parsed = JSON.parse(raw) as { scripts?: Record<string, unknown> };
    if (!parsed.scripts || typeof parsed.scripts !== 'object') return {};
    return Object.fromEntries(
      Object.entries(parsed.scripts).filter(
        (entry): entry is [string, string] =>
          typeof entry[1] === 'string' && entry[1].trim().length > 0
      )
    );
  } catch {
    return null;
  }
}

function blank(output: string): TestResult {
  return {
    total: 0,
    passed: 0,
    failed: 0,
    skipped: 0,
    durationMs: 0,
    failures: [],
    rawOutput: output,
  };
}

const labeled = (line: string, label: string): number =>
  Number(line.match(new RegExp(`(\\d+)\\s+${label}\\b`, 'i'))?.[1] ?? 0);

function sumMatches(output: string, pattern: RegExp): number {
  let sum = 0;
  for (const match of output.matchAll(pattern)) sum += Number(match[1]) || 0;
  return sum;
}

const take = (result: TestResult, next: TestResult): boolean => {
  next.rawOutput = result.rawOutput;
  Object.assign(result, next);
  return true;
};

function noExecuted(result: TestResult): boolean {
  return (
    result.failed === 0 &&
    result.passed === 0 &&
    (result.total === 0 || result.skipped >= result.total)
  );
}

function parseNode(output: string, result: TestResult): boolean {
  const tests = [...output.matchAll(/(?:ℹ|#)\s*tests\s+(\d+)/g)];
  const next = blank(output);
  next.passed = sumMatches(output, /(?:ℹ|#)\s*pass\s+(\d+)/g);
  next.failed = sumMatches(output, /(?:ℹ|#)\s*fail\s+(\d+)/g);
  next.skipped = sumMatches(output, /(?:ℹ|#)\s*skipped\s+(\d+)/g);
  next.durationMs = sumMatches(output, /(?:ℹ|#)\s*duration_ms\s+([\d.]+)/g);
  next.total = tests.reduce((sum, match) => sum + Number(match[1]), 0);
  const files = output.match(/\[test\]\s+passed\s+(\d+)\s+file/);
  if (
    tests.length === 0 &&
    !files &&
    next.passed === 0 &&
    next.failed === 0 &&
    !/^(?:ℹ|#)\s+pass\s+0\s*$/m.test(output)
  )
    return false;
  if (files) {
    next.testFiles = parseInt(files[1] ?? '0', 10);
    if (tests.length === 0) {
      next.total = next.testFiles;
      next.passed = next.testFiles;
      next.failed = 0;
    }
  }
  if (next.total === 0 && (next.passed > 0 || next.failed > 0 || next.skipped > 0)) {
    next.total = next.passed + next.failed + next.skipped;
  }
  collectFailures(output, next);
  return take(result, next);
}

const JS_LINES: ReadonlyArray<{ re: RegExp; paren: boolean }> = [
  { re: /^Tests:\s+(.+)$/gim, paren: false },
  { re: /^[ \t]*Tests[ \t]+(\d.*)$/gim, paren: true },
];

function parseJs(output: string, result: TestResult): boolean {
  const next = blank(output);
  for (const row of JS_LINES) {
    row.re.lastIndex = 0;
    const hit = [...output.matchAll(row.re)].find((match) =>
      row.paren ? /\(\d+\)/.test(match[1] ?? '') : /total/i.test(match[1] ?? '')
    );
    if (!hit) continue;
    const line = hit[1] ?? '';
    next.failed = labeled(line, 'failed');
    next.passed = labeled(line, 'passed');
    next.skipped = labeled(line, 'skipped') + labeled(line, 'pending') + labeled(line, 'todo');
    const paren = line.match(/\((\d+)\)/);
    next.total =
      row.paren && paren
        ? Number(paren[1])
        : labeled(line, 'total') || next.passed + next.failed + next.skipped;
    return take(result, next);
  }
  const passing = output.match(/(\d+)\s+passing\b/);
  const failing = output.match(/(\d+)\s+failing\b/);
  if (!passing && !failing) return false;
  next.passed = passing ? Number(passing[1]) : 0;
  next.failed = failing ? Number(failing[1]) : 0;
  next.total = next.passed + next.failed;
  return take(result, next);
}

const parseNpm = (output: string, result: TestResult): boolean =>
  parseNode(output, result) || parseJs(output, result);

function parseUnittest(output: string, result: TestResult): boolean {
  const ran = output.match(/Ran (\d+) tests? in ([\d.]+)s/);
  if (!ran) return false;
  const next = blank(output);
  next.total = Number(ran[1]);
  next.durationMs = Math.round(Number(ran[2]) * 1000);
  const failedLine = output.match(/FAILED \(([^)]+)\)/);
  const okLine = output.match(/^OK(?:\s+\(([^)]+)\))?$/m);
  if (failedLine) {
    const body = failedLine[1] ?? '';
    const count = (label: string): number =>
      Number(new RegExp(`${label}=(\\d+)`).exec(body)?.[1] ?? 0);
    next.skipped = count('skipped');
    const rawFailed = count('failures') + count('errors') + count('unexpected successes');
    next.failed = rawFailed;
    next.passed = Math.max(0, next.total - next.skipped - next.failed);
  } else if (okLine) {
    next.skipped = Number(okLine[1]?.match(/skipped=(\d+)/)?.[1] ?? 0);
    next.passed = Math.max(0, next.total - next.skipped);
    next.failed = 0;
  } else if (/NO TESTS RAN/i.test(output)) {
    next.passed = 0;
    next.failed = 0;
  } else {
    return false;
  }
  for (const match of output.matchAll(/^(?:FAIL|ERROR|UNEXPECTED SUCCESS):\s+(.+)$/gm)) {
    const name = (match[1] ?? '').trim().slice(0, 200);
    if (name) next.failures.push({ name, message: 'failed' });
  }
  return take(result, next);
}

function parsePytest(output: string, result: TestResult): boolean {
  const lines = output.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? '';
    if (/test result:/i.test(line) || !/\bin\s+[\d.]+s\b/.test(line)) continue;
    if (!/\b(?:xfailed|passed|failed|errors?|skipped|no tests ran)\b/i.test(line)) continue;
    const next = blank(output);
    if (!/no tests ran/i.test(line)) {
      const errors = labeled(line, 'errors?');
      next.passed = labeled(line, 'passed') + labeled(line, 'xfailed');
      next.failed = labeled(line, 'failed') + errors;
      next.skipped = labeled(line, 'skipped');
      next.total = next.passed + next.failed + next.skipped;
      const duration = line.match(/\bin\s+([\d.]+)s\b/);
      if (duration) next.durationMs = Math.round(Number(duration[1]) * 1000);
    }
    return take(result, next);
  }
  return false;
}

function parseGo(output: string, result: TestResult): boolean {
  const next = blank(output);
  const failedPkg = new Set<string>();
  let saw = false;
  for (const line of output.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let event: { Action?: unknown; Test?: unknown; Package?: unknown };
    try {
      event = JSON.parse(trimmed) as { Action?: unknown; Test?: unknown; Package?: unknown };
    } catch {
      continue;
    }
    const testName = typeof event.Test === 'string' ? event.Test : '';
    const pkg = typeof event.Package === 'string' ? event.Package : '';
    if (testName) {
      if (event.Action === 'pass') next.passed += 1;
      else if (event.Action === 'fail') next.failed += 1;
      else if (event.Action === 'skip') next.skipped += 1;
      else continue;
      if (event.Action === 'fail' && pkg) failedPkg.add(pkg);
      saw = true;
      continue;
    }
    // Package result follows its tests. Skip when a test in that package already
    // failed; still count a package with no Test (build, TestMain, panic).
    if (event.Action === 'fail' && !(pkg && failedPkg.has(pkg))) {
      next.failed += 1;
      if (pkg) next.failures.push({ name: pkg, message: 'package failed' });
      saw = true;
    }
  }
  if (saw) {
    next.total = next.passed + next.failed + next.skipped;
    return take(result, next);
  }
  return parseGoPlain(output, result);
}

/** `go test` without `-json`: `ok` / `FAIL` package lines, plus `--- FAIL` names. */
function parseGoPlain(output: string, result: TestResult): boolean {
  const next = blank(output);
  const tests: string[] = [];
  let saw = false;
  for (const raw of output.split('\n')) {
    const line = raw.trim();
    const named = line.match(/^--- FAIL:\s+(\S+)/);
    if (named?.[1]) {
      tests.push(named[1]);
      saw = true;
      continue;
    }
    const pkg = line.match(/^(ok|FAIL)\s+(\S+)/);
    if (!pkg?.[2]) continue;
    saw = true;
    if (pkg[1] === 'ok') next.passed += 1;
    else {
      next.failed += 1;
      next.failures.push({ name: pkg[2], message: 'package failed' });
    }
  }
  if (!saw) return /\[no test files\]/.test(output) ? take(result, next) : false;
  if (next.failed === 0 && tests.length > 0) next.failed = tests.length;
  for (const name of tests) next.failures.push({ name, message: 'failed' });
  next.total = next.passed + next.failed + next.skipped;
  return take(result, next);
}

function parseCargo(output: string, result: TestResult): boolean {
  const matches = [
    ...output.matchAll(/test result:.*?(\d+)\s+passed;\s*(\d+)\s+failed;\s*(\d+)\s+ignored/g),
  ];
  if (matches.length === 0) return false;
  const next = blank(output);
  for (const match of matches) {
    next.passed += Number(match[1]);
    next.failed += Number(match[2]);
    next.skipped += Number(match[3]);
  }
  next.total = next.passed + next.failed + next.skipped;
  return take(result, next);
}

function unittestCommand(root: string): string {
  return `${pythonBin()} -m unittest discover ${unittestDiscoverArgs(root)}`;
}

function pytestMissing(text: string): boolean {
  return (
    /No module named ['"]?pytest\b/i.test(text) ||
    /\bpytest\b[^\n]{0,48}\b(?:command not found|not found|not recognized)\b/i.test(text) ||
    /\b(?:command not found|not found|not recognized)\b[^\n]{0,48}\bpytest\b/i.test(text)
  );
}

function programName(command: string): string {
  const token = command.trim().split(/\s+/)[0] ?? 'command';
  const base = token.split(/[/\\]/).pop() ?? token;
  return base || 'command';
}

/** Name of a runner binary the shell or spawn could not find. */
function missingBinaryName(text: string): string | null {
  const patterns = [
    /(?:^|[\n])[^\n]*?:\s*([A-Za-z0-9_.+-]+):\s*(?:command )?not found\b/,
    /'([A-Za-z0-9_.+-]+)' is not recognized as an internal or external command/i,
    /\bspawn(?:Sync)?\s+([A-Za-z0-9_.+-]+)\s+ENOENT\b/,
  ];
  for (const pattern of patterns) {
    const name = pattern.exec(text)?.[1];
    if (!name || name === 'sh' || name === 'bash' || name === 'dash') continue;
    return name;
  }
  return null;
}

/**
 * Missing runner binaries are not a failed suite. Exit 127, spawn ENOENT, and
 * the Windows "not recognized" line are the same outcome pytest already
 * reports: `not run`, with `<program> not installed`.
 */
function missingRunnerHint(command: string, exitCode: number, text: string): string | null {
  if (/\bpytest\b/.test(command) && pytestMissing(text)) return 'pytest not installed';
  const enoent = /\bspawn(?:Sync)?\s+([A-Za-z0-9_.+-]+)\s+ENOENT\b/.exec(text)?.[1];
  if (enoent) return `${enoent} not installed`;
  const unrecognized =
    /'([A-Za-z0-9_.+-]+)' is not recognized as an internal or external command/i.exec(text)?.[1];
  if (unrecognized) return `${unrecognized} not installed`;
  if (exitCode !== 127) return null;
  return `${missingBinaryName(text) ?? programName(command)} not installed`;
}

function notRunText(command: string, hint: string): string {
  return `Test Results: not run\nCommand: ${command}\n${hint}\ntests_pass=false`;
}

async function exitsZero(
  ctx: ToolContext,
  cmd: string,
  args: string[],
  timeout: number
): Promise<boolean> {
  if (timeout <= 0 || ctx.abortSignal?.aborted) return false;
  try {
    if (ctx.executionAdapter) {
      const result = await ctx.executionAdapter.execute({
        purpose: 'test-discovery',
        command: [cmd, ...args].join(' '),
        workspaceDir: ctx.workspaceDir,
        timeoutMs: timeout,
        signal: ctx.abortSignal,
      });
      return result.exitCode === 0 && !result.timedOut;
    }
    const result = await runProcess(cmd, {
      args,
      timeout,
      signal: ctx.abortSignal,
      env: childEnv(),
      cwd: ctx.workspaceDir,
      maxBuffer: 1024 * 1024,
    });
    return (result.exitCode ?? 1) === 0;
  } catch (err) {
    if (ctx.abortSignal?.aborted || (isMossError(err) && err.code === ErrorCode.TOOL_NOT_ALLOWED))
      throw err;
    return false;
  }
}

/** `python -m pytest --version` inside the call budget. A pytest binary on PATH is not enough. */
async function pytestImportable(ctx: ToolContext, deadline: number): Promise<boolean> {
  const left = deadline - Date.now();
  if (left <= 0 || ctx.abortSignal?.aborted) return false;
  return exitsZero(ctx, pythonBin(), ['-m', 'pytest', '--version'], Math.min(left, 1500));
}

const RUNNERS: readonly Runner[] = [
  { cmd: () => pytestCommand(), detect: () => false, emptyNone: true, parse: parsePytest },
  {
    cmd: () => 'npm test --silent',
    detect: async (root) => Boolean((await readPackageScripts(root))?.test),
    parse: parseNpm,
  },
  {
    cmd: () => 'go test -json ./...',
    detect: (root) => pathExists(path.join(root, 'go.mod')),
    emptyNone: true,
    parse: parseGo,
  },
  {
    cmd: () => 'cargo test',
    detect: (root) => pathExists(path.join(root, 'Cargo.toml')),
    emptyNone: true,
    parse: parseCargo,
  },
  {
    cmd: () => 'make test',
    detect: async (root) => /^test\s*:/m.test((await readText(path.join(root, 'Makefile'))) ?? ''),
    alone: true,
    parse: () => false,
  },
];

export async function planTestRunners(
  root: string,
  confirmLoosePytest?: () => Promise<boolean>
): Promise<PlannedTestRun> {
  const run: string[] = [];
  const skipped: string[] = [];
  const pytestCmd = pytestCommand();
  const layout = pythonTestLayout(root);
  if (layout === 'pytest' || layout === 'loose' || layout === 'unittest') {
    const pytestReady =
      layout === 'pytest' || (confirmLoosePytest ? await confirmLoosePytest() : false);
    if (layout === 'pytest' || pytestReady) run.push(pytestCmd);
    else if (layout === 'unittest') run.push(unittestCommand(root));
    else skipped.push(`${pytestCmd} (pytest not installed)`);
  }
  let make: string | null = null;
  for (const row of RUNNERS) {
    if (!(await row.detect(root))) continue;
    const command = row.cmd();
    if (row.alone) make = command;
    else run.push(command);
  }
  if (make && run.length === 0) return { run: [make], skipped };
  if (make) skipped.push(make);
  return { run, skipped };
}

function matchOutput(
  command: string,
  output: string
): { emptyNone: boolean; result: TestResult } | null {
  const result = blank(output);
  const trimmed = command.trim();
  const hit = (parse: Runner['parse'], emptyNone = false) =>
    parse(output, result) ? { emptyNone, result } : null;
  if (/\bunittest\b/.test(trimmed)) return hit(parseUnittest, true);
  if (/\bpytest\b/.test(trimmed)) return hit(parsePytest, true);
  if (/\bgo\s+test\b/.test(trimmed)) return hit(parseGo, true);
  if (/\bcargo\s+test\b/.test(trimmed)) return hit(parseCargo, true);
  if (/^npm\b/.test(trimmed)) return hit(parseNpm);
  return (
    hit(parseUnittest, true) ??
    hit(parsePytest, true) ??
    hit(parseNpm) ??
    hit(parseGo, true) ??
    hit(parseCargo, true)
  );
}

export function formatFailures(failures: TestResult['failures'], limit: number): string {
  if (failures.length === 0) return '';
  let out = '\nFailures:\n';
  for (const failure of failures.slice(0, limit)) {
    out += `  • ${failure.name}`;
    if (failure.message) out += ` — ${failure.message}`;
    out += '\n';
  }
  if (failures.length > limit) out += `  ... and ${failures.length - limit} more\n`;
  return out;
}

function formatCounts(
  result: TestResult,
  command: string,
  pass: boolean,
  timedOut: boolean,
  exitCode: number
): string {
  const empty = noExecuted(result);
  const status = pass
    ? '✅ ALL PASSED'
    : timedOut
      ? '❌ timed out'
      : result.failed > 0
        ? `❌ ${result.failed} FAILED`
        : empty
          ? '⚠️ NO TESTS EXECUTED'
          : `❌ exit ${exitCode}`;
  let output = `Test Results: ${status}\nCommand: ${command}\n`;
  output += `tests_pass=${pass ? 'true' : 'false'}\n`;
  if (result.testFiles !== undefined) output += `Test files: ${result.testFiles} passed\n`;
  output += `Tests: ${result.total} total, ${result.passed} passed, ${result.failed} failed, ${result.skipped} skipped\n`;
  output += `Duration: ${result.durationMs}ms\n`;
  output += formatFailures(result.failures, 20);
  if (result.failed > 0 && result.rawOutput.trim()) {
    output += `\nFailure output:\n${result.rawOutput.trim().slice(-4000)}\n`;
  }
  if (!pass && !empty) {
    output +=
      '\nNext step: fix the failing tests (minimal surgical edits), then re-run `run_tests`. ' +
      'Do not report done while tests are red.\n';
  } else if (empty && !timedOut) {
    output +=
      '\nNext step: no tests actually ran (empty suite, all skipped, or unparsed output). ' +
      'Run a real suite or pass an explicit command — do not treat this as green verification.\n';
  }
  return output;
}

function emptyReport(output: string) {
  return (
    /^\s*No test(?:s| files) found\b/im.test(output) ||
    output.includes(
      'node:test run() is being called recursively within a test file. skipping running files.'
    )
  );
}

function reportPassed(result: TestResult) {
  return result.failed === 0 && result.passed > 0;
}

/** Interpret a reporter summary only. Callers must still verify command identity and exit. */
export function testReportStatus(command: string, output: string): 'passed' | 'failed' | undefined {
  if (emptyReport(output)) return 'failed';
  const matched = matchOutput(command, output);
  if (matched) return reportPassed(matched.result) ? 'passed' : 'failed';
}

export function judgeTestRun(
  command: string,
  exitCode: number,
  output: string,
  timedOut = false,
  spawnError?: string
): SuiteOutcome {
  const blob = `${output}\n${spawnError ?? ''}`;
  if (exitCode === 0 && emptyReport(output)) {
    return { status: 'failed', unmeasured: true, text: notRunText(command, 'no tests ran') };
  }
  if (!timedOut && (exitCode === 126 || exitCode === 127)) {
    return {
      status: 'blocked',
      text: notRunText(command, missingRunnerHint(command, exitCode, blob) || `exit ${exitCode}`),
    };
  }
  if (!timedOut) {
    const hint = missingRunnerHint(command, exitCode, blob);
    const parsed = hint ? matchOutput(command, output) : null;
    if (hint && !parsed) return { status: 'blocked', text: notRunText(command, hint) };
  }
  const matched = matchOutput(command, output);
  if (!matched) {
    if (timedOut) {
      const body = output.trim();
      const shown = body ? `\n\nOutput:\n${body.slice(0, 2000)}\n` : '\n';
      return {
        status: 'failed',
        unmeasured: true,
        text: `Test Results: ❌ timed out\nCommand: ${command}${shown}tests_pass=false`,
      };
    }
    if (exitCode === 0) {
      // Custom reporters still have an exit status. Keep a short output tail
      // so verification does not require running the same command twice.
      return {
        status: 'passed',
        text: [
          'Test Results: ✅ exit 0 (pass/fail counts could not be parsed)',
          `Command: ${command}`,
          'tests_pass=true',
          'The command exited 0, so this is recorded as a passing run.',
          output
            ? `Output:\n${output.length > 500 ? '…' : ''}${output.slice(-500)}`
            : '(no output)',
        ].join('\n'),
      };
    }
    const why = spawnError ?? `exit ${exitCode}`;
    const body = output.trim();
    if (!spawnError) {
      // The command ran and failed; "failed to run" sent the model off to
      // debug the invocation instead of the failing test.
      return {
        status: 'failed',
        text:
          `Test Results: ❌ exit ${exitCode}\nCommand: ${command}\n` +
          (body ? `\nOutput:\n${body.slice(0, 2000)}\n` : '(no output)\n') +
          'tests_pass=false',
      };
    }
    // `why` already carries the reason when the process never started, so
    // repeating it under "Output" only doubled the same sentence.
    const detail = body && body !== why ? `\n\nOutput:\n${body.slice(0, 2000)}` : '';
    return {
      status: 'failed',
      unmeasured: true,
      text: `Test command failed to run: ${why}${detail}\nCommand: ${command}\ntests_pass=false`,
    };
  }
  if (
    !timedOut &&
    matched.emptyNone &&
    matched.result.passed === 0 &&
    matched.result.failed === 0
  ) {
    return {
      status: 'failed',
      unmeasured: true,
      text: `Test Results:\nCommand: ${command}\nno tests\ntests_pass=false`,
    };
  }
  const pass = !timedOut && exitCode === 0 && reportPassed(matched.result);
  return {
    status: pass ? 'passed' : 'failed',
    unmeasured: timedOut || !!spawnError || noExecuted(matched.result),
    text: formatCounts(matched.result, command, pass, timedOut, exitCode),
  };
}

function collectFailures(output: string, result: TestResult): void {
  const seen = new Set<string>();
  // Node repeats failures below a section header. Keep diagnostics local to each case.
  const patterns = [/✖\s+(.+)/g, /not ok\s+\d+\s+-\s+(.+)/g];
  for (const re of patterns) {
    for (const match of output.matchAll(re)) {
      const raw = (match[1] ?? '').trim();
      if (!raw || raw.endsWith(':')) continue;
      // Node appends the duration: "✖ adds (1.5ms)".
      const name = raw.replace(/\s+\(\d+(?:\.\d+)?\s*ms\)$/, '').slice(0, 200);
      const at = match.index + match[0].length;
      const context =
        output
          .slice(at, at + 4096)
          .split(/\r?\n[ \t]*(?:\.\.\.|# Subtest:|(?:not )?ok \d+|✖)/, 1)[0] ?? '';
      const details = [...context.matchAll(/^[ \t]+(location|expected|actual):[ \t]+(.+)$/gm)]
        .slice(0, 3)
        .map(([, key, value]) => `${key}: ${value?.trim().slice(0, 160)}`);
      const message =
        details.join(' · ') ||
        (context.match(/(?:AssertionError|Error):[ \t]*(.+)/)?.[1] ?? '').trim().slice(0, 300);
      const key = name + message;
      if (seen.has(key)) continue;
      seen.add(key);
      result.failures.push({ name, message });
    }
  }
}

const shellOf = (): string =>
  process.platform === 'win32' ? process.env.COMSPEC || 'cmd.exe' : '/bin/sh';

async function spawnOne(
  ctx: ToolContext,
  command: string,
  timeoutMs: number,
  env: Record<string, string>,
  direct: DirectSpawn | null
) {
  function report(...args: Parameters<typeof judgeTestRun>) {
    const outcome = judgeTestRun(...args);
    const raw = args[2];
    if (
      outcome.status !== 'failed' ||
      raw.length <= 2000 ||
      Buffer.byteLength(raw) > SPILL_MAX_BYTES ||
      outcome.text.includes(raw)
    )
      return outcome;
    const workspaceDir = ctx.workspaceDir;
    const text = presentToolOutput({
      toolName: 'exec',
      input: { command },
      text: raw,
      workspaceDir,
    });
    const file = spillToolOutput({ workspaceDir, toolName: 'run_tests', text });
    if (file) outcome.text = outcome.text.replace('\n', `\nFailure log: ${file}\n`);
    return outcome;
  }
  const args = direct
    ? direct.args
    : process.platform === 'win32'
      ? ['/d', '/s', '/c', `"${command}"`]
      : ['-c', command];
  try {
    const result = ctx.executionAdapter
      ? await ctx.executionAdapter.execute({
          purpose: 'test',
          command,
          workspaceDir: ctx.workspaceDir,
          timeoutMs,
          signal: ctx.abortSignal,
        })
      : await runProcess(direct ? direct.cmd : shellOf(), {
          args,
          timeout: timeoutMs,
          maxBuffer: 10 * 1024 * 1024,
          signal: ctx.abortSignal,
          env,
          cwd: ctx.workspaceDir,
          windowsVerbatimArguments: !direct && process.platform === 'win32',
        });
    const timedOut = 'timedOut' in result && result.timedOut;
    ctx.reportProcessExit?.(result.exitCode, timedOut);
    if (result.exitCode === null && !timedOut)
      return {
        status: 'blocked' as const,
        unmeasured: true,
        text: notRunText(command, 'Execution adapter did not confirm an exit.'),
      };
    return report(
      command,
      result.exitCode ?? 1,
      `${result.stdout || ''}\n${result.stderr || ''}`.trim(),
      timedOut
    );
  } catch (err) {
    if (isMossError(err) && err.code === ErrorCode.TOOL_NOT_ALLOWED) throw err;
    const failed = err instanceof ProcessError ? err : null;
    if (failed) ctx.reportProcessExit?.(failed.exitCode, failed.timedOut);
    else if (ctx.executionAdapter)
      return {
        status: 'blocked' as const,
        unmeasured: true,
        text: notRunText(command, errorMessage(err)),
      };
    const timedOut = failed?.timedOut === true;
    const raw = failed ? `${failed.stdout}\n${failed.stderr}`.trim() : '';
    const neverStarted =
      failed === null || failed.exitCode === null || ctx.abortSignal?.aborted === true;
    return report(
      command,
      failed?.exitCode ?? 1,
      timedOut ? raw : raw || (neverStarted ? errorMessage(err) : ''),
      timedOut,
      timedOut || !neverStarted ? undefined : errorMessage(err)
    );
  }
}

async function executePlan(
  ctx: ToolContext,
  plan: RunPlan,
  timeoutMs: number
): Promise<SuiteOutcome> {
  const deadline = Date.now() + timeoutMs;
  const views: SuiteOutcome[] = [];
  const held: string[] = [];
  for (let i = 0; i < plan.commands.length; i++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      held.push(...plan.commands.slice(i));
      break;
    }
    views.push(
      await spawnOne(ctx, plan.commands[i] ?? '', remaining, plan.env, i === 0 ? plan.direct : null)
    );
  }
  const displayNote = [
    plan.skipped.length > 0 ? `skipped: ${plan.skipped.join(', ')}` : '',
    held.length > 0 ? `not run (timeout budget): ${held.join(', ')}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  const failed = (held.length > 0 && views.length > 0) || views.some((v) => v.status === 'failed');
  const passed = !failed && views.length > 0 && views.every((v) => v.status === 'passed');
  const blocks = [...views.map((view) => view.text), displayNote].filter(Boolean);
  const text =
    views.length === 1 && displayNote.length === 0
      ? (views[0]?.text ?? '')
      : `${blocks.join('\n\n')}\n\noverall tests_pass=${passed}`;
  const observedFailure = views.some((view) => view.status === 'failed' && !view.unmeasured);
  return {
    text,
    status: passed ? 'passed' : failed ? 'failed' : 'blocked',
    unmeasured: !passed && !observedFailure,
  };
}

function noRunnerMessage(): string {
  return [
    'Test Results: no runner detected',
    'tests_pass=false',
    'No pytest, unittest, go test, cargo test, make test, or npm test target was found.',
    "Use the exec tool with the project's own test command.",
  ].join('\n');
}

/** Bare run_tests must not start pytest / npm test / go test / cargo test. */
function suiteNotStartedMessage(): string {
  return [
    'Test Results: not started',
    'tests_pass=false',
    'No file or command was given, so the suite was not started.',
    'Pass file for the one spec you changed, or command for one explicit test command.',
    'Pass suite=true only when the user asked to run the whole suite or you are delivering.',
  ].join('\n');
}

async function planFromInput(
  ctx: ToolContext,
  input: Record<string, unknown> | undefined,
  deadline: number
): Promise<Plan> {
  if (ctx.requireExecutionAdapter && !ctx.executionAdapter)
    return { message: notRunText('', 'A host execution adapter is required.') };
  const env = ctx.executionAdapter ? {} : childEnv();
  {
    const fileRaw = input?.file ? String(input.file).trim() : '';
    const command = typeof input?.command === 'string' ? input.command.trim() : '';
    if ([fileRaw, command, input?.suite === true].filter(Boolean).length > 1) {
      return {
        message:
          'Test Results: not run\nChoose one target per call (command, file or suite).\ntests_pass=false',
      };
    }
    if (fileRaw) {
      const root = path.resolve(ctx.workspaceDir);
      const abs = path.resolve(root, fileRaw);
      if (abs !== root && !abs.startsWith(root + path.sep)) {
        return { message: `Test file path escapes workspace: ${fileRaw}` };
      }
    }
    if ((fileRaw || input?.suite === true) && ctx.executionAdapter?.discoverTests) {
      const plan = await ctx.executionAdapter.discoverTests({
        workspaceDir: ctx.workspaceDir,
        signal: ctx.abortSignal,
        timeoutMs: Math.max(0, deadline - Date.now()),
        ...(fileRaw && { file: fileRaw }),
      });
      if (!plan.run.length || plan.run.some((command) => !command.trim()))
        return { message: noRunnerMessage() };
      return { commands: [...plan.run], skipped: [...(plan.skipped ?? [])], env, direct: null };
    }
    if (fileRaw) {
      const abs = path.resolve(ctx.workspaceDir, fileRaw);
      if (
        ctx.executionAdapter &&
        (!/^[a-zA-Z0-9_./\\-]+$/.test(fileRaw) || fileRaw.startsWith('-'))
      )
        return {
          message: notRunText(
            '',
            'Use adapter.discoverTests for file names requiring target-specific quoting.'
          ),
        };
      // A mistyped spec path used to reach node as a test file: node printed
      // "Could not find ..." and the caller read it as a failing suite. Stat
      // first, so a wrong path is not mistaken for a red test.
      const isFile = await fs
        .stat(abs)
        .then((s) => s.isFile())
        .catch(() => false);
      if (!isFile) {
        return {
          message: [
            'Test Results: not run',
            'tests_pass=false',
            `No such test file: ${fileRaw}. Nothing was executed.`,
            'Find the spec with search_files (or list_directory), then pass its path.',
          ].join('\n'),
        };
      }
      // Direct spawn avoids shell quoting. node --test must not inherit its IPC env.
      if (fileRaw.endsWith('.py')) {
        const bin = pythonBin();
        const pytestOk = await pytestImportable(ctx, deadline);
        const source = pytestOk ? null : await readText(abs);
        const flag = !pytestOk && source && UNITTEST_IMPORT.test(source) ? 'unittest' : 'pytest';
        return {
          commands: [`${bin} -m ${flag} ${fileRaw}`],
          skipped: [],
          env,
          direct: { cmd: bin, args: ['-m', flag, fileRaw] },
        };
      }
      delete env.NODE_TEST_CONTEXT;
      delete env.NODE_TEST_WORKER_ID;
      return {
        commands: [`node --test ${fileRaw}`],
        skipped: [],
        env,
        direct: { cmd: process.execPath, args: ['--test', abs] },
      };
    }
    if (command) {
      const steps = verificationCommands(command);
      if (
        !steps.length ||
        steps.every(
          ({ text }) =>
            !text || /^(?:echo|printf|true|:|cd)(?:\s|$)/i.test(text) || informationalCommand(text)
        )
      ) {
        return {
          message:
            'Test Results: not run\nUse the direct test command without pipes, backgrounding or status masking.\ntests_pass=false',
        };
      }
      return { commands: [command], skipped: [], env, direct: null };
    }
    if (input?.suite !== true) return { message: suiteNotStartedMessage() };
  }
  const detected = await planTestRunners(ctx.workspaceDir, () => pytestImportable(ctx, deadline));
  if (detected.run.length === 0) {
    if (detected.skipped.some((line) => line.includes('pytest not installed'))) {
      return { commands: [], skipped: detected.skipped, env, direct: null };
    }
    return { message: noRunnerMessage() };
  }
  return { commands: detected.run, skipped: detected.skipped, env, direct: null };
}

export async function runWorkspaceTests(
  ctx: ToolContext,
  input: Record<string, unknown> | undefined,
  timeoutMs: number
): Promise<SuiteOutcome> {
  return withCommandPolicy(ctx, () => executeWorkspaceTests(ctx, input, timeoutMs));
}
async function executeWorkspaceTests(
  ctx: ToolContext,
  input: Record<string, unknown> | undefined,
  timeoutMs: number
): Promise<SuiteOutcome> {
  const deadline = Date.now() + timeoutMs;
  const plan = await planFromInput(ctx, input, deadline);
  const target = typeof input?.file === 'string' ? input.file : undefined;
  let outcome: SuiteOutcome;
  if ('message' in plan) {
    outcome = { text: plan.message, status: 'blocked' };
  } else {
    const unchanged = await captureAcceptanceInputs(
      ctx.workspaceDir,
      ctx.abortSignal,
      !!ctx.taskId
    );
    outcome = await executePlan(ctx, plan, Math.max(0, deadline - Date.now()));
    if (!outcome.unmeasured && !(await unchanged())) {
      // Preserve a repairable failure, but do not certify a negative criterion on stale inputs.
      outcome =
        outcome.status === 'failed'
          ? { ...outcome, unmeasured: true }
          : { text: UNSTABLE_INPUTS, status: 'blocked' };
    } else if (!outcome.unmeasured) {
      outcome.testInputVersion = unchanged.version;
      ctx.reportExecutionFacts?.({
        target: ctx.executionAdapter ? (ctx.executionAdapter.target ?? 'adapter') : 'local',
        version: unchanged.version,
      });
    }
  }
  ctx.reportVerification?.(target, outcome.status);
  if (outcome.status !== 'passed') ctx.markResultError?.();
  return outcome;
}
