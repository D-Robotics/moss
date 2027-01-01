import path from 'node:path';
import type { MossAgentEvent } from '@rdk-moss/core';
import { redactSensitiveData } from '@rdk-moss/foundation/safety/redact.js';
import { sanitizeSecrets } from '@rdk-moss/foundation/safety/secret-sanitizer.js';
import { createStreamingTextRedactor } from '@rdk-moss/foundation/safety/tool-output-redact.js';
import { ui } from './ui.js';
import { diffLinesForApproval } from '@rdk-moss/foundation/utils/approval-diff.js';
import { DIFF_PREVIEW_LINES } from './diff-preview.js';
import { summarizeVerificationResult } from '@rdk-moss/tools/harness-tools.js';
import { isExecLikeTool, isFileMutationTool } from '@rdk-moss/core/tools/tool-classes.js';
import {
  extractCommandFailurePreview,
  extractCommandOutputPreview,
} from '@rdk-moss/tools/tool-helpers.js';
import { subscribeBackgroundLifecycle } from '@rdk-moss/core/tools/background-process-registry.js';
import {
  formatBackgroundCompletionNotice,
  formatBackgroundCompletionFlash,
} from './background-completion-ui.js';
import { isZhLocale, uiText } from './cli-locale.js';
import {
  chatInterruptNoticeLine,
  chrome,
  interruptNoticeLine,
  isStructuredUserAbort,
  isUserAbortError,
  localizeAbortActor,
  OUTPUT_CONTINUATION_NOTICE,
  OUTPUT_LIMIT_EXHAUSTED_NOTICE,
  tui,
} from './ui-copy.js';
import {
  createRunProgressTracker,
  firstEditTarget,
  formatProgressOutcomeLine,
  formatToolRunningLine,
  unfinishedReasonFromStop,
  upstreamStallReason,
  type RunProgressTracker,
} from './run-progress.js';

export type CliDetailMode = 'quiet' | 'progress' | 'verbose';

interface CliOutputStreams {
  stdout: Pick<NodeJS.WriteStream, 'write'>;
  stderr: Pick<NodeJS.WriteStream, 'write'>;
}

interface CliRunRendererOptions extends Partial<CliOutputStreams> {
  detailMode?: CliDetailMode;
  interactive?: boolean;

  workspaceDir?: string;
  /** /goal or moss task: Esc may mention `/goal resume`. Chat leaves this unset. */
  resumeHint?: boolean;
}

interface RendererState {
  answer: 'empty' | 'open' | 'interrupted';
  thinkingOpen: boolean;
  thinkingNoted: boolean;
  tools: Map<
    string,
    {
      startedAt: number;
      input: Record<string, unknown>;
      inline: boolean;
    }
  >;
  /** O114: last surfaced error text, so the footer can name an upstream stall. */
  lastErrorText?: string;
  /** Esc already printed its one calm line for this renderer. */
  notedInterrupt: boolean;
}

// ── CC-style spinner ─────────────────────────────────────────────────────────
// Frames modeled on Claude Code's "Working (Xs · esc to interrupt)" indicator.
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/** verbose 模式下 tool_end 输出最多展示的行数，超出部分以 "... N more lines ..." 折叠。 */
const MAX_DETAIL_LINES = 200;

class CliSpinner {
  private frame = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private active = false;
  private startedAt = 0;

  constructor(private readonly stderr: Pick<NodeJS.WriteStream, 'write'>) {}

  start(label: string): void {
    if (this.active) return;
    this.active = true;
    this.frame = 0;
    this.startedAt = Date.now();
    this.timer = setInterval(() => {
      const elapsed = Math.round((Date.now() - this.startedAt) / 1000);
      const elapsedStr = elapsed > 0 ? ` ${elapsed}s` : '';
      this.stderr.write(
        `\r\x1b[K${ui.yellow(SPINNER_FRAMES[this.frame % SPINNER_FRAMES.length])} ${label}${elapsedStr}`
      );
      this.frame++;
    }, 80);
  }

  stop(): void {
    if (!this.active) return;
    this.active = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.stderr.write('\r\x1b[K');
  }
}

