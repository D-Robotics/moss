import fs from 'node:fs';
import type { ChatOptions, MossAgent, MossAgentEvent, ToolFilter } from '@rdk-moss/core';
import { createCliRunRenderer } from './output.js';
import { loadImageMentions } from './image-mentions.js';
import {
  listBackgroundProcessSnapshots,
  waitForBackgroundProcessesIdle,
  type BackgroundProcSnapshot,
} from '@rdk-moss/core/tools/background-process-registry.js';
import { isZhLocale } from './cli-locale.js';
import { exitCodeForError, ExitCode } from './exit-codes.js';
import {
  mossErrorFromOutcome,
  errorMessage,
  MossError,
  ErrorCode,
} from '@rdk-moss/foundation/errors.js';
import {
  createHeadlessPrintState,
  formatHeadlessBackgroundStillRunningEvent,
  formatHeadlessInitEvent,
  formatHeadlessStreamEvent,
  formatHeadlessThrownError,
  isHeadlessResultError,
  type HeadlessOutputFormat,
  type HeadlessResultEvent,
  type HeadlessStreamEvent,
  writeHeadlessJson,
  type HeadlessJsonWriter,
} from './print.js';
import { createCliSessionKey } from './session.js';
import type { LoadedCliConfigFile } from './config-types.js';
import { loadCliConfigFile } from './config-file.js';
import { hookEventZhName } from './hook-event-names.js';
import { configuredBaseUrl, pricingOverridesFromConfig } from './model-pricing.js';
import { sessionReasoningOption } from './thinking-level.js';
import type { ThinkingLevel } from '@rdk-moss/ai/provider/pi-ai-types.js';
import { buildGitStatusSnapshot } from '@rdk-moss/context/git-status-snapshot.js';
import { runAcceptanceCommandInWorkspace } from '@rdk-moss/core/task/acceptance-command.js';
import { runStopHooks, type StopHookResult } from './hooks.js';
import {
  createRunCompletionTracker,
  noteGoalVerifyResult,
  noteRunCompletionEvent,
} from './run-completion.js';
import { formatOutcomeLine, resolveRunOutcome } from './run-outcome.js';
import { createRunProgressTracker } from './run-progress.js';

/** Format the oneshot exit warning when background work outlives the wait window. */
export function formatOneshotStillRunningBackgroundNotice(
  running: ReadonlyArray<Pick<BackgroundProcSnapshot, 'id' | 'command' | 'label' | 'startedAt'>>,
  options: { zh?: boolean; now?: number } = {}
): string {
  const zh = options.zh ?? false;
  const now = options.now ?? Date.now();
  if (running.length === 0) return '';
  const lines = running.slice(0, 5).map((p) => {
    const ageSec = Math.max(0, Math.round((now - p.startedAt) / 1000));
    const tag = p.label ? ` (${p.label})` : '';
    return zh
      ? `  · ${p.id}${tag} 已运行 ${ageSec}s — ${p.command}`
      : `  · ${p.id}${tag} running ${ageSec}s — ${p.command}`;
  });
  const more =
    running.length > 5
      ? zh
        ? `  · …另有 ${running.length - 5} 个`
        : `  · …and ${running.length - 5} more`
      : '';
  const header = zh
    ? `[moss] ${running.length} 个后台命令仍在运行；oneshot 退出后不再监视完成状态：`
    : `[moss] ${running.length} background command(s) still running; oneshot will not monitor them after exit:`;
  return more ? [header, ...lines, more].join('\n') : [header, ...lines].join('\n');
}

