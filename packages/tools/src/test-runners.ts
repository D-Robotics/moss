import fs from 'node:fs/promises';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import type {
  CommandExecutionAdapter,
  CommandExecutionResult,
  LocalCommandInvocation,
} from '@rdk-moss/contracts/execution.js';
import { analyzeVerificationCommand } from '@rdk-moss/core/loop-hooks/verification-evidence.js';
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
  verificationSteps,
} from '@rdk-moss/foundation/utils/verification-commands.js';
import { pathExists } from '@rdk-moss/foundation/utils/workspace-paths.js';
import { packageScripts } from './project-commands.js';
import { createLocalExecutionAdapter } from './execution-adapter.js';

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
  status: 'passed' | 'failed' | 'blocked' | 'unknown';
}

interface RunPlan extends PlannedTestRun {
  env: Record<string, string>;
  direct?: LocalCommandInvocation;
}

function blocked(text: string) {
  return { text, status: 'blocked' as const };
}

const childEnv = (): Record<string, string> => ({ ...process.env }) as Record<string, string>;

function readText(filePath: string): Promise<string | null> {
  return fs.readFile(filePath, 'utf8').catch(() => null);
}

export async function readPackageScripts(
  workspaceDir: string
): Promise<Record<string, string> | null> {
  const raw = await readText(path.join(workspaceDir, 'package.json'));
  return raw === null ? null : packageScripts(raw);
}

function counts(output: string, passed = 0, failed = 0, skipped = 0): TestResult {
  return {
    total: passed + failed + skipped,
    passed,
    failed,
    skipped,
    durationMs: 0,
    failures: [],
    rawOutput: output,
  };
}

const labeled = (line: string, label: string): number =>
  Number(line.match(new RegExp(`(\\d+)\\s+${label}\\b`, 'i'))?.[1] ?? 0);

function noExecuted(result: TestResult): boolean {
  return (
    result.failed === 0 &&
    result.passed === 0 &&
    (result.total === 0 || result.skipped >= result.total)
  );
}

