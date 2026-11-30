import fs from 'node:fs';
import type { MossAgent, MossAgentEvent } from '@rdk-moss/core';
import type { ToolFilter } from '@rdk-moss/core';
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
import { loadCliConfigFile } from './config-file.js';
import { hookEventZhName } from './hook-event-names.js';
import { configuredBaseUrl, pricingOverridesFromConfig } from './model-pricing.js';
import { sessionReasoningOption } from './thinking-level.js';
import type { ThinkingLevel } from '@rdk-moss/ai/provider/pi-ai-types.js';
import { buildGitStatusSnapshot } from '@rdk-moss/context/git-status-snapshot.js';
import { acceptanceShell } from '@rdk-moss/core/task/acceptance-command.js';
import { runStopHooks, type StopHookResult } from './hooks.js';
import { ProcessError, runProcess } from '@rdk-moss/foundation/utils/run-process.js';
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
  /** Internal: continuation depth of the headless goal-verify loop. */
  goalVerifyDepth?: number;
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

const BRIEF_ONE_SHOT_MAX_TURNS = 6;
const BRIEF_ONE_SHOT_MAX_TOOL_CALLS = 4;
const BRIEF_ONE_SHOT_CONTEXT = [
  'One-shot brief-answer mode:',
  '- The user explicitly requested a short answer. Prefer answering directly.',
  '- Do not use create_subagent or fan_out_subagents.',
  '- Use at most one or two targeted file/search reads, then answer with any uncertainty stated plainly.',
  '- Do not broaden into a full codebase review unless the user asks for it.',
].join('\n');

const FOCUSED_INSPECTION_CONTEXT = [
  'Focused read-only repository question:',
  '- Answer only the requested fields; do not expand into a general repository report.',
  '- Read the root manifest first. If it names the relevant workspace paths, do not list that directory.',
  '- Batch independent reads and stop as soon as each requested fact has direct evidence.',
  '- Keep the final answer under 12 lines with no table. Do not add implementation details the user did not request.',
].join('\n');

export interface FocusedInspectionRunOptions {
  maxTurns: number;
  maxToolCalls: number;
  extraContext: string;
  toolFilter?: ToolFilter;
}

export interface FastNewsRunPolicy {
  maxToolCalls: number;
  maxOutputTokens: number;
  reasoning: 'off';
  toolInputLimits: Record<string, Record<string, number>>;
  toolInputOverrides: Record<string, Record<string, string | number | boolean>>;
  extraContext: string;
}

function hasFreshNewsSignal(text: string): boolean {
  return /(?:\b(?:news|headlines|current\s+events)\b|\b(?:today(?:'s)?|latest|current)\b.{0,32}\b(?:news|headlines|updates|announcements|developments)\b|\b(?:news|headlines|updates|announcements|developments)\b.{0,32}\b(?:today(?:'s)?|latest|current)\b|(?:今天|今日|最新).{0,16}(?:新闻|热点|资讯|动态|消息|大事|头条)|(?:新闻|热点|资讯|动态|消息|大事|头条).{0,16}(?:今天|今日|最新))/iu.test(
    text
  );
}

export function verifiedNewsResearchContext(message: string): string | undefined {
  const text = message.trim();
  const newsSignal = hasFreshNewsSignal(text);
  const verificationSignal =
    /交叉验证|相互独立|独立来源|多个来源|原始(?:文章|报道|来源)|cross[- ]?check|cross[- ]?verify|independent sources?|multiple sources?/iu.test(
      text
    );
  if (!newsSignal || !verificationSignal) return undefined;
  return [
    'Verified current-news research contract:',
    '- A claim is cross-verified only when two independent article-level URLs support the same material fact.',
    '- Syndicated copies, portal reposts, aggregator links, and several sites repeating one wire report count as one source, not multiple independent sources.',
    '- A publisher name, search snippet, or homepage without its article-level URL is not sufficient verification evidence.',
    '- If only one attributable article supports a claim, label it a single-source lead even when that publisher is reputable.',
    '- Never invent or reconstruct a likely URL. Cite only URLs returned by tools or present in fetched content.',
    '- If the requested verification standard is not met, say so plainly rather than upgrading confidence.',
  ].join('\n');
}

