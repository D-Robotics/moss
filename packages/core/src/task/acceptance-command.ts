/** Exit-code acceptance. Diagnostic text never decides whether a command passed. */
import { stripVTControlCharacters as stripVT } from 'node:util';
import { estimateTokensForText } from '@rdk-moss/context/tokens.js';
import { ErrorCode, errorMessage, MossError } from '@rdk-moss/foundation/errors.js';
import { presentToolOutput } from '@rdk-moss/foundation/safety/tool-output-redact.js';
import type { CommandExecutionPolicy } from '@rdk-moss/contracts/execution.js';
import {
  commandPolicy,
  runProcess,
  withCommandPolicy,
  type ProcessError,
} from '@rdk-moss/foundation/utils/run-process.js';
import { captureAcceptanceInputs, UNSTABLE_INPUTS } from './acceptance-inputs.js';
import { assertTaskExecutionCurrent } from './task-execution-guard.js';

export type AcceptanceLocation = 'workspace' | 'board';

export interface AcceptanceSpec extends CommandExecutionPolicy {
  /** Shell command that must exit 0 for the goal to be complete. */
  command: string;
  timeoutMs?: number;
  /** Task workspace. The command runs here, not in the process cwd. */
  workspaceDir?: string;
  /** Host-selected execution target. Board commands require an injected executor. */
  location?: AcceptanceLocation;
}

/**
 * Why a non-passing acceptance run failed. A wrong or missing command is an
 * infrastructure problem the agent cannot repair — Cursor's hooks and Claude's
 * hook exit codes make the same distinction, so it must not burn repair turns.
 */
export type AcceptanceFailureKind =
  | 'exit_nonzero'
  | 'timeout'
  | 'command_unavailable'
  | 'workspace_unconfirmed';

export interface AcceptanceResult {
  passed: boolean;
  exitCode: number;
  /** Tail of combined stdout/stderr. */
  tail: string;
  timedOut: boolean;
  endedAt: number;
  /** Set only when `passed` is false. */
  failureKind?: AcceptanceFailureKind;
}

export type AcceptanceExecutor = (
  spec: AcceptanceSpec,
  signal?: AbortSignal
) => Promise<AcceptanceResult>;

export const DEFAULT_ACCEPTANCE_TIMEOUT_MS = 5 * 60_000;

/**
 * Shell convention: 126 = not executable, 127 = command not found. Both mean
 * the command line is wrong, not that the work is wrong.
 */
function failureKindFor(exitCode: number): AcceptanceFailureKind {
  return exitCode === 126 || exitCode === 127 ? 'command_unavailable' : 'exit_nonzero';
}

/**
 * Shell invocation for an acceptance command.
 *
 * On Windows, Node's default spawn quoting escapes embedded `"` as `\"`.
 * `cmd.exe /s /c` does not treat that backslash as an escape, so the quote
 * characters become part of the filename (`Cannot find module 'D:\repo\"D:\repo\script.mjs"'`).
 * `child_process.exec` avoids this by wrapping the command in one extra pair of
 * quotes and setting `windowsVerbatimArguments`: `/s` strips exactly that
 * wrapper and cmd parses the original command.
 *
 * Bash pipefail preserves test failures through log filters. A login
 * shell sources the profile and replaces PATH, which drops an activated
 * virtualenv. Entries only the login shell adds are appended afterwards
 * (see mergeAcceptancePath), so profile-installed tools still resolve.
 */
export function acceptanceShell(
  command: string,
  platform: NodeJS.Platform = process.platform
): { cmd: string; args: string[]; windowsVerbatimArguments?: boolean } {
  if (platform === 'win32') {
    return {
      cmd: process.env.COMSPEC ?? 'cmd.exe',
      args: ['/d', '/s', '/c', `"${command}"`],
      windowsVerbatimArguments: true,
    };
  }
  return { cmd: 'bash', args: ['-o', 'pipefail', '-c', command] };
}

const LOGIN_PATH_MARKER = '@@moss-login-path@@';
const LOGIN_SHELLS = /(^|\/)(bash|zsh|sh|ksh|dash)$/;
let loginPathPromise: Promise<string> | undefined;

/**
 * PATH that the user's login shell sets (profile lines such as nvm, pyenv,
 * asdf, Homebrew shellenv). Resolved once per process; '' when unavailable.
 * `MOSS_ACCEPT_LOGIN_PATH=0` turns the lookup off.
 */
