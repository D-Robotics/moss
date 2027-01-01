import type { Tool, ToolContext } from '@rdk-moss/core/tools/tool-types.js';
import {
  spawnProcess,
  ProcessError,
  type ChildProcess,
} from '@rdk-moss/foundation/utils/run-process.js';
import { hostShellChildEnv, resolveHostShell } from '@rdk-moss/foundation/utils/host-shell.js';
import { backgroundShellInvocation } from './windows-background-job.js';
import { withWindowsSystemRoot } from '@rdk-moss/foundation/utils/system-root.js';
import { isCommandDangerous } from '@rdk-moss/foundation/safety/channel-safety.js';
import { assertShellWritesWithinRoots } from '@rdk-moss/foundation/safety/shell-write-sandbox.js';
import { buildOsSandboxPlan, type SandboxPlan } from '@rdk-moss/foundation/safety/os-sandbox.js';
import { errorMessage, ErrorCode, isMossError } from '@rdk-moss/foundation/errors.js';
import { deviceEnvFootnote } from '@rdk-moss/foundation/utils/safe-child-env.js';
import { commandMentionsMossCredential } from '@rdk-moss/foundation/safety/read-scope.js';
import { redactEgress } from '@rdk-moss/foundation/safety/tool-output-redact.js';
import {
  extractShellMutationPaths,
  shellCommandHasWriteAction,
} from '@rdk-moss/context/stale-read-invalidate.js';
import {
  filesWithIncreasedPlaceholderCount,
  formatRedactedWritebackWarning,
  includeProtectedPathsInMutationSnap,
  redactedShellWriteRefusal,
  snapshotMutationFiles,
} from '@rdk-moss/foundation/safety/redacted-writeback.js';
import {
  diffProtectedPathSnapshots,
  filterExpectedGitMetadataChanges,
  formatProtectedPathModifiedNotice,
  PROTECTED_PATHS_UNVERIFIED,
  takeProtectedPathSnapshot,
  takeProtectedPathSnapshotAfter,
  restoreProtectedPathChanges,
  disposeProtectedPathSnapshot,
} from '@rdk-moss/foundation/safety/protected-path-snapshot.js';
import { isProtectedPathApproved } from '@rdk-moss/foundation/safety/protected-path-approvals.js';
import fs from 'node:fs';
import path from 'node:path';
import { markBackgroundCompletionReported } from '@rdk-moss/core/loop-hooks/run-agent-loop.js';
import {
  appendOutput,
  replaceBackgroundOutput,
  backgroundProcesses,
  DEFAULT_SETTLE_MS,
  describe,
  errnoCode,
  killProc,
  MAX_PROCS,
  nextBackgroundId,
  notifyLifecycle,
  subscribeBackgroundLifecycle,
  subscribeBackgroundOutput,
  waitForBackgroundProcesses,
  tailLines,
  type BackgroundProc,
  type BackgroundWaitMode,
} from '@rdk-moss/core/tools/background-process-registry.js';
import {
  EXEC_DEFAULT_TIMEOUT_MS,
  execCwdRefusal,
  openChildEnv,
  takeShellNotices,
} from './tool-helpers.js';
import { isSafeRegex } from './search-tools.js';

/**
 * Wait out a background command only for the runTask/resumeTask that set
 * `goalExecWait` on this call. A live task file in the workspace is not
 * enough: a later chat, or a dev server started with wait:false / settle_ms,
 * keeps the short settle.
 */
function goalWaitMsFor(
  input: { timeout_ms?: unknown; settle_ms?: unknown; wait?: unknown },
  ctx: ToolContext
): number | null {
  if (ctx.goalExecWait !== true) return null;
  if (input.wait === false) return null;
  if (input.settle_ms !== undefined) return null;
  const requested = Number(input.timeout_ms);
  return Number.isFinite(requested) && requested > 0 ? requested : EXEC_DEFAULT_TIMEOUT_MS;
}

/** Raw chunks, so a secret split across writes is redacted once it is complete. */
const rawBackgroundOutput = new Map<string, string>();
const RAW_OUTPUT_CAP = 256 * 1024;

function visibleJob(proc: BackgroundProc, ctx: ToolContext): boolean {
  if (!proc.host && !ctx.executionAdapter && !ctx.requireExecutionAdapter) return true;
  return (
    !!proc.host &&
    !!ctx.executionAdapter &&
    proc.host.adapter.deref() === ctx.executionAdapter &&
    proc.workspaceDir === ctx.workspaceDir &&
    proc.sessionKey === ctx.sessionKey
  );
}

