/** Shape of config.json and of the resolved configuration. */

import type { CliProviderPreset } from '@rdk-moss/ai/provider/provider-presets.js';
import type { CompactionSettings } from '@rdk-moss/context/compaction.js';

import type { CliInteractionMode } from './interaction-mode.js';
import type { PricingConfig } from './model-pricing.js';
import type { OutputStyleName } from './output-style.js';
import type { StatusLineConfig } from './status-line.js';

export interface ConfigFile {
  profile?: CliConfigProfile | string;
  provider?: CliProviderPreset | string;
  apiKey?: string;
  /**
   * Name of an environment variable that holds this config's own API key.
   * A project file may set it so a foreign project base URL does not reuse
   * the user's primary key. The value is read at resolve time and is never
   * written back into the config file.
   */
  apiKeyEnv?: string;

  _apiKeyEncrypted?: boolean;
  model?: string;
  baseUrl?: string;
  workspace?: string;
  safetyMode?: CliSafetyModeConfig | string;
  approvalPolicy?: ConfigApprovalPolicy | string;
  trustedTools?: string[];
  deniedTools?: string[];
  /**
   * v0.26 permission block (PRD 2026-10-08): the single source for the mode
   * engine. `defaultMode` replaces the safetyMode × approvalPolicy pair as
   * the user-facing knob; allow/ask/deny are rule lists (consumed by the
   * permission-rules engine from T03).
   */
  permissions?: PermissionsConfig;
  promptCache?: PromptCacheConfig | boolean;
  guardrails?: GuardrailsConfig;
  agent?: AgentRuntimeConfig;
  /**
   * Independent-review policy. `manual` (default) = only when the model or the
   * user asks; `auto` = after a run that changed files, the loop requires a
   * review_changes call before the final answer; `off` = never ask.
   * Env: MOSS_REVIEW_MODE.
   */
  review?: { mode?: 'off' | 'manual' | 'auto' };
  /**
   * L1 completion gate (did you check your own change?). `false` turns it off;
   * default true. Env: MOSS_VERIFICATION_GATE (0/false/off disables).
   */
  verificationGate?: boolean;
  /**
   * Output style (D15): `default` | `explanatory` | `learning`. Changes the
   * model's voice (explain more / teach along the way) without relaxing tool
   * contracts or safety rules. Env: MOSS_OUTPUT_STYLE.
   */
  outputStyle?: OutputStyleName | string;
  hooks?: HooksConfig;
  /** Network egress policy for web tools (hostname allowlist). */
  net?: { allowHosts?: string[] };
  /**
   * Built-in rdk-docs MCP. Enable with an RDK target, `enabled: true` or a package spec.
   * The legacy boolean form remains supported. `package` accepts an npm spec
   * or a local directory/tarball. MOSS_RDK_DOCS_PACKAGE (process env only)
   * overrides `package`. A project config cannot set `package`.
   */
  rdkDocs?: boolean | RdkDocsConfig;
  /**
   * Per-model prices for gateway and custom models, per 1M tokens.
   * Built-in prices cover common DeepSeek, Qwen, OpenAI, and Anthropic ids.
   * Example: `{ "models": { "my-model": { "input": 2, "output": 8, "cached": 0.2, "currency": "CNY" } } }`.
   */
  pricing?: PricingConfig;
  /**
   * Status-line fields (`model`, `cwd`, `tokens`, `cost`, `context`, `device`,
   * `task`) and an optional `command` whose stdout replaces the line.
   */
  statusLine?: StatusLineConfig;
  /**
   * UI language for chrome, help, errors, and setup text. `auto` (the default
   * when unset) follows the system locale: Chinese only when it starts with
   * `zh`; `C`, `POSIX`, `C.UTF-8`, and unset stay English. User config only —
   * a project config cannot set this. Assistant replies are not affected.
   */
  language?: 'auto' | 'en' | 'zh';
  _examples?: Record<string, unknown>;
}

export interface RdkDocsConfig {
  enabled?: boolean;
  package?: string;
}

/**
 * The v0.26 permissions block shape. `defaultMode` accepts the mode name
 * (manual | acceptEdits | plan | full); rule arrays use the Tool(pattern)
 * syntax parsed by the permission-rules engine (T03).
 */