export function loginShellPath(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  if (process.platform === 'win32' || env.MOSS_ACCEPT_LOGIN_PATH === '0')
    return Promise.resolve('');
  loginPathPromise ??= (async () => {
    const shell = env.SHELL && LOGIN_SHELLS.test(env.SHELL) ? env.SHELL : 'bash';
    try {
      const res = await runProcess(shell, {
        args: ['-lc', `printf '${LOGIN_PATH_MARKER}%s${LOGIN_PATH_MARKER}' "$PATH"`],
        timeout: 3000,
      });
      const m = res.stdout.match(new RegExp(`${LOGIN_PATH_MARKER}(.*?)${LOGIN_PATH_MARKER}`));
      return m?.[1] ?? '';
    } catch {
      return '';
    }
  })();
  return loginPathPromise;
}

/**
 * Inherited PATH first, in its own order (an activated virtualenv stays in
 * front). Login-shell entries that are missing are appended, so a tool that
 * only the profile puts on PATH is still found when moss was started from a
 * GUI or IDE with a minimal PATH.
 */
export function mergeAcceptancePath(inherited: string | undefined, login: string): string {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of [...(inherited ?? '').split(':'), ...login.split(':')]) {
    if (!entry || seen.has(entry)) continue;
    seen.add(entry);
    out.push(entry);
  }
  return out.join(':');
}

async function acceptanceEnv(): Promise<Record<string, string>> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined) env[key] = value;
  env.PATH = mergeAcceptancePath(process.env.PATH, await loginShellPath());
  return env;
}

export async function runAcceptanceCommand(
  spec: AcceptanceSpec,
  signal?: AbortSignal,
  executor?: AcceptanceExecutor
): Promise<AcceptanceResult> {
  return runAcceptanceCommandInWorkspace(spec, signal, spec.workspaceDir, executor);
}

/** Dispatch host-owned execution before falling back to the local shell. */
export async function runAcceptanceCommandInWorkspace(
  spec: AcceptanceSpec,
  signal?: AbortSignal,
  workspaceDir: string | undefined = spec.workspaceDir,
  executor?: AcceptanceExecutor
): Promise<AcceptanceResult> {
  const target = workspaceDir === undefined ? spec : { ...spec, workspaceDir };
  return executeAcceptance(target, signal, executor, 'tail');
}

type CommandResult = AcceptanceResult & { repairDetail?: string };

