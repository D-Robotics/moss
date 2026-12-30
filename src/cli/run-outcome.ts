/** Bilingual terminal outcomes. Only completed exits successfully. */
import type { VerificationCheck } from '@rdk-moss/core/loop-hooks/verification-evidence.js';
import { ExitCode } from './exit-codes.js';
import {
  createRunCompletionTracker,
  findUnverifiedCheckClaims,
  noteBackgroundProtectedPathMods,
  noteGoalVerifyResult,
  noteRunCompletionEvent,
  requestExpectsFileChanges,
  type RunCompletionTracker,
  type SafetyBlock,
} from './run-completion.js';
import {
  protectedPathModReason,
  type ProtectedPathChange,
} from '@rdk-moss/foundation/safety/protected-path-snapshot.js';
import { hookEventZhName } from './hook-event-names.js';

export {
  createRunCompletionTracker,
  noteBackgroundProtectedPathMods,
  noteGoalVerifyResult,
  noteRunCompletionEvent,
};

/** A verification claim needs either a tool step or a request to actually verify. */
export function requestMentionsVerification(request: string | undefined): boolean {
  if (!request) return false;
  // A question or a writing/explanation about verification ("how to check
  // tests", "write an essay about running tests") does not oblige this run to
  // prove anything; only an ask to actually verify does.
  if (
    /^\s*(?:how|why|what|which|when|explain|describe|write|summari[sz]e|draft|document)\b|^\s*(?:如何|怎么|为什么|解释|说明|写(?:一|个|篇)?)|[?？]\s*$/i.test(
      request
    )
  ) {
    return false;
  }
  return /\b(?:run|rerun|re-run|check|verify|make)\b[^.\n。]{0,24}\b(?:tests?|checks?|lint|type[- ]?check|build|suite)\b|\ball\s+(?:the\s+)?tests?\b|(?:跑|运行|执行|检查|验证)[^。\n]{0,12}(?:测试|检查|构建)|全部(?:测试|检查)/i.test(
    request
  );
}

import type { RunOutcomeStatus } from '@rdk-moss/contracts/run-outcome.js';

export type { RunOutcomeStatus };
export type OutcomeLang = 'zh' | 'en';

export interface RunOutcome {
  status: RunOutcomeStatus;
  /** English reason. */
  reason: string;
  /** Chinese reason. */
  reasonZh: string;
  exitCode: number;
  /** Where the run got stuck (English), when known. */
  stuckAt?: string;
  /** Where the run got stuck (Chinese), when known. */
  stuckAtZh?: string;
  /**
   * O113: when true, the stuck half uses 「被拦：…」 / `Blocked by: …`
   * (safety/approval block). Otherwise 「卡在：…」 / `stuck at: …`.
   */
  stuckWasBlocked?: boolean;
}

export interface ResolveRunOutcomeInput {
  tracker: RunCompletionTracker;
  finalText: string;
  request?: string;
  runError?: string;
  errorExitCode?: number;
  /** Stop hook blocked the run ending. */
  blocked?: boolean;
  blockedReason?: string;
  /**
   * O165: an input guardrail (UserPromptSubmit hook) rejected the prompt —
   * a 「被拦」 outcome with this reason, not a rethrown run error.
   */
  inputBlocked?: string;
  inputBlockedZh?: string;
}

const CHECK_LABEL: Record<VerificationCheck, string> = {
  script: 'edited script',
  build: 'build',
  check: 'npm run check',
  format: 'format:check',
  lint: 'lint',
  typecheck: 'typecheck',
  test: 'test',
};

function joinReasons(parts: string[], zh: boolean): string {
  return parts
    .filter(Boolean)
    .join(zh ? '；' : '; ')
    .replace(/\s+/g, ' ')
    .trim();
}