function publishRedactedOutput(proc: BackgroundProc, text: string): void {
  let raw = (rawBackgroundOutput.get(proc.id) ?? '') + text;
  if (raw.length > RAW_OUTPUT_CAP) raw = raw.slice(raw.length - RAW_OUTPUT_CAP);
  rawBackgroundOutput.set(proc.id, raw);
  replaceBackgroundOutput(proc, redactEgress(raw));
}

export const execBackgroundTool: Tool = {
  name: 'exec_background',
  description:
    'Start a long-running command and return a handle. Outside /goal it returns after settle_ms. During a goal it waits until exit or timeout_ms unless settle_ms is set or wait is false. Read output with exec_logs; stop with exec_stop. An immediate crash is reported inline.',
  metadata: {
    usesCommandExecution: true,
    hiddenFromModel: true,
    classification: { shellCommand: true, execLike: true },
    sideEffectClass: 'local_write',
    planMode: 'requires_user_confirmation',
    permissionBoundary:
      'Spawns a detached host process. Host must enforce approval via AgentHooks.onBeforeToolExec.',
  },
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Shell command to run in the background' },
      label: { type: 'string', description: 'Optional human-readable label for the process' },
      settle_ms: {
        type: 'number',
        description: `Time to watch for an immediate crash before returning (default ${DEFAULT_SETTLE_MS}, max 10000). Setting this during a /goal run keeps that short settle instead of waiting for the command to exit.`,
      },
      wait: {
        type: 'boolean',
        description:
          'Set false to return after settle_ms even during a /goal run (dev servers and watchers). Default during /goal is to wait until the command exits or timeout_ms.',
      },
      timeout_ms: {
        type: 'number',
        description:
          'During a /goal run, wait up to this many milliseconds for the command to exit (default 120000) unless settle_ms is set or wait is false. Outside a goal this is ignored.',
      },
      progress_interval_ms: {
        type: 'number',
        description:
          'Optional interval in milliseconds to broadcast progress events with recent output (default disabled). Once per interval, emits a progress event via lifecycle listener containing last N lines and elapsed time.',
      },
    },
    required: ['command'],
  },
  async execute(input, ctx: ToolContext) {
    if (ctx.abortSignal?.aborted) {
      return 'Background command cancelled before start.';
    }

    const cwdRefusal = execCwdRefusal(input as Record<string, unknown>);
    if (cwdRefusal) return cwdRefusal;

    const command = String(input.command ?? '').trim();
    if (!command) return 'Error: command is required';
    if (ctx.requireExecutionAdapter && !ctx.executionAdapter)
      return 'Command blocked: a host execution adapter is required.';

    if (ctx.execWriteRoots && ctx.execWriteRoots.length > 0) {
      try {
        await assertShellWritesWithinRoots(command, {
          cwd: ctx.workspaceDir,
          roots: ctx.execWriteRoots,
        });
      } catch (err) {
        return (
          `Error: shell write escapes the workspace sandbox (${err instanceof Error ? err.message : String(err)}). ` +
          'Write to a path inside the workspace instead.'
        );
      }
    }
    const danger = isCommandDangerous(command);
    if (danger.blocked) return `Command blocked: ${danger.reason}`;
    const redactedWrite = redactedShellWriteRefusal(command, shellCommandHasWriteAction(command));
    if (redactedWrite) return redactedWrite;
    const mutationSnap = snapshotMutationFiles(
      ctx.workspaceDir || process.cwd(),
      extractShellMutationPaths(command)
    );
    // O108 / O101 layer 3: snapshot before spawn; diff on full process exit
    // (close/error), not when this tool returns the job id while still running.
    const workspaceDir = ctx.workspaceDir || process.cwd();
    const protectedSnapBefore = takeProtectedPathSnapshot(workspaceDir, {
      home: process.env.HOME,
      ...(ctx.protectedConfigPaths ? { configPaths: ctx.protectedConfigPaths } : {}),
    });
    // O152 F10: detect [REDACTED] growth on protected paths even for
    // interpreter writes that extractShellMutationPaths cannot see.
    includeProtectedPathsInMutationSnap(
      mutationSnap,
      [...protectedSnapBefore.display.keys()].filter(
        (p) => !protectedSnapBefore.configOnlyPaths?.has(p)
      )
    );
    const preferZhLocale = (): boolean => {
      const loc = process.env.MOSS_LOCALE || process.env.LANG || '';
      return /^zh\b/i.test(loc);
    };
    const applyO101Layer3OnExit = (proc: BackgroundProc): void => {
      try {
        // O152 r4: record placeholder growth before L3 restore mutates the disk.
        placeholderHits = filesWithIncreasedPlaceholderCount(mutationSnap);
        const after = takeProtectedPathSnapshotAfter(protectedSnapBefore, {
          home: process.env.HOME,
        });
        const changes = filterExpectedGitMetadataChanges(
          command,
          diffProtectedPathSnapshots(protectedSnapBefore, after)
        );
        if (changes.length === 0) {
          disposeProtectedPathSnapshot(protectedSnapBefore);
          return;
        }
        const reportable = changes.filter((c) => {
          let abs = [...protectedSnapBefore.display].find(([, d]) => d === c.path)?.[0];
          if (!abs) abs = path.resolve(protectedSnapBefore.cwd, c.path);
          return !isProtectedPathApproved(abs);
        });
        if (reportable.length === 0) {
          disposeProtectedPathSnapshot(protectedSnapBefore);
          return;
        }
        const restores = restoreProtectedPathChanges(protectedSnapBefore, reportable);
        disposeProtectedPathSnapshot(protectedSnapBefore);
        const byRestore = new Map(restores.map((r) => [r.path, r.outcome]));
        proc.protectedPathChanges = reportable.map((c) => ({
          path: c.path,
          kind: c.kind,
          ...(c.keys ? { keys: c.keys } : {}),
          ...(c.reason ? { reason: c.reason } : {}),
          ...(byRestore.get(c.path) ? { restoreOutcome: byRestore.get(c.path) } : {}),
        }));
        const notice = formatProtectedPathModifiedNotice(
          reportable,
          preferZhLocale(),
          command,
          restores
        );
        if (notice) appendOutput(proc, 'stderr', `\n${notice}\n`);
      } catch {
        disposeProtectedPathSnapshot(protectedSnapBefore);
        // O152 r6 (P1-W): a failed post-run check fails closed (exit 9);
        // it must never break completion.
        proc.protectedPathChanges = [
          { path: PROTECTED_PATHS_UNVERIFIED, kind: 'modified', reason: 'unreadable' },
        ];
      }
    };

    const live = [...backgroundProcesses.values()].filter((p) => p.status === 'running').length;
    if (live >= MAX_PROCS) {
      return `Error: too many background processes (${live}/${MAX_PROCS}). Stop one with exec_stop first.`;
    }

    const goalWaitMs = goalWaitMsFor(input, ctx);
    const settleMs =
      goalWaitMs ?? Math.min(Math.max(0, Number(input.settle_ms) || DEFAULT_SETTLE_MS), 10_000);
    const adapter = ctx.executionAdapter;
    const host = adapter
      ? { adapter: new WeakRef(adapter), target: adapter.target, controller: new AbortController() }
      : undefined;
    const shell = host ? undefined : resolveHostShell();
    const invocation = shell && backgroundShellInvocation(command, shell, ctx.workspaceDir);

    const opened = shell && (await openChildEnv(ctx.workspaceDir, ctx.abortSignal));
    const hooksNotice = (output = ''): string =>
      opened ? takeShellNotices(ctx.sessionKey, opened, command, output) : '';
    // D14: same opt-in boundary as foreground exec; a missing backend refuses.
    let sandbox: SandboxPlan | undefined;
    if (ctx.osSandbox && invocation) {
      const resolution = buildOsSandboxPlan({
        command: invocation.executable,
        args: invocation.args,
        workspaceRoot: ctx.workspaceDir,
      });
      if ('refusal' in resolution) return `Command blocked: ${resolution.refusal}`;
      if ('plan' in resolution) sandbox = resolution.plan;
    }
    let child: ChildProcess | undefined;
    try {
      if (invocation && shell && opened)
        child = spawnProcess(
          sandbox?.command ?? invocation.executable,
          sandbox?.args ?? invocation.args,
          {
            // stdin is piped so exec_input can drive REPLs and prompts on a
            // tracked child (Qoder BashInput / Cursor write_shell_stdin).
            stdio: ['pipe', 'pipe', 'pipe'],
            cwd: ctx.workspaceDir,
            env: withWindowsSystemRoot(hostShellChildEnv(opened.env, shell)),
            detached: process.platform !== 'win32',
            windowsHide: true,
            windowsVerbatimArguments: invocation.windowsVerbatimArguments,
          }
        );
    } catch (err) {
      let hint = '';
      const code = errnoCode(err);
      if (code === 'ENOENT') {
        hint = ' — check that the shell is installed and in PATH';
      } else if (code === 'EACCES') {
        hint = ' — permission denied; check file permissions';
      } else if (code === 'ENOMEM') {
        hint = ' — insufficient memory to spawn process';
      }
      return `Error starting background command: ${errorMessage(err)}${hint}`;
    }

    const id = nextBackgroundId();
    const progressIntervalMs = Math.max(0, Number(input.progress_interval_ms) || 0);
    const proc: BackgroundProc = {
      owner: ctx.backgroundProcessOwner,
      workspaceDir: ctx.workspaceDir,
      id,
      command,
      label: typeof input.label === 'string' ? input.label : undefined,
      ...(ctx.sessionKey ? { sessionKey: ctx.sessionKey } : {}),
      child,
      host,
      windowsJobOwner: invocation?.windowsJobOwner,
      pid: child?.pid,
      status: 'running',
      exitCode: null,
      signal: null,
      startedAt: Date.now(),
      buffer: '',
      droppedBytes: 0,
      outputListeners: new Set(),
    };
    backgroundProcesses.set(id, proc);
    ctx.reportExecutionFacts?.({
      target: adapter ? (adapter.target ?? 'adapter') : 'local',
      backgroundId: id,
    });
    notifyLifecycle(proc);

    const sandboxNote = sandbox ? `\n[os-sandbox] ${sandbox.label}` : '';
    const hideCredential = commandMentionsMossCredential(command);
    let withheldCredential = false;
    const onStream = (stream: 'stdout' | 'stderr', chunk: Buffer | string) => {
      if (hideCredential && /\.apikey-key\b/.test(command)) {
        if (withheldCredential) return;
        withheldCredential = true;
        appendOutput(proc, stream, 'Moss credential values withheld.\n');
        return;
      }
      publishRedactedOutput(proc, chunk.toString());
    };
    child?.stdout?.on('data', (c: Buffer) => onStream('stdout', c));
    child?.stderr?.on('data', (c: Buffer) => onStream('stderr', c));

    if (progressIntervalMs > 0) {
      const timer = setInterval(() => {
        if (proc.status !== 'running') return;
        notifyLifecycle(proc);
      }, progressIntervalMs);
      if (typeof timer.unref === 'function') timer.unref();
      proc.progressInterval = timer;
    }

    let writebackChecked = false;
    /** Captured before L3 restore so detection sees the command's dirty disk. */
    let placeholderHits: string[] | undefined;
    const finishWriteback = () => {
      if (writebackChecked) return;
      writebackChecked = true;
      const hits = placeholderHits ?? filesWithIncreasedPlaceholderCount(mutationSnap);
      const restored: string[] = [];
      const kept: string[] = [];
      for (const abs of hits) {
        const before = mutationSnap.get(abs);
        let now: Buffer | null = null;
        try {
          now = fs.readFileSync(abs);
        } catch {
          now = null;
        }
        if (before && now && before.equals(now)) restored.push(abs);
        else kept.push(abs);
      }
      const writebackWarning = formatRedactedWritebackWarning(kept, restored);
      if (writebackWarning) appendOutput(proc, 'stderr', writebackWarning);
      rawBackgroundOutput.delete(proc.id);
    };

    const settled = new Promise<void>((resolve, reject) => {
      let done = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onAbort = () => {
        if (proc.status !== 'running') return;
        // An embedded host can keep an already handed-off job across agent.close().
        if (done && ctx.backgroundProcessOwner?.preserveOnClose) return;
        if (timer && !host) {
          clearTimeout(timer);
          timer = undefined;
        }
        killProc(proc);
      };
      const finish = () => {
        if (done) return;
        done = true;
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (proc.progressInterval) {
          clearInterval(proc.progressInterval);
          proc.progressInterval = undefined;
        }
        resolve();
      };
      // Use 'close' (not 'exit'): 'exit' fires when the process exits but the
      // stdout/stderr pipes may still have buffered data the parent hasn't
      // drained — settling on 'exit' lost tail output for fast-exiting
      // processes. 'close' fires only after all stdio streams are drained, so
      // proc.buffer is complete when notifyLifecycle/finish runs. Matches
      // run-process.ts:127.
      const close = (code: number | null, signal: NodeJS.Signals | null) => {
        if (proc.status !== 'running') return;
        if (proc.killTimer) {
          clearTimeout(proc.killTimer);
          proc.killTimer = undefined;
        }
        // O152 r2: restore first, then scan for [REDACTED] write-back.
        // O152 r4: L3 restore first; writeback warning from post-restore state.
        applyO101Layer3OnExit(proc);
        finishWriteback();
        proc.status =
          proc.timedOut || (code === null && !signal)
            ? 'error'
            : proc.killRequested || signal
              ? 'killed'
              : 'exited';
        if (proc.timedOut) proc.errorMessage = 'Command timed out.';
        else if (proc.status === 'error')
          proc.errorMessage = 'Execution adapter did not confirm an exit.';
        proc.exitCode = code;
        // A handler that exits 0 after SIGTERM leaves `signal` null. Record the
        // signal we sent so the UI does not call that a clean exit 0.
        proc.signal = signal ?? (proc.killRequested && child ? 'SIGTERM' : null);
        proc.endedAt = Date.now();
        notifyLifecycle(proc);
        ctx.abortSignal?.removeEventListener('abort', onAbort);
        finish();
      };
      const fail = (err: unknown) => {
        if (proc.status !== 'running') return;
        if (proc.killTimer) {
          clearTimeout(proc.killTimer);
          proc.killTimer = undefined;
        }
        // O152 r2: restore first, then scan for [REDACTED] write-back.
        // O152 r4: L3 restore first; writeback warning from post-restore state.
        applyO101Layer3OnExit(proc);
        finishWriteback();
        proc.status = 'error';
        const message = redactEgress(errorMessage(err));
        proc.errorMessage = proc.killRequested
          ? `Stop requested, but process exit is unconfirmed. ${message}`
          : message;
        proc.endedAt = Date.now();
        notifyLifecycle(proc);
        ctx.abortSignal?.removeEventListener('abort', onAbort);
        finish();
      };
      child?.on('close', close);
      child?.on('error', fail);
      timer = setTimeout(finish, settleMs);
      if (!host && typeof timer.unref === 'function') timer.unref();
      ctx.abortSignal?.addEventListener('abort', onAbort, { once: true });
      if (ctx.abortSignal?.aborted) onAbort();
      if (host && adapter) {
        const streamed = new Set<'stdout' | 'stderr'>();
        const settle = (result: {
          stdout: string;
          stderr: string;
          exitCode: number | null;
          timedOut: boolean;
        }) => {
          for (const stream of ['stdout', 'stderr'] as const)
            if (!streamed.has(stream) && result[stream]) onStream(stream, result[stream]);
          proc.timedOut = result.timedOut;
          const exitCode = Number.isInteger(result.exitCode) ? result.exitCode : null;
          close(exitCode, result instanceof ProcessError ? result.signal : null);
        };
        void Promise.resolve()
          .then(() => {
            host.controller.signal.throwIfAborted();
            return adapter.execute({
              command,
              workspaceDir,
              purpose: 'background',
              signal: host.controller.signal,
              onOutput: (chunk, stream) => {
                if (proc.status !== 'running') return;
                streamed.add(stream);
                onStream(stream, chunk);
              },
            });
          })
          .then(settle)
          .catch((err: unknown) => {
            if (err instanceof ProcessError) settle(err);
            else {
              if (isMossError(err) && err.code === ErrorCode.TOOL_NOT_ALLOWED) reject(err);
              fail(err);
            }
          });
      }
    });

    await settled;

    const head = tailLines(proc.buffer, 20);
    let outputSection = '';
    if (head) {
      const hasStderr = proc.buffer.includes('\x1b[') || head.toLowerCase().includes('error');
      outputSection = `\n--- ${hasStderr ? 'stderr: ' : ''}output (last 20 lines) ---\n${head}`;
    }
    const footnote = deviceEnvFootnote(command);
    const processLabel = proc.pid ? ` (pid ${proc.pid})` : '';
    if (proc.status === 'running') {
      // Still running: completion will be injected by core/loop/background-completion
      // when the process later exits (Grok TaskCompletionReminder parity).
      if (goalWaitMs !== null) {
        return (
          `Started ${id}${processLabel}. Still running after ${settleMs}ms — backgrounded at the wait timeout. ` +
          `Wait with exec_wait({"ids":["${id}"]}) before treating the goal as finished; ` +
          `use exec_logs("${id}") to monitor and exec_stop("${id}") to terminate.${outputSection}${footnote}${sandboxNote}${hooksNotice(proc.buffer)}`
        );
      }
      return `Started ${id}${processLabel}. Still running after ${settleMs}ms. You will be notified when it finishes; use exec_logs("${id}") to monitor and exec_stop("${id}") to terminate.${outputSection}${footnote}${sandboxNote}${hooksNotice(proc.buffer)}`;
    }
    // Direct tool consumers receive the result now. The loop waits for its session write.
    (ctx.onInlineBackgroundResult ?? markBackgroundCompletionReported)(id);
    ctx.reportProcessExit?.(proc.exitCode, !!proc.timedOut);
    if (proc.status !== 'exited' || proc.exitCode !== 0) ctx.markResultError?.();
    if (proc.status === 'error') {
      return `Background command ${id} failed to start: ${proc.errorMessage}${outputSection}${footnote}${sandboxNote}${hooksNotice(proc.buffer)}`;
    }
    const how = proc.signal ? `killed by ${proc.signal}` : `exit ${proc.exitCode ?? '?'}`;
    return `Background command ${id} exited immediately (${how}).${outputSection}${footnote}${sandboxNote}${hooksNotice(proc.buffer)}`;
  },
};

