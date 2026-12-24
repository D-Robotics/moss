import path from 'node:path';
import {
  normalizeApprovalPolicyConfig,
  normalizeConfigProfile,
  normalizeSafetyModeConfig,
  parseConfigBoolean,
  parseTrustedTools,
} from './config-values.js';
import { safeProcessCwd } from './config.js';
import type { CliConfigOverrides } from './config-types.js';
import type { CliInteractionMode, CliSafetyMode } from './approval.js';
import { uiText } from './cli-locale.js';

export type CliCommand =
  | 'chat'
  | 'setup'
  | 'uninstall'
  | 'auth'
  | 'config'
  | 'doctor'
  | 'update'
  | 'resume'
  | 'fork'
  | 'mcp'
  | 'device'
  | 'skill'
  | 'plugins'
  | 'workflow'
  | 'migrate'
  | 'sessions'
  | 'task'
  | 'goal'
  | 'runs'
  | 'artifacts'
  | 'capabilities'
  | 'init'
  | 'review'
  | 'loop'
  | 'remember'
  | 'rules'
  | 'superagent'
  | 'web'
  | 'agent'
  | 'trust';
export type ApprovalPolicy = 'prompt' | 'never';

export interface ParsedCliArgs {
  command: CliCommand;
  commandArgs: string[];
  prompt: string;
  configOverrides: CliConfigOverrides;
  safetyModeOverride?: CliSafetyMode;
  /**
   * v0.26: `--read-only` / `MOSS_SAFETY_MODE=read-only` arms a read-only
   * ceiling that compresses ANY mode including full (PRD decision 2). It
   * rides alongside the mode, never conflicting with it (only tightens).
   */
  readOnlyCeiling?: boolean;

  interactionModeOverride?: CliInteractionMode;
  approvalPolicy: ApprovalPolicy;
  sessionKey?: string;
  sessionLast: boolean;

  continueLast: boolean;
  forkSource?: string;
  detailMode?: 'quiet' | 'progress' | 'verbose';
  mock: boolean;
  help: boolean;
  helpAll: boolean;
  version: boolean;
  print: boolean;
  /** `--trust-workspace`: this process may run project hooks, stdio MCP, write agents, and plugins. */
  trustWorkspace: boolean;
  /**
   * `--allowed-tools` / `--disallowed-tools`: pre-approve or remove tools for
   * this run only, using the same rule syntax as `permissions.*`
   * (`exec(npm test*)`, `write_file`, `domain:example.com`). Session rules, not
   * persisted; deny still wins over everything else.
   */
  toolRules?: { allow: string[]; deny: string[] };
  /**
   * `--add-dir <dir>`: extra working directories for this run. Their file
   * tools (`read_file`/`write_file`/`edit_file`/move/patch) and statically
   * detected shell writes may target them, and the environment layer names
   * them. Unlike Claude Code, Moss does not load their AGENTS.md/skills.
   */
  addedDirs?: string[];
  inputFormat?: 'stream-json';
  outputFormat: 'text' | 'json' | 'stream-json';
  maxTurns?: number;

  unknownCommand?: { token: string; suggestion: string };

  /** `moss help <unknown>` — not a prompt, and not root help. */
  unknownHelpTopic?: string;

  interactiveOnlyCommand?: string;

  unknownOption?: string;
  /** `--lang en|zh`. Wins over `MOSS_LANG`, user config, and the system locale. */
  lang?: 'en' | 'zh';
  rawArgv: string[];
}

function readValue(
  argv: string[],
  index: number,
  flag: string
): { value: string; nextIndex: number } {
  const current = argv[index];
  const eqIdx = current.indexOf('=');
  if (eqIdx !== -1) return { value: current.slice(eqIdx + 1), nextIndex: index };
  const value = argv[index + 1];
  if (!value || value.startsWith('-')) {
    throw new Error(uiText(`${flag} requires a value`, `${flag} 需要一个值`));
  }
  return { value, nextIndex: index + 1 };
}