/** The SDK promises a literal tail. Only task verdicts can select a diagnostic excerpt. */
export async function executeAcceptance(
  spec: AcceptanceSpec,
  signal: AbortSignal | undefined,
  executor: AcceptanceExecutor | undefined,
  output: 'tail' | 'repair'
): Promise<CommandResult> {
  signal?.throwIfAborted();
  assertTaskExecutionCurrent();
  if (executor) {
    try {
      const result = await executor({ ...spec }, signal);
      signal?.throwIfAborted();
      const { timedOut, exitCode, failureKind } = result;
      if (failureKind === 'workspace_unconfirmed') return { ...result, passed: false };
      if (timedOut || failureKind === 'timeout')
        return { ...result, passed: false, timedOut: true, failureKind: 'timeout' };
      if (
        failureKind === 'command_unavailable' ||
        failureKindFor(exitCode) === 'command_unavailable'
      )
        return { ...result, passed: false, failureKind: 'command_unavailable' };
      return exitCode === 0 && result.passed && !failureKind
        ? result
        : { ...result, passed: false, failureKind: 'exit_nonzero' };
    } catch (err) {
      signal?.throwIfAborted();
      const failure = commandFailure(err);
      if (failure.failureKind === 'exit_nonzero') throw err;
      return failure;
    }
  }
  if (spec.location === 'board') {
    throw new MossError({
      code: ErrorCode.USER_INPUT_INVALID,
      message: 'Board acceptance requires an injected acceptanceExecutor',
    });
  }
  const { workspaceDir } = spec;
  const { executionAdapter, requireExecutionAdapter } = commandPolicy(spec);
  if (!executionAdapter && requireExecutionAdapter)
    return unavailableAdapter('Acceptance requires a host execution adapter.');
  const shell = acceptanceShell(spec.command);
  const env = executionAdapter || process.platform === 'win32' ? undefined : await acceptanceEnv();
  const unchanged = workspaceDir
    ? await withCommandPolicy(spec, () => captureAcceptanceInputs(workspaceDir, signal))
    : undefined;
  signal?.throwIfAborted();
  // Environment discovery may yield after the plan was authorized. Check at
  // the actual process-start boundary, outside the command-failure catch.
  assertTaskExecutionCurrent();
  try {
    const res = executionAdapter
      ? await executionAdapter.execute({
          command: spec.command,
          workspaceDir: workspaceDir ?? process.cwd(),
          purpose: 'acceptance',
          timeoutMs: spec.timeoutMs ?? DEFAULT_ACCEPTANCE_TIMEOUT_MS,
          signal,
        })
      : await runProcess(shell.cmd, {
          ...(env ? { env } : {}),
          args: shell.args,
          timeout: spec.timeoutMs ?? DEFAULT_ACCEPTANCE_TIMEOUT_MS,
          signal,
          ...(workspaceDir ? { cwd: workspaceDir } : {}),
          ...(shell.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
        });
    signal?.throwIfAborted();
    const timedOut = 'timedOut' in res && res.timedOut;
    if (timedOut || res.exitCode !== 0) {
      if (res.exitCode === null && !timedOut)
        return unavailableAdapter('The execution adapter did not confirm an exit.');
      return commandFailure(res, output === 'repair' ? spec : undefined);
    }
    const passed = !unchanged || (await withCommandPolicy(spec, unchanged));
    return {
      passed,
      exitCode: res.exitCode,
      tail: passed ? `${res.stdout}\n${res.stderr}`.trim().slice(-2000) : UNSTABLE_INPUTS,
      timedOut: false,
      endedAt: Date.now(),
      ...(passed ? {} : { failureKind: 'workspace_unconfirmed' }),
    };
  } catch (err) {
    signal?.throwIfAborted();
    const failure = err as (Partial<ProcessError> & NodeJS.ErrnoException) | undefined;
    if (
      executionAdapter &&
      typeof failure?.exitCode !== 'number' &&
      !failure?.timedOut &&
      failure?.code !== 'ETIMEDOUT'
    )
      return unavailableAdapter(errorMessage(err));
    return commandFailure(err, output === 'repair' ? spec : undefined);
  }
}

function unavailableAdapter(tail: string): CommandResult {
  return {
    passed: false,
    exitCode: -1,
    timedOut: false,
    tail: tail.slice(-2000),
    endedAt: Date.now(),
    failureKind: 'command_unavailable',
  };
}

function commandFailure(err: unknown, repair?: AcceptanceSpec): CommandResult {
  const failure = err as (Partial<ProcessError> & NodeJS.ErrnoException) | null;
  const exitCode = typeof failure?.exitCode === 'number' ? failure.exitCode : 1;
  const timedOut = failure?.timedOut === true || failure?.code === 'ETIMEDOUT';
  const failureKind: AcceptanceFailureKind = timedOut
    ? 'timeout'
    : failure?.code === 'ENOENT'
      ? 'command_unavailable'
      : failureKindFor(exitCode);
  const stderr = failure?.stderr ?? errorMessage(err);
  const text = `${failure?.stdout ?? ''}\n${stderr}`.trim();
  const tail = text.slice(-2000);
  const result = { passed: false, exitCode, tail, timedOut, endedAt: Date.now(), failureKind };
  if (!repair || failureKind !== 'exit_nonzero' || text.length <= tail.length) return result;
  // A verbose stdout can fill the entire search window before stderr starts.
  const diagnostic =
    /^(?:(?:[ \t]|\x1b\[[0-9;]*m)*(?:not ok \d+ - |\w*Error(?:\x1b\[[0-9;]*m)*(?: \[\w+\])?:|Traceback \(most recent call last\):)|.{1,512}\(\d+,\d+\): error TS\d+:)/m;
  const { command, workspaceDir } = repair;
  const clean = (raw: string) =>
    presentToolOutput({ toolName: 'exec', input: { command }, text: stripVT(raw), workspaceDir });
  for (const log of [text, stderr.trimEnd()]) {
    const start = log.slice(0, 128 * 1024).search(diagnostic);
    if (start < 0 || start >= log.length - tail.length) continue;
    const prefix = clean(log.slice(Math.max(0, start - 4096), start + 4096));
    const offset = prefix.search(diagnostic);
    if (offset < 0) return result;
    const suffix = `\n… [output omitted] …\n${clean(tail).slice(-700)}`;
    const budget = estimateTokensForText(tail) - estimateTokensForText(suffix);
    let excerpt = prefix.slice(offset, offset + 1100);
    while (excerpt && estimateTokensForText(excerpt) > budget) excerpt = excerpt.slice(0, -64);
    return excerpt ? { ...result, repairDetail: excerpt + suffix } : result;
  }
  return result;
}
