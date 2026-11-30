import fs from 'node:fs';
import path from 'node:path';
import { runProcess, ProcessError } from '../utils/run-process.js';
import {
  hostShellChildEnv,
  resolveHostShell,
  takeCmdFallbackToolNote,
} from '../utils/host-shell.js';
import { windowsMissingCommand } from '../utils/windows-missing-command.js';
import type { Tool } from '../core/tools/tool-types.js';
import { isCommandDangerous } from '../safety/channel-safety.js';
import { assertShellWritesWithinRoots } from '../safety/shell-write-sandbox.js';
import { buildOsSandboxPlan, type SandboxPlan } from '../safety/os-sandbox.js';
import {
  createSubagentTool,
  fanOutSubagentsTool,
  subagentResumeTool,
  subagentStatusTool,
  subagentStopTool,
} from './create-subagent.js';
import { mergeSubagentPatchTool } from './merge-subagent-patch.js';
import { readImageTool } from './read-image-tool.js';
import { readPdfTool } from './read-pdf.js';
import { reviewChangesTool } from './review-tools.js';
import { createWebFetchTool } from './web-fetch.js';
import { createWebSearchTool } from './web-search.js';
import { backgroundExecTools } from './background-exec.js';
import { createExecEventCollector, formatExecEventResult } from './exec-events.js';
import { harnessTools } from './harness-tools.js';
import { diagnosticsTool } from './diagnostics.js';
import { deviceTools } from './device-tools.js';
import { evidenceTools } from './evidence-tools.js';
import { taskTools } from './task-tools.js';
import {
  EXEC_MAX_FOREGROUND_TIMEOUT_MS,
  execCwdRefusal,
  globalToolStateManager,
  looksBinary,
  openChildEnv,
  resolveForegroundTimeoutMs,
  takeShellNotices,
} from './tool-helpers.js';

export { looksBinary };

import {
  extractShellMutationPaths,
  shellCommandHasWriteAction,
} from '../context/stale-read-invalidate.js';
import { deviceEnvFootnote } from '../utils/safe-child-env.js';
import { createRedactingChunkWriter, presentToolOutput } from '../safety/tool-output-redact.js';
import {
  filesWithIncreasedPlaceholderCount,
  formatRedactedWritebackWarning,
  includeProtectedPathsInMutationSnap,
  redactedShellWriteRefusal,
  snapshotMutationFiles,
} from '../safety/redacted-writeback.js';
import {
  diffProtectedPathSnapshots,
  filterExpectedGitMetadataChanges,
  formatProtectedPathModifiedNotice,
  takeProtectedPathSnapshot,
  takeProtectedPathSnapshotAfter,
  restoreProtectedPathChanges,
  disposeProtectedPathSnapshot,
  PROTECTED_PATHS_UNVERIFIED,
  type ProtectedPathChange,
} from '../safety/protected-path-snapshot.js';
import { isProtectedPathApproved } from '../safety/protected-path-approvals.js';
import { spillToolOutput } from './tool-output-spill.js';

// Re-export tools from extracted modules for backward compatibility.
export {
  readFileTool,
  writeFileTool,
  editFileTool,
  multiEditTool,
  moveFileTool,
  listDirectoryTool,
} from './file-tools.js';
export { searchFilesTool, searchCodeTool } from './search-tools.js';
export { applyPatchTool } from './patch-tool.js';
export { todoWriteTool } from './todo-tool.js';
export { ToolStateManager } from './tool-helpers.js';
export {
  harnessTools,
  runTestsTool,
  summarizeVerificationResult,
  extractVerificationFailurePreview,
} from './harness-tools.js';
export { askUserQuestionTool } from './ask-user-question.js';