export interface PermissionsConfig {
  defaultMode?: CliInteractionMode | string;
  allow?: string[];
  ask?: string[];
  deny?: string[];
  /**
   * `full` opts every device into the destructive tier (reboot, flash, system
   * paths). Absent or `gated` keeps the safe default. A project file may set
   * `gated` to tighten the user, and cannot set `full`.
   */
  deviceTrust?: 'gated' | 'full' | string;
  /**
   * Hosts or device ids that may run the destructive tier without a prompt.
   * A project file cannot add an id the user did not already list.
   */
  trustedDevices?: string[];
  /**
   * D14 opt-in OS sandbox for local `exec`: macOS seatbelt / Linux bwrap.
   * Default false. Ignored in full-access mode (design: docs/design/os-sandbox.md).
   */
  osSandbox?: boolean;
}

export interface LoadedCliConfigFile {
  config: ConfigFile;
  configPath: string;
  projectConfigPath?: string;
  /** Which file won each field that config show labels. Absent when unknown. */
  fieldSources?: Record<string, 'user' | 'project'>;
  /** Project routing fields dropped because the folder is not trusted. */
  ignoredProjectRouting?: string[];
  /**
   * Project permission fields that would loosen the user's mode, dropped
   * because the folder is not trusted. Includes allow, defaultMode,
   * deviceTrust, trustedDevices, trustedTools, and a looser profile.
   * `deny` and `ask` are not in this list.
   */
  droppedProjectPermissions?: string[];
  /**
   * Project base URL whose host is neither the user's nor an official
   * provider URL, and which did not bring its own key.
   */
  blockedProjectBaseUrl?: string;
  userApiKey?: string;
  userBaseUrl?: string;
  userProvider?: string;
  /** Unmerged user file. Env-key reads use this layer, never the project file. */
  userConfig?: ConfigFile;
  /** Unmerged project file. Its apiKeyEnv and endpoint must not read env keys. */
  projectConfig?: ConfigFile;
}

export type CliConfigProfile = 'cautious' | 'balanced' | 'autonomous';

export type CliSafetyModeConfig = 'read-only' | 'workspace-write' | 'full-access';

export type ConfigApprovalPolicy = 'prompt' | 'never';

export interface PromptCacheConfig {
  enabled?: boolean;
  debug?: boolean;
}

export interface TextGuardrailConfig {
  blockPatterns?: string[];
  redactPatterns?: string[];
}

export interface GuardrailsConfig {
  input?: TextGuardrailConfig;
  output?: TextGuardrailConfig;
}

export interface AgentRuntimeConfig {
  maxTurns?: number;
  contextTokens?: number;
  /**
   * Declares whether the configured model accepts image input. Default true.
   * Set false for text-only models so `read_image` explains the limitation
   * instead of attaching an image the provider will drop or reject.
   */
  supportsImages?: boolean;
  /** Unattended-run guardrails (v0.9 W3). Env overrides:
   *  MOSS_BUDGET_MAX_TOKENS / MOSS_BUDGET_MAX_TOOL_CALLS /
   *  MOSS_BUDGET_MAX_TURNS / MOSS_BUDGET_MAX_WALL_MS. */
  budget?: {
    maxTokens?: number;
    maxToolCalls?: number;
    maxTurns?: number;
    maxWallMs?: number;
  };
  /** v0.10 W2: >=2 enables the verification-gated best-of-n fix engine. */
  bestOfN?: number;
  /** v0.10 W4: 'off' | 'adaptive' | 'high' (default adaptive). */
  reasoningBudget?: 'off' | 'adaptive' | 'high' | 'max';
  /** v0.12 model routing tiers (env MOSS_MODEL_CHEAP/BALANCED/STRONG). */
  modelTiers?: { cheap?: string; balanced?: string; strong?: string };
  /** Max output tokens per LLM response. If unset, moss derives a default from
   * the model and the probed context window. A global pin is also the ceiling:
   * truncation recovery will not raise it. */
  maxOutputTokens?: number;
  /**
   * Per-model output cap. Replaces the built-in table for that model id
   * (exact or prefix). Example: `{ "glm-5.3": { "maxOutputTokens": 32768 } }`.
   */
  models?: Record<string, { maxOutputTokens?: number }>;
  compaction?: Partial<Pick<CompactionSettings, 'reserveTokens' | 'keepRecentTokens'>>;
}

export interface HookCommandConfig {
  matcher?: string;