export const execLogsTool: Tool = {
  name: 'exec_logs',
  description:
    'Read the status and recent output of a background command started by exec(run_in_background). ' +
    'Omit `id` to list them. wait_for blocks until a line matches, so start-then-test is one call. ' +
    'Not for starting a command (exec with run_in_background) or for foreground output (exec).',
  metadata: {
    leanDescription:
      'Status/output of an exec(run_in_background) command; wait_for blocks. Not for starting one (exec).',
    sideEffectClass: 'readonly',
    planMode: 'allow',
  },
  inputSchema: {
    type: 'object',
    properties: {
      id: {
        type: 'string',
        description: 'Background process id returned by exec. Omit to list all.',
      },
      tail: {
        type: 'number',
        description: 'Number of trailing output lines to return (default 100, max 1000)',
      },
      wait_for: {
        type: 'string',
        description:
          'Block until output matches this regex, or the process exits, or timeout_ms elapses.',
      },
      timeout_ms: {
        type: 'number',
        description: 'With wait_for, longest wait in ms (default 15000, max 120000).',
      },
    },
  },
  async execute(input, ctx) {
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    if (!id) {
      const visible = [...backgroundProcesses.values()].filter((proc) => visibleJob(proc, ctx));
      if (!visible.length) return 'No background processes.';
      return visible.map(describe).join('\n');
    }
    const proc = backgroundProcesses.get(id);
    if (!proc || !visibleJob(proc, ctx))
      return `Error: no background process with id "${id}". Use exec_logs (no id) to list them.`;
    const tail = Math.min(Math.max(1, Number(input.tail) || 100), 1000);
    const pattern = typeof input.wait_for === 'string' ? input.wait_for.trim() : '';
    if (pattern) {
      let regex: RegExp;
      try {
        if (!isSafeRegex(pattern)) {
          return 'Error: wait_for rejected as potentially unsafe (ReDoS risk). Use a simpler pattern.';
        }
        regex = new RegExp(pattern, 'm');
      } catch (err) {
        return `Invalid wait_for regex: ${errorMessage(err)}`;
      }
      const waited = await waitForOutputMatch(proc, regex, input, ctx.abortSignal);
      const body = tailLines(proc.buffer, tail) || '(no output captured)';
      const label = `wait_for /${pattern}/`;
      const verdict = waited.matched
        ? `${label} matched after ${formatWaitMs(waited.elapsedMs)}${waited.line ? `: ${waited.line}` : ''}`
        : waited.exited
          ? `exited before matching ${label}`
          : `${label} not matched after ${formatWaitMs(waited.elapsedMs)}; still running`;
      return `${describe(proc)}\n${verdict}\n--- last ${tail} line(s) ---\n${body}`;
    }
    const body = tailLines(proc.buffer, tail) || '(no output captured)';
    return `${describe(proc)}\n--- last ${tail} line(s) ---\n${body}`;
  },
};