function normalizeConfigKey(key: string): keyof CliConfigOverrides | null {
  const raw = key.trim().replace(/[-_]/g, '').toLowerCase();
  if (raw === 'profile') return 'profile';
  if (raw === 'model') return 'model';
  if (raw === 'provider') return 'provider';
  if (raw === 'baseurl') return 'baseUrl';
  if (raw === 'workspace' || raw === 'cwd' || raw === 'cd') return 'workspace';
  if (raw === 'safetymode' || raw === 'safety') return 'safetyMode';
  if (raw === 'approvalpolicy' || raw === 'approval') return 'approvalPolicy';
  if (raw === 'trustedtools' || raw === 'trusttools') return 'trustedTools';
  if (raw === 'deniedtools' || raw === 'denytools') return 'deniedTools';
  if (raw === 'promptcache' || raw === 'promptcacheenabled') return 'promptCacheEnabled';
  if (raw === 'promptcachedebug' || raw === 'promptprefixdebug') return 'promptCacheDebug';
  if (raw === 'maxagentturns' || raw === 'maxturns') return 'maxAgentTurns';
  if (raw === 'contexttokens' || raw === 'contextwindow') return 'contextTokens';
  if (raw === 'maxoutputtokens' || raw === 'maxoutput') return 'maxOutputTokens';
  return null;
}

function applyConfigOverride(target: CliConfigOverrides, pair: string): void {
  const eqIdx = pair.indexOf('=');
  if (eqIdx === -1) {
    throw new Error(`--config expects key=value, got "${pair}"`);
  }
  const key = normalizeConfigKey(pair.slice(0, eqIdx));
  if (!key) {
    throw new Error(`Unsupported --config key "${pair.slice(0, eqIdx)}"`);
  }
  const value = pair.slice(eqIdx + 1);
  if (key === 'profile') {
    const normalized = normalizeConfigProfile(value);
    if (!normalized) throw new Error(`Unsupported profile "${value}"`);
    target.profile = normalized;
    return;
  }
  if (key === 'safetyMode') {
    const normalized = normalizeSafetyModeConfig(value);
    if (!normalized) throw new Error(`Unsupported safetyMode "${value}"`);
    target.safetyMode = normalized;
    return;
  }
  if (key === 'approvalPolicy') {
    const normalized = normalizeApprovalPolicyConfig(value);
    if (!normalized) throw new Error(`Unsupported approvalPolicy "${value}"`);
    target.approvalPolicy = normalized;
    return;
  }
  if (key === 'promptCacheEnabled') {
    const parsed = parseConfigBoolean(value);
    if (parsed === null) throw new Error(`Unsupported promptCache value "${value}"`);
    target.promptCacheEnabled = parsed;
    return;
  }
  if (key === 'trustedTools') {
    if (value.trim() === '') {
      throw new Error(
        `Unsupported --config key "trustedTools"; empty value not allowed (omit to use defaults)`
      );
    }
    target.trustedTools = parseTrustedTools(value) ?? [];
    return;
  }
  if (key === 'deniedTools') {
    if (value.trim() === '') {
      throw new Error(
        `Unsupported --config key "deniedTools"; empty value not allowed (omit to use defaults)`
      );
    }
    target.deniedTools = parseTrustedTools(value) ?? [];
    return;
  }
  if (key === 'promptCacheDebug') {
    const parsed = parseConfigBoolean(value);
    if (parsed === null) throw new Error(`Unsupported promptCacheDebug value "${value}"`);
    target.promptCacheDebug = parsed;
    return;
  }
  if (key === 'maxAgentTurns' || key === 'contextTokens' || key === 'maxOutputTokens') {
    const parsed = Number(value.trim());
    if (!Number.isInteger(parsed) || parsed <= 0)
      throw new Error(`Unsupported ${key} value "${value}"`);
    target[key] = parsed;
    return;
  }
  if (key === 'model' || key === 'provider' || key === 'baseUrl') {
    if (!value.trim()) {
      throw new Error(`Unsupported --config key "${key}"; empty value not allowed`);
    }
    target[key] = value;
  }
  if (key === 'workspace') {
    if (!value.trim()) {
      throw new Error(
        `Unsupported --config key "workspace"; empty value not allowed (use -C with a path)`
      );
    }
    target[key] = value;
  }
}

function normalizeSafetyMode(value: string): CliSafetyMode | null {
  return normalizeSafetyModeConfig(value);
}

function resolveWorkspaceArg(value: string): string {
  return path.isAbsolute(value) ? path.normalize(value) : path.resolve(safeProcessCwd(), value);
}