  /**
   * Handler type: `command` (default; shell + JSON on stdin) or `http` (POST the
   * payload as JSON to `url`, the response body is parsed like command stdout).
   */
  type?: 'command' | 'http';

  /** Shell command for `type: "command"`; ignored for `http` hooks. */
  command?: string;

  /** Endpoint for `type: "http"` (http:// or https://). */
  url?: string;

  /** Extra request headers for `http` hooks (e.g. Authorization). */
  headers?: Record<string, string>;

  timeoutMs?: number;

  blocking?: boolean;

  /**
   * Claude-format command hooks block only on exit code 2 and match Claude
   * tool names (Bash, Edit, …). Moss-native hooks omit this and block on any
   * non-zero exit.
   */
  format?: 'claude';

  /**
   * Tool events only: narrow with permission-rule syntax (`exec(git *)`,
   * `read_file(.env)`). Claude Code semantics: on non-tool events a hook with
   * `if` never runs; a malformed spec skips the hook (with one notice) rather
   * than matching every call.
   */
  if?: string;

  /** Config file this hook came from (set at load time; shown in failure notices). */
  source?: string;
}

export interface HooksConfig {
  PreToolUse?: HookCommandConfig[];

  PostToolUse?: HookCommandConfig[];

  /**
   * Fires after a tool call that FAILED (isError): a bad path, a refused
   * command, a timeout. Same payload as PostToolUse (which still fires for
   * every call, success or failure) plus `isError: true`; advisory like
   * PostToolUse -- it cannot undo the call. Claude Code has the same event.
   */
  PostToolUseFailure?: HookCommandConfig[];

  /** Fires when the user submits a prompt, before the run starts. */
  UserPromptSubmit?: HookCommandConfig[];

  /** Fires when a tool approval would be shown. Deny is honored; allow is not. */
  PermissionRequest?: HookCommandConfig[];

  /** Fires when a tool call ends up denied (policy, hook, or user). */
  PermissionDenied?: HookCommandConfig[];

  SessionStart?: HookCommandConfig[];

  /** Fires after each completed agent run; a blocking non-zero exit vetoes the stop. */
  Stop?: HookCommandConfig[];

  /** Fires when a subagent is spawned, before it starts. */
  SubagentStart?: HookCommandConfig[];

  /** Fires when a spawned subagent finishes its task. */
  SubagentStop?: HookCommandConfig[];

  /** Fires before a context compaction splices the transcript. */
  PreCompact?: HookCommandConfig[];

  /** Fires after a context compaction (success or failure). */
  PostCompact?: HookCommandConfig[];

  /** Fires once when the CLI session is shutting down. */
  SessionEnd?: HookCommandConfig[];

  /** Fires when user attention is needed (e.g. an approval prompt). */
  Notification?: HookCommandConfig[];
}

export const HOOK_EVENT_KEYS = [
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'UserPromptSubmit',
  'PermissionRequest',
  'PermissionDenied',
  'SessionStart',
  'Stop',
  'SubagentStart',
  'SubagentStop',
  'PreCompact',
  'PostCompact',
  'SessionEnd',
  'Notification',
] as const satisfies readonly (keyof HooksConfig)[];

export interface ResolvedTextGuardrailConfig {
  blockPatterns: string[];
  redactPatterns: string[];
}

export interface ResolvedGuardrailsConfig {
  input: ResolvedTextGuardrailConfig;
  output: ResolvedTextGuardrailConfig;
}

export interface CliConfigOverrides {
  profile?: CliConfigProfile;
  provider?: CliProviderPreset | string;
  model?: string;
  baseUrl?: string;
  workspace?: string;
  safetyMode?: CliSafetyModeConfig;
  approvalPolicy?: ConfigApprovalPolicy;
  /** `--trust-device`: this process may run destructive device operations. */
  deviceTrust?: 'full';
  trustedTools?: string[];
  deniedTools?: string[];
  promptCacheEnabled?: boolean;
  promptCacheDebug?: boolean;
  maxAgentTurns?: number;
  contextTokens?: number;
  maxOutputTokens?: number;
}

export interface CliProfileDefaults {
  safetyMode: CliSafetyModeConfig;
  approvalPolicy: ConfigApprovalPolicy;
  trustedTools: string[];
  promptCacheEnabled: boolean;
  promptCacheDebug: boolean;
}