const EXEC_DESCRIPTION_BASE =
  'Run a shell command in the workspace (cwd does not persist). Not for reading, editing, listing or searching files, or for running the test suite — use read_file, edit_file, list_directory, search_code, search_files and run_tests instead; prefer them over cat/sed/find/grep. ' +
  'Use absolute paths; do not cd. Chain with && only when the next step must not run if this one fails. ' +
  'For servers, watchers, or anything that may not exit, set run_in_background, then exec_logs / exec_stop. Before claiming completion, stop what you started unless the user asked it to keep running. ' +
  'Set event: true when you want each output line as its own event (a probe, a server boot log) instead of one blob at the end. ' +
  'Reads outside the workspace are allowed. Secret-like output, including Moss config and keys, is removed. Every MOSS_DEVICE_* value is hidden; a footnote lists names that are set — do not claim a hidden variable is unset.';

export function execToolDescription(shell = resolveHostShell()): string {
  return shell.description
    ? `${EXEC_DESCRIPTION_BASE} ${shell.description}`
    : EXEC_DESCRIPTION_BASE;
}

/**
 * Foreground shell backgrounding idioms exec refuses. `start /b` is matched
 * under pwsh as well as cmd: `cmd /c start /b …` reaches cmd.exe from pwsh,
 * and the block message names `start /b` for every shell kind.
 * @internal exported for tests
 */
export function usesUntrackedShellBackground(command: string, shellKind: string): boolean {
  const withoutQuotedText = command
    .replace(/'(?:\\.|[^'\\])*'/g, ' ')
    .replace(/"(?:\\.|[^"\\])*"/g, ' ');
  if (shellKind === 'sh') {
    return (
      /(?<!&)&(?:\s|$)/.test(withoutQuotedText) || /\b(?:nohup|disown)\b/.test(withoutQuotedText)
    );
  }
  if (shellKind === 'pwsh') {
    return /\bstart-job\b/i.test(withoutQuotedText) || /\bstart\s+\/b\b/i.test(withoutQuotedText);
  }
  return /\bstart\s+\/b\b/i.test(withoutQuotedText);
}

/** O152 r4: detect placeholder growth, L3-restore, then warn from post-restore state. */
function redactedWritebackAfterL3(
  mutationSnap: Map<string, Buffer | null>,
  l3NoticeFn: () => string
): { l3Notice: string; writebackWarning: string } {
  // Capture command effect while disk is still dirty (needed for detection).
  const hits = filesWithIncreasedPlaceholderCount(mutationSnap);
  // L3 restore first (r4 / steering).
  const l3Notice = l3NoticeFn();
  // Post-restore: split hits into restored vs kept.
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
  return {
    l3Notice,
    writebackWarning: formatRedactedWritebackWarning(kept, restored),
  };
}