function normalizeDetail(value: string): ParsedCliArgs['detailMode'] {
  const raw = value.toLowerCase().trim();
  if (raw === 'quiet' || raw === 'progress' || raw === 'verbose') return raw;
  throw new Error(`Unsupported detail mode "${value}"`);
}

export const KNOWN_COMMANDS: readonly CliCommand[] = [
  'setup',
  'uninstall',
  'auth',
  'config',
  'doctor',
  'update',
  'resume',
  'fork',
  'mcp',
  'device',
  'skill',
  'plugins',
  'workflow',
  'migrate',
  'task',
  'goal',
  'runs',
  'artifacts',
  'capabilities',
  'init',
  'review',
  'loop',
  'remember',
  'rules',
  'superagent',
  'sessions',
  'web',
  'agent',
  'trust',
];

function asCommand(value: string | undefined): CliCommand | null {
  return value && (KNOWN_COMMANDS as readonly string[]).includes(value)
    ? (value as CliCommand)
    : null;
}

const COMMAND_LIKE_REDIRECTS: Record<string, string> = {
  status: 'doctor',
  help: '--help',
  version: '--version',
};

/**
 * Exact verbs people type instead of a subcommand. These resolve to the real
 * command (with fixed leading args) instead of only suggesting it: `moss logout`
 * used to answer "unknown command 'logout' — Did you mean 'auth'?" and exit 2,
 * which reads like a bug to anyone who has used an install verb before.
 */
const COMMAND_ALIASES: Record<string, { command: CliCommand; args: readonly string[] }> = {
  upgrade: { command: 'update', args: [] },
  install: { command: 'setup', args: [] },
  login: { command: 'setup', args: [] },
  logout: { command: 'auth', args: ['logout'] },
  // B131: folded into `moss task artifacts`; keep the old verb working.
  tasks: { command: 'artifacts', args: [] },
  // B160: the verified-run verb is `goal`; `run` stays as a compatibility alias.
  run: { command: 'goal', args: [] },
};

/** `status` is not a subcommand; a typo of it still points at `doctor`. */
const TYPO_OF: readonly { command: string; suggestion: string }[] = [
  ...KNOWN_COMMANDS.map((command) => ({ command, suggestion: command })),
  { command: 'status', suggestion: 'doctor' },
];

const INTERACTIVE_ONLY_COMMANDS = new Set<string>([
  'quickstart',
  'examples',
  'tools',
  'models',
  'memory',
  'skills',
  'cost',
  'context',
  'permissions',
  'compact',
  'diff',
  'rewind',
  'attach',
  'subagents',
  'thinking',
  'queue',
  'clear',
  'prompt',
  'theme',
  'onboarding',
  'token',
  'learn',
  'eval',
]);

/** Levenshtein with adjacent transposition counted as one edit. */
function damerauLevenshtein(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const rows = Array.from({ length: m + 1 }, () => Array<number>(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) rows[i]![0] = i;
  for (let j = 0; j <= n; j += 1) rows[0]![j] = j;
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(rows[i - 1]![j]! + 1, rows[i]![j - 1]! + 1, rows[i - 1]![j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, rows[i - 2]![j - 2]! + 1);
      }
      rows[i]![j] = best;
    }
  }
  return rows[m]![n]!;
}

export function closestKnownCommand(token: string): string | null {
  const candidate = token.toLowerCase().trim();
  // Short tokens (`ok`, `test`, `push`) are different words, not typos.
  if (!candidate || candidate.length < 5) return null;
  if (!/^[a-z][a-z0-9_-]*$/i.test(candidate)) return null;
  if ((KNOWN_COMMANDS as readonly string[]).includes(candidate)) return null;
  let best: string | null = null;
  let bestDistance = Infinity;
  for (const target of TYPO_OF) {
    const distance = damerauLevenshtein(candidate, target.command);
    if (distance === 0 || distance > 1 || distance > bestDistance) continue;
    bestDistance = distance;
    best = target.suggestion;
  }
  return best;
}

/**
 * A single bare word that is a real typo or an exact install-verb alias.
 * Short words and anything more than one edit from a command stay prompts.
 */