export const CLI_PROFILE_DEFAULTS: Record<CliConfigProfile, CliProfileDefaults> = {
  cautious: {
    safetyMode: 'read-only',
    approvalPolicy: 'prompt',
    trustedTools: [],
    promptCacheEnabled: true,
    promptCacheDebug: false,
  },
  // v0.26 (PRD 2026-10-08 W1): balanced is the DEFAULT profile and now maps to
  // the `full` mode equivalent — full-access + never — matching the new
  // out-of-box default (defaultMode=full). The field VALUES are kept (SDK
  // surface compat) but their resolution semantics give way to
  // permissions.defaultMode: the mode engine derives safetyMode/approvalPolicy
  // and these profile fields are no longer consulted for them. An explicit
  // legacy `profile: balanced` key in a config file migrates to `manual`
  // (PRD migration table), NOT to full — the flip only applies to the
  // no-config default.
  balanced: {
    safetyMode: 'full-access',
    approvalPolicy: 'never',
    trustedTools: [],
    promptCacheEnabled: true,
    promptCacheDebug: false,
  },
  // autonomous is the most permissive — full-access + never prompt, for
  // explicitly trusted / disposable environments.
  autonomous: {
    safetyMode: 'full-access',
    approvalPolicy: 'never',
    trustedTools: ['exec', 'apply_patch'],
    promptCacheEnabled: true,
    promptCacheDebug: false,
  },
};

/**
 * Migration result for the legacy permission keys (read-side only).
 * `defaultMode` is only set when a legacy key actually maps; `ceiling` carries
 * the read-only override; `allowRules`/`denyRules` translate trustedTools /
 * deniedTools into whole-tool rule specs; `legacyKeysUsed` feeds the
 * doctor/config-show deprecated notice.
 */
export interface LegacyPermissionMigration {
  defaultMode?: CliInteractionMode;
  ceiling: 'read-only' | undefined;
  allowRules: string[];
  denyRules: string[];
  legacyKeysUsed: string[];
}

export const REASONING_BUDGET_VALUES = ['off', 'adaptive', 'high', 'max'] as const;

export type ReasoningBudget = (typeof REASONING_BUDGET_VALUES)[number];

/**
 * v0.26 resolved permission view: the mode-engine output of the resolution
 * chain. `safetyMode`/`approvalPolicy` on ResolvedCliConfig become DERIVED
 * quantities of `defaultMode` (source 'derived:mode'); this view carries the
 * mode + rule lists + the read-only ceiling flag + which legacy keys fed the
 * migration (for doctor / config show deprecation notices).
 */
export interface ResolvedPermissionsView {
  defaultMode: CliInteractionMode;
  /** Startup read-only ceiling (--read-only / MOSS_SAFETY_MODE=read-only /
   * migrated cautious profile): compresses ANY mode including full. */
  readOnlyCeiling: boolean;
  allow: string[];
  ask: string[];
  deny: string[];
  /** `full` when flag, env, or config opts into destructive device operations. */
  deviceTrust: 'gated' | 'full';
  /** Hosts / device ids allowed to run the destructive tier. */
  trustedDevices: string[];
  /** Legacy keys that fed the read-side migration (profile/safetyMode/
   * approvalPolicy/trustedTools/deniedTools) — empty for pure new-key users. */
  legacyKeysUsed: string[];
  /** D14: local exec runs inside an OS sandbox (seatbelt/bwrap). */
  osSandbox: boolean;
  osSandboxSource: string;
  source: string;
}

export interface ResolvedCliConfig {
  profile: CliConfigProfile;
  profileSource: string;
  /** Resolved independent-review policy (undefined = manual default). */
  reviewMode?: 'off' | 'manual' | 'auto';
  /** Resolved L1 completion gate switch (default true). */
  verificationGate: boolean;
  verificationGateSource: 'env' | 'config' | 'default';
  /** Resolved output style (D15); `default` installs no prompt layer. */
  outputStyle: OutputStyleName;
  outputStyleSource: 'env' | 'config' | 'default';
  provider: CliProviderPreset;
  providerSource: string;
  apiKey: string;
  apiKeySource: string;
  /** User-file `apiKeyEnv`, when that file names a variable. */
  apiKeyEnv?: string;
  /** The named variable is absent. Do not fall through to a stored or provider key. */
  apiKeyEnvUnset?: boolean;

  usingBundledDefault: boolean;