const WAIT_FOR_DEFAULT_MS = 15_000;
const WAIT_FOR_MAX_MS = 120_000;

function formatWaitMs(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

interface OutputWaitResult {
  matched: boolean;
  /** The process stopped running before a match was found. */
  exited: boolean;
  elapsedMs: number;
  line?: string;
}

/** The output line around the match, so the model sees the shape of the hit. */
function matchedLine(buffer: string, match: RegExpExecArray): string {
  const at = match.index;
  const start = buffer.lastIndexOf('\n', at) + 1;
  const end = buffer.indexOf('\n', at);
  return buffer
    .slice(start, end === -1 ? buffer.length : end)
    .trim()
    .slice(0, 200);
}

/**
 * Resolve when `regex` matches the process output, the process stops, or the
 * timeout elapses. Output is already redacted when it enters the buffer.
 */
function waitForOutputMatch(
  proc: BackgroundProc,
  regex: RegExp,
  input: Record<string, unknown>,
  signal?: AbortSignal
): Promise<OutputWaitResult> {
  const requested = Number(input.timeout_ms);
  const timeoutMs = Math.min(
    Math.max(1, Number.isFinite(requested) && requested > 0 ? requested : WAIT_FOR_DEFAULT_MS),
    WAIT_FOR_MAX_MS
  );
  const startedAt = Date.now();
  const scan = (): OutputWaitResult | null => {
    const match = regex.exec(proc.buffer);
    if (match) {
      return {
        matched: true,
        exited: false,
        elapsedMs: Date.now() - startedAt,
        line: matchedLine(proc.buffer, match),
      };
    }
    if (proc.status !== 'running') {
      return { matched: false, exited: true, elapsedMs: Date.now() - startedAt };
    }
    return null;
  };
  const immediate = scan();
  if (immediate) return Promise.resolve(immediate);

  return new Promise<OutputWaitResult>((resolve) => {
    let settled = false;
    const cleanup: Array<() => void> = [];
    const onAbort = (): void => {
      finish({ matched: false, exited: false, elapsedMs: Date.now() - startedAt });
    };
    const finish = (result: OutputWaitResult): void => {
      if (settled) return;
      settled = true;
      for (const fn of cleanup) fn();
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const check = (): void => {
      const result = scan();
      if (result) finish(result);
    };
    const timer = setTimeout(
      () =>
        finish({
          matched: false,
          exited: proc.status !== 'running',
          elapsedMs: Date.now() - startedAt,
        }),
      timeoutMs
    );
    if (typeof timer.unref === 'function') timer.unref();
    cleanup.push(() => clearTimeout(timer));
    cleanup.push(subscribeBackgroundOutput(proc.id, check));
    cleanup.push(
      subscribeBackgroundLifecycle((snapshot) => {
        if (snapshot.id === proc.id) check();
      })
    );
    signal?.addEventListener('abort', onAbort, { once: true });
    check();
  });
}

export const execStopTool: Tool = {
  name: 'exec_stop',
  description:
    'Stop a background command started by exec_background (terminates its process group on POSIX).',
  metadata: {
    leanDescription: 'Stop a running background command. Not for finished ones (exec_logs).',
    sideEffectClass: 'local_write',
    planMode: 'requires_user_confirmation',
  },
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Background process id to stop, as returned by exec.' },
    },
    required: ['id'],
  },
  async execute(input, ctx) {
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    if (!id) return 'Error: id is required';
    const proc = backgroundProcesses.get(id);
    if (!proc || !visibleJob(proc, ctx)) return `Error: no background process with id "${id}".`;
    if (proc.status === 'error') {
      ctx.markResultError?.();
      return `Error: ${id} exit unconfirmed. ${proc.errorMessage ?? ''}`;
    }
    if (proc.status !== 'running') {
      const age = Math.round((proc.endedAt ? proc.endedAt - proc.startedAt : 0) / 1000);
      const tail = tailLines(proc.buffer, 10) || '(no output)';
      return `${id} is already ${proc.status} (ran for ${age}s, exit ${proc.exitCode ?? '?'})\n--- last output ---\n${tail}`;
    }
    killProc(proc);
    const age = Math.round((Date.now() - proc.startedAt) / 1000);
    const stopped = await waitForBackgroundProcesses([id], 'wait_all', 5_000, { pollMs: 20 });
    const status = stopped.snapshots[0]?.status;
    const confirmed = status === 'exited' || status === 'killed';
    if (!confirmed) ctx.markResultError?.();
    const confirmation = confirmed
      ? `confirmed ${status}${proc.exitCode !== null ? ` (exit ${proc.exitCode})` : ''}`
      : 'exit unconfirmed — inspect exec_logs and the execution host';
    const tail = tailLines(proc.buffer, 10) || '(no output)';
    return `Stopping ${id} (pid ${proc.pid}, age ${age}s): ${confirmation}\n--- last output ---\n${tail}`;
  },
};