export function suggestBareCommand(token: string): string | null {
  const candidate = token.toLowerCase().trim();
  if (!candidate || /\s/.test(token)) return null;
  if (!/^[a-z][a-z0-9_-]*$/i.test(candidate)) return null;
  if ((KNOWN_COMMANDS as readonly string[]).includes(candidate)) return null;
  // Aliases execute (findCommand), so they never reach the did-you-mean path.
  return COMMAND_LIKE_REDIRECTS[candidate] ?? closestKnownCommand(candidate);
}

/** `moss resume` with no id and no `--last` opens the in-TUI picker. */
export function shouldOpenResumePicker(input: {
  command: CliCommand;
  sessionKey?: string;
  sessionLast: boolean;
  continueLast: boolean;
  print: boolean;
  stdoutIsTTY: boolean;
  noTui: boolean;
}): boolean {
  const interactiveTty = input.stdoutIsTTY && !input.noTui && !input.print;
  return (
    input.command === 'resume' &&
    input.sessionKey === undefined &&
    !input.sessionLast &&
    !input.continueLast &&
    interactiveTty
  );
}

function flagConsumesNext(arg: string): boolean {
  return (
    arg === '-m' ||
    arg === '--model' ||
    arg === '-C' ||
    arg === '--cd' ||
    arg === '-c' ||
    arg === '--config' ||
    arg === '--config-file' ||
    arg === '--provider' ||
    arg === '--base-url' ||
    arg === '--ask-for-approval' ||
    arg === '--session' ||
    arg === '--fork-from' ||
    arg === '--detail' ||
    arg === '--input-format' ||
    arg === '--output-format' ||
    arg === '--max-turns' ||
    arg === '--log-level' ||
    arg === '--lang'
  );
}