  bundledDefaultSuppressedBy?: string;

  ignoredModelEnvVars: string[];
  model: string;
  modelSource: string;
  baseUrl: string;
  baseUrlSource: string;
  workspace: string;
  workspaceSource: string;
  /** v0.26: derived from permissions.defaultMode (source 'derived:mode'). */
  permissions: ResolvedPermissionsView;
  /** v0.26: derived output of the mode engine; kept for SDK/embed compat. */
  safetyMode: CliSafetyModeConfig;
  safetyModeSource: string;
  /** v0.26: derived output of the mode engine; kept for SDK/embed compat. */
  approvalPolicy: ConfigApprovalPolicy;
  approvalPolicySource: string;
  trustedTools: string[];
  trustedToolsSource: string;
  deniedTools: string[];
  deniedToolsSource: string;
  promptCacheEnabled: boolean;
  promptCacheSource: string;
  promptCacheDebug: boolean;
  promptCacheDebugSource: string;
  guardrails: ResolvedGuardrailsConfig;
  guardrailsSource: string;
  maxAgentTurns: number;
  maxAgentTurnsSource: string;
  contextTokens: number;
  contextTokensSource: string;
  /** Resolved model image-input declaration (default true). */
  supportsImages?: boolean;
  supportsImagesSource?: string;
  /** Unattended-run guardrails (config agent.budget + MOSS_BUDGET_* env). */
  budget?: { maxTokens?: number; maxToolCalls?: number; maxTurns?: number; maxWallMs?: number };
  /** v0.10 W2 best-of-n (config agent.bestOfN + MOSS_BEST_OF_N env). */
  bestOfN?: number;
  /** v0.10 W4 (config agent.reasoningBudget + MOSS_REASONING_BUDGET env). */
  reasoningBudget?: 'off' | 'adaptive' | 'high' | 'max';
  reasoningBudgetSource?: string;
  /** Set when MOSS_REASONING_BUDGET was present but not off|adaptive|high. */
  invalidReasoningBudgetEnv?: string;
  /** v0.12 (agent.modelTiers + MOSS_MODEL_CHEAP/BALANCED/STRONG env). */
  modelTiers?: { cheap?: string; balanced?: string; strong?: string };
  modelTiersSource?: string;
  /** Max output tokens per LLM response. undefined → runtime derives from contextTokens. */
  maxOutputTokens?: number;
  /** Per-model caps from `agent.models.<id>.maxOutputTokens`. */
  modelMaxOutputTokens?: Record<string, number>;
  compactionSettings: Pick<CompactionSettings, 'reserveTokens' | 'keepRecentTokens'>;
  compactionSettingsSource: string;
  configPath: string;
  projectConfigPath?: string;

  apiKeyEncrypted: boolean;
  /**
   * More than one official provider key is set and nothing chose a provider.
   * The CLI exits before a request; it does not pick one.
   */
  envProviderCandidates?: string[];
  /**
   * Printed when a single official env key selected the provider. The choice
   * is not written to config.
   */
  autoEnvNotice?: string;
}

export type CliConfigAuditSeverity = 'warn';

export interface CliConfigAuditWarning {
  code: string;
  severity: CliConfigAuditSeverity;
  source: string;
  message: string;
}

export interface DeferredRoutingAssignment {
  key: string;
  value: string;
  envFile: string;
}

/**
 * Apply routing variables captured from `.env` files. The closest file wins.
 *
 * User sources (`~/.env`, the install directory's `.env`) always apply. Any
 * other file applies only when the directory that contains it is trusted, or
 * when this process trusted `folderKey` and the file sits inside that folder
 * (`--trust-workspace` counts before the store is written). Trusting a child
 * does not apply a parent directory's `.env`. Returns the keys left unset and
 * the directories that contained them.
 */
export interface IgnoredProjectRoutingEnv {
  keys: string[];
  directories: string[];
}

/**
 * Fallback context-window size used when the provider's actual window could not
 * be probed. It is a deliberate over-estimate (modern models are often 1M+), so
 * it can exceed a small model's real window: the user is told the value is an
 * assumption and prompted to run `/model` (probes) or set `agent.contextTokens`.
 * Compaction still protects long conversations; this constant only decides how
 * late it starts when nothing better is known.
 *
 * @public
 */
export const CONSERVATIVE_DEFAULT_UNPROBED = 1_000_000;