export const execTool: Tool = {
  name: 'exec',
  // Resolved on first read (tool-list build or exec), not at import. cli-main
  // imports this module for every subcommand; probing pwsh here blocks startup.
  get description() {
    return execToolDescription();
  },
  metadata: {
    leanDescription:
      'Run one shell command; returns stdout, stderr, exit code. Long-running: run_in_background. Not for reads/search/edits.',
    promptGuidelines: [
      'For a server, watcher, or anything that may not exit, use run_in_background, then read output with exec_logs or stop it with exec_stop.',
      'Before finishing, stop jobs you started unless the user asked them to stay live.',
    ],
    classification: { verifyShell: true, shellCommand: true, execLike: true },
    maxResultTokens: 4_500,
    truncationHint: 'output was cut — narrow the command (grep/head/tail) to the slice you need',
    sideEffectClass: 'local_write',
    planMode: 'requires_user_confirmation',
    permissionBoundary:
      'Host must enforce approval via AgentHooks.onBeforeToolExec. Do not allow unattended exec without explicit user consent.',
  },
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Shell command to execute' },
      timeout_ms: {
        type: 'number',
        description:
          'Timeout in ms (default 120000, max 600000). Use run_in_background for processes that do not exit.',
      },
      run_in_background: {
        type: 'boolean',
        description:
          'Start in the background and return a handle. During /goal the command waits until exit or timeout_ms unless wait is false or settle_ms is set. Do not append "&".',
      },
      settle_ms: {
        type: 'number',
        description:
          'With run_in_background, watch this many ms for an immediate crash (default 1200, max 10000).',
      },
      wait: {
        type: 'boolean',
        description: 'With run_in_background, false returns after settle_ms even during /goal.',
      },
      label: {
        type: 'string',
        description: 'Optional label shown in exec_logs.',
      },
      event: {
        type: 'boolean',
        description:
          'Foreground only: emit one event per output line as it arrives (result lists them as [n] line) so a long-running server is observed line by line. Use exec_logs for run_in_background.',
      },
    },
    required: ['command'],
  },
  async execute(input, ctx) {
    const cwdRefusal = execCwdRefusal(input as Record<string, unknown>);
    if (cwdRefusal) return cwdRefusal;
    // Claude Code Bash parity: run_in_background on the main exec tool so the
    // model does not have to discover a separate background tool.
    if (input.run_in_background === true) {
      const { execBackgroundTool } = await import('./background-exec.js');
      return execBackgroundTool.execute(
        {
          command: input.command,
          ...(typeof input.label === 'string' ? { label: input.label } : {}),
          ...(input.timeout_ms !== undefined ? { timeout_ms: input.timeout_ms } : {}),
          ...(input.settle_ms !== undefined ? { settle_ms: input.settle_ms } : {}),
          ...(input.wait !== undefined ? { wait: input.wait } : {}),
        },
        ctx
      );
    }
    // An empty command spawns a shell that prints nothing, so the result read
    // as "(no output)" — the same answer as a command that ran and was quiet.
    // Nothing ran; say so instead of implying a silent success.
    if (typeof input.command !== 'string' || !input.command.trim()) {
      return 'Error: exec needs a command. Nothing ran — pass the shell command to execute (e.g. "npm test").';
    }
    const requestedTimeout = Number(input.timeout_ms);
    const { timeoutMs } = resolveForegroundTimeoutMs(input.timeout_ms);
    const shell = resolveHostShell();
    if (shell.kind !== 'sh' && /\buname\b/i.test(String(input.command ?? ''))) {
      return `Command skipped: uname is not available on Windows ${shell.kind}.\n${shell.description}`;
    }
    const safetyCheck = isCommandDangerous(input.command);
    if (safetyCheck.blocked) {
      return `Command blocked: ${safetyCheck.reason}`;
    }
    if (ctx.execWriteRoots && ctx.execWriteRoots.length > 0) {
      try {
        await assertShellWritesWithinRoots(input.command, {
          cwd: ctx.workspaceDir,
          roots: ctx.execWriteRoots,
        });
      } catch (err) {
        return (
          `Command blocked: shell write escapes the workspace sandbox (${err instanceof Error ? err.message : String(err)}). ` +
          'Write to a path inside the workspace instead, or use write_file/edit_file (they enforce the same boundary).'
        );
      }
    }
    const commandText = String(input.command ?? '');
    if (usesUntrackedShellBackground(commandText, shell.kind)) {
      return (
        'Command blocked: foreground shell backgrounding (`&`, nohup, disown, or start /b) creates a process Moss cannot track or stop. ' +
        'Re-run with `run_in_background: true`; it returns the id/pid and exec_stop can confirm the process ended.'
      );
    }
    const redactedWrite = redactedShellWriteRefusal(
      commandText,
      shellCommandHasWriteAction(commandText)
    );
    if (redactedWrite) return redactedWrite;
    const mutationSnap = snapshotMutationFiles(
      ctx.workspaceDir,
      extractShellMutationPaths(commandText)
    );
    // O101 layer 3: metadata snapshot of protected paths (mtime/size/hash only).
    const protectedSnapBefore = takeProtectedPathSnapshot(ctx.workspaceDir, {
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
    const o101NoticeAfter = (cmd: string): string => {
      try {
        const after = takeProtectedPathSnapshotAfter(protectedSnapBefore, {
          home: process.env.HOME,
        });
        const changes = filterExpectedGitMetadataChanges(
          cmd,
          diffProtectedPathSnapshots(protectedSnapBefore, after)
        );
        if (changes.length === 0) {
          disposeProtectedPathSnapshot(protectedSnapBefore);
          return '';
        }
        // O152 F3: drop paths the user approved (y/a) — do not restore or
        // mark the run incomplete for those.
        const reportable = changes.filter((c) => {
          let abs = [...protectedSnapBefore.display].find(([, d]) => d === c.path)?.[0];
          if (!abs) abs = path.resolve(protectedSnapBefore.cwd, c.path);
          return !isProtectedPathApproved(abs);
        });
        if (reportable.length === 0) {
          disposeProtectedPathSnapshot(protectedSnapBefore);
          return '';
        }
        // O152: restore restore-eligible paths before the notice / session
        // persist, so a wiped `.git` does not also trip a SESSION exit 7.
        const restores = restoreProtectedPathChanges(protectedSnapBefore, reportable);
        disposeProtectedPathSnapshot(protectedSnapBefore);
        // O152 F9b: structured report; the run outcome must not depend on
        // the marker surviving output truncation.
        const byRestore = new Map(restores.map((r) => [r.path, r.outcome]));
        ctx.reportProtectedPathChanges?.(
          reportable.map((c) => ({
            path: c.path,
            kind: c.kind,
            ...(c.keys ? { keys: [...c.keys] } : {}),
            ...(c.reason ? { reason: c.reason } : {}),
            ...(byRestore.get(c.path) ? { restoreOutcome: String(byRestore.get(c.path)) } : {}),
          }))
        );
        return (
          '\n\n' + formatProtectedPathModifiedNotice(reportable, preferZhLocale(), cmd, restores)
        );
      } catch {
        disposeProtectedPathSnapshot(protectedSnapBefore);
        // O152 r6 (P1-W): the post-run check itself failed — fail closed so
        // the run cannot end '完成' over an unverified protected tree.
        const unknown: ProtectedPathChange[] = [
          { path: PROTECTED_PATHS_UNVERIFIED, kind: 'modified', reason: 'unreadable' },
        ];
        ctx.reportProtectedPathChanges?.(
          unknown.map((c) => ({ path: c.path, kind: c.kind, reason: 'unreadable' }))
        );
        try {
          return '\n\n' + formatProtectedPathModifiedNotice(unknown, preferZhLocale(), cmd, []);
        } catch {
          return '';
        }
      }
    };
    const hideCredentialStream = /\.apikey-key\b/.test(commandText);
    const streamer = hideCredentialStream ? null : createRedactingChunkWriter(ctx.onToolOutput);
    // Qoder Monitor parity: `event: true` turns each whole stdout line into its
    // own event (live for the host, numbered in the result) instead of one
    // buffered blob at exit. Redaction stays line-scoped inside the collector.
    const eventCollector =
      input.event === true
        ? createExecEventCollector(
            ctx.onToolOutput && !hideCredentialStream
              ? (event) =>
                  ctx.onToolOutput?.(
                    `[event ${event.seq}]${event.stream === 'stderr' ? ' (stderr)' : ''} ${event.line}\n`
                  )
              : undefined
          )
        : null;
    const footnote = deviceEnvFootnote(String(input.command ?? ''));
    const opened = await openChildEnv(ctx.workspaceDir, ctx.abortSignal);
    const hooksNotice = (output = ''): string =>
      takeShellNotices(ctx.sessionKey, opened, commandText, output);
    // O153: the cmd.exe fallback is never silent to the model.
    const cmdNote = takeCmdFallbackToolNote(commandText, shell);
    const shellNote = cmdNote ? `\n\n${cmdNote}` : '';
    // D14: opt-in OS sandbox. A missing backend is a refusal, never a silent
    // unsandboxed retry. Full-access never reaches here with the flag set
    // (runtime does not pass osSandbox in that mode).
    let sandbox: SandboxPlan | undefined;
    if (ctx.osSandbox) {
      const resolution = buildOsSandboxPlan({
        command: shell.executable,
        args: shell.argsFor(commandText),
        workspaceRoot: ctx.workspaceDir,
      });
      if ('refusal' in resolution) {
        streamer?.flush();
        return `Command blocked: ${resolution.refusal}`;
      }
      if ('plan' in resolution) sandbox = resolution.plan;
    }
    const sandboxNote = sandbox ? `\n\n[os-sandbox] ${sandbox.label}` : '';
    try {
      const result = await runProcess(sandbox?.command ?? shell.executable, {
        args: sandbox?.args ?? shell.argsFor(String(input.command ?? '')),
        windowsVerbatimArguments: shell.kind === 'cmd',
        timeout: timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
        signal: ctx.abortSignal,
        env: hostShellChildEnv(opened.env, shell),
        cwd: ctx.workspaceDir,
        // Live streaming: forward stdout chunks to the host (TUI/headless
        // renderer) so long-running commands show output incrementally.
        // Line-buffered so a secret on its own line is redacted before display.
        ...(ctx.onToolOutput || eventCollector
          ? {
              onStdoutChunk: (chunk: string) => {
                if (eventCollector) eventCollector.push(chunk, 'stdout');
                else streamer?.write(chunk);
              },
            }
          : {}),
      });
      const STDERR_MAX = 4096;
      const STDOUT_MAX = 80_000;
      const stderrRaw = result.stderr.trim();
      const stderrFmt = stderrRaw
        ? stderrRaw.length > STDERR_MAX
          ? `--- stderr (truncated ${stderrRaw.length}→${STDERR_MAX} chars) ---\n${stderrRaw.slice(0, STDERR_MAX)}`
          : `--- stderr ---\n${stderrRaw}`
        : '';
      // Detect binary output (e.g. `cat /bin/ls`) — runProcess captures as
      // UTF-8, so binary produces U+FFFD replacement chars + control chars.
      // Returning MB of garbage floods the model's context. If the output
      // looks binary, return a safe summary instead.
      const stdoutTrimmed = result.stdout.trim();
      let outText: string;
      if (eventCollector) {
        eventCollector.push(result.stderr, 'stderr');
        eventCollector.flush();
        outText = looksBinary(stdoutTrimmed)
          ? `(binary output, ${stdoutTrimmed.length} chars — suppressed to avoid flooding context; use hexdump or xxd if you need to inspect it)`
          : formatExecEventResult(eventCollector);
      } else {
        outText = looksBinary(stdoutTrimmed)
          ? `(binary output, ${stdoutTrimmed.length} chars — suppressed to avoid flooding context; use hexdump or xxd if you need to inspect it)`
          : stdoutTrimmed;
      }
      if (!looksBinary(stdoutTrimmed) && !eventCollector && outText.length > STDOUT_MAX) {
        // The spill is a copy of the result the model would have seen, so it
        // goes through the same egress filter: a secret the hook masks on the
        // way out must not survive on disk just because it fell in the middle.
        const spilled = spillToolOutput({
          workspaceDir: ctx.workspaceDir,
          toolName: 'exec',
          text: presentToolOutput({
            toolName: 'exec',
            input: { command: commandText },
            text: outText,
            workspaceDir: ctx.workspaceDir,
          }),
        });
        const head = outText.slice(0, Math.floor(STDOUT_MAX * 0.7));
        const tail = outText.slice(-Math.floor(STDOUT_MAX * 0.25));
        outText =
          `${head}\n\n... [${outText.length - STDOUT_MAX} chars omitted] ...\n\n${tail}\n` +
          (spilled
            ? `(stdout truncated to ~${STDOUT_MAX} chars; full output: ${spilled} — read the omitted region from there)`
            : `(stdout truncated to ~${STDOUT_MAX} chars; re-run with a narrower command or pipe through tail/head/rg)`);
      }
      const exitNote =
        result.exitCode !== undefined && result.exitCode !== 0
          ? `exit_code: ${result.exitCode}\n`
          : '';
      const outParts = eventCollector
        ? [exitNote + outText]
        : [exitNote + outText, stderrFmt].filter(Boolean);
      let text = outParts.join('\n\n') || '(no output)';
      // Shell file rewrites (sed -i, redirects, …) leave prior read_file bodies
      // and ToolStateManager prior-read credit stale — clear credit for high-
      // confidence paths so the next surgical edit must re-read (Claude FileEdit).
      // O152 r4: L3 restore first; then warn from post-restore state
      // ("placeholder written; restored" vs classic kept-file wording).
      const { l3Notice, writebackWarning } = redactedWritebackAfterL3(mutationSnap, () =>
        o101NoticeAfter(commandText)
      );
      if ((result.exitCode ?? 0) === 0) {
        const paths = extractShellMutationPaths(commandText);
        // Only announce cleared credit for files this run had actually read:
        // writing a brand-new file has nothing to re-read, and the notice used
        // to repeat after every command that touched anything.
        const cleared: string[] = [];
        for (const rel of paths) {
          const abs = path.isAbsolute(rel) ? rel : path.resolve(ctx.workspaceDir, rel);
          if (globalToolStateManager.invalidateFileState(abs)) cleared.push(rel);
        }
        if (cleared.length > 0) {
          text +=
            '\n\n[moss] Detected shell file mutation — prior read credit cleared for: ' +
            cleared.join(', ') +
            '. Re-read before the next surgical edit.';
        }
      }
      streamer?.flush();
      return (
        text +
        shellNote +
        l3Notice +
        writebackWarning +
        footnote +
        sandboxNote +
        hooksNotice(`${result.stdout}\n${result.stderr}`)
      );
    } catch (err) {
      streamer?.flush();
      const eventTail = ((): string => {
        if (!eventCollector) return '';
        if (err instanceof ProcessError) eventCollector.push(err.stderr, 'stderr');
        eventCollector.flush();
        const text = formatExecEventResult(eventCollector);
        return text ? `\n${text}` : '';
      })();
      const { l3Notice, writebackWarning } = redactedWritebackAfterL3(mutationSnap, () =>
        o101NoticeAfter(commandText)
      );
      if (err instanceof ProcessError) {
        const output = [err.stdout.trim(), err.stderr.trim()].filter(Boolean).join('\n');
        if (err.timedOut) {
          ctx.markResultError?.();
          const waited = err.timeoutMs && err.timeoutMs > 0 ? err.timeoutMs : timeoutMs;
          // Cursor's idle_timeout_seconds answers "hung or still working?" by
          // killing early. Report the same signal without changing the kill.
          const silence =
            !output && !eventTail
              ? '; it printed nothing before the timeout'
              : typeof err.lastOutputAgoMs === 'number'
                ? `; last output ${(err.lastOutputAgoMs / 1000).toFixed(1)}s before the timeout`
                : '';
          return (
            `timed out after ${waited}ms ` +
            (requestedTimeout > EXEC_MAX_FOREGROUND_TIMEOUT_MS
              ? `(requested ${requestedTimeout}ms is capped at ${EXEC_MAX_FOREGROUND_TIMEOUT_MS}ms for foreground commands; use run_in_background for longer work)`
              : '(raise timeout_ms or use run_in_background)') +
            silence +
            (eventCollector ? eventTail : output ? `\n${output}` : '') +
            `${l3Notice}` +
            writebackWarning +
            footnote +
            hooksNotice(`${err.stdout}\n${err.stderr}`)
          );
        }
        if (err.signal) {
          ctx.markResultError?.();
          return (
            `Command killed by ${err.signal}:\n${output || err.message}${eventTail}${l3Notice}` +
            writebackWarning +
            footnote +
            hooksNotice(`${err.stdout}\n${err.stderr}`)
          );
        }
        const failure =
          err.exitCode === null ||
          (process.platform === 'win32' && isWindowsMissingCommand(err.stderr))
            ? `Command failed:\n${output || err.message}`
            : `Command failed (exit ${err.exitCode}):\n${output || err.message}`;
        return (
          failure +
          eventTail +
          shellNote +
          l3Notice +
          writebackWarning +
          footnote +
          hooksNotice(`${err.stdout}\n${err.stderr}`)
        );
      }
      throw err;
    }
  },
};

export const webFetchTool: Tool = createWebFetchTool();
export const webSearchTool: Tool = createWebSearchTool();

import {
  readFileTool,
  writeFileTool,
  editFileTool,
  multiEditTool,
  moveFileTool,
  listDirectoryTool,
} from './file-tools.js';
import { searchFilesTool, searchCodeTool } from './search-tools.js';
import { applyPatchTool } from './patch-tool.js';
import { todoWriteTool } from './todo-tool.js';
import { askUserQuestionTool } from './ask-user-question.js';
import { exitPlanTool } from './plan-gate.js';
import { createToolSearchTool, toolSearchTool } from './tool-search.js';
import type { DeferredToolGroups } from '../core/tools/deferred-tool-offer.js';
import { installToolOutputDeclarations } from '../core/tools/tool-output-declarations.js';
import { installToolClassifications } from '../core/tools/tool-classes.js';

/** QA #149 F1: detection never breaks the exec result; on any error, keep the exit-code wording. */
function isWindowsMissingCommand(stderr: string): boolean {
  try {
    return windowsMissingCommand(stderr) !== undefined;
  } catch {
    return false;
  }
}

// Tool naming convention:
// - Function/const names use camelCase (e.g., editFileTool, webFetchTool)
// - tool.name fields use snake_case (e.g., 'edit_file', 'web_fetch')
// This convention is relied upon by tool classification logic (e.g., classifyTool in onboarding.ts).
// Maintain consistency when adding new tools.
export const builtinTools: Tool[] = [
  readFileTool,
  readImageTool,
  readPdfTool,
  writeFileTool,
  editFileTool,
  multiEditTool,
  moveFileTool,
  listDirectoryTool,
  execTool,
  searchFilesTool,
  searchCodeTool,
  todoWriteTool,
  askUserQuestionTool,
  exitPlanTool,
  webFetchTool,
  webSearchTool,
  applyPatchTool,
  toolSearchTool,
  createSubagentTool,
  mergeSubagentPatchTool,
  fanOutSubagentsTool,
  subagentResumeTool,
  subagentStatusTool,
  subagentStopTool,
  reviewChangesTool,
  ...backgroundExecTools,
  ...harnessTools,
  diagnosticsTool,
  ...deviceTools,
  ...evidenceTools,
  ...taskTools,
];

// Declared output budgets/hints are installed once, from the tools themselves;
// the truncation layer reads this registry instead of a name-keyed table.
installToolOutputDeclarations(builtinTools);
installToolClassifications(builtinTools);

export function registerBuiltinTools(agent: {
  tools: { register: (tool: Tool) => void };
  config?: { deferredToolGroups?: DeferredToolGroups };
}): void {
  for (const tool of builtinTools) {
    // `exit_plan` is registered in every mode and hidden by the run-visibility
    // filter when the interaction mode is not `plan` (see its planOnly metadata).
    // Registration is for SDK hosts and transcripts; visibility is the model's
    // surface, and the two axes are deliberately separate.
    agent.tools.register(
      tool === toolSearchTool ? createToolSearchTool(agent.config?.deferredToolGroups) : tool
    );
  }
}