export function resolveCliDetailMode(
  argv = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): CliDetailMode {
  const raw = (env.MOSS_CLI_DETAIL || '').toLowerCase();
  if (argv.includes('--quiet') || raw === 'quiet' || raw === 'off' || raw === 'none')
    return 'quiet';

  const hasJsonOutputFormat =
    argv.includes('--json') ||
    argv.some(
      (a) => a.startsWith('--output-format=json') || a.startsWith('--output-format=stream-json')
    ) ||
    (argv.includes('--output-format') &&
      argv.some(
        (a, i) =>
          i > 0 && argv[i - 1] === '--output-format' && (a === 'json' || a === 'stream-json')
      ));

  if (!raw && (hasJsonOutputFormat || env.MOSS_LOG_JSON === '1')) return 'quiet';

  if (
    raw === 'verbose' ||
    raw === 'debug' ||
    env.MOSS_VERBOSE_CLI === 'true' ||
    env.MOSS_VERBOSE_TOOLS === 'true' ||
    env.MOSS_SHOW_THINKING === 'true'
  ) {
    return 'verbose';
  }
  return 'progress';
}

/** Break a long error line on spaces. A token wider than `width` is cut. */
export function wrapCliErrorLine(line: string, width: number): string[] {
  if (line.length <= width) return [line];
  const parts: string[] = [];
  let rest = line;
  while (rest.length > width) {
    const cutAt = rest.lastIndexOf(' ', width);
    const cut = cutAt > 0 ? cutAt : width;
    const piece = rest.slice(0, cut).trimEnd();
    if (piece) parts.push(piece);
    const next = rest.slice(cut).trimStart();
    if (next === rest) break;
    rest = next;
  }
  if (rest) parts.push(rest);
  return parts;
}

/**
 * `-p` errors. A redirected stdout is not a terminal, so the line stays intact.
 * A TTY wraps on word boundaries.
 */
export function formatCliErrorLines(
  text: string,
  options: { tty: boolean; columns?: number }
): string[] {
  const lines = text.split('\n');
  if (!options.tty) return lines;
  const width = Math.max(40, options.columns || 100);
  return lines.flatMap((line) => wrapCliErrorLine(line, width));
}