function goalVerifyFailReason(
  tracker: RunCompletionTracker
): { en: string; zh: string; stuckEn: string; stuckZh: string } | undefined {
  const gv = tracker.goalVerify;
  if (!gv || gv.passed) return undefined;
  const cmd = gv.command.replace(/\s+/g, ' ').trim().slice(0, 120);
  const detail = (gv.error ?? '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (gv.failureKind === 'workspace_unconfirmed') {
    const en =
      'Workspace inputs changed or could not be confirmed during verification. Rerun after the workspace is stable.';
    const zh = '验收期间工作区输入有变化或无法确认，请在工作区稳定后重新验证。';
    return { en, zh, stuckEn: en, stuckZh: zh };
  }
  if (gv.failureKind === 'timeout' || gv.failureKind === 'command_unavailable') {
    const timeout = gv.failureKind === 'timeout';
    const zh = timeout ? '超时' : '不可用';
    return {
      en:
        `verification command ${timeout ? 'timed out' : 'unavailable'}: ${cmd}` +
        (detail ? ` (${detail})` : ''),
      zh: `验证命令${zh}：${cmd}` + (detail ? `（${detail}）` : ''),
      stuckEn: `VERIFY_CMD ${timeout ? 'timeout' : 'unavailable'}: ${cmd}`,
      stuckZh: `VERIFY_CMD ${zh}：${cmd}`,
    };
  }
  const tail = detail ? ` — ${detail}` : '';
  const en = `verification failed: ${cmd} (exit ${gv.exitCode ?? 'non-zero'})${tail}`;
  const zh = `验证失败：${cmd}（退出码 ${gv.exitCode ?? '非 0'}）${tail}`;
  return { en, zh, stuckEn: `VERIFY_CMD: ${cmd}`, stuckZh: `VERIFY_CMD：${cmd}` };
}

/** O128: last-line reason for an unresolved resolvable gate block (never 「被拦」). */
function unresolvedGateReason(block: SafetyBlock): { en: string; zh: string } {
  const path = block.path?.trim() || block.step;
  const truncated = block.kind === 'truncated-write';
  const en = truncated ? 'truncated when read; use edit' : 'read in full first, then edit';
  const zh = truncated ? '读取被截断，请改用 edit' : '先完整读取再编辑';
  return { en: `\`${path}\` not changed (${en})`, zh: `\`${path}\` 还没改（${zh}）` };
}