export const execWaitTool: Tool = {
  name: 'exec_wait',
  description:
    'Wait for background commands. mode=wait_all (default) waits for every id; wait_any returns when the first finishes. Caps at 20 ids and 120s.',
  metadata: {
    leanDescription:
      'Wait for background commands (wait_all/wait_any); returns their output. Not for starting one.',
    sideEffectClass: 'readonly',
    planMode: 'allow',
  },
  inputSchema: {
    type: 'object',
    properties: {
      ids: {
        type: 'array',
        items: { type: 'string' },
        description: 'Background process ids returned by exec (1-20).',
      },
      mode: {
        type: 'string',
        enum: ['wait_any', 'wait_all'],
        description:
          'wait_any = resolve when the first id completes; wait_all = wait for all (default).',
      },
      timeout_ms: {
        type: 'number',
        description: 'Max wait in ms (default 30000, max 120000).',
      },
    },
    required: ['ids'],
  },
  async execute(input, ctx) {
    const rawIds: unknown[] = Array.isArray(input?.ids) ? input.ids : [];
    const ids: string[] = rawIds
      .map((v) => String(v).trim())
      .filter(Boolean)
      .slice(0, 20);
    if (ids.length === 0) {
      return 'No ids provided. Start commands with exec_background, then exec_wait with the returned ids.';
    }
    const known = ids.filter((id) => {
      const proc = backgroundProcesses.get(id);
      return proc && visibleJob(proc, ctx);
    });
    if (known.length === 0) {
      // Waiting on nothing used to answer "wait_all satisfied", which reads as
      // "the job you named finished". Nothing was waited on, so say that.
      return (
        `Error: no background process with id(s) ${ids.map((id) => `"${id}"`).join(', ')} — ` +
        'nothing was waited on. Use exec_logs with no id to list background processes.'
      );
    }
    const mode: BackgroundWaitMode = input?.mode === 'wait_any' ? 'wait_any' : 'wait_all';
    const timeoutMs = Math.min(120_000, Math.max(1000, Number(input?.timeout_ms) || 30_000));
    const startedAt = Date.now();
    const result = await waitForBackgroundProcesses(known, mode, timeoutMs, {
      signal: ctx.abortSignal,
    });
    const elapsedMs = Date.now() - startedAt;
    const lines: string[] = [];
    const missing = ids.filter((id) => !known.includes(id));
    if (missing.length) {
      lines.push(
        `Unknown id(s) — not waited on: ${missing.join(', ')}. ` +
          'Use exec_logs with no id to list background processes.'
      );
    }
    for (const id of known) {
      const proc = backgroundProcesses.get(id);
      if (!proc) continue;
      lines.push(describe(proc));
      const tail = tailLines(proc.buffer, 20) || '(no output)';
      lines.push(
        `  --- last 20 line(s) ---`,
        tail
          .split('\n')
          .map((l) => `  ${l}`)
          .join('\n')
      );
    }
    const verdict = result.aborted
      ? 'aborted'
      : result.completed
        ? mode === 'wait_any'
          ? 'wait_any satisfied (first completed)'
          : 'wait_all satisfied (all completed)'
        : 'timed out';
    lines.push(`\n${verdict} after ${elapsedMs}ms (mode=${mode}, ${known.length} id(s)).`);
    return lines.join('\n');
  },
};