export function fastNewsRunPolicy(
  message: string,
  previousUserMessage?: string
): FastNewsRunPolicy | undefined {
  const text = message.trim();
  const newsSignal = hasFreshNewsSignal(text);
  const previousNewsSignal = previousUserMessage ? hasFreshNewsSignal(previousUserMessage) : false;
  const followUpSignal =
    /(?:相关的|那.+呢|还有呢|呢[？?]?$|什么信息|有什么(?:信息|动态|消息)|what about|how about|related)/iu.test(
      text
    );
  const inheritedNewsFollowUp = previousNewsSignal && followUpSignal;
  if (!newsSignal && !inheritedNewsFollowUp) return undefined;
  const researchSignal =
    /并行|交叉验证|相互独立|独立来源|多个来源|原始(?:文章|报道|来源)|cross[- ]?check|cross[- ]?verify|independent sources?|multiple sources?|parallel research/iu.test(
      text
    );
  if (researchSignal) return undefined;
  const oneSearch = /(?:只|仅).{0,4}搜索.{0,4}(?:一次|1次)|search (?:only )?once|one search/iu.test(
    text
  );
  const requestedCount = text.match(
    /(?:最多|不超过|up to|max(?:imum)?(?: of)?)\s*([1-9]|10)\s*(?:条|items?|results?)/iu
  );
  const maxResults = Math.min(10, Math.max(1, Number(requestedCount?.[1] ?? (oneSearch ? 5 : 6))));
  const previousText = previousUserMessage ?? '';
  const explicitDate =
    text.match(/\b(20\d{2}-\d{2}-\d{2})\b/u)?.[1] ??
    previousText.match(/\b(20\d{2}-\d{2}-\d{2})\b/u)?.[1];
  return {
    maxToolCalls: 1,
    maxOutputTokens: 700,
    reasoning: 'off',
    toolInputLimits: { web_search: { max_results: maxResults } },
    toolInputOverrides: { web_search: { ...(explicitDate ? { published_on: explicitDate } : {}) } },
    extraContext: [
      inheritedNewsFollowUp ? 'Fast fresh-news follow-up:' : 'Fast fresh-news answer:',
      `- Make exactly one web_search call with max_results=${maxResults}.`,
      '- web_search internally performs multi-source and multi-query parallel retrieval. Treat that one call as the complete search batch.',
      '- Answer immediately after that result; do not browse, fetch, call web_search again, research further, or spend a long reasoning pass.',
      `- Return at most ${maxResults} items. Every item needs its own publication date and article-level URL.`,
      '- Keep the final answer under 500 Chinese characters or 350 English words. Merge duplicate coverage of the same event.',
      '- Never present an undated result, publisher homepage, aggregator redirect, or unverified search title as a confirmed current-news item.',
      '- Interpret “today” as a recent 24-hour window unless the user names an exact calendar date. Never infer the local calendar date from result dates. Say “最近约 24 小时” when results cross midnight, and show each item’s actual publication date/time.',
      ...(inheritedNewsFollowUp
        ? [
            '- This is a follow-up to the previous news request. Preserve its date/freshness constraint while narrowing to the new topic.',
          ]
        : []),
      '- If the result contains no reliable item published on the requested date, say that plainly.',
    ].join('\n'),
  };
}