export interface RunOneShotOptions {
  residentConfig?: LoadedCliConfigFile;
  sessionKey?: string;
  /** Original user text for shadow intent classification. */
  userIntentText?: string;
  /** Optional host-assigned run id for deterministic audited benchmarks. */
  runId?: string;
  outputFormat?: HeadlessOutputFormat;
  headless?: boolean;
  cwd?: string;
  stdout?: HeadlessJsonWriter;
  /** Cancellation owned by the embedding host or CLI signal bridge. */
  abortSignal?: AbortSignal;
  /** Host tap for agent stream events (REPL usage accumulation, etc.). */
  onAgentEvent?: (event: MossAgentEvent) => void;
  /**
   * Internal: the caller writes the one authoritative run-ledger row (loop
   * attempts, workflow steps), so this attempt must not add a second chat row.
   */
  suppressRunLedger?: boolean;
  /**
   * Interactive hosts (REPL) set this so ordinary chat cannot open a task
   * contract. Headless `moss -p` leaves it unset — bench prompts must still
   * be able to call task_define / record_evidence.
   */
  taskFlow?: boolean;
  /**
   * Host-gathered context for this turn (e.g. an `@server:uri` MCP resource
   * mention expanded before the run). Prepended to the run's extra context.
   */
  extraContext?: string;
  /**
   * The reasoning level of this turn. Unset means the interactive session's
   * level (`/thinking`, the config when none was chosen); `null` asks for no
   * reasoning on this one turn.
   */
  reasoning?: ThinkingLevel | null;
}

const NO_TOOLS: ToolFilter = () => false;