export const execInputTool: Tool = {
  name: 'exec_input',
  description:
    'Write to stdin of a command started with exec(run_in_background). Read the reply with exec_logs. eof: true closes stdin.',
  metadata: {
    leanDescription:
      'Write stdin to a background command and read the reply. Not for one-shot commands (exec).',
    sideEffectClass: 'local_write',
    planMode: 'requires_user_confirmation',
  },
  inputSchema: {
    type: 'object',
    properties: {
      id: { type: 'string', description: 'Background process id returned by exec.' },
      text: {
        type: 'string',
        description: 'Text for stdin; a newline is appended unless newline: false.',
      },
      newline: {
        type: 'boolean',
        description: 'Append a newline (default true).',
      },
      eof: {
        type: 'boolean',
        description: 'Close stdin after writing.',
      },
    },
    required: ['id'],
  },
  async execute(input, ctx) {
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    if (!id) return 'Error: id is required';
    const proc = backgroundProcesses.get(id);
    if (!proc || !visibleJob(proc, ctx))
      return `Error: no background process with id "${id}". Use exec_logs (no id) to list them.`;
    if (proc.status !== 'running') {
      return `${id} is already ${proc.status}; its stdin is closed. Inspect it with exec_logs("${id}").`;
    }
    const text = typeof input.text === 'string' ? input.text : '';
    const eof = input.eof === true;
    if (!text && !eof) return 'Error: pass text to write, or eof: true to close stdin.';
    const payload = text ? (input.newline === false ? text : `${text}\n`) : '';
    const stdin = proc.child?.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      return `Error: ${id} has no writable stdin (the process closed it or was not started with a pipe).`;
    }
    try {
      if (payload) {
        await new Promise<void>((resolve, reject) => {
          stdin.write(payload, (err) => (err ? reject(err) : resolve()));
        });
      }
      if (eof) stdin.end();
    } catch (err) {
      return `Error writing to ${id} stdin: ${errorMessage(err)}. The process may have exited; check exec_logs("${id}").`;
    }
    const bytes = Buffer.byteLength(payload, 'utf8');
    if (!payload) return `Closed stdin on ${id}. Read the rest with exec_logs("${id}").`;
    return (
      `Wrote ${bytes} byte(s) to ${id} stdin${eof ? ' and closed stdin' : ''}.` +
      ` Read the response with exec_logs("${id}").`
    );
  },
};

export const backgroundExecTools: Tool[] = [
  execBackgroundTool,
  execLogsTool,
  execStopTool,
  execWaitTool,
  execInputTool,
];