function parseNode(output: string): TestResult | undefined {
  let tests = false;
  const next = counts(output);
  for (const [, key, value] of output.matchAll(/(?:ℹ|#)\s*(tests|pass|fail|skipped)\s+(\d+)/g)) {
    if (key === 'tests') {
      tests = true;
      next.total += Number(value);
    } else if (key === 'pass') next.passed += Number(value);
    else if (key === 'fail') next.failed += Number(value);
    else next.skipped += Number(value);
  }
  for (const [, value] of output.matchAll(/(?:ℹ|#)\s*duration_ms\s+([\d.]+)/g))
    next.durationMs += Number(value) || 0;
  const files = output.match(/\[test\]\s+passed\s+(\d+)\s+file/);
  if (
    !tests &&
    !files &&
    next.passed === 0 &&
    next.failed === 0 &&
    !/^(?:ℹ|#)\s+pass\s+0\s*$/m.test(output)
  )
    return;
  if (files) {
    next.testFiles = parseInt(files[1] ?? '0', 10);
    if (!tests) {
      next.total = next.testFiles;
      next.passed = next.testFiles;
      next.failed = 0;
    }
  }
  next.total ||= next.passed + next.failed + next.skipped;
  // TAP workers with an empty test plan can contribute a passing file to the parent.
  const emptyWorkers = output.match(/^1\.\.0\s*$/gm)?.length ?? 0;
  next.passed = Math.max(0, next.passed - emptyWorkers);
  next.total = Math.max(next.failed + next.skipped, next.total - emptyWorkers);
  collectFailures(output, next);
  return next;
}

const JS_LINES: ReadonlyArray<{ re: RegExp; paren: boolean }> = [
  { re: /^Tests:\s+(.+)$/gim, paren: false },
  { re: /^[ \t]*Tests[ \t]+(\d.*)$/gim, paren: true },
];

function parseJs(output: string): TestResult | undefined {
  for (const row of JS_LINES) {
    for (const [, line] of output.matchAll(row.re)) {
      const total = row.paren ? line.match(/\((\d+)\)/)?.[1] : undefined;
      if (row.paren ? !total : !/total/i.test(line)) continue;
      const next = counts(
        output,
        labeled(line, 'passed'),
        labeled(line, 'failed'),
        labeled(line, 'skipped') + labeled(line, 'pending') + labeled(line, 'todo')
      );
      next.total = total ? Number(total) : labeled(line, 'total') || next.total;
      return next;
    }
  }
  const passing = output.match(/(\d+)\s+passing\b/);
  const failing = output.match(/(\d+)\s+failing\b/);
  if (!passing && !failing) return;
  return counts(output, Number(passing?.[1] ?? 0), Number(failing?.[1] ?? 0));
}

const parseNpm = (output: string) => parseNode(output) ?? parseJs(output);

/** A Node worker with an empty selection can be counted as a passing file. */
function parseNodeSelection(output: string): TestResult | undefined {
  const result = parseNode(output);
  if (!result || !reportPassed(result)) return result;
  if (!/^(?:#|ℹ) tests \d+\s*$/m.test(output) || !/^(?:#|ℹ) fail 0\s*$/m.test(output)) return;
  // A positive aggregate or an opaque reporter cannot identify an executed test.
  for (const line of output.split(/\r?\n/)) {
    const name = /^\s*(?:ok \d+ - |✔ )(.+)$/.exec(line)?.[1]?.trim();
    if (!name || / # (?:SKIP|TODO)\b/.test(name)) continue;
    const title = name.replace(/ \([\d.]+ms\)$/, '');
    if (/\.[cm]?[jt]sx?$/i.test(title)) continue;
    return result;
  }
}

function parseUnittest(output: string): TestResult | undefined {
  const ran = output.match(/Ran (\d+) tests? in ([\d.]+)s/);
  if (!ran) return;
  const next = counts(output);
  next.total = Number(ran[1]);
  next.durationMs = Math.round(Number(ran[2]) * 1000);
  const failedLine = output.match(/^[ \t]*FAILED(?:[ \t]+\(([^)]+)\))?[ \t]*\r?$/m);
  const okLine = output.match(/^OK(?:\s+\(([^)]+)\))?$/m);
  if (failedLine || okLine) {
    const body = (failedLine ?? okLine)?.[1] ?? '';
    const count = (label: string): number =>
      Number(new RegExp(`${label}=(\\d+)`).exec(body)?.[1] ?? 0);
    next.skipped = count('skipped');
    if (failedLine)
      next.failed = count('failures') + count('errors') + count('unexpected successes');
    // A bare FAILED (even next to OK) supplies no positive count.
    if (!failedLine || next.failed)
      next.passed = Math.max(0, next.total - next.skipped - next.failed);
  } else if (!/NO TESTS RAN/i.test(output)) return;
  for (const match of output.matchAll(/^(?:FAIL|ERROR|UNEXPECTED SUCCESS):\s+(.+)$/gm)) {
    const name = (match[1] ?? '').trim().slice(0, 200);
    if (name) next.failures.push({ name, message: 'failed' });
  }
  return next;
}

function parsePytest(output: string): TestResult | undefined {
  const lines = output.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? '';
    const duration = line.match(/\bin\s+([\d.]+)s\b/);
    if (!duration || /test result:/i.test(line)) continue;
    if (!/\b(?:xfailed|passed|failed|errors?|skipped|no tests ran)\b/i.test(line)) continue;
    if (/no tests ran/i.test(line)) return counts(output);
    const next = counts(
      output,
      labeled(line, 'passed') + labeled(line, 'xfailed'),
      labeled(line, 'failed') + labeled(line, 'errors?'),
      labeled(line, 'skipped')
    );
    next.durationMs = Math.round(Number(duration[1]) * 1000);
    return next;
  }
}

/** Prefer Go test events when present. Plain package summaries and named
 * failures cover non-JSON runs without scanning the report a second time. */
function parseGo(output: string): TestResult | undefined {
  const json = counts(output);
  const plain = counts(output);
  const failedPkg = new Set<string>();
  const tests: string[] = [];
  for (const raw of output.split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('{')) {
      if (json.passed || json.failed || json.skipped) continue;
      const named = line.match(/^--- FAIL:\s+(\S+)/);
      if (named) tests.push(named[1]!);
      const pkg = line.match(/^(ok|FAIL)\s+(\S+)/);
      if (pkg?.[1] === 'ok') {
        if (!line.includes('[no tests to run]')) plain.passed++;
      } else if (pkg) {
        plain.failed++;
        plain.failures.push({ name: pkg[2]!, message: 'package failed' });
      }
      continue;
    }
    let event: { Action?: unknown; Test?: unknown; Package?: unknown };
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const pkg = typeof event.Package === 'string' ? event.Package : '';
    if (typeof event.Test === 'string' && event.Test) {
      if (event.Action === 'pass') json.passed++;
      else if (event.Action === 'skip') json.skipped++;
      else if (event.Action === 'fail') {
        json.failed++;
        if (pkg) failedPkg.add(pkg);
      }
    } else if (event.Action === 'fail' && !failedPkg.has(pkg)) {
      // Package failures without a failing test include build errors and panics.
      json.failed++;
      if (pkg) json.failures.push({ name: pkg, message: 'package failed' });
    }
  }
  json.total = json.passed + json.failed + json.skipped;
  if (json.total) return json;
  plain.failed ||= tests.length;
  plain.total = plain.passed + plain.failed;
  if (!plain.total && !/\[no test files\]/.test(output)) return;
  for (const name of tests) plain.failures.push({ name, message: 'failed' });
  return plain;
}

function parseCTest(output: string): TestResult | undefined {
  if (/^No tests were found!+\s*$/m.test(output)) return counts(output);
  // Recent CTest versions omit the zero-failure clause. Skipped cases still
  // count towards "100% tests passed", even when no test actually ran.
  const next = counts(output);
  const summary = /^\d+% tests passed(?:, (\d+) tests failed)? out of (\d+)\s*$/gm;
  for (const [, failures, total] of output.matchAll(summary)) {
    if (!Number(total)) return counts(output);
    next.total += Number(total);
    next.failed += Number(failures ?? 0);
  }
  if (!next.total) return;
  next.skipped = output.match(/^\s*\d+\/\d+ Test #\s*\d+:.*\*\*\*Skipped\b/gm)?.length ?? 0;
  next.passed = Math.max(0, next.total - next.failed - next.skipped);
  return next;
}

function parseCargo(output: string): TestResult | undefined {
  const matches = [
    ...output.matchAll(/test result:.*?(\d+)\s+passed;\s*(\d+)\s+failed;\s*(\d+)\s+ignored/g),
  ];
  if (matches.length === 0) return;
  const next = counts(output);
  for (const match of matches) {
    next.passed += Number(match[1]);
    next.failed += Number(match[2]);
    next.skipped += Number(match[3]);
  }
  next.total = next.passed + next.failed + next.skipped;
  return next;
}

const PYTEST = /\bpytest\b/;

/** Spawn and Windows diagnostics can appear on any exit. */
function runnerDiagnostic(pytest: boolean, text: string): string | null {
  if (
    pytest &&
    /No module named ['"]?pytest\b|\bpytest\b[^\n]{0,48}\b(?:command not found|not found|not recognized)\b|\b(?:command not found|not found|not recognized)\b[^\n]{0,48}\bpytest\b/i.test(
      text
    )
  )
    return 'pytest not installed';
  const missing =
    /\bspawn(?:Sync)?\s+([A-Za-z0-9_.+-]+)\s+ENOENT\b/.exec(text)?.[1] ??
    /'([A-Za-z0-9_.+-]+)' is not recognized as an internal or external command/i.exec(text)?.[1];
  return missing ? `${missing} not installed` : null;
}

/** Only infer a missing executable from the shell on 127. */
function missingRunnerHint(command: string, exitCode: number, text: string): string | null {
  const diagnostic = runnerDiagnostic(PYTEST.test(command), text);
  if (diagnostic || exitCode !== 127) return diagnostic;
  const binary = /(?:^|\n)[^\n]*?:\s*([A-Za-z0-9_.+-]+):\s*(?:command )?not found\b/.exec(
    text
  )?.[1];
  const program = command.trim().split(/\s+/)[0]?.split(/[/\\]/).pop() || 'command';
  const name = binary && !['sh', 'bash', 'dash'].includes(binary) ? binary : program;
  return `${name} not installed`;
}

function notRunText(command: string, hint: string): string {
  return `Test Results: not run\nCommand: ${command}\n${hint}\ntests_pass=false`;
}

/** Check the interpreter actually used by the suite, inside its call budget. */
async function pytestImportable(ctx: ToolContext, deadline: number): Promise<boolean> {
  const timeout = Math.min(deadline - Date.now(), 1500);
  if (timeout <= 0 || ctx.abortSignal?.aborted) return false;
  const { executionAdapter, workspaceDir, abortSignal: signal } = ctx;
  try {
    if (executionAdapter) {
      const result = await executionAdapter.execute({
        purpose: 'test-discovery',
        command: `${pytestCommand()} --version`,
        workspaceDir,
        timeoutMs: timeout,
        signal,
      });
      return result.exitCode === 0 && !result.timedOut;
    }
    const result = await runProcess(pythonBin(), {
      args: ['-m', 'pytest', '--version'],
      timeout,
      signal,
      env: childEnv(),
      cwd: workspaceDir,
      maxBuffer: 1024 * 1024,
    });
    return result.exitCode === 0;
  } catch (err) {
    if (signal?.aborted || (isMossError(err) && err.code === ErrorCode.TOOL_NOT_ALLOWED)) throw err;
    return false;
  }
}

export async function planTestRunners(
  root: string,
  confirmLoosePytest?: () => Promise<boolean>
): Promise<PlannedTestRun> {
  const run: string[] = [];
  const skipped: string[] = [];
  const pytestCmd = pytestCommand();
  const layout = pythonTestLayout(root);
  if (layout !== 'none') {
    if (layout === 'pytest' || (await confirmLoosePytest?.())) run.push(pytestCmd);
    else if (layout === 'unittest')
      run.push(`${pythonBin()} -m unittest discover ${unittestDiscoverArgs(root)}`);
    else skipped.push(`${pytestCmd} (pytest not installed)`);
  }
  if ((await readPackageScripts(root))?.test) run.push('npm test --silent');
  if (pathExists(path.join(root, 'go.mod'))) run.push('go test -json ./...');
  if (pathExists(path.join(root, 'Cargo.toml'))) run.push('cargo test');
  if (/^test\s*:/m.test((await readText(path.join(root, 'Makefile'))) ?? '')) {
    if (run.length) skipped.push('make test');
    else run.push('make test');
  }
  return { run, skipped };
}

const commonReporters = [parseUnittest, parsePytest, parseNpm, parseGo, parseCargo];
const REPORTERS = {
  nodeSelection: [parseNodeSelection],
  unittest: [parseUnittest],
  pytest: [parsePytest],
  ctest: [parseCTest],
  npm: [parseNpm],
  go: [parseGo],
  cargo: [parseCargo],
  auto: commonReporters,
  script: commonReporters,
};
type Reporter = keyof typeof REPORTERS;

function reporterFor(command: string): Reporter {
  const trimmed = command.trim();
  for (const step of verificationSteps(trimmed).parts) {
    if (step.reporter && !informationalCommand(step)) return step.reporter;
  }
  return 'script';
}

function matchOutput(reporter: Reporter, output: string) {
  // An explicit runner owns its report. For a wrapper, try each known format.
  for (const parse of REPORTERS[reporter]) {
    const result = parse(output);
    // npm reporters keep their normal diagnostic even for an empty suite.
    if (result) return { result, emptyNone: parse !== parseNpm };
  }
  return null;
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

// A printed failure can contradict a report, but a printed zero cannot stand
// in for a process exit. Only examine reports from recognized check commands.
const EXIT_FAILURE =
  /(?:\[exit code\]|\[?exit[_ ](?:code|status)\s*[:=]?|command failed \(exit|(?:\w+_)?exit(?:_code)?\s*[:=])\s*(?:-?0*[1-9]\d*|\$\?)|\[(?:timeout|aborted)\]/i;

/** Project scripts have no common reporter. Reject incomplete and contradictory
 * tallies before considering a success marker. Unknown output remains unmeasured. */
function projectReport(text: string): 'passed' | 'failed' | undefined {
  text = text.replace(/(\d),(?=\d{3}\b)/g, '$1');
  if (
    EXIT_FAILURE.test(text) ||
    /\b(?:result|verdict|summary)\s*[:=]\s*(?:fail(?:ed)?|error|blocked|unavailable|incomplete|pending|partial|aborted|cancelled|canceled|skip(?:ped)?|not[ _-]?(?:run|executed)|no[ _-]?(?:tests?|checks?))\b/i.test(
      text
    ) ||
    /\b(?:not ok|segmentation fault|failures?_present|all (?:tests?|checks?|assertions?) (?:were )?skipped|no (?:tests?|checks?|assertions?) (?:were |have been )?(?:ran|run|collected|executed|found|performed|completed))\b/i.test(
      text
    ) ||
    /^\s*(?:verification|validation|self[ _-]?check|audit|tests?|checks?)\s*(?:were|was)?\s*[:=]?\s*(?:blocked|incomplete|unavailable|pending|partial|aborted|cancelled|canceled|error|not (?:run|executed|performed)|could not (?:run|execute|complete))\b/im.test(
      text
    )
  )
    return 'failed';
  let failed = false;
  let zeroFailures = false;
  // Consume counted labels once, so "0 failed" is not a standalone FAILED marker.
  const remaining = text.replace(
    /\b(\d+)[ \t]+(?:[a-z][\w-]*[ \t]+){0,2}(fail\w*|error\w*|mismatch\w*|skip(?:ped|s)?)\b|\b(fail\w*|error\w*|mismatch\w*|skip(?:ped|s)?)(?:\((?:s|es)\))?[ \t]*[:=]?[ \t]*(\d+)\b/gi,
    (_, left, label, rightLabel, right) => {
      if (Number(left ?? right) > 0) failed = true;
      else if (!/^skip/i.test(label ?? rightLabel)) zeroFailures = true;
      return ' ';
    }
  );
  if (
    failed ||
    /\bFAIL(?:ED)?\b/.test(remaining) ||
    /\b(?:(?:tests?|checks?|assertions?) failed|skipped|did(?:n't| not) pass|not pass(?:ed|ing)?)\b/i.test(
      remaining
    )
  )
    return 'failed';
  if (
    /\b0+[ \t]+(?:(?:checks?|tests?|assertions?)[ \t]+)?(?:pass(?:ed|ing)?|executed|collected|ran|run|performed|completed)\b|\b(?:pass(?:ed|ing)?|executed|collected|ran|tests?|checks?|assertions?)\s*[:=]?\s*0+\b/i.test(
      text
    )
  )
    return 'failed';
  let pass = false;
  for (const pattern of [
    /\b(\d+)\s*(?:\/|of)\s*(\d+)\s+(?:(?:checks?|tests?|assertions?)\s+)?(?:pass(?:ed)?|ok)\b/gi,
    /\bpass(?:ed)?[ \t]*[:=]?[ \t]*(\d+)[ \t]*(?:\/|of)[ \t]*(\d+)\b/gi,
    /\b(\d+)\s+(?:(?:checks?|tests?|assertions?)\s+)?pass(?:ed)?\s*(?:(?:out\s+)?of|\/)\s*(\d+)\b/gi,
    /\b(\d+)\s+pass(?:ed)?\s*,\s*(\d+)\s+total\b/gi,
  ]) {
    for (const [, n, total] of text.matchAll(pattern)) {
      if (!Number(total) || Number(n) !== Number(total)) return 'failed';
      pass = true;
    }
  }
  if (
    pass ||
    /\b(?:result|verdict|summary)\s*[:=]\s*(?:all[ _-]?checks?[ _-]?pass|pass(?:ed)?|ok|success)\b|\b\d+[ \t]+(?:(?:checks?|tests?|assertions?)[ \t]+)?pass(?:ed|ing)?\b|\bpass(?:ed|ing)?[ \t]*[:=][ \t]*\d+/i.test(
      text
    )
  )
    return 'passed';
  if (zeroFailures)
    return /\b(?:\d+\s+(?:tests?|checks?|assertions?)\s+(?:run|ran|executed|performed|completed)|(?:ran|executed|performed|completed)\s+\d+\s+(?:tests?|checks?|assertions?))\b/i.test(
      text
    )
      ? 'passed'
      : 'failed';
}

/** Interpret a reporter summary only. Callers must still verify command identity and exit. */
export function testReportStatus(command: string, output: string): 'passed' | 'failed' | undefined {
  return reportStatus(
    reportProfile(command, analyzeVerificationCommand(command)),
    stripVTControlCharacters(output)
  );
}

function reportProfile(command: string, analysis: ReturnType<typeof analyzeVerificationCommand>) {
  return {
    ...(analysis.sharedReport && { sharedReport: true as const }),
    reporter: reporterFor(command),
    test: analysis.checks.includes('test'),
    selfCheck: !!analysis.selfCheck,
    pytest: PYTEST.test(command),
  };
}

type ReportProfile = ReturnType<typeof reportProfile>;

function reportStatus(profile: ReportProfile, output: string) {
  if (emptyReport(output)) return 'failed';
  if (profile.test && EXIT_FAILURE.test(output)) return 'failed';
  const project = profile.selfCheck ? projectReport(output) : undefined;
  if (project === 'failed') return project;
  const matched = matchOutput(profile.reporter, output);
  if (matched && !reportPassed(matched.result)) return 'failed';
  if (profile.sharedReport) return;
  if (matched) return 'passed';
  return project;
}

/** Only fixed identifiers and flags can cross a job's persistence boundary. */
export type CommandVerificationProfile =
  | { version: 1; kind: 'unmeasured' | 'assertion' }
  | ({ version: 1; kind: 'report' } & ReportProfile);

export function describeCommandVerification(command: string): CommandVerificationProfile {
  const analysis = analyzeVerificationCommand(command.trim());
  if (!command.trim() || analysis.discovery || analysis.maskedChecks?.length)
    return { version: 1, kind: 'unmeasured' };
  if (!analysis.selfCheck && !analysis.checks.includes('test'))
    return { version: 1, kind: 'assertion' };
  return { version: 1, kind: 'report', ...reportProfile(command, analysis) };
}

function knownProfile(value: unknown): value is CommandVerificationProfile {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  if (row.version !== 1) return false;
  if (row.kind === 'assertion' || row.kind === 'unmeasured') return Object.keys(row).length === 2;
  return (
    row.kind === 'report' &&
    Object.keys(row).length === (row.sharedReport === true ? 7 : 6) &&
    typeof row.reporter === 'string' &&
    Object.hasOwn(REPORTERS, row.reporter) &&
    typeof row.test === 'boolean' &&
    typeof row.selfCheck === 'boolean' &&
    (row.test || row.selfCheck) &&
    typeof row.pytest === 'boolean'
  );
}

type CommandReceipt = {
  exitCode: number | null;
  output: string;
  timedOut?: boolean;
  truncated?: boolean;
};

/** Evaluate a host-authored assertion before truncating the output. */
export function assessCommandVerification({
  command,
  ...receipt
}: CommandReceipt & { command: string }) {
  return assessCommandReceipt({ ...receipt, profile: describeCommandVerification(command) });
}

/** Bind the profile to the host's job at dispatch. Unknown versions cannot attest to its outcome. */
export function assessCommandReceipt({
  profile,
  exitCode,
  output,
  timedOut,
  truncated,
}: CommandReceipt & { profile: unknown }): {
  status: 'passed' | 'failed' | 'no-evidence';
  verification?: 'passed' | 'failed' | 'blocked';
} {
  if (
    timedOut ||
    !Number.isSafeInteger(exitCode) ||
    !knownProfile(profile) ||
    profile.kind === 'unmeasured'
  )
    return { status: 'no-evidence' };
  if (profile.kind !== 'report' || (!profile.selfCheck && exitCode !== 0))
    return { status: exitCode === 0 ? 'passed' : 'failed' };
  const text = stripVTControlCharacters(output);
  const report = reportStatus(profile, text);
  // Only a process-only failure can be resolved by a later successful exit
  // without a test report. Preserve explicit project failures on any exit.
  if (exitCode !== 0 && report !== 'failed') return { status: 'failed' };
  // A retained tail can refute success, but cannot rule out an earlier failure.
  if (truncated && report !== 'failed') return { status: 'no-evidence' };
  if (report) return { status: report, verification: report };
  if (runnerDiagnostic(profile.pytest, text))
    return { status: 'no-evidence', verification: 'blocked' };
  // A caller's standalone assertion script can define success by its exit code.
  // A suite runner may exit zero after skipping the entire suite.
  return profile.reporter === 'script' &&
    profile.test &&
    !profile.selfCheck &&
    !profile.sharedReport
    ? { status: 'passed', verification: 'passed' }
    : { status: 'no-evidence' };
}

/** Measure the adapter's capture before display truncation or redaction. */
export function reportTestVerification(
  ctx: ToolContext,
  command: string,
  result: CommandExecutionResult
) {
  if (result.exitCode === null || result.timedOut || !ctx.reportVerification) return;
  const profile = describeCommandVerification(command);
  if (profile.kind !== 'report') return;
  const { status, verification } = assessCommandReceipt({
    profile,
    exitCode: result.exitCode,
    truncated: result.truncated,
    output: result.stdout + '\n' + result.stderr,
  });
  if (verification) ctx.reportVerification(undefined, verification);
  else if (status === 'no-evidence' && (profile.test || result.truncated))
    ctx.reportVerification(undefined, 'unknown');
}

export function judgeTestRun(
  command: string,
  exitCode: number,
  output: string,
  timedOut = false,
  spawnError?: string,
  truncated?: boolean
): SuiteOutcome {
  const unmeasured = (text: string): SuiteOutcome => ({ status: 'failed', unmeasured: true, text });
  if (exitCode === 0 && emptyReport(output)) return unmeasured(notRunText(command, 'no tests ran'));
  const profile = describeCommandVerification(command);
  const assessment = assessCommandReceipt({ profile, exitCode, output, timedOut, truncated });
  if (
    exitCode === 0 &&
    assessment.status === 'no-evidence' &&
    !assessment.verification &&
    !timedOut
  )
    return {
      status: 'unknown',
      unmeasured: true,
      text: [
        'Test Results: missing or incomplete report',
        command,
        output.slice(-500),
        'tests_pass=unknown',
      ].join('\n'),
    };
  if (
    exitCode === 0 &&
    profile.kind === 'report' &&
    profile.selfCheck &&
    assessment.status === 'failed'
  )
    return {
      status: 'failed',
      text: [
        'Test Results: project check did not pass',
        command,
        output.slice(-2000),
        'tests_pass=false',
      ].join('\n'),
    };
  const unavailable = !timedOut && (exitCode === 126 || exitCode === 127);
  const matched = unavailable
    ? null
    : matchOutput(
        profile.kind === 'report' ? profile.reporter : reporterFor(command),
        stripVTControlCharacters(output)
      );
  if (matched) {
    const { result, emptyNone } = matched;
    if (!timedOut && emptyNone && result.passed === 0 && result.failed === 0)
      return unmeasured(`Test Results:\nCommand: ${command}\nno tests\ntests_pass=false`);
    const pass = assessment.status === 'passed' && reportPassed(result);
    return {
      status: pass ? 'passed' : 'failed',
      unmeasured: timedOut || !!spawnError || noExecuted(result),
      text: formatCounts(result, command, pass, timedOut, exitCode),
    };
  }
  const hint = !timedOut && missingRunnerHint(command, exitCode, `${output}\n${spawnError ?? ''}`);
  if (unavailable || hint) return blocked(notRunText(command, hint || `exit ${exitCode}`));
  if (exitCode === 0 && !timedOut) {
    // Custom reporters still have an exit status. Keep a short output tail
    // so verification does not require running the same command twice.
    return {
      status: 'passed',
      text: [
        'Test Results: ✅ exit 0 (pass/fail counts could not be parsed)',
        `Command: ${command}`,
        'tests_pass=true',
        'The command exited 0, so this is recorded as a passing run.',
        output ? `Output:\n${output.length > 500 ? '…' : ''}${output.slice(-500)}` : '(no output)',
      ].join('\n'),
    };
  }
  const body = output.trim();
  const detail = body ? `\n\nOutput:\n${body.slice(0, 2000)}` : '';
  // Distinguish a command that failed from one that never started. The spawn
  // error often repeats the only line of output.
  if (spawnError && !timedOut) {
    const why = spawnError + (body === spawnError ? '' : detail);
    return unmeasured(`Test command failed to run: ${why}\nCommand: ${command}\ntests_pass=false`);
  }
  const why = timedOut ? 'timed out' : `exit ${exitCode}`;
  const shown = detail || (timedOut ? '' : '\n(no output)');
  const text = `Test Results: ❌ ${why}\nCommand: ${command}${shown}\ntests_pass=false`;
  return timedOut ? unmeasured(text) : { status: 'failed', text };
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

function shellInvocation(command: string): LocalCommandInvocation {
  return process.platform === 'win32'
    ? {
        cmd: process.env.COMSPEC || 'cmd.exe',
        args: ['/d', '/s', '/c', `"${command}"`],
        windowsVerbatimArguments: true,
      }
    : { cmd: '/bin/sh', args: ['-c', command] };
}

async function spawnOne(
  ctx: ToolContext,
  adapter: CommandExecutionAdapter,
  command: string,
  timeoutMs: number
): Promise<SuiteOutcome> {
  const { workspaceDir, abortSignal: signal } = ctx;
  const unavailable = (hint: string) => ({
    ...blocked(notRunText(command, hint)),
    unmeasured: true,
  });
  let result: CommandExecutionResult;
  let spawnError: string | undefined;
  try {
    result = await adapter.execute({ purpose: 'test', command, workspaceDir, timeoutMs, signal });
    ctx.reportProcessExit?.(result.exitCode, 'timedOut' in result && result.timedOut);
    if (result.exitCode === null && !result.timedOut)
      return unavailable('Execution adapter did not confirm an exit.');
  } catch (err) {
    if (isMossError(err) && err.code === ErrorCode.TOOL_NOT_ALLOWED) throw err;
    if (err instanceof ProcessError) {
      result = err;
      ctx.reportProcessExit?.(err.exitCode, err.timedOut);
      if (!err.timedOut && (err.exitCode === null || signal?.aborted))
        spawnError = errorMessage(err);
    } else {
      if (ctx.executionAdapter) return unavailable(errorMessage(err));
      spawnError = errorMessage(err);
      result = { exitCode: null, stdout: '', stderr: '', timedOut: false };
    }
  }
  const raw = [result.stdout, result.stderr].join('\n').trim() || spawnError || '';
  const outcome = judgeTestRun(
    command,
    result.exitCode ?? 1,
    raw,
    result.timedOut,
    spawnError,
    result.truncated
  );
  if (
    outcome.status === 'failed' &&
    raw.length > 2000 &&
    Buffer.byteLength(raw) <= SPILL_MAX_BYTES &&
    !outcome.text.includes(raw)
  ) {
    const text = presentToolOutput({
      toolName: 'exec',
      input: { command },
      text: raw,
      workspaceDir,
    });
    const file = spillToolOutput({ workspaceDir, toolName: 'run_tests', text });
    if (file) outcome.text = outcome.text.replace('\n', `\nFailure log: ${file}\n`);
  }
  return outcome;
}

async function executePlan(
  ctx: ToolContext,
  plan: RunPlan,
  deadline: number
): Promise<SuiteOutcome> {
  const adapter =
    ctx.executionAdapter ??
    createLocalExecutionAdapter({
      env: plan.env,
      invocation: (command) => plan.direct ?? shellInvocation(command),
    });
  const views: SuiteOutcome[] = [];
  for (const command of plan.run) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    views.push(await spawnOne(ctx, adapter, command, remaining));
  }
  const held = plan.run.slice(views.length);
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
    status: passed
      ? 'passed'
      : failed
        ? 'failed'
        : views.some((v) => v.status === 'blocked')
          ? 'blocked'
          : 'unknown',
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
): Promise<RunPlan | ReturnType<typeof blocked>> {
  if (ctx.requireExecutionAdapter && !ctx.executionAdapter)
    return blocked(notRunText('', 'A host execution adapter is required.'));
  const env = ctx.executionAdapter ? {} : childEnv();
  const fileRaw = input?.file ? String(input.file).trim() : '';
  const command = typeof input?.command === 'string' ? input.command.trim() : '';
  if ([fileRaw, command, input?.suite === true].filter(Boolean).length > 1) {
    return blocked(
      'Test Results: not run\nChoose one target per call (command, file or suite).\ntests_pass=false'
    );
  }
  const root = fileRaw && path.resolve(ctx.workspaceDir);
  const abs = fileRaw && path.resolve(root, fileRaw);
  if (abs && abs !== root && !abs.startsWith(root + path.sep)) {
    return blocked(`Test file path escapes workspace: ${fileRaw}`);
  }
  if ((fileRaw || input?.suite === true) && ctx.executionAdapter?.discoverTests) {
    const plan = await ctx.executionAdapter.discoverTests({
      workspaceDir: ctx.workspaceDir,
      signal: ctx.abortSignal,
      timeoutMs: Math.max(0, deadline - Date.now()),
      ...(fileRaw && { file: fileRaw }),
    });
    if (!plan.run.length || plan.run.some((command) => !command.trim()))
      return blocked(noRunnerMessage());
    return { run: [...plan.run], skipped: [...(plan.skipped ?? [])], env };
  }
  if (fileRaw) {
    if (ctx.executionAdapter && (!/^[a-zA-Z0-9_./\\-]+$/.test(fileRaw) || fileRaw.startsWith('-')))
      return blocked(
        notRunText(
          '',
          'Use adapter.discoverTests for file names requiring target-specific quoting.'
        )
      );
    // A mistyped spec path used to reach node as a test file: node printed
    // "Could not find ..." and the caller read it as a failing suite. Stat
    // first, so a wrong path is not mistaken for a red test.
    const isFile = await fs
      .stat(abs)
      .then((s) => s.isFile())
      .catch(() => false);
    if (!isFile) {
      return blocked(
        [
          'Test Results: not run',
          'tests_pass=false',
          `No such test file: ${fileRaw}. Nothing was executed.`,
          'Find the spec with search_files (or list_directory), then pass its path.',
        ].join('\n')
      );
    }
    // Direct spawn avoids shell quoting. node --test must not inherit its IPC env.
    if (fileRaw.endsWith('.py')) {
      const bin = pythonBin();
      const pytestOk = await pytestImportable(ctx, deadline);
      const source = pytestOk ? null : await readText(abs);
      const flag = !pytestOk && source && UNITTEST_IMPORT.test(source) ? 'unittest' : 'pytest';
      return {
        run: [`${bin} -m ${flag} ${fileRaw}`],
        skipped: [],
        env,
        direct: { cmd: bin, args: ['-m', flag, fileRaw] },
      };
    }
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_TEST_WORKER_ID;
    return {
      run: [`node --test ${fileRaw}`],
      skipped: [],
      env,
      direct: { cmd: process.execPath, args: ['--test', abs] },
    };
  }
  if (command) {
    const { parts, masked } = verificationSteps(command);
    if (
      masked ||
      parts.every(
        (step) =>
          !step.text ||
          /^(?:echo|printf|true|:|cd)(?:\s|$)/i.test(step.text) ||
          informationalCommand(step)
      )
    ) {
      return blocked(
        'Test Results: not run\nUse the direct test command without pipes, backgrounding or status masking.\ntests_pass=false'
      );
    }
    return { run: [command], skipped: [], env };
  }
  if (input?.suite !== true) return blocked(suiteNotStartedMessage());
  const detected = await planTestRunners(ctx.workspaceDir, () => pytestImportable(ctx, deadline));
  if (!detected.run.length && !detected.skipped.length) return blocked(noRunnerMessage());
  return { ...detected, env };
}

export async function runWorkspaceTests(
  ctx: ToolContext,
  input: Record<string, unknown> | undefined,
  timeoutMs: number
): Promise<SuiteOutcome> {
  return withCommandPolicy(ctx, async () => {
    const deadline = Date.now() + timeoutMs;
    const plan = await planFromInput(ctx, input, deadline);
    const target = typeof input?.file === 'string' ? input.file : undefined;
    let outcome: SuiteOutcome;
    if ('status' in plan) {
      outcome = plan;
    } else {
      const unchanged = await captureAcceptanceInputs(
        ctx.workspaceDir,
        ctx.abortSignal,
        !!ctx.taskId
      );
      outcome = await executePlan(ctx, plan, deadline);
      if (!outcome.unmeasured && !(await unchanged())) {
        // Preserve a repairable failure, but do not certify a negative criterion on stale inputs.
        outcome =
          outcome.status === 'failed' ? { ...outcome, unmeasured: true } : blocked(UNSTABLE_INPUTS);
      } else if (!outcome.unmeasured) {
        outcome.testInputVersion = unchanged.version;
      }
      ctx.reportExecutionFacts?.({
        target: ctx.executionAdapter ? (ctx.executionAdapter.target ?? 'adapter') : 'local',
        ...(outcome.testInputVersion && { version: outcome.testInputVersion }),
      });
    }
    ctx.reportVerification?.(target, outcome.status);
    if (outcome.status !== 'passed') ctx.markResultError?.();
    return outcome;
  });
}