export function focusedInspectionRunOptions(
  message: string
): FocusedInspectionRunOptions | undefined {
  const text = message.trim();
  const intentText = text.replace(
    /(?:不要|别|禁止|无需|不许|do not|don't|without)\s*(?:修改|改动|编辑|实现|修复|change|modify|edit|implement|fix)(?:任何)?/giu,
    ''
  );
  const readOnly =
    /只读|read[- ]?only|不要修改|do not modify|without (?:changing|modifying)/iu.test(text);
  const boundedQuestion =
    /指出|列出|说明|identify|name|show me|which (?:file|command|entry)/iu.test(text);
  const repositorySignal =
    /monorepo|仓库|代码库|repository|codebase|package|入口|entry point|测试命令|test command/iu.test(
      text
    );
  const implementationRequest =
    /修复|实现|修改|重构|优化|fix|implement|change|refactor|optimi[sz]e/iu.test(intentText);
  if (!readOnly || !boundedQuestion || !repositorySignal || implementationRequest) return undefined;
  const rejectsDirectoryListing =
    /不要.*(?:目录树|列目录)|do not.*(?:list|print).*(?:director|tree)/iu.test(text);
  return {
    maxTurns: 4,
    maxToolCalls: 8,
    extraContext: FOCUSED_INSPECTION_CONTEXT,
    ...(rejectsDirectoryListing
      ? { toolFilter: (tool: { name: string }) => tool.name !== 'list_directory' }
      : {}),
  };
}

const ONE_SHOT_SUBAGENT_TOOLS = new Set([
  'create_subagent',
  'fan_out_subagents',
  'subagent_status',
  'subagent_stop',
  'merge_subagent_patch',
]);
const ONE_SHOT_BACKGROUND_TOOLS = new Set([
  'exec_background',
  'exec_input',
  'exec_logs',
  'exec_stop',
  'exec_wait',
]);
/** Shown only when the prompt needs a deferred family those schemas load. */
const ONE_SHOT_META_TOOLS = new Set(['tool_search']);
/** Web tools: large schemas; only when the prompt needs online search/fetch. */
const ONE_SHOT_WEB_TOOLS = new Set(['web_search', 'web_fetch']);
/**
 * Pure chat / no workspace work — hide coding+web schemas so short answers
 * don't pay ~10k tool tokens of prefill on every "PONG"-style turn.
 */
const ONE_SHOT_CODING_HEAVY_TOOLS = new Set([
  'read_file',
  'write_file',
  'edit_file',
  'multi_edit',
  'move_file',
  'list_directory',
  'exec',
  'search_files',
  'search_code',
  'apply_patch',
  'run_tests',
  'todo_write',
]);
const ROUTED_ONE_SHOT_TOOLS = new Set([
  ...ONE_SHOT_SUBAGENT_TOOLS,
  ...ONE_SHOT_BACKGROUND_TOOLS,
  ...ONE_SHOT_WEB_TOOLS,
  ...ONE_SHOT_CODING_HEAVY_TOOLS,
  ...ONE_SHOT_META_TOOLS,
]);

/** True when the message looks like plain chat with no tool work. */
/**
 * A prompt is "web-eligible" if it plausibly needs live web information — not
 * just explicit "search the web" but also:
 * - time-sensitive / current-events phrasing (今天/最近/最新/发生了什么/news/events)
 * - coding-adjacent lookup (怎么用/如何实现/查文档/找方案/latest API/SDK docs/how to/
 *   报错排查) — coding often needs live docs/examples/solutions, not training memory.
 *
 * Used by isPureChatOneShotRequest (to NOT classify these as pure-chat, which
 * would hide all tools) AND by oneShotToolFilterForMessage (to enable web tools).
 * Centralized so the two stay consistent.
 */
export const WEB_ELIGIBLE_PROMPT_RE =
  /今[天日]|最近|最新|现在|当前|当下|本周|本月|今年|current|latest|recent|today|this (?:week|month|year)|now\b|大事件|新闻|动态|发生了什么|有什么新|what'?s\s+new|what\s+is\s+new|新进展|热点|头条|速报|web_?search|web_?fetch|search the web|google|bing|搜一下|联网|网上|官网|文档站|https?:\/\/|怎么用|怎么办|怎么实现|如何使用|如何实现|查一下|查下|找一下|找下|找方案|查方案|查文档|看文档|参考文档|release\s+notes?|changelog|change\s*log|发版说明|更新日志|版本说明|官方文档|下载地址|latest\s+api|api\s+reference|sdk\s+docs?|how\s+to\b|docs?\b|example|示例|报错|错误信息|stack\s*trace|exception|look\s+(?:it\s+)?up|lookup|find\s+out\s+(?:about|what)|browse|homepage|official\s+(?:site|docs?|page|website|web\s*site)|website|web\s*site|文档/i;

export function isWebEligiblePrompt(message: string): boolean {
  return WEB_ELIGIBLE_PROMPT_RE.test(message);
}

export function isPureChatOneShotRequest(message: string): boolean {
  const text = message.trim();
  if (!text) return false;
  // Long prompts are rarely pure chat.
  if (text.length > 240) return false;
  if (/\n/.test(text) && text.length > 120) return false;
  // Coding / workspace / research signals → keep tools.
  if (
    /(?:fix|bug|implement|refactor|edit|file|path|test|build|lint|git|commit|pr\b|diff|search|grep|read|write|code|函数|文件|修复|实现|重构|测试|仓库|目录|搜索|网页|搜索一下|http|www\.|\.ts\b|\.js\b|\.py\b|package\.json|CLAUDE\.md|AGENTS\.md)/i.test(
      text
    )
  ) {
    return false;
  }
  // Web-eligible prompts (time-sensitive, find-a-solution, lookup docs) are
  // NOT pure chat — they need tools (web_search/web_fetch), not a knowledge
  // reply. Without this, "今天的大事件呢" or "怎么用 X 库" gets classified as
  // pure chat and web tools are hidden → moss refuses with "no web tools".
  if (isWebEligiblePrompt(text)) return false;
  // Short conversational / ping patterns.
  return (
    /^(?:hi|hello|hey|ping|pong|ok|thanks?|thank you|你好|您好|在吗|嗨|哈喽|谢谢|好的|收到)[\s!.。！？]*$/i.test(
      text
    ) ||
    /reply with exactly|只回复|仅回复|回答[：:]\s*\S{1,20}$|说[：:]\s*\S{1,20}$/i.test(text) ||
    (text.length <= 80 &&
      !/[\\/`]/.test(text) &&
      !/\b(?:run|exec|npm|pnpm|yarn|cargo|pytest)\b/i.test(text) &&
      /^(?:what|who|why|how|when|where|which|is|are|can|could|do|does|请|什么|怎么|为何|是否)/i.test(
        text
      ) &&
      !/(?:code|file|repo|project|bug|error|stack)/i.test(text))
  );
}

export function oneShotToolFilterForMessage(message: string): ToolFilter {
  const text = message.toLowerCase();
  const explicitlyForbidsTools =
    /(?:不要|别|禁止|无需|不许)(?:调用|使用|运行)?(?:任何|所有)?\s*(?:工具|tool)|(?:do not|don't|without|no)\s+(?:call|use|run|using|calling)?\s*(?:any\s+)?tools?/i.test(
      text
    );
  if (explicitlyForbidsTools) return () => false;

  // Pure chat: hide all heavy tools (model can still answer from system prompt).
  if (isPureChatOneShotRequest(message)) return () => false;

  const needsSubagents =
    /sub-?agents?|fan[ -]?out|parallel (?:review|agents?|tasks?|fix(?:es)?|bugs?)|in parallel|concurrent(?:ly)?|子代理|子智能体|并行(?:审查|代理|任务|修复)|多角度|multi[- ]?angle/.test(
      text
    ) ||
    // Single background/async child without "parallel" keyword
    /(?:background|async)\s+sub-?agent|sub-?agent\s+(?:in\s+the\s+)?background|create_subagent|subagent_status|子代理后台|后台子代理|后台跑(?:一个)?子/.test(
      text
    ) ||
    // Open-ended codebase exploration (Claude/Codex Explore subagent path)
    /(?:how is (?:the )?(?:codebase|project|repo|code) (?:organized|structured)|architecture (?:of|overview)|explore (?:the )?(?:codebase|repo|project)|代码(?:库|仓)?(?:怎么|如何)(?:组织|架构)|架构(?:概览|梳理)|开放式探索)/i.test(
      text
    );
  const needsBackground =
    /background|long-running|dev server|watcher|tail (?:the )?logs?|后台|长时间运行|开发服务器|监听日志|background sub-?agent|子代理后台|后台子/.test(
      text
    );
  const needsWeb = isWebEligiblePrompt(text);

  return (tool) => {
    // Question tools are hidden by requiresUserQuestion + asker presence in
    // the agent, not by name here. A host that injects an asker keeps the tool.
    // Task tools stay: benches call them.
    if (!ROUTED_ONE_SHOT_TOOLS.has(tool.name)) return true;
    if (ONE_SHOT_META_TOOLS.has(tool.name)) return needsSubagents || needsBackground;
    if (ONE_SHOT_SUBAGENT_TOOLS.has(tool.name)) return needsSubagents;
    if (ONE_SHOT_BACKGROUND_TOOLS.has(tool.name)) return needsBackground;
    if (ONE_SHOT_WEB_TOOLS.has(tool.name)) return needsWeb;
    // Coding-heavy tools stay available for normal coding/debug turns.
    if (ONE_SHOT_CODING_HEAVY_TOOLS.has(tool.name)) return true;
    return true;
  };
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

export function isBriefOneShotRequest(message: string): boolean {
  const text = message.trim();
  if (!text) return false;
  return /(?:简短|短答|[0-9０-９一二三四五六七八九十]+\s*行以内|控制在\s*[0-9０-９一二三四五六七八九十]+\s*行|within\s+\d+\s+lines?)/iu.test(
    text
  );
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
          sink: { write: (line) => process.stderr.write(`${line}\n`) },
          zh: isZhLocale(),
          emitToolBoundaries: true,
        });

  let pricingOverrides: ReturnType<typeof pricingOverridesFromConfig> | undefined;
  try {
    pricingOverrides = pricingOverridesFromConfig(loadCliConfigFile().config.pricing);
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
  const completionTracker = createRunCompletionTracker();
  // O121: JSON / stream-json derive failure straight from the same
  // resolveRunOutcome the text last line uses, so every non-completed outcome
  // (blocked, loop-guard stuck, unverified, …) is is_error + exit 9 there too.
  state.safetyBlockConclusion = () => {
    if (outputFormat === 'text') return undefined; // text: the O98 last line owns it
    const o = resolveRunOutcome({
      tracker: completionTracker,
      finalText: state.finalText,
      request: message,
    });
    return o.exitCode !== 0 ? formatOutcomeLine(o, isZhLocale() ? 'zh' : 'en') : undefined;
  };
  const routedToolFilter = oneShotToolFilterForMessage(message);
  const focusedInspection = focusedInspectionRunOptions(message);
  const fastNews = fastNewsRunPolicy(message);
  const verifiedNewsContext = verifiedNewsResearchContext(message);
  const toolFilter: ToolFilter = (tool) =>
    routedToolFilter(tool) && (focusedInspection?.toolFilter?.(tool) ?? true);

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
    const brief = isBriefOneShotRequest(message);
    // Fresh git status each turn (startup environment layer can go stale).
    // Skip pure chat — no workspace work, save a process spawn + prompt tokens.
    let gitSnapshot = '';
    if (!isPureChatOneShotRequest(message) && !isBriefOneShotRequest(message)) {
      try {
        gitSnapshot = await buildGitStatusSnapshot(workspaceDir);
      } catch {
        // best-effort
      }
    }
    // B01: a pasted/typed `@<image>` reference is a path, not content. Attach the
    // image to this request (ChatOptions.attachments) so the model sees it on the
    // first turn; when it cannot be attached (text-only model, not a real image,
    // over the size cap) the context block names it and points at read_image.
    const imageMentions = loadImageMentions({
      message,
      workspaceDir,
      supportsImages: agent.config.supportsImages !== false,
    });
    const imageMentionContext = imageMentions.context;
    const attachmentOptions =
      imageMentions.attachments.length > 0 ? { attachments: imageMentions.attachments } : {};
    const mergedExtraContext =
      [
        ...(options.extraContext ? [options.extraContext] : []),
        ...(brief ? [BRIEF_ONE_SHOT_CONTEXT] : []),
        ...(imageMentionContext ? [imageMentionContext] : []),
        ...(focusedInspection ? [focusedInspection.extraContext] : []),
        ...(fastNews ? [fastNews.extraContext] : []),
        ...(verifiedNewsContext ? [verifiedNewsContext] : []),
        ...(gitSnapshot ? [gitSnapshot] : []),
      ].join('\n\n') || undefined;
    const pureChat = isPureChatOneShotRequest(message);
    const cancellationOptions = options.abortSignal ? { abortSignal: options.abortSignal } : {};
    const temperature = resolveTemperatureFromEnv();
    const topP = resolveTopPFromEnv();
    const sampling = {
      ...(temperature !== undefined ? { temperature } : {}),
      ...(topP !== undefined ? { topP } : {}),
    };
    const taskFlow = options.taskFlow === undefined ? {} : { taskFlow: options.taskFlow };
    const streamOptions =
      brief || focusedInspection || fastNews
        ? {
            ...cancellationOptions,
            ...attachmentOptions,
            ...taskFlow,
            ...(options.runId ? { runId: options.runId } : {}),
            ...sampling,
            maxTurns: brief ? BRIEF_ONE_SHOT_MAX_TURNS : focusedInspection?.maxTurns,
            maxToolCalls: brief
              ? BRIEF_ONE_SHOT_MAX_TOOL_CALLS
              : (fastNews?.maxToolCalls ?? focusedInspection?.maxToolCalls),
            extraContext: mergedExtraContext ?? BRIEF_ONE_SHOT_CONTEXT,
            ...(fastNews
              ? {
                  reasoning: fastNews.reasoning,
                  maxOutputTokens: fastNews.maxOutputTokens,
                  toolInputLimits: fastNews.toolInputLimits,
                  toolInputOverrides: fastNews.toolInputOverrides,
                }
              : {}),
            toolFilter,
            // Pure chat / brief: skip project AGENTS/CLAUDE.md + capability notes (~3k+ tokens).
            ...(pureChat || brief ? { omitExtraPromptLayers: true as const } : {}),
          }
        : {
            ...cancellationOptions,
            ...attachmentOptions,
            ...taskFlow,
            ...(options.runId ? { runId: options.runId } : {}),
            ...sampling,
            // An ordinary turn takes the level the interactive session chose
            // (`/thinking`); a caller that named its own keeps it.
            ...sessionReasoningOption(options.reasoning),
            ...(mergedExtraContext ? { extraContext: mergedExtraContext } : {}),
            toolFilter,
            ...(pureChat ? { omitExtraPromptLayers: true as const } : {}),
          };
    for await (const event of agent.streamChat(sessionKey, message, {
      ...streamOptions,
      ...(options.userIntentText && !options.goalVerifyDepth
        ? { userIntentText: options.userIntentText }
        : {}),
    })) {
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
      noteRunCompletionEvent(completionTracker, event);
      const structuredEvents = formatHeadlessStreamEvent(state, event);
      if (outputFormat === 'text') {
        renderer?.handle(event);
        rememberStructuredResult(structuredEvents);
      } else {
        jsonProgress?.onEvent(event);
        writeStructured(structuredEvents);
      }
    }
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

  if (finalResult ? isHeadlessResultError(finalResult) : Boolean(state.lastError)) {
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
    await new Promise((r) => setTimeout(r, 25));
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

  // Headless goal-verify loop (MOSS_GOAL_VERIFY_LOOP=1): the headless
  // counterpart of `/goal --accept`. After every run (including the one
  // continuation turn), execute MOSS_GOAL_VERIFY_CMD and record the result on
  // the tracker. A non-zero exit on the first pass triggers ONE continuation;
  // the continuation always re-verifies. Spawn/timeout failures are
  // verify_failed — never swallowed (O98).
  const verifyDepth = options.goalVerifyDepth ?? 0;
  const verifyCmd = process.env.MOSS_GOAL_VERIFY_CMD;
  if (process.env.MOSS_GOAL_VERIFY_LOOP === '1' && verifyCmd) {
    const mirrorGoalVerdict = async (passed: boolean, exitCode: number, tail: string) => {
      try {
        const { findLatestLiveTaskSnapshot, emitAcceptanceLifecycle } =
          await import('@rdk-moss/core');
        const live = await findLatestLiveTaskSnapshot(workspaceDir);
        if (!live) return;
        await emitAcceptanceLifecycle(
          workspaceDir,
          live.taskId,
          passed,
          passed
            ? 'goal verify command exited 0'
            : `goal verify command failed (exit ${exitCode}): ${tail.slice(0, 300)}`,
          'command'
        );
      } catch {
        /* observability only — never break the run */
      }
    };
    try {
      const shell = acceptanceShell(verifyCmd);
      // runProcess resolves only on exit 0; non-zero / timeout / spawn reject.
      // A plain non-zero exit must stay a rejection so the catch below routes
      // it to the one-continuation branch (normalizing it to a resolved value
      // here would record the run as passed and exit 0).
      await runProcess(shell.cmd, {
        args: shell.args,
        cwd: workspaceDir,
        timeout: 5 * 60_000,
        ...(shell.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      });
      noteGoalVerifyResult(completionTracker, {
        command: verifyCmd,
        passed: true,
        exitCode: 0,
      });
      await mirrorGoalVerdict(true, 0, '');
    } catch (err) {
      const pe = err instanceof ProcessError ? err : undefined;
      const timedOut = pe?.timedOut === true;
      const exitCode = pe && typeof pe.exitCode === 'number' ? pe.exitCode : 1;
      const tail = pe ? `${pe.stdout}\n${pe.stderr}`.trim().slice(-2000) : '';
      const detail = pe?.message || (err instanceof Error ? err.message : String(err));
      // Infrastructure failure (timeout / could not start): record and stop — no continue.
      const infraFailure = timedOut || !pe;
      if (infraFailure) {
        noteGoalVerifyResult(completionTracker, {
          command: verifyCmd,
          passed: false,
          exitCode,
          error: detail,
          timedOut,
          spawnFailed: !timedOut,
        });
        process.stderr.write(`[goal-verify] ${detail}\n`);
      } else {
        // Ordinary non-zero exit: record, continue once, re-verify after.
        noteGoalVerifyResult(completionTracker, {
          command: verifyCmd,
          passed: false,
          exitCode,
          ...(tail ? { error: tail.slice(0, 400) } : { error: detail }),
        });
        await mirrorGoalVerdict(false, exitCode, tail || detail);
        if (verifyDepth < 1) {
          process.stderr.write(
            `[goal-verify] command failed (exit ${exitCode}); running one continuation turn\n`
          );
          return runOneShot(
            agent,
            [
              `[verification failed] The verification command exited ${exitCode}.`,
              'Fix the underlying cause — do not work around or edit the verification command.',
              '',
              'Last output (tail):',
              tail || detail || '(no output)',
              '',
              'Complete the original task so the verification passes.',
            ].join('\n'),
            { ...options, goalVerifyDepth: verifyDepth + 1 }
          );
        }
        process.stderr.write(
          `[goal-verify] command still failing after continuation (exit ${exitCode})\n`
        );
      }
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
    finalText: typeof finalResult?.result === 'string' ? finalResult.result : state.finalText,
    request: message,
    ...(finalResult && isHeadlessResultError(finalResult)
      ? { runError: finalResult.error ?? String(finalResult.subtype) }
      : {}),
    ...(typeof process.exitCode === 'number' ? { errorExitCode: process.exitCode } : {}),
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
  }

  // B129 follow-up: headless `moss -p` runs join the unified ledger. Interactive
  // host turns do not: a conversation is not an auditable run. A goal-verify
  // continuation re-enters this function, so only the outermost run records.
  // MOSS_NO_RUN_LEDGER is internal: workflow steps are recorded by the workflow
  // row itself, so a per-step chat row would duplicate the same run.
  // MOSS_USAGE_FILE (internal, B164): a suppressing parent (workflow) still needs
  // this run's usage to aggregate; write it as plain JSON at that path.
  const usageFile = process.env.MOSS_USAGE_FILE;
  const writeLedger =
    options.headless === true &&
    options.suppressRunLedger !== true &&
    !options.goalVerifyDepth &&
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
      process.stderr.write(`[moss] could not write the run ledger: ${errorMessage(err)}\n`);
    }
  }

  return stopResult;
}