export function summarizeForCli(value: unknown, maxChars = 280): string {
  const redacted = redactSensitiveData(value, { skipFileContentHeuristic: true });
  const raw =
    typeof redacted === 'string'
      ? redacted
      : (JSON.stringify(redacted, null, 0) ?? String(redacted));
  const oneLine = sanitizeSecrets(raw).replace(/\s+/g, ' ').trim();
  if (oneLine.length <= maxChars) return oneLine;
  return `${oneLine.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function toolCommand(input?: Record<string, unknown>): string | undefined {
  return typeof input?.command === 'string' ? input.command : undefined;
}

function extractExecExitCode(toolName: string, result: string | undefined): number | undefined {
  if (!result || !isExecLikeTool(toolName)) return undefined;
  const match = result.match(/^Command failed \(exit (\d+)\):/m);
  return match ? Number(match[1]) : undefined;
}

function formatErrorResult(result: unknown): string {
  if (!result) return '';
  if (typeof result === 'string') {
    if (result.includes('ENOENT')) return 'file not found';
    if (result.includes('EACCES')) return 'permission denied';
    if (result.includes('EISDIR')) return 'target is a directory';
    const cleaned = result.replace(/Execution error:\s*/i, '').trim();
    return cleaned.length > 200 ? `${cleaned.slice(0, 197)}...` : cleaned;
  }
  if (typeof result === 'object' && result !== null) {
    const obj = result as Record<string, unknown>;
    if (obj.error) return String(obj.error);
    if (obj.message) return String(obj.message);
  }
  return summarizeForCli(result, 200);
}

function truncate(value: unknown, max = 60): string {
  if (typeof value !== 'string') return '';
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

function extractToolTarget(toolName: string, input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const obj = input as Record<string, unknown>;
  switch (toolName) {
    case 'read_file':
    case 'write_file':
    case 'edit_file':
    case 'move_file':
    case 'apply_patch': {
      // Prefer relative paths over basenames so monorepo edits are locatable.
      let file = obj.path ?? obj.filePath;
      if (toolName !== 'apply_patch') file ??= obj.source ?? obj.destination;
      else if (typeof file !== 'string' && typeof obj.patch === 'string') {
        file = obj.patch.match(/\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(\S+)/i)?.[1];
      }
      return typeof file === 'string' ? truncate(file.replace(/\\/g, '/'), 72) : '';
    }
    case 'multi_edit':
      return Array.isArray(obj.edits) ? truncate(firstEditTarget(obj.edits), 72) : '';
    case 'search_code':
    case 'search_files':
      return truncate(obj.pattern ?? obj.query, 40);
    case 'list_directory': {
      const dir = obj.path ?? obj.dir;
      return typeof dir === 'string' ? truncate(path.basename(dir) || dir) : '';
    }
    case 'exec':
    case 'exec_background':
      return truncate(obj.command);
    case 'exec_logs':
    case 'exec_stop':
    case 'exec_input':
      return truncate(typeof obj.id === 'number' ? String(obj.id) : obj.id, 30);
    case 'vision_analyze': {
      const image = obj.image ?? obj.imagePath;
      return typeof image === 'string' ? truncate(path.basename(image), 40) : '';
    }
    case 'screenshot_capture':
      return truncate(obj.target ?? obj.window, 40);
    case 'run_tests': {
      const cmd = obj.command ?? obj.test_command ?? obj.build_command;
      return typeof cmd === 'string' && cmd.trim() ? truncate(cmd, 40) : 'npm test';
    }
    case 'plan':
    case 'eval':
      return truncate(
        typeof obj.action === 'string' ? obj.action : toolName === 'plan' ? obj.goal : obj.suite,
        40
      );
    case 'plan_step':
      return typeof obj.stepIndex === 'number' ? `step ${obj.stepIndex}` : truncate(obj.status, 30);
    case 'generate_structured':
      return truncate(obj.schema, 40);
    case 'install_skill':
      return truncate(obj.skill ?? obj.skillName, 40);
  }
  if (toolName.startsWith('web_search')) return truncate(obj.query ?? obj.question, 40);
  if (toolName.startsWith('web_fetch')) return truncate(obj.url);
  if (
    toolName.startsWith('browser_') ||
    ['web_browser_agent', 'web_browser_control', 'web_browser_fetch'].includes(toolName)
  )
    return truncate(obj.url ?? obj.action, 50);
  if (toolName.startsWith('memory_read') || toolName.startsWith('memory_write'))
    return truncate(obj.key ?? obj.query, 40);

  if (toolName === 'todo_write') {
    const todos = obj.todos;
    if (Array.isArray(todos)) {
      const n = todos.length;
      const done = todos.filter(
        (t) => t && typeof t === 'object' && (t as { status?: string }).status === 'completed'
      ).length;
      const active = todos.find(
        (t) => t && typeof t === 'object' && (t as { status?: string }).status === 'in_progress'
      ) as { content?: string } | undefined;
      const focus =
        typeof active?.content === 'string' && active.content.trim()
          ? truncate(active.content.trim(), 36)
          : '';
      return focus ? `${done}/${n} · ${focus}` : `${done}/${n} items`;
    }
    return '';
  }

  if (toolName === 'fleet_batch') {
    const action = obj.action;
    const deviceCount =
      typeof obj.deviceCount === 'number'
        ? obj.deviceCount
        : Array.isArray(obj.devices)
          ? obj.devices.length
          : undefined;
    const actionStr = typeof action === 'string' ? truncate(action, 30) : '';
    const countStr = typeof deviceCount === 'number' ? ` (${deviceCount} devices)` : '';
    return actionStr + countStr;
  }

  return '';
}

export function createCliRunRenderer(options: CliRunRendererOptions = {}) {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const detailMode = options.detailMode ?? resolveCliDetailMode();
  const interactive = options.interactive ?? Boolean((stderr as NodeJS.WriteStream).isTTY);
  const spinner = interactive ? new CliSpinner(stderr) : null;
  // O99: heartbeat + long-tool progress on stderr. Tool start/end stay with this
  // renderer so we do not double-print; empty "working…" slogans are not used.
  let progress: RunProgressTracker | undefined;
  const state: RendererState = {
    answer: 'empty',
    thinkingOpen: false,
    thinkingNoted: false,
    tools: new Map(),
    notedInterrupt: false,
  };

  function noteInterrupt(): void {
    if (state.notedInterrupt) return;
    state.notedInterrupt = true;
    spinner?.stop();
    breakAnswerForStatus();
    stderrLine(ui.dim(options.resumeHint ? interruptNoticeLine() : chatInterruptNoticeLine()));
  }

  const isQuiet = detailMode === 'quiet';
  const isVerbose = detailMode === 'verbose';

  // CC-style: ⏺ (solid circle) for all tool activity — green on success,
  // red/yellow on failure, yellow for in-progress (matches CC's orange dot).
  function mark(kind: 'info' | 'ok' | 'fail' = 'info'): string {
    if (!interactive) {
      if (kind === 'ok') return '✓';
      if (kind === 'fail') return '✗';
      return '·';
    }
    if (kind === 'ok') return ui.green('⏺');
    if (kind === 'fail') return ui.red('⏺'); // red for failures — visually distinct from yellow in-progress
    return ui.yellow('⏺');
  }

  function stderrLine(line: string): void {
    stderr.write(`${line}\n`);
  }

  const previewCap = isVerbose ? MAX_DETAIL_LINES : DIFF_PREVIEW_LINES;
  function previewLines(label: string, lines: string[], format = (line: string) => line): void {
    if (!lines.length) return;
    stderrLine(`  ${ui.dim(label)}`);
    for (const line of lines.slice(0, previewCap)) stderrLine(`    ${format(line)}`);
    if (lines.length > previewCap)
      stderrLine(`    ${ui.dim(`... ${lines.length - previewCap} more lines ...`)}`);
  }

  function diffLine(line: string): string {
    if (line.startsWith('- ')) return ui.red(line);
    if (line.startsWith('+ ')) return ui.green(line);
    return ui.dim(line);
  }

  // Only the streaming redactor can hold unwritten text. Every emitted
  // delta has already gone to stdout, including the final redacted tail.
  const answerRedactor = createStreamingTextRedactor();

  function flushHeldAnswer(): void {
    const tail = answerRedactor.flush();
    if (!tail) return;
    state.answer = 'open';
    stdout.write(tail);
  }

  function breakAnswerForStatus(): void {
    if (state.answer === 'open') {
      flushHeldAnswer();
      stderr.write('\n');
      state.answer = 'interrupted';
    }
    if (state.thinkingOpen) {
      stderr.write('\n');
      state.thinkingOpen = false;
    }
  }

  // User-visible background completions for oneshot/REPL (TUI has its own subscription).
  // Quiet mode still prints one line so long tests/builds are not silent.
  const unsubscribeBackground = subscribeBackgroundLifecycle((snap) => {
    if (snap.status === 'running') return;
    const zh = isZhLocale();
    const stopped = snap.status === 'killed';
    const failed =
      !stopped && (snap.status === 'error' || (snap.exitCode !== null && snap.exitCode !== 0));
    if (isQuiet) {
      stderrLine(
        `${mark(failed ? 'fail' : stopped ? 'info' : 'ok')} ${formatBackgroundCompletionFlash(snap, zh)}`
      );
      return;
    }
    breakAnswerForStatus();
    spinner?.stop();
    const notice = formatBackgroundCompletionNotice(snap, zh);
    for (const line of notice.split('\n')) {
      stderrLine(`${mark(failed ? 'fail' : stopped ? 'info' : 'ok')} ${line}`);
    }
  });

  function ensureProgress(): RunProgressTracker {
    if (!progress) {
      progress = createRunProgressTracker({
        workspaceDir: options.workspaceDir,
        sink: {
          write(line: string) {
            if (isQuiet) return;
            breakAnswerForStatus();
            spinner?.stop();
            stderrLine(`${mark()} ${line}`);
          },
        },
        zh: isZhLocale(),
        emitToolBoundaries: false,
      });
    }
    return progress;
  }

  function handle(event: MossAgentEvent): void {
    // O99 progress tracker (thinking wait / tool_progress). Quiet mode skips it.
    if (!isQuiet) ensureProgress().onEvent(event);
    switch (event.type) {
      case 'turn_start':
        if (!isQuiet) {
          breakAnswerForStatus();
          spinner?.stop();
          if (isVerbose) {
            stderrLine(`${mark()} thinking${ui.dim(` (turn ${event.turn})`)}`);
          } else if (interactive) {
            // Real label comes from tool_start / thinking-wait; keep spinner alive
            // without empty rotating slogans.
            spinner?.start(isZhLocale() ? '处理中' : 'Working');
          }
          // Non-interactive: no empty "working…" — O99 heartbeat covers silence.
          state.thinkingNoted = true;
        }
        break;
      case 'thinking_delta':
        if (isQuiet) break;
        breakAnswerForStatus();
        if (isVerbose && process.env.MOSS_SHOW_THINKING !== 'false') {
          if (!state.thinkingOpen) {
            stderrLine('[thinking]');
            state.thinkingOpen = true;
          }
          stderr.write(String(redactSensitiveData(event.delta)));
        } else if (!state.thinkingNoted) {
          spinner?.stop();
          stderrLine(`${mark()} thinking ${ui.dim('reasoning')}`);
          state.thinkingNoted = true;
        }
        break;
      case 'text_draft_delta':
      case 'text_draft_end':
        break;
      case 'text_delta':
        spinner?.stop();
        if (state.thinkingOpen) {
          stderr.write('\n');
          state.thinkingOpen = false;
        }
        if (state.answer === 'interrupted') {
          flushHeldAnswer();
          stdout.write('\n\n');
        }
        {
          const delta = answerRedactor.push(String(event.delta ?? ''));
          state.answer = 'open';
          if (delta) stdout.write(delta);
        }
        break;
      case 'tool_start': {
        spinner?.stop();
        if (isQuiet) break;
        const startedAt = Date.now();
        const target = extractToolTarget(event.toolName, event.input);
        if (interactive) {
          const label = target ? `${event.toolName}(${target})` : event.toolName;
          spinner?.start(isZhLocale() ? `正在调用 ${label}` : `Calling ${label}`);
        }
        breakAnswerForStatus();
        const targetStr = target ? ` ${ui.dim(`(${target})`)}` : '';
        const line = `${mark()} ${ui.bold(event.toolName)}${targetStr}`;
        const fullCommand = isVerbose && toolCommand(event.input);
        // A single interactive line can be overwritten with the completed result.
        const inline = interactive && !fullCommand;
        state.tools.set(event.toolCallId, { startedAt, input: event.input, inline });
        if (inline) stderr.write(line);
        else stderrLine(line);
        if (fullCommand) stderrLine(`  ${ui.dim(fullCommand)}`);
        break;
      }
      case 'tool_progress': {
        if (!isQuiet && interactive) {
          const input = state.tools.get(event.toolCallId)?.input ?? {};
          const line = formatToolRunningLine(event.toolName, input, event.elapsedSec, isZhLocale());
          spinner?.stop();
          spinner?.start(line);
        }
        break;
      }
      case 'tool_end': {
        if (!isQuiet) {
          const { startedAt, input: toolInput, inline } = state.tools.get(event.toolCallId) ?? {};
          state.tools.delete(event.toolCallId);
          const msElapsed = startedAt ? Date.now() - startedAt : 0;
          // Highlight slow tools (>3s) in yellow — a signal of potential hangs/slow network
          const elapsed = msElapsed
            ? ` ${msElapsed > 3000 ? ui.yellow(`${msElapsed}ms`) : ui.dim(`${msElapsed}ms`)}`
            : '';
          const failReason = event.isError ? formatErrorResult(event.result) : '';
          const abortText = isStructuredUserAbort(event);
          if (abortText) noteInterrupt();
          const statusKind = abortText ? 'info' : event.isError || event.aborted ? 'fail' : 'ok';
          const abortReason = event.aborted
            ? tui('aborted ({by})', { by: localizeAbortActor(event.aborted.by) })
            : '';
          // Color error messages red and abort messages yellow for immediate visual attention.
          // An Esc abort is one calm line, not a red failure per tool.
          const statusNote = abortText
            ? ''
            : failReason
              ? ui.red(`: ${failReason}`)
              : abortReason
                ? ui.yellow(` ${abortReason}`)
                : '';

          const target = extractToolTarget(event.toolName, toolInput);
          let targetStr = target ? ` ${ui.dim(`(${target})`)}` : '';
          // Prefer structured verification summary on the completed line so
          // edit→verify feedback is visible without --verbose.
          if (typeof event.result === 'string' && event.toolName === 'run_tests') {
            const summary = summarizeVerificationResult(event.toolName, event.result);
            if (summary) {
              targetStr = ` ${ui.dim(`(${summary})`)}`;
            }
          } else if (typeof event.result === 'string' && isExecLikeTool(event.toolName)) {
            if (statusKind === 'fail') {
              const tail = extractCommandFailurePreview(event.result, 1)[0];
              if (tail) targetStr += ` ${ui.red(truncate(tail, 48))}`;
            } else if (statusKind === 'ok' && !isVerbose) {
              // Successful long commands: one-line tail so build/verify conclusions
              // are visible without --verbose (TUI parity, quieter than multi-line).
              const tailLines = extractCommandOutputPreview(event.result, {
                maxLines: 1,
                minLines: 4,
                minChars: 160,
              });
              // extractCommandOutputPreview may prefix an "earlier lines" marker when
              // maxLines>1; with maxLines=1 it returns only the final line(s).
              const tail = tailLines.filter((l) => !l.startsWith('…')).at(-1) ?? tailLines.at(-1);
              if (tail) targetStr += ` ${ui.dim(truncate(tail, 56))}`;
            }
          }

          const line = `${mark(statusKind)} ${ui.bold(event.toolName)}${targetStr}${elapsed}${statusNote}`;
          if (inline) {
            stderrLine(`\r\x1b[K${line}`);
          } else if (!isVerbose) {
            stderrLine(line);
          } else {
            const summary = summarizeForCli(event.result);
            const tone = statusKind === 'fail' ? ui.red : ui.dim;
            stderrLine(summary ? `${line}: ${tone(summary)}` : line);
            const fullCommand = toolCommand(toolInput);
            if (fullCommand) stderrLine(`  ${ui.dim(fullCommand)}`);
            const exitCode = extractExecExitCode(event.toolName, event.result);
            // Non-zero exit code = failure; highlight in red
            if (exitCode !== undefined) {
              const exitStr =
                exitCode === 0 ? ui.dim(`exit ${exitCode}`) : ui.red(`exit ${exitCode}`);
              stderrLine(`  ${exitStr}`);
            }
          }

          // Code-change previews in progress + verbose (not quiet): show what
          // was written so oneshot users can audit edits without --verbose.
          // Cap is shorter in progress mode to keep the terminal scannable.
          if (
            !event.isError &&
            !event.aborted &&
            isFileMutationTool(event.toolName) &&
            toolInput &&
            typeof toolInput === 'object'
          ) {
            const ti = toolInput;
            if (
              event.toolName === 'edit_file' &&
              typeof ti.old_string === 'string' &&
              typeof ti.new_string === 'string'
            ) {
              const diff = diffLinesForApproval(ti.old_string, ti.new_string);
              if (diff) previewLines('diff:', diff, diffLine);
            } else if (event.toolName === 'write_file' && typeof ti.content === 'string') {
              previewLines('content:', ti.content.split('\n'), (line) => ui.green(`+ ${line}`));
            } else if (event.toolName === 'apply_patch' && typeof ti.patch === 'string') {
              previewLines('patch:', ti.patch.split('\n'), (line) => {
                if (line.startsWith('+') && !line.startsWith('+++')) return ui.green(line);
                if (line.startsWith('-') && !line.startsWith('---')) return ui.red(line);
                return ui.dim(line);
              });
            } else if (event.toolName === 'multi_edit' && Array.isArray(ti.edits)) {
              const edits = ti.edits as Array<Record<string, unknown>>;
              const maxFiles = isVerbose ? 12 : 6;
              stderrLine(`  ${ui.dim(`edits (${edits.length} file(s)):`)}`);
              for (let i = 0; i < Math.min(edits.length, maxFiles); i += 1) {
                const e = edits[i] ?? {};
                const p = typeof e.path === 'string' ? e.path : `edit[${i}]`;
                stderrLine(`    ${ui.bold(p)}`);
                if (typeof e.old_string === 'string' && typeof e.new_string === 'string') {
                  const diff = diffLinesForApproval(e.old_string, e.new_string);
                  for (const line of diff?.slice(0, isVerbose ? 16 : 8) ?? [])
                    stderrLine(`      ${diffLine(line)}`);
                }
              }
              if (edits.length > maxFiles)
                stderrLine(`    ${ui.dim(`... ${edits.length - maxFiles} more file(s) ...`)}`);
            } else if (
              event.toolName === 'move_file' &&
              typeof ti.source === 'string' &&
              typeof ti.destination === 'string'
            ) {
              stderrLine(`  ${ui.red(ti.source)} ${ui.dim('→')} ${ui.green(ti.destination)}`);
            }
          }

          if (isVerbose && event.result) previewLines('output:', String(event.result).split('\n'));
          // Artifact hint: when write_file/edit_file creates an HTML/SVG file,
          // surface a "open in browser" hint so headless/oneshot users know they
          // can view the rendered artifact (parity with the TUI artifact hint).
          if (
            !event.isError &&
            !event.aborted &&
            (event.toolName === 'write_file' || event.toolName === 'edit_file') &&
            toolInput &&
            typeof toolInput === 'object'
          ) {
            const pathVal = (toolInput as { path?: unknown }).path;
            if (typeof pathVal === 'string' && /\.(html?|svg)$/i.test(pathVal)) {
              stderrLine(`  ${ui.dim('🔗')} ${pathVal} ${ui.dim('— open in browser')}`);
            }
          }
        }
        break;
      }
      case 'compaction':
        spinner?.stop();
        if (!isQuiet) {
          breakAnswerForStatus();
          stderrLine(
            `${mark()} context ${ui.dim(
              `compacted ${event.droppedMessages} messages into ${event.summaryChars} chars${
                event.degraded
                  ? uiText(
                      ' · deterministic summary (the model summary timed out)',
                      ' · 本地确定性摘要（模型摘要超时）'
                    )
                  : ''
              }`
            )}`
          );
        }
        break;
      case 'microcompact':
        if (!isQuiet) {
          breakAnswerForStatus();
          stderrLine(
            `${mark()} context ${ui.dim(`compressed ${event.compressedCount} items, saved ~${event.savedTokens} tokens`)}`
          );
        }
        break;
      case 'output_continuation': {
        spinner?.stop();
        breakAnswerForStatus();
        const message = event.exhausted
          ? chrome(OUTPUT_LIMIT_EXHAUSTED_NOTICE, isZhLocale(), { max: event.maxAttempts })
          : chrome(OUTPUT_CONTINUATION_NOTICE, isZhLocale(), {
              attempt: event.attempt,
              max: event.maxAttempts,
            });
        stderrLine(`${mark(event.exhausted ? 'fail' : undefined)} ${message}`);
        break;
      }
      case 'turn_end':
        flushHeldAnswer();
        if (!isQuiet && isVerbose) {
          breakAnswerForStatus();
          const tools = event.totalToolCalls ? `, tools=${event.totalToolCalls}` : '';
          stderrLine(
            `${mark('ok')} turn ${event.turn} ${ui.dim(`finished: ${event.stopReason}${tools}`)}`
          );
        }
        break;
      case 'retry': {
        // A retry starts a fresh answer. Never emit a redactor tail from a failed attempt.
        answerRedactor.reset();
        state.answer = 'empty';
        if (!isQuiet) {
          spinner?.stop();
          stderrLine(
            ui.dim(
              isZhLocale()
                ? `重试（第 ${(event as { attempt: number }).attempt} 次）…`
                : `retrying (attempt ${(event as { attempt: number }).attempt})…`
            )
          );
        }
        break;
      }
      case 'error': {
        const surfaceText = event.errorSurface?.userMessage?.trim();
        const raw = surfaceText || (typeof event.error === 'string' ? event.error : '');
        const text = raw.includes('\n')
          ? raw
          : summarizeForCli(surfaceText ? raw : event.error, 4000);
        if (isUserAbortError(event.errorDetails)) {
          noteInterrupt();
          break;
        }
        state.lastErrorText = text;
        spinner?.stop();
        breakAnswerForStatus();
        const stdoutStream = stdout as { isTTY?: boolean; columns?: number };
        const lines = formatCliErrorLines(text, {
          tty: Boolean(stdoutStream.isTTY),
          ...(stdoutStream.columns ? { columns: stdoutStream.columns } : {}),
        });
        const prefix = isZhLocale() ? '错误：' : 'Error: ';
        const first = lines[0] ?? '';
        stderrLine(first.startsWith(prefix) ? first : `${prefix}${first}`);
        for (const extra of lines.slice(1)) stderrLine(extra);
        break;
      }
      case 'done': {
        spinner?.stop();
        if (state.thinkingOpen) {
          stderr.write('\n');
          state.thinkingOpen = false;
        }
        if (state.answer === 'open') {
          flushHeldAnswer();
          stdout.write('\n');
        }
        state.answer = 'empty';

        const stopReason = event.result?.stopReason;
        if (stopReason === 'aborted_by_user') {
          noteInterrupt();
          break;
        }
        const unfinished = unfinishedReasonFromStop(stopReason, isZhLocale());
        if (unfinished) {
          // O99 / O98: progress-path footer via formatOutcomeLine (never empty).
          // Exit code is owned by oneshot resolveRunOutcome.
          // O113: pass the progress completionTracker so budget/turn-limit
          // stderr matches stdout (e.g. 「卡在：运行预算（read_file: …）」).
          const zh = isZhLocale();
          const prog = ensureProgress();
          // O114: when the run died on an exhausted mid-stream stall, the
          // last line must say so instead of a generic "error during execution".
          const stallReason =
            stopReason === 'error' ? upstreamStallReason(state.lastErrorText, zh) : undefined;
          stderrLine(
            `${mark('fail')} ${formatProgressOutcomeLine({
              stopReason,
              ...(stallReason ? { errorMessage: stallReason } : {}),
              tracker: prog.completionTracker(),
              zh,
            })}`
          );
          if (
            stopReason === 'max_turns_reached' ||
            stopReason === 'tool_followup_cap_reached' ||
            stopReason === 'tool_wait_timeout'
          ) {
            stderrLine(
              isZhLocale()
                ? `${mark('fail')} 可用 ${ui.bold('moss resume --last')}（或 ${ui.bold('moss --continue')}）继续。`
                : `${mark('fail')} Continue with ${ui.bold('moss resume --last')} (or ${ui.bold('moss --continue')}).`
            );
          }
        }
        break;
      }
      case 'llm_usage':
      case 'cache_metrics':
        // Usage/cache telemetry is consumed by the TUI status path, not the
        // line-oriented CLI renderer.
        break;
    }
  }

  return {
    detailMode,
    handle,
    /** Stop the activity spinner while a host prompt (e.g. a question) takes the terminal. */
    pauseSpinner: () => spinner?.stop(),
    dispose: () => {
      try {
        spinner?.stop();
      } catch {
        /* ignore */
      }
      try {
        flushHeldAnswer();
      } catch {
        /* ignore */
      }
      try {
        progress?.dispose();
      } catch {
        /* ignore */
      }
      try {
        unsubscribeBackground();
      } catch {
        /* ignore */
      }
    },
  };
}