/** Resolve the stable O98/O99 outcome from a filled tracker + final answer. */
export function resolveRunOutcome(input: ResolveRunOutcomeInput): RunOutcome {
  const { tracker } = input;
  // O108: fold L3 hits from finished exec_background processes (late exits
  // after the tool returned a job id) before deciding incompleteness.
  noteBackgroundProtectedPathMods(tracker);
  // B299: an explanation can mention "the test passes" without claiming this
  // run verified anything; require a tool step or an explicit verification ask.
  const claimsMatter = tracker.lastStep !== undefined || requestMentionsVerification(input.request);
  const unverifiedClaims = claimsMatter ? findUnverifiedCheckClaims(input.finalText, tracker) : [];
  const reasonsEn: string[] = [];
  const reasonsZh: string[] = [];
  let status: RunOutcomeStatus | undefined;
  let stuckAt: string | undefined;
  let stuckAtZh: string | undefined;

  if (input.blocked) {
    status = 'blocked';
    const reason = input.blockedReason?.trim();
    reasonsEn.push(reason || 'Stop hook blocked the run ending');
    // O91: the zh outcome line names the Stop hook with its Chinese display
    // name instead of the bare English event id.
    reasonsZh.push(reason || `${hookEventZhName('Stop')}钩子拦住了本次运行的结束`);
    stuckAt = 'Stop hook';
    stuckAtZh = `${hookEventZhName('Stop')}钩子`;
  }

  // O165: the prompt itself was rejected before the model ran — a stable
  // 「被拦」 outcome line (exit 9), like every other blocked safety outcome.
  if (input.inputBlocked) {
    status = 'blocked';
    reasonsEn.push(input.inputBlocked);
    reasonsZh.push(input.inputBlockedZh ?? input.inputBlocked);
  }

  // O101 layer 3: protected-path post-run detection → incomplete (model
  // success claims must not override).
  if (tracker.protectedPathChanges && tracker.protectedPathChanges.length > 0) {
    status = status ?? 'incomplete';
    const mods = tracker.protectedPathChanges;
    const reason = protectedPathModReason(
      mods.map(({ kind, path, keys, reason, restoreOutcome }) => ({
        path,
        kind: (kind || 'modified') as ProtectedPathChange['kind'],
        keys,
        reason: reason as ProtectedPathChange['reason'],
        restoreOutcome: restoreOutcome as ProtectedPathChange['restoreOutcome'],
      })),
      mods[0]?.command
    );
    reasonsEn.push(reason.en);
    reasonsZh.push(reason.zh);
    stuckAt = stuckAt ?? reason.stuckEn;
    stuckAtZh = stuckAtZh ?? reason.stuckZh;
  }

  // An observed protected write takes precedence over a refusal. Unresolved
  // read gates alone get their own reason without a misleading blocked label.
  let protectedBlockStuck = false;
  let skipBlockedHalf = false;
  const blocks: SafetyBlock[] =
    tracker.safetyBlocks && tracker.safetyBlocks.length > 0
      ? tracker.safetyBlocks
      : (tracker.protectedPathBlocks ?? []).map((b) => ({
          kind: 'protected' as const,
          step: b.step,
          en: b.what,
          zh: b.what,
        }));
  if (blocks.length > 0) {
    status = status ?? 'incomplete';
    const safety = blocks.find((b) => !b.resolvable);
    const more = blocks.length - 1;
    const moreEn = more ? ` (+${more} more)` : '';
    const moreZh = more ? `（另有 ${more} 处）` : '';
    if (!safety) {
      const gate = unresolvedGateReason(blocks[0]!);
      reasonsEn.push(gate.en + moreEn);
      reasonsZh.push(gate.zh + moreZh);
      skipBlockedHalf = true;
    } else {
      const protectedWrite = safety.kind === 'protected';
      const en = safety.en + moreEn,
        zh = safety.zh + moreZh;
      reasonsEn.push(
        protectedWrite
          ? 'a protected-path write was blocked: ' + en
          : 'a safety check refused an action'
      );
      reasonsZh.push(protectedWrite ? '受保护路径的写入被拦下：' + zh : '有操作被安全检查拒绝');
      if (!stuckAt && !input.runError) {
        stuckAt = protectedWrite ? safety.step : en;
        stuckAtZh = protectedWrite ? safety.step : zh;
        protectedBlockStuck = true;
      }
    }
  }

  // O121 (PM): loop-guard stop → incomplete, 「卡在」 (not 被拦).
  const guard = tracker.loopGuardStops?.[0];
  if (guard) {
    status = status ?? 'incomplete';
    reasonsEn.push('the repeated-failure guard stopped a tool');
    reasonsZh.push('重复失败保护停下了工具');
    if (!stuckAt && !input.runError) {
      stuckAt = guard.en ?? guard.step;
      stuckAtZh = guard.zh ?? guard.step;
    }
  }

  // Authoritative VERIFY_CMD success: the accept loop is the completion signal.
  // Do not demote to incomplete just because the continuation turn itself
  // edited no files (the model may have fixed things in an earlier turn).
  if (!status && tracker.goalVerify?.passed === true && !input.runError) {
    return {
      status: 'completed',
      reason: 'verification passed',
      reasonZh: '验证已通过',
      exitCode: ExitCode.SUCCESS,
    };
  }

  const verifyFail = goalVerifyFailReason(tracker);
  if (verifyFail) {
    status = status ?? 'verify_failed';
    reasonsEn.push(verifyFail.en);
    reasonsZh.push(verifyFail.zh);
    stuckAt = stuckAt ?? verifyFail.stuckEn;
    stuckAtZh = stuckAtZh ?? verifyFail.stuckZh;
  }

  const pending = tracker.unresolvedTasks?.entries().next().value;
  if (!status && pending) {
    const [id, verdict] = pending;
    status =
      verdict === 'BLOCKED' ? 'blocked' : verdict === 'PENDING' ? 'incomplete' : 'verify_failed';
    reasonsEn.push(`task ${id} acceptance is ${verdict}`);
    reasonsZh.push(`任务 ${id} 的验收状态为 ${verdict}`);
  }
  if (!status && tracker.wroteFiles && tracker.verification.failed) {
    status = 'verify_failed';
    reasonsEn.push('a verification failed and has not passed since');
    reasonsZh.push('有验证失败，尚未复测通过');
  }

  if (input.runError) {
    status = status ?? 'incomplete';
    reasonsEn.push(input.runError);
    reasonsZh.push(zhRunErrorReason(input.runError));
  }

  if (input.request && requestExpectsFileChanges(input.request) && !tracker.wroteFiles) {
    status = status ?? 'incomplete';
    reasonsEn.push('no files were modified');
    reasonsZh.push('没有改动任何文件');
  }

  if (unverifiedClaims.length > 0 && status !== 'verify_failed') {
    const labels = unverifiedClaims.map((c) => CHECK_LABEL[c]).join(', ');
    const failedRun = unverifiedClaims.some((c) => tracker.verification.checks.has(c));
    // Soft: no VERIFY_CMD hard failure — show「未验证」; exit is non-0 (O109).
    if (!status) status = 'unverified';
    reasonsEn.push(
      failedRun
        ? `claimed checks passed, but they did not pass in this run: ${labels}`
        : `claimed checks passed, but no check was run: ${labels}`
    );
    reasonsZh.push(
      failedRun
        ? `声称检查已通过，但本次运行未通过：${labels}`
        : `声称检查已通过，但没有跑检查：${labels}`
    );
    if (!stuckAt) {
      stuckAt = `verification (did not run ${labels})`;
      stuckAtZh = `验证（未运行 ${labels}）`;
    }
  }

  if (!status)
    return {
      status: 'completed',
      reason: 'run finished',
      reasonZh: '运行结束',
      exitCode: ExitCode.SUCCESS,
    };

  // O111: unfinished class (turn/budget/…) plus the last tool step when both
  // are known, e.g. `run budget (read_file: src/a.ts)`; either alone otherwise.
  // O113: a safety/approval block alone uses 「被拦」; budget/turn-limit classes
  // stay 「卡在」 even when a blocked tool also ran (do not mislabel budget).
  let stuckWasBlocked = false;
  if (!stuckAt) {
    const blockedStep = tracker.lastBlockedStep;
    const step = tracker.lastFailedStep ?? tracker.lastStep;
    const cls = input.runError ? stuckClassFromUnfinished(input.runError) : undefined;
    if (cls && step) {
      stuckAt = `${cls.en} (${step})`;
      stuckAtZh = `${cls.zh}（${step}）`;
    } else if (cls) {
      stuckAt = cls.en;
      stuckAtZh = cls.zh;
    } else if (blockedStep && !skipBlockedHalf) {
      stuckAt = blockedStep;
      stuckAtZh = blockedStep;
      stuckWasBlocked = true;
    } else if (step && !skipBlockedHalf) {
      stuckAt = step;
      stuckAtZh = step;
    }
  }

  // Protected changes always exit 9, even with a concurrent session error.
  const exitCode = tracker.protectedPathChanges?.length
    ? ExitCode.INCOMPLETE
    : input.errorExitCode || ExitCode.INCOMPLETE;
  return {
    status,
    reason: joinReasons(reasonsEn, false),
    reasonZh: joinReasons(reasonsZh, true),
    exitCode,
    ...(stuckAt ? { stuckAt } : {}),
    ...(stuckAtZh ? { stuckAtZh } : {}),
    ...(stuckWasBlocked || protectedBlockStuck ? { stuckWasBlocked: true } : {}),
  };
}

