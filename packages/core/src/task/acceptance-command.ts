/**
 * Exit-code acceptance command. The task engine's command verdict runs this
 * and treats exit 0 as pass. The output tail is the failure evidence.
 */
import { ErrorCode, errorMessage, MossError } from '@rdk-moss/foundation/errors.js';
import { runProcess } from '@rdk-moss/foundation/utils/run-process.js';
import { captureAcceptanceInputs, UNSTABLE_INPUTS } from './acceptance-inputs.js';
import { assertTaskExecutionCurrent } from './task-execution-guard.js';

export type AcceptanceLocation = 'workspace' | 'board';

export interface AcceptanceSpec {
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
 * POSIX uses `bash -c` so the PATH moss inherited stays in place. A login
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
  return { cmd: 'bash', args: ['-c', command] };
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
  const effectiveSpec = { ...spec, ...(workspaceDir !== undefined ? { workspaceDir } : {}) };
  signal?.throwIfAborted();
  assertTaskExecutionCurrent();
  if (executor) {
    try {
      const result = await executor(effectiveSpec, signal);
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
  if (effectiveSpec.location === 'board') {
    throw new MossError({
      code: ErrorCode.USER_INPUT_INVALID,
      message: 'Board acceptance requires an injected acceptanceExecutor',
    });
  }
  return runLocalAcceptanceCommandInWorkspace(effectiveSpec, signal, workspaceDir);
}

async function runLocalAcceptanceCommandInWorkspace(
  spec: AcceptanceSpec,
  signal?: AbortSignal,
  workspaceDir: string | undefined = spec.workspaceDir
): Promise<AcceptanceResult> {
  const shell = acceptanceShell(spec.command);
  const env = process.platform === 'win32' ? undefined : await acceptanceEnv();
  const unchanged = workspaceDir ? await captureAcceptanceInputs(workspaceDir, signal) : undefined;
  signal?.throwIfAborted();
  // Environment discovery may yield after the plan was authorized. Check at
  // the actual process-start boundary, outside the command-failure catch.
  assertTaskExecutionCurrent();
  try {
    const res = await runProcess(shell.cmd, {
      ...(env ? { env } : {}),
      args: shell.args,
      timeout: spec.timeoutMs ?? DEFAULT_ACCEPTANCE_TIMEOUT_MS,
      signal,
      ...(workspaceDir ? { cwd: workspaceDir } : {}),
      ...(shell.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    const combined = `${res.stdout}\n${res.stderr}`.trim();
    signal?.throwIfAborted();
    const passed = res.exitCode === 0;
    if (passed && unchanged && !(await unchanged())) {
      return {
        passed: false,
        exitCode: res.exitCode,
        tail: UNSTABLE_INPUTS,
        timedOut: false,
        endedAt: Date.now(),
        failureKind: 'workspace_unconfirmed',
      };
    }
    return {
      passed,
      exitCode: res.exitCode,
      tail: combined.slice(-2000),
      timedOut: false,
      endedAt: Date.now(),
      ...(passed ? {} : { failureKind: failureKindFor(res.exitCode) }),
    };
  } catch (err) {
    signal?.throwIfAborted();
    return commandFailure(err);
  }
}

function commandFailure(err: unknown): AcceptanceResult {
  const failure = err as {
    exitCode?: number;
    stdout?: string;
    stderr?: string;
    timedOut?: boolean;
    code?: string;
  } | null;
  const exitCode = typeof failure?.exitCode === 'number' ? failure.exitCode : 1;
  const timedOut = failure?.timedOut === true || failure?.code === 'ETIMEDOUT';
  return {
    passed: false,
    exitCode,
    tail: `${failure?.stdout ?? ''}\n${failure?.stderr ?? errorMessage(err)}`.trim().slice(-2000),
    timedOut,
    endedAt: Date.now(),
    failureKind: timedOut
      ? 'timeout'
      : failure?.code === 'ENOENT'
        ? 'command_unavailable'
        : failureKindFor(exitCode),
  };
}