function findCommand(argv: string[]): {
  command: CliCommand;
  index: number;
  helpWord?: number;
  unknownHelpTopic?: string;
  aliasArgs?: readonly string[];
} {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') break;
    // `moss help config` is `moss config --help` and exits 0.
    // `moss help <unknown>` is a usage error, not a chat prompt.
    if (arg.toLowerCase() === 'help') {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        const named = asCommand(next.toLowerCase());
        if (named) return { command: named, index: i + 1, helpWord: i };
        return { command: 'chat', index: -1, helpWord: i, unknownHelpTopic: next };
      }
    }
    const command = asCommand(arg);
    if (command) return { command, index: i };
    const alias = COMMAND_ALIASES[arg.toLowerCase()];
    if (alias) return { command: alias.command, index: i, aliasArgs: alias.args };
    if (flagConsumesNext(arg)) i++;
  }
  return { command: 'chat', index: -1 };
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
  const foundCommand = findCommand(argv);
  const command = foundCommand.command;
  const commandArgs: string[] = [];
  const promptParts: string[] = [];
  const configOverrides: CliConfigOverrides = {};
  let safetyModeOverride: CliSafetyMode | undefined;
  let safetyFlag: string | undefined;
  let interactionModeOverride: CliInteractionMode | undefined;
  let approvalPolicy: ApprovalPolicy = 'never';
  let sessionKey: string | undefined;
  let sessionLast = false;
  let continueLast = false;
  let forkSource: string | undefined;
  let detailMode: ParsedCliArgs['detailMode'];
  let mock = false;
  let help = foundCommand.helpWord !== undefined && foundCommand.unknownHelpTopic === undefined;
  const unknownHelpIndex =
    foundCommand.unknownHelpTopic !== undefined && foundCommand.helpWord !== undefined
      ? foundCommand.helpWord + 1
      : -1;
  let helpAll = false;
  let version = false;
  let print = false;
  let trustWorkspace = false;
  let inputFormat: ParsedCliArgs['inputFormat'];
  let outputFormat: ParsedCliArgs['outputFormat'] = 'text';
  let maxTurns: number | undefined;
  let promptOnly = false;
  let toolRuleSpecs: ParsedCliArgs['toolRules'];
  let addedDirs: string[] | undefined;

  const addToolRuleSpecs = (kind: 'allow' | 'deny', raw: string, flag: string): void => {
    const specs = raw
      .split(',')
      .map((part) => part.trim())
      .filter(Boolean);
    if (specs.length === 0) {
      throw new Error(`${flag} requires at least one rule, e.g. ${flag} "exec(npm test*)"`);
    }
    toolRuleSpecs ??= { allow: [], deny: [] };
    toolRuleSpecs[kind].push(...specs);
  };

  let unknownOption: string | undefined;
  let lang: 'en' | 'zh' | undefined;

  const requestSafety = (mode: CliSafetyMode, flag: string): void => {
    if (safetyModeOverride !== undefined && safetyModeOverride !== mode) {
      throw new Error(
        `${safetyFlag} and ${flag} conflict — --read-only / --workspace-write / --full-access are mutually exclusive; pick one`
      );
    }
    safetyModeOverride = mode;
    safetyFlag = flag;
    // v0.26 (design §3.3): safety flags are mode overrides. --read-only maps
    // to manual + ceiling; --workspace-write to manual; --full-access to full.
    // The mode family keeps the requestSafety conflict pattern: two flags
    // pushing different modes is an explicit error, not a silent last-wins.
    requestInteractionMode(
      mode === 'read-only' ? 'manual' : mode === 'full-access' ? 'full' : 'manual',
      flag
    );
    if (mode === 'read-only') readOnlyCeiling = true;
  };

  let readOnlyCeiling = false;
  let modeFlag: string | undefined;
  const requestInteractionMode = (mode: CliInteractionMode, flag: string): void => {
    if (interactionModeOverride !== undefined && interactionModeOverride !== mode) {
      throw new Error(
        `${modeFlag} and ${flag} conflict — --plan / --accept-edits / --full-access / --workspace-write / --read-only / --ask-for-approval push different interaction modes; pick one`
      );
    }
    interactionModeOverride = mode;
    modeFlag = flag;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (i === foundCommand.index || i === foundCommand.helpWord || i === unknownHelpIndex) continue;
    if (promptOnly) {
      promptParts.push(arg);
      continue;
    }
    if (arg === '--') {
      promptOnly = true;
      continue;
    }

    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg === '--all') {
      helpAll = true;
      continue;
    }
    if (arg === '-v' || arg === '--version') {
      version = true;
      continue;
    }
    if (arg === '--debug' || arg === '--no-color' || arg === '--setup') {
      continue;
    }
    if (arg === '--json') {
      outputFormat = 'json';
      print = true;
      continue;
    }
    if (arg === '--plan') {
      requestInteractionMode('plan', '--plan');
      continue;
    }
    if (arg === '--accept-edits') {
      requestInteractionMode('acceptEdits', '--accept-edits');
      continue;
    }
    if (arg === '--mock') {
      mock = true;
      continue;
    }
    if (arg === '-p' || arg === '--print') {
      print = true;
      continue;
    }
    if (arg === '--input-format' || arg.startsWith('--input-format=')) {
      const parsed = readValue(argv, i, arg);
      if (parsed.value !== 'stream-json') throw new Error('--input-format requires stream-json');
      inputFormat = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--output-format' || arg.startsWith('--output-format=')) {
      const parsed = readValue(argv, i, arg);
      const fmt = parsed.value.trim();
      if (fmt !== 'text' && fmt !== 'json' && fmt !== 'stream-json') {
        throw new Error(`--output-format must be text|json|stream-json, got "${fmt}"`);
      }
      outputFormat = fmt;
      print = true;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--max-turns' || arg.startsWith('--max-turns=')) {
      // `moss task run|resume` and the `goal` shortcut own --max-turns for their
      // own loop budget; eating it here (B118) silently dropped the flag before
      // task-run.ts could see it, so `task resume --max-turns 1` (and
      // `goal --max-turns 1`, B224) could never bound the run.
      if (command === 'task' || command === 'goal') {
        commandArgs.push(arg);
        continue;
      }
      const parsed = readValue(argv, i, arg);
      const n = Number(parsed.value.trim());
      if (!Number.isInteger(n) || n <= 0) {
        throw new Error(`--max-turns must be a positive integer, got "${parsed.value}"`);
      }
      maxTurns = n;
      configOverrides.maxAgentTurns = n;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--log-level' || arg.startsWith('--log-level=')) {
      const parsed = readValue(argv, i, arg);
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--lang' || arg.startsWith('--lang=')) {
      const parsed = readValue(argv, i, arg);
      const value = parsed.value.trim().toLowerCase();
      if (value !== 'en' && value !== 'zh') {
        throw new Error(
          uiText(
            `--lang must be en|zh, got "${parsed.value}"`,
            `--lang 只能是 en 或 zh，收到「${parsed.value}」。`
          )
        );
      }
      lang = value;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--read-only') {
      requestSafety('read-only', '--read-only');
      continue;
    }
    if (arg === '--workspace-write') {
      requestSafety('workspace-write', '--workspace-write');
      continue;
    }
    if (arg === '--full-access') {
      requestSafety('full-access', '--full-access');
      continue;
    }
    if (arg === '--trust-device') {
      configOverrides.deviceTrust = 'full';
      continue;
    }
    if (arg === '--trust-workspace') {
      trustWorkspace = true;
      continue;
    }
    if (
      arg === '--add-dir' ||
      arg.startsWith('--add-dir=') ||
      arg === '--addDir' ||
      arg.startsWith('--addDir=')
    ) {
      const parsed = readValue(argv, i, '--add-dir');
      const value = parsed.value.trim();
      if (!value) throw new Error('--add-dir requires a directory path');
      (addedDirs ??= []).push(value);
      i = parsed.nextIndex;
      continue;
    }
    if (
      arg === '--allowed-tools' ||
      arg.startsWith('--allowed-tools=') ||
      arg === '--allowedTools' ||
      arg.startsWith('--allowedTools=')
    ) {
      const parsed = readValue(argv, i, arg);
      addToolRuleSpecs('allow', parsed.value, '--allowed-tools');
      i = parsed.nextIndex;
      continue;
    }
    if (
      arg === '--disallowed-tools' ||
      arg.startsWith('--disallowed-tools=') ||
      arg === '--disallowedTools' ||
      arg.startsWith('--disallowedTools=')
    ) {
      const parsed = readValue(argv, i, arg);
      addToolRuleSpecs('deny', parsed.value, '--disallowed-tools');
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--quiet') {
      detailMode = 'quiet';
      continue;
    }
    if (arg === '--verbose') {
      detailMode = 'verbose';
      continue;
    }

    if (arg === '-m' || arg === '--model' || arg.startsWith('--model=')) {
      const parsed = readValue(argv, i, arg);
      configOverrides.model = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '-C' || arg === '--cd' || arg.startsWith('--cd=')) {
      const parsed = readValue(argv, i, arg);
      configOverrides.workspace = resolveWorkspaceArg(parsed.value);
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '-c' || arg === '--config' || arg.startsWith('--config=')) {
      const parsed = readValue(argv, i, arg);
      applyConfigOverride(configOverrides, parsed.value);
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--config-file' || arg.startsWith('--config-file=')) {
      const parsed = readValue(argv, i, arg);
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--provider' || arg.startsWith('--provider=')) {
      const parsed = readValue(argv, i, arg);
      configOverrides.provider = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--base-url' || arg.startsWith('--base-url=')) {
      const parsed = readValue(argv, i, arg);
      configOverrides.baseUrl = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--ask-for-approval' || arg.startsWith('--ask-for-approval=')) {
      const parsed = readValue(argv, i, arg);
      const raw = parsed.value.toLowerCase().trim();
      // v0.26 (PRD decision 6): 'on-request' was a ghost value — never an
      // actually-effective policy — and is now an explicit error.
      if (raw === 'on-request') {
        throw new Error(
          `--ask-for-approval no longer accepts "on-request" (it never had an effect) — use never | prompt | read-only | workspace-write | full-access`
        );
      }
      const approval = normalizeApprovalPolicyConfig(raw);
      const safety = normalizeSafetyMode(raw);
      if (!approval && !safety) {
        throw new Error(
          `--ask-for-approval must be never|prompt|read-only|workspace-write|full-access, got "${parsed.value}"`
        );
      }
      // The flag is collected as a mode override (design §3.3): never → full,
      // prompt → manual, read-only → manual + ceiling, full-access → full,
      // workspace-write → manual.
      if (safety) {
        requestSafety(safety, '--ask-for-approval');
      } else if (approval === 'never') {
        approvalPolicy = 'never';
        configOverrides.approvalPolicy = 'never';
        requestInteractionMode('full', '--ask-for-approval=never');
      } else if (approval === 'prompt') {
        approvalPolicy = 'prompt';
        requestInteractionMode('manual', '--ask-for-approval=prompt');
      }
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--session' || arg.startsWith('--session=')) {
      const parsed = readValue(argv, i, arg);
      sessionKey = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--last') {
      sessionLast = true;
      continue;
    }
    if (arg === '--continue') {
      continueLast = true;
      continue;
    }
    if (arg === '--fork-from' || arg.startsWith('--fork-from=')) {
      const parsed = readValue(argv, i, arg);
      forkSource = parsed.value;
      i = parsed.nextIndex;
      continue;
    }
    if (arg === '--detail' || arg.startsWith('--detail=')) {
      const parsed = readValue(argv, i, arg);
      detailMode = normalizeDetail(parsed.value);
      i = parsed.nextIndex;
      continue;
    }

    if (command === 'chat' && arg.startsWith('-') && arg !== '-') {
      if (unknownOption === undefined) unknownOption = arg;
      continue;
    }
    if (arg.startsWith('-') && command !== 'chat') {
      commandArgs.push(arg);
      continue;
    }
    if (command === 'resume') {
      // `moss resume --last again` — the positional is the prompt, not a session id.
      if (sessionLast || sessionKey !== undefined) {
        promptParts.push(arg);
      } else {
        sessionKey = arg;
      }
    } else if (command === 'fork') {
      if (sessionLast || forkSource !== undefined) {
        promptParts.push(arg);
      } else {
        forkSource = arg;
      }
    } else if (command === 'chat') {
      promptParts.push(arg);
    } else {
      commandArgs.push(arg);
    }
  }

  let unknownCommand: ParsedCliArgs['unknownCommand'];
  let interactiveOnlyCommand: string | undefined;
  if (
    command === 'chat' &&
    commandArgs.length === 0 &&
    promptParts.length === 1 &&
    !argv.includes('--') &&
    !argv.some((token) => token.startsWith('-'))
  ) {
    const token = promptParts[0];
    const lower = token.toLowerCase();
    if (INTERACTIVE_ONLY_COMMANDS.has(lower)) {
      interactiveOnlyCommand = lower;
    } else {
      const suggestion = suggestBareCommand(token);
      if (suggestion) unknownCommand = { token, suggestion };
    }
  }

  // v0.26: the mode override family resolves into config overrides so
  // resolveCliConfig's overrides layer (mode-override semantics) sees the
  // same mode. read-only arms the ceiling flag; the ceiling is carried by
  // ParsedCliArgs.readOnlyCeiling for the wiring layer.
  if (interactionModeOverride !== undefined) {
    configOverrides.safetyMode = safetyModeOverride ?? undefined;
    if (interactionModeOverride === 'full') {
      configOverrides.approvalPolicy = 'never';
    } else if (safetyModeOverride === undefined) {
      // A bare --plan/--accept-edits mode override keeps the manual base
      // (workspace-write) so the profile no longer fills it.
      configOverrides.safetyMode = 'workspace-write';
    }
  }

  if (inputFormat && (command !== 'chat' || promptParts.length || outputFormat !== 'stream-json')) {
    throw new Error(
      '--input-format stream-json requires chat, --output-format stream-json and no prompt argument'
    );
  }
  if (foundCommand.aliasArgs !== undefined) commandArgs.unshift(...foundCommand.aliasArgs);

  return {
    command,
    commandArgs,
    prompt: promptParts.join(' ').trim(),
    configOverrides,
    safetyModeOverride,
    ...(readOnlyCeiling ? { readOnlyCeiling } : {}),
    interactionModeOverride,
    approvalPolicy,
    sessionKey,
    sessionLast,
    continueLast,
    forkSource,
    detailMode,
    mock,
    help,
    helpAll,
    version,
    print,
    trustWorkspace,
    ...(toolRuleSpecs ? { toolRules: toolRuleSpecs } : {}),
    ...(addedDirs ? { addedDirs } : {}),
    ...(inputFormat ? { inputFormat } : {}),
    outputFormat,
    maxTurns,
    unknownCommand,
    unknownHelpTopic: foundCommand.unknownHelpTopic,
    interactiveOnlyCommand,
    unknownOption,
    lang,
    rawArgv: argv,
  };
}
