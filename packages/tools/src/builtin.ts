import fs from 'node:fs';
import path from 'node:path';
import { ProcessError } from '@rdk-moss/foundation/utils/run-process.js';
import { createLocalExecutionAdapter, formatCommandResult } from './execution-adapter.js';
import {
  hostShellChildEnv,
  resolveHostShell,
  takeCmdFallbackToolNote,
} from '@rdk-moss/foundation/utils/host-shell.js';
import { windowsMissingCommand } from '@rdk-moss/foundation/utils/windows-missing-command.js';
import type { Tool } from '@rdk-moss/core/tools/tool-types.js';
import { isCommandDangerous } from '@rdk-moss/foundation/safety/channel-safety.js';
import { assertShellWritesWithinRoots } from '@rdk-moss/foundation/safety/shell-write-sandbox.js';
import { buildOsSandboxPlan, type SandboxPlan } from '@rdk-moss/foundation/safety/os-sandbox.js';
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
import { createWebSearchTool } from './web-search/index.js';
import { backgroundExecTools } from './background-exec.js';
import { createExecEventCollector, formatExecEventResult } from './exec-events.js';
import { harnessTools } from './harness-tools.js';
import { judgeTestRun } from './test-runners.js';
import { checksForCommand } from '@rdk-moss/core/loop-hooks/verification-evidence.js';
import { diagnosticsTool } from './diagnostics.js';
import { deviceTools } from './device-tools.js';
import { evidenceTools } from './evidence-tools.js';
import { taskTools } from './task-tools.js';
import {
  EXEC_MAX_FOREGROUND_TIMEOUT_MS,
  execCwdRefusal,
  fileState,
  looksBinary,
  openChildEnv,
  resolveForegroundTimeoutMs,
  takeShellNotices,
} from './tool-helpers.js';

export { looksBinary };

import {
  extractShellMutationPaths,
  shellCommandHasWriteAction,
} from '@rdk-moss/context/stale-read-invalidate.js';
import { deviceEnvFootnote } from '@rdk-moss/foundation/utils/safe-child-env.js';
import { createRedactingChunkWriter } from '@rdk-moss/foundation/safety/tool-output-redact.js';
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
  takeProtectedPathSnapshot,
  takeProtectedPathSnapshotAfter,
  restoreProtectedPathChanges,
  disposeProtectedPathSnapshot,
  PROTECTED_PATHS_UNVERIFIED,
  type ProtectedPathChange,
} from '@rdk-moss/foundation/safety/protected-path-snapshot.js';
import { isProtectedPathApproved } from '@rdk-moss/foundation/safety/protected-path-approvals.js';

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
    usesCommandExecution: true,
    leanDescription:
      'Run shell commands. Prefer read_file, edit_file and run_tests for code changes. Pipes can mask failures.',
    promptGuidelines: [
      'For a server, watcher, or anything that may not exit, use run_in_background, then read output with exec_logs or stop it with exec_stop.',
      'Run tests separately from setup, demos and cleanup so each exit status is visible. After a fix, repeat the same test command.',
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
        description: 'Milliseconds (default 120000, max 600000).',
      },
      run_in_background: {
        type: 'boolean',
        description: 'During /goal waits unless wait=false or settle_ms is set.',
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
        description: 'Foreground only. Emit numbered lines.',
      },
    },
    required: ['command'],
  },
  async execute(input, ctx) {
    const cwdRefusal = execCwdRefusal(input as Record<string, unknown>);
    if (cwdRefusal) return cwdRefusal;
    if (ctx.requireExecutionAdapter && !ctx.executionAdapter)
      return 'Command blocked: a host execution adapter is required.';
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
    const shell = ctx.executionAdapter ? undefined : resolveHostShell();
    if (shell && shell.kind !== 'sh' && /\buname\b/i.test(String(input.command ?? ''))) {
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
    if (usesUntrackedShellBackground(commandText, shell?.kind ?? 'sh')) {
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
    const opened = shell ? await openChildEnv(ctx.workspaceDir, ctx.abortSignal) : undefined;
    const hooksNotice = (output = ''): string =>
      opened ? takeShellNotices(ctx.sessionKey, opened, commandText, output) : '';
    // O153: the cmd.exe fallback is never silent to the model.
    const cmdNote = shell && takeCmdFallbackToolNote(commandText, shell);
    const shellNote = cmdNote ? `\n\n${cmdNote}` : '';
    // D14: opt-in OS sandbox. A missing backend is a refusal, never a silent
    // unsandboxed retry. Full-access never reaches here with the flag set
    // (runtime does not pass osSandbox in that mode).
    let sandbox: SandboxPlan | undefined;
    if (ctx.osSandbox && shell) {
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
      const adapter =
        ctx.executionAdapter ??
        createLocalExecutionAdapter({
          invocation: (command) => ({
            cmd: sandbox?.command ?? shell!.executable,
            args: sandbox?.args ?? shell!.argsFor(command),
            windowsVerbatimArguments: shell!.kind === 'cmd',
          }),
          env: hostShellChildEnv(opened!.env, shell!),
        });
      const target =
        'target' in adapter && typeof adapter.target === 'string' ? adapter.target : undefined;
      ctx.reportExecutionFacts?.({
        target: target ?? (ctx.executionAdapter ? 'adapter' : 'local'),
      });
      const result = await adapter.execute({
        purpose: 'exec',
        command: commandText,
        workspaceDir: ctx.workspaceDir,
        timeoutMs,
        signal: ctx.abortSignal,
        ...(ctx.onToolOutput || eventCollector
          ? {
              onOutput: (chunk: string) => {
                if (eventCollector) eventCollector.push(chunk, 'stdout');
                else streamer?.write(chunk);
              },
            }
          : {}),
      });
      ctx.reportProcessExit?.(result.exitCode, result.timedOut);
      // Use the full process output before formatting, truncation or host redaction.
      if (
        result.exitCode === 0 &&
        !result.timedOut &&
        checksForCommand(commandText).includes('test')
      ) {
        const { status } = judgeTestRun(commandText, 0, result.stdout + '\n' + result.stderr);
        ctx.reportVerification?.(undefined, status);
      }
      if (result.timedOut || result.exitCode !== 0) ctx.markResultError?.();
      if (eventCollector) {
        eventCollector.push(result.stderr, 'stderr');
        eventCollector.flush();
      }
      let text = formatCommandResult(result, {
        command: commandText,
        workspaceDir: ctx.workspaceDir,
        ...(eventCollector ? { eventText: formatExecEventResult(eventCollector) } : {}),
      });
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
          if (fileState(ctx).invalidateFileState(abs)) cleared.push(rel);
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
        ctx.reportProcessExit?.(err.exitCode, err.timedOut);
        ctx.markResultError?.();
        const output = [err.stdout.trim(), err.stderr.trim()].filter(Boolean).join('\n');
        if (err.timedOut) {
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
import {
  createToolSearchTool,
  normalizeDeferredToolGroups,
  type DeferredToolGroups,
} from '@rdk-moss/core/tools/deferred-tool-offer.js';
import { installToolOutputDeclarations } from '@rdk-moss/core/tools/tool-output-declarations.js';
import { installToolClassifications } from '@rdk-moss/core/tools/tool-classes.js';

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
const toolSearchTool = createToolSearchTool();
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
      tool === toolSearchTool && agent.config?.deferredToolGroups
        ? createToolSearchTool(normalizeDeferredToolGroups(agent.config.deferredToolGroups))
        : tool
    );
  }
}