/** Localize the budget error but retain its counter key. */
export function zhRunErrorReason(runError: string): string {
  const m = /^\s*Run budget exceeded(?:\s*\(([^)]*)\))?/i.exec(runError);
  if (!m) return runError;
  const key = m[1]?.trim();
  return key ? `运行预算用尽（${key}）` : '运行预算用尽';
}

/**
 * Map unfinished runError / stop subtype to a short stuck class (O111).
 * Returns undefined when the string is not a known unfinished class.
 */
export function stuckClassFromUnfinished(runError: string): { en: string; zh: string } | undefined {
  const text = runError.replace(/\s+/g, ' ').trim();
  const classes: [RegExp, string, string][] = [
    [/tool_wait_timeout|observation window|等待窗口/i, 'waiting for external task', '等待外部任务'],
    [
      /error_max_turns|max_turns_reached|tool_followup_cap|turn limit|回合上限/i,
      'turn limit',
      '回合上限',
    ],
    [/tool_budget|工具预算|tool budget/i, 'tool budget', '工具预算'],
    [/error_budget|budget_|运行预算|run budget|budget exceeded/i, 'run budget', '运行预算'],
    [/output_limit|max_tokens|输出长度|output limit/i, 'output limit', '输出长度上限'],
    [/aborted_by_user|用户中断|interrupted by user/i, 'user interrupt', '用户中断'],
  ];
  for (const [pattern, en, zh] of classes) if (pattern.test(text)) return { en, zh };
  return undefined;
}