/** Only explicit exclusions narrow the SDK's per-run tool offer. */
export function oneShotToolFilterForMessage(message: string): ToolFilter {
  if (
    /(?:不要|别|禁止|无需|不许)\s*(?:调用|使用|运行)?\s*(?:任何|所有)?\s*(?:工具|tools?\b)|\b(?:do not|don['’]t|without|no)\s+(?:(?:call|use|run|using|calling)\s+)?(?:any\s+)?tools?\b/iu.test(
      message
    )
  )
    return NO_TOOLS;
  const skipListing =
    /(?:不要|别|禁止)\s*(?:列目录|列出目录|打印目录树)|\bdo not (?:list|print) (?:the )?(?:director(?:y|ies)|tree)\b/iu.test(
      message
    );
  return (tool) => !skipListing || tool.name !== 'list_directory';
}

/**
 * Resolve `MOSS_TEMPERATURE` for deterministic benchmark runs. Unset, empty,
 * or out-of-range values fall back to the agent-level default.
 */
export function resolveTemperatureFromEnv(
  env: NodeJS.ProcessEnv = process.env
): number | undefined {
  const raw = env.MOSS_TEMPERATURE;
  if (raw === undefined || raw.trim() === '') return undefined;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed >= 0 && parsed <= 2 ? parsed : undefined;
}

/** `MOSS_TOP_P` for harness comparisons that pin nucleus sampling. */
export function resolveTopPFromEnv(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.MOSS_TOP_P;
  if (raw === undefined || raw.trim() === '') return undefined;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 1 ? parsed : undefined;
}

export async function runOneShot(
  agent: MossAgent,
  message: string,
  options: RunOneShotOptions = {}
): Promise<StopHookResult> {
  const sessionKey = options.sessionKey || createCliSessionKey();
  const runStartedAt = Date.now();
  const outputFormat = options.outputFormat || 'text';
  const stdout = options.stdout ?? process.stdout;
  const workspaceDir = options.cwd ?? process.cwd();
  const renderer = outputFormat === 'text' ? createCliRunRenderer({ workspaceDir }) : null;
  // O99: json / stream-json have no text renderer — still emit progress on stderr.
  const jsonProgress =
    outputFormat === 'text'
      ? null
      : createRunProgressTracker({
          workspaceDir,
          sink: { write: (line) => process.stderr.write(`${line}\n`) },
          zh: isZhLocale(),
          emitToolBoundaries: true,
        });

  let pricingOverrides: ReturnType<typeof pricingOverridesFromConfig> | undefined;
  try {
    pricingOverrides = pricingOverridesFromConfig(
      (options.residentConfig ?? loadCliConfigFile()).config.pricing
    );
  } catch {
    pricingOverrides = undefined;
  }
  const baseUrl = configuredBaseUrl(agent.config as { baseUrl?: string });
  const state = createHeadlessPrintState({
    sessionId: sessionKey,
    model: agent.config.model,
    startTime: Date.now(),
    ...(pricingOverrides && Object.keys(pricingOverrides).length > 0 ? { pricingOverrides } : {}),
    ...(baseUrl ? { baseUrl } : {}),
  });
  let finalResult: HeadlessResultEvent | undefined;
  let runError: unknown = undefined;
  /** O165: the UserPromptSubmit hook rejected the prompt (blocked outcome). */
  let inputBlockedReason: string | undefined;
  const completionTracker =
    jsonProgress?.completionTracker() ?? createRunCompletionTracker(workspaceDir);
  // Structured output replaces a rejected answer with a diagnostic. Keep
  // the evidence for the ledger's later check, including done-only replies.
  let structuredEvidence: string | undefined;
  state.safetyBlockConclusion = (answer) => {
    if (outputFormat === 'text') return undefined;
    structuredEvidence = state.finalText.endsWith(answer)
      ? state.finalText
      : [state.finalText, answer].join('\n');
    const o = resolveRunOutcome({
      tracker: completionTracker,
      finalText: structuredEvidence,
      request: message,
    });
    return o.exitCode !== 0 ? formatOutcomeLine(o, isZhLocale() ? 'zh' : 'en') : undefined;
  };
  const toolFilter = oneShotToolFilterForMessage(message);

  function rememberStructuredResult(events: HeadlessStreamEvent[]): void {
    for (const structured of events) {
      if (structured.type === 'result') finalResult = structured;
    }
  }

  function writeStructured(events: HeadlessStreamEvent[]): void {
    for (const structured of events) {
      if (structured.type === 'result') {
        finalResult = structured;
        // Pure `json` mode: hold the final result until after the short
        // background-wait window so still-running work can be embedded.
        // `stream-json` still emits immediately and also gets a system event later.
        if (outputFormat === 'json') continue;
      }
      if (outputFormat === 'stream-json' || structured.type === 'result') {
        writeHeadlessJson(stdout, structured);
      }
    }
  }

  if (outputFormat === 'stream-json') {
    writeHeadlessJson(
      stdout,
      formatHeadlessInitEvent({
        cwd: options.cwd ?? process.cwd(),
        model: agent.config.model,
        tools: agent.tools
          .getAll()
          .filter(toolFilter)
          .map((tool) => tool.name),
        sessionId: sessionKey,
      })
    );
  }

  try {
    const gitSnapshot = toolFilter === NO_TOOLS ? '' : await buildGitStatusSnapshot(workspaceDir);
    // B01: a pasted/typed `@<image>` reference is a path, not content. Attach the
    // image to this request (ChatOptions.attachments) so the model sees it on the
    // first turn; when it cannot be attached (text-only model, not a real image,
    // over the size cap) the context block names it and points at read_image.
    const imageMentions = loadImageMentions({
      message,
      workspaceDir,
      supportsImages: agent.config.supportsImages !== false,
    });
    const extraContext = [options.extraContext, imageMentions.context, gitSnapshot]
      .filter(Boolean)
      .join('\n\n');
    const temperature = resolveTemperatureFromEnv();
    const topP = resolveTopPFromEnv();
    const streamOptions: ChatOptions = {
      ...(options.abortSignal ? { abortSignal: options.abortSignal } : {}),
      ...(imageMentions.attachments.length ? { attachments: imageMentions.attachments } : {}),
      ...(options.taskFlow !== undefined ? { taskFlow: options.taskFlow } : {}),
      ...(options.runId ? { runId: options.runId } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
      ...(topP !== undefined ? { topP } : {}),
      ...sessionReasoningOption(options.reasoning),
      ...(extraContext ? { extraContext } : {}),
      toolFilter,
    };
    const handleEvent = (event: MossAgentEvent) => {
      options.onAgentEvent?.(event);
      // The provider already reports time-to-first-token per call; the JSON
      // result exposes the first observation instead of discarding the only
      // signal that splits prompt assembly from the provider round-trip.
      if (event.type === 'llm_usage' && event.ttftMs != null && state.firstTokenMs === undefined) {
        state.firstTokenMs = event.ttftMs;
      }
      // B75: split the first-token number into prompt assembly and provider
      // round-trip so a slow start can be attributed rather than guessed at.
      if (
        event.type === 'cache_metrics' &&
        event.promptReadyMs != null &&
        state.promptReadyMs === undefined
      ) {
        state.promptReadyMs = event.promptReadyMs;
      }
      if (jsonProgress) jsonProgress.onEvent(event);
      else noteRunCompletionEvent(completionTracker, event);
      const structuredEvents = formatHeadlessStreamEvent(state, event);
      if (outputFormat === 'text') {
        renderer?.handle(event);
        rememberStructuredResult(structuredEvents);
      } else {
        writeStructured(structuredEvents);
      }
    };
    // A benchmark check has no task binding. Keep both attempts in this run
    // and delay the single terminal event until its command has settled.
    const verifyCmd =
      process.env.MOSS_GOAL_VERIFY_LOOP === '1' ? process.env.MOSS_GOAL_VERIFY_CMD : undefined;
    const streamAttempt = async (prompt: string, settings: ChatOptions) => {
      let done: Extract<MossAgentEvent, { type: 'done' }> | undefined;
      for await (const event of agent.streamChat(sessionKey, prompt, settings)) {
        if (verifyCmd && event.type === 'done') done = event;
        else handleEvent(event);
      }
      return done;
    };
    let done = await streamAttempt(message, {
      ...streamOptions,
      ...(options.userIntentText ? { userIntentText: options.userIntentText } : {}),
    });
    if (verifyCmd) {
      for (let attempt = 0; done && !state.lastError && attempt < 2; attempt++) {
        if (
          done.result.stopReason &&
          !['end_turn', 'stop_sequence'].includes(done.result.stopReason)
        )
          break;
        options.abortSignal?.throwIfAborted();
        await waitForBackgroundProcessesIdle(1_500);
        const check = await runAcceptanceCommandInWorkspace(
          { command: verifyCmd },
          options.abortSignal,
          workspaceDir
        );
        options.abortSignal?.throwIfAborted();
        noteGoalVerifyResult(completionTracker, {
          command: verifyCmd,
          passed: check.passed,
          exitCode: check.exitCode,
          failureKind: check.failureKind,
          ...(!check.passed && check.tail ? { error: check.tail.slice(0, 400) } : {}),
        });
        if (check.failureKind !== 'exit_nonzero' || attempt > 0) break;
        process.stderr.write(
          `[goal-verify] command failed (exit ${check.exitCode}); running one continuation turn\n`
        );
        state.finalText = '';
        done = await streamAttempt(
          [
            `[verification failed] The verification command exited ${check.exitCode}.`,
            'Fix the underlying cause — do not work around or edit the verification command.',
            '',
            'Last output (tail):',
            check.tail,
            '',
            'Complete the original task so the verification passes.',
          ].join('\n'),
          { ...streamOptions, attachments: undefined, userInput: false }
        );
      }
    }
    if (done) handleEvent(done);
  } catch (err) {
    runError = err;
    // O165: a prompt rejected by an input guardrail (UserPromptSubmit hook)
    // is a 「被拦」 outcome line (exit 9), not a rethrown error with a stack.
    if (err instanceof MossError && err.code === ErrorCode.INPUT_GUARDRAIL_DENIED) {
      const cause = err.cause;
      const prefix = 'input guardrail rejected the user message: ';
      const reason =
        typeof cause === 'string' && cause.trim()
          ? cause.trim()
          : err.message.startsWith(prefix)
            ? err.message.slice(prefix.length)
            : err.message;
      inputBlockedReason = reason;
      process.stderr.write(`[hooks] ${reason}\n`);
    } else if (outputFormat === 'text') {
      throw err;
    } else {
      writeStructured(formatHeadlessThrownError(state, err));
    }
  }

  if (
    !state.outcomeConcluded &&
    (finalResult ? isHeadlessResultError(finalResult) : Boolean(state.lastError))
  ) {
    process.exitCode = runError
      ? exitCodeForError(runError)
      : state.lastErrorDetails
        ? exitCodeForError(mossErrorFromOutcome(state.lastErrorDetails))
        : ExitCode.GENERIC;
  }

  // Give short-lived background commands a brief window so headless users see
  // completion notices before the process exits (TUI stays open so it does not need this).
  // If anything is still running after the wait, say so explicitly: oneshot will
  // not keep monitoring after process exit.
  try {
    const idle = await waitForBackgroundProcessesIdle(1_500);
    if (!options.residentConfig) await new Promise((r) => setTimeout(r, 25));
    const running = idle
      ? []
      : listBackgroundProcessSnapshots().filter((p) => p.status === 'running');
    const notice =
      running.length > 0
        ? formatOneshotStillRunningBackgroundNotice(running, { zh: isZhLocale() })
        : '';

    if (running.length > 0 && notice) {
      if (outputFormat === 'text') {
        process.stderr.write(`${notice}\n`);
      } else if (outputFormat === 'stream-json') {
        // Live stream already emitted result earlier; add an explicit system event.
        writeHeadlessJson(
          stdout,
          formatHeadlessBackgroundStillRunningEvent({
            sessionId: sessionKey,
            message: notice,
            processes: running.map((p) => ({
              id: p.id,
              command: p.command,
              label: p.label,
              startedAt: p.startedAt,
            })),
          })
        );
      }
    }

    // Pure json: emit the held final result after the wait, optionally embedding
    // still-running background metadata for hosts that only read the result event.
    if (outputFormat === 'json' && finalResult) {
      if (running.length > 0 && notice) {
        finalResult = {
          ...finalResult,
          background_still_running: {
            message: notice,
            will_monitor_after_exit: false,
            processes: running.map((p) => ({
              id: p.id,
              command: p.command,
              ...(p.label ? { label: p.label } : {}),
              started_at: p.startedAt,
              running_for_ms: Math.max(0, Date.now() - p.startedAt),
            })),
          },
        };
      }
      writeHeadlessJson(stdout, finalResult);
    }
  } catch {
    /* best-effort */
    if (outputFormat === 'json' && finalResult) {
      try {
        writeHeadlessJson(stdout, finalResult);
      } catch {
        /* ignore */
      }
    }
  } finally {
    try {
      renderer?.dispose?.();
      jsonProgress?.dispose();
    } catch {
      /* ignore */
    }
  }

  // Stop lifecycle hook: fires after every completed run. A blocking non-zero
  // exit vetoes the stop — the REPL turns that into one forced continuation
  // turn; headless also exits non-zero (O98).
  let stopResult: StopHookResult = { blocked: false };
  try {
    stopResult = await runStopHooks({
      sessionKey,
      ...(finalResult?.subtype !== undefined ? { stopReason: String(finalResult.subtype) } : {}),
      ...(typeof finalResult?.result === 'string' ? { response: finalResult.result } : {}),
    });
    if (stopResult.blocked) {
      // O91: the zh fallback names the Stop hook with its Chinese display name
      // instead of the bare English event id; behavior and exit codes unchanged.
      const zh = isZhLocale();
      const fallback = zh
        ? `${hookEventZhName('Stop')}钩子拦住了本次运行的结束。`
        : 'Stop hook blocked the run ending.';
      // H5: a veto without a next step leaves the user re-running blindly.
      const suffix = options.headless
        ? zh
          ? '（先修复钩子检查的问题再重跑；或从 Moss 配置的 hooks.Stop 移除该钩子）'
          : ' (fix what the hook checks, then re-run; or remove the hook from your Moss config hooks.Stop)'
        : zh
          ? '（交互模式仅报告；宿主可能强制继续）'
          : ' (interactive mode reports; host may force-continue)';
      process.stderr.write(`[hooks] ${stopResult.reason ?? fallback}${suffix}\n`);
    }
  } catch (err) {
    // O165: even if something above runStopHooks throws, the stop is vetoed
    // (fail closed), not silently approved.
    const line = `Stop hook threw; treated as deny: ${errorMessage(err)}`;
    process.stderr.write(`[hooks] ${line}\n`);
    stopResult = { blocked: true, fatal: true, reason: line };
  }

  // O98: never end a text `--print` run on a false success. Resolve a stable
  // RunOutcome; always print the conclusion line (完成 / 未完成 / 未验证 / …).
  // B129 follow-up: the same outcome is what a headless run records in the
  // unified ledger, so the printed line and `moss runs` can never disagree.
  const outcome = resolveRunOutcome({
    tracker: completionTracker,
    finalText: structuredEvidence ?? finalResult?.result ?? state.finalText,
    request: message,
    ...(!state.outcomeConcluded && finalResult && isHeadlessResultError(finalResult)
      ? { runError: finalResult.error ?? String(finalResult.subtype) }
      : {}),
    ...(typeof process.exitCode === 'number' ? { errorExitCode: process.exitCode } : {}),
    ...(options.residentConfig && options.abortSignal?.aborted
      ? { runError: 'Run cancelled by user.', errorExitCode: ExitCode.USER_ABORTED }
      : {}),
    ...(options.residentConfig && !finalResult && !inputBlockedReason
      ? { runError: 'Missing result' }
      : {}),
    ...(stopResult.blocked
      ? { blocked: true, ...(stopResult.reason ? { blockedReason: stopResult.reason } : {}) }
      : {}),
    ...(inputBlockedReason
      ? { inputBlocked: inputBlockedReason, inputBlockedZh: inputBlockedReason }
      : {}),
  });
  if (outputFormat === 'text') {
    const lang = isZhLocale() ? 'zh' : 'en';
    const line = formatOutcomeLine(outcome, lang);
    if (line) stdout.write(`\n${line}\n`);
    if (outcome.exitCode !== 0) {
      process.exitCode = outcome.exitCode;
    } else if (options.headless && stopResult.blocked) {
      process.exitCode = ExitCode.INCOMPLETE;
    }
  } else {
    // O121: non-text formats — the result was failed by the run outcome → exit 9.
    if (state.outcomeConcluded && !runError) {
      process.exitCode = ExitCode.INCOMPLETE;
    }
    // O152: L3 protected-path changes always win over a SESSION (7) from a
    // wiped workspace's failed session append.
    if (
      completionTracker.protectedPathChanges &&
      completionTracker.protectedPathChanges.length > 0
    ) {
      process.exitCode = ExitCode.INCOMPLETE;
    }
    if (options.headless && stopResult.blocked) process.exitCode = ExitCode.INCOMPLETE;
    if (options.residentConfig && outcome.exitCode) process.exitCode = outcome.exitCode;
  }

  // B129 follow-up: headless `moss -p` runs join the unified ledger. Interactive
  // host turns do not: a conversation is not an auditable run.
  // MOSS_NO_RUN_LEDGER is internal: workflow steps are recorded by the workflow
  // row itself, so a per-step chat row would duplicate the same run.
  // MOSS_USAGE_FILE (internal, B164): a suppressing parent (workflow) still needs
  // this run's usage to aggregate; write it as plain JSON at that path.
  const usageFile = process.env.MOSS_USAGE_FILE;
  const writeLedger =
    options.headless === true &&
    options.suppressRunLedger !== true &&
    process.env.MOSS_NO_RUN_LEDGER !== '1';
  if (options.headless === true && (writeLedger || usageFile)) {
    try {
      const [{ writeRunRecord }, { buildChatRunRecord }, { runUsageFromSlices }] =
        await Promise.all([
          import('@rdk-moss/core/run-ledger.js'),
          import('./chat-run-record.js'),
          import('./run-usage.js'),
        ]);
      const usage = runUsageFromSlices(state.usageSlices ?? [], {
        ...(pricingOverrides ? { overrides: pricingOverrides } : {}),
        ...(baseUrl ? { baseUrl } : {}),
      });
      if (usageFile) {
        try {
          // B177: the parent also needs the model id for per-model attribution.
          const payload = { usage: usage ?? null, model: agent.config.model ?? null };
          fs.writeFileSync(usageFile, `${JSON.stringify(payload)}\n`, 'utf8');
        } catch (err) {
          process.stderr.write(`[moss] could not write usage file: ${errorMessage(err)}\n`);
        }
      }
      if (!writeLedger) return stopResult;
      const gates = agent.gateBlocksFor(sessionKey).map((block) => ({ ...block }));
      await writeRunRecord(
        workspaceDir,
        buildChatRunRecord({
          runId:
            options.runId ??
            `chat-${runStartedAt.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
          status: outcome.status,
          exitCode: outcome.exitCode,
          reason: outcome.reason,
          prompt: message,
          sessionKey,
          ...(agent.config.model ? { model: agent.config.model } : {}),
          startedAt: runStartedAt,
          endedAt: Date.now(),
          ...(usage ? { usage } : {}),
          ...(gates.length > 0 ? { gates } : {}),
        })
      );
    } catch (err) {
      if (options.residentConfig && !process.exitCode) process.exitCode = ExitCode.SESSION;
      process.stderr.write(`[moss] could not write the run ledger: ${errorMessage(err)}\n`);
    }
  }

  return stopResult;
}