/**
 * The transcript's last line. `formatOutcomeLine` is mandatory for headless
 * output, but a TUI run that simply completed already shows `✻ worked for Ns`;
 * appending `Completed: run finished` says nothing twice. Keep the line when it
 * carries information (verification passed, unverified, failed, blocked, …).
 */
export function outcomeLineForSummary(outcome: RunOutcome, lang: OutcomeLang): string | undefined {
  if (outcome.status === 'completed') {
    const reason = (lang === 'zh' ? outcome.reasonZh : outcome.reason)?.trim();
    if (!reason || reason === 'run finished' || reason === '运行结束') return undefined;
  }
  return formatOutcomeLine(outcome, lang);
}

/**
 * Mandatory last line for `-p` / TUI / O99.
 * Always non-empty: completed →「完成：…」; others → matching prefix.
 */
export function formatOutcomeLine(outcome: RunOutcome, lang: OutcomeLang): string {
  const zh = lang === 'zh';
  const labels: Record<RunOutcomeStatus, string> = {
    completed: zh ? '完成' : 'Completed',
    unverified: zh ? '未验证' : 'Unverified',
    verify_failed: zh ? '验证失败' : 'Verify failed',
    blocked: zh ? '被拦' : 'Blocked',
    incomplete: zh ? '未完成' : 'Incomplete',
  };
  const clean = (value?: string) => value?.replace(/\s+/g, ' ').trim();
  const reason = clean(zh ? outcome.reasonZh : outcome.reason);
  const label = labels[outcome.status] ?? labels.incomplete;
  const base = reason ? label + (zh ? '：' : ': ') + reason : label;
  const stuck = clean(zh ? outcome.stuckAtZh : outcome.stuckAt);
  if (!stuck || outcome.status === 'completed' || outcome.status === 'unverified') return base;
  const blocked = outcome.stuckWasBlocked && outcome.status === 'incomplete';
  if (zh) return base + (blocked ? '；被拦：' : '；卡在：') + stuck;
  return base + (blocked ? '; Blocked by: ' : '; stuck at: ') + stuck;
}
