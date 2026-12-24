/** Help for `moss config`: usage, keys, and the environment variable reference. */

import { isZhLocale, uiText } from './cli-locale.js';
import { WORKSPACE_WRITE_LIMIT_EN, WORKSPACE_WRITE_LIMIT_ZH } from './workspace-write-copy.js';

/** Short usage — printed on error paths; points at `moss config --help`. */
export function renderConfigUsage(): string {
  if (isZhLocale()) {
    return [
      '用法：',
      '  moss config                          显示解析后的值和来源',
      '  moss config init [--project] [--force]',
      '  moss config show [--json]',
      '  moss config validate [--strict] [--json]',
      '  moss config env                      Moss 实际读取的每个 MOSS_* 覆盖',
      '  moss config set <key> <value>|<key>=<value> [--project]',
      '  moss config unset <key> [--project]',
      '',
      '每个可设置的键和示例：moss config --help',
    ].join('\n');
  }
  return [
    'Usage:',
    '  moss config                          show resolved values and sources',
    '  moss config init [--project] [--force]',
    '  moss config show [--json]',
    '  moss config validate [--strict] [--json]',
    '  moss config env                      every MOSS_* override moss reads',
    '  moss config set <key> <value>|<key>=<value> [--project]',
    '  moss config unset <key> [--project]',
    '',
    'Every settable key with examples: moss config --help',
  ].join('\n');
}

/**
 * The authoritative MOSS_* environment-variable reference. A coverage test
 * scans src/ for /MOSS_[A-Z0-9_]+/ and fails when a new variable is read but
 * missing here (or listed here but read nowhere).
 */
export const MOSS_ENV_REFERENCE: ReadonlyArray<{ group: string; vars: readonly string[] }> = [
  {
    group: 'config & identity',
    vars: [
      'MOSS_CONFIG_DIR (process env only; a project .env cannot set this)',
      'MOSS_CONFIG_FILE (process env or --config-file; a project .env cannot set this)',
      'MOSS_CONFIG_PATH (legacy alias of MOSS_CONFIG_FILE; a project .env cannot set this)',
      'MOSS_WORKSPACE',
      'MOSS_PROFILE (process env only; a project .env cannot set this)',
      'MOSS_CONFIG_PROFILE (legacy alias of MOSS_PROFILE; a project .env cannot set this)',
      'MOSS_CLI_IDENTITY',
      'MOSS_RUN_ID',
      'MOSS_BUNDLED_DEFAULT_FILE',
      'MOSS_NO_BUNDLED_DEFAULT',
      'MOSS_SOURCE_DIR (checkout for moss update; --dir wins)',
      'MOSS_SUPERAGENT_API_KEY (internal worker credential forwarding; never persisted)',
    ],
  },
  {
    group:
      'safety & approval (v0.26: these are MODE overrides — read-only arms the read-only ceiling, never/ full, prompt/manual; rules live in permissions.*, not env)',
    vars: [
      `MOSS_SAFETY_MODE (${WORKSPACE_WRITE_LIMIT_EN})`,
      'MOSS_CLI_SAFETY_MODE (legacy alias of MOSS_SAFETY_MODE)',
      'MOSS_APPROVAL_POLICY',
      'MOSS_ASK_FOR_APPROVAL (legacy alias of MOSS_APPROVAL_POLICY)',
      'MOSS_TRUSTED_TOOLS (legacy — translated to allow rules on read)',
      'MOSS_DENIED_TOOLS (legacy — translated to deny rules on read)',
      'MOSS_CLI_AUTO_APPROVE',
      'MOSS_AUTO_APPROVE (legacy alias of MOSS_CLI_AUTO_APPROVE)',
    ],
  },
  {
    group: 'runs, loops & budgets',
    vars: [
      'MOSS_MAX_AGENT_TURNS',
      'MOSS_DEFAULT_MAX_AGENT_TURNS',
      'MOSS_MAX_AGENT_TURNS_HARD_CAP',
      'MOSS_CONTEXT_TOKENS',
      'MOSS_MAX_OUTPUT_TOKENS',
      'MOSS_LOOP_MAX',
      'MOSS_GOAL_VERIFY_CMD (process env only; a project .env cannot set this)',
      'MOSS_GOAL_VERIFY_LOOP (process env only; a project .env cannot set this)',
      'MOSS_DISABLE_NUDGES (comma-separated nudge ids to suppress; unset leaves every nudge on)',
      'MOSS_DISABLE_TURN_WATCH (1 stops the per-turn external-edit and date-rollover notice)',
      'MOSS_GOAL_AUTO_MAX_RUNS',
      'MOSS_ACCEPT_LOGIN_PATH (0 stops acceptance commands from appending the login-shell PATH)',
      'MOSS_BUDGET_MAX_TOKENS',
      'MOSS_BUDGET_MAX_TOOL_CALLS',
      'MOSS_BUDGET_MAX_TURNS',
      'MOSS_BUDGET_MAX_WALL_MS',
      'MOSS_BUDGET_ (prefix of the MOSS_BUDGET_MAX_* keys)',
      'MOSS_CAPABILITY_LAYER',
      'MOSS_WORKTREE_SUBAGENTS',
      'MOSS_EXPERIENCE (1 enables the project-local experience experiment)',
    ],
  },
  {
    group: 'device (robotics closed loop)',
    vars: [
      'MOSS_DEVICE_HOST (project .env applies only after that folder is trusted)',
      'MOSS_DEVICE_PORT (project .env applies only after that folder is trusted)',
      'MOSS_DEVICE_USER (project .env applies only after that folder is trusted)',
      'MOSS_DEVICE_PASSWORD',
      'MOSS_DEVICE_KEY (project .env applies only after that folder is trusted)',
      'MOSS_DEVICE_KEY_PASSPHRASE',
      'MOSS_DEVICE_KIND (project .env applies only after that folder is trusted)',
      'MOSS_DEVICE_ID (project .env applies only after that folder is trusted)',
      'MOSS_DEVICE_TRUST (full|1|true|yes opts this process into destructive device operations)',
      'MOSS_TRUST_WORKSPACE (1|true|yes|on; process env or --trust-workspace only, never a project .env)',
      'MOSS_DEVICE_TRUST_DEVICES (comma-separated host or device-id allowlist)',
      'MOSS_DEVICE_ (prefix of every MOSS_DEVICE_* key)',
      'MOSS_NO_RDK_DOCS (1|true|yes|on skips the built-in rdk-docs MCP server)',
      'MOSS_WAIT_MCP_STARTUP (1 waits for the in-flight MCP connect before shutdown; default does not)',
      'MOSS_RDK_DOCS_PACKAGE (npm spec or local path; process env only, not project config or .env)',
      'MOSS_RDK_DOCS_PIN_CHECK (1|true|yes|on asks npm if rdk-docs-mcp latest is newer than the pin; off by default, not used at startup)',
    ],
  },
  {
    group: 'context & compaction',
    vars: [
      'MOSS_AUTOCOMPACT_BUFFER_RATIO',
      'MOSS_AUTOCOMPACT_BUFFER_TOKENS',
      'MOSS_COMPACTION_PREPARE_TIMEOUT_MS',
      'MOSS_CONTEXT_CHARS_PER_TOKEN_UNIT',
      'MOSS_CONTEXT_HARD_CLEAR_RATIO',
      'MOSS_CONTEXT_KEEP_LAST_ASSISTANTS',
      'MOSS_CONTEXT_MAX_HISTORY_SHARE',
      'MOSS_CONTEXT_SOFT_TRIM_RATIO',
      'MOSS_REMOTE_COMPACT_ENDPOINT',
      'MOSS_REMOTE_COMPACT_API_KEY',
      'MOSS_REMOTE_COMPACT_TIMEOUT_MS',
    ],
  },
  {
    group: 'providers, models & fallback',
    vars: [
      'MOSS_BEST_OF_N',
      'MOSS_REVIEW_MODE (off|manual|auto; overrides config review.mode)',
      'MOSS_VERIFICATION_GATE (0|false|off disables the L1 completion gate)',
      'MOSS_OUTPUT_STYLE (default|explanatory|learning; changes voice, not the engineering rules)',
      'MOSS_REASONING_BUDGET (off|adaptive|high|max; overrides config agent.reasoningBudget)',
      'MOSS_MODEL_BALANCED',
      'MOSS_MODEL_CHEAP',
      'MOSS_MODEL_STRONG',
      'MOSS_TEMPERATURE',
      'MOSS_TOP_P',
      'MOSS_FALLBACK_PROVIDERS',
      'MOSS_FALLBACK_MAX_RETRIES',
      'MOSS_FALLBACK_COOLDOWN_MS',
      'MOSS_PROMPT_CACHE',
      'MOSS_PROMPT_CACHE_DEBUG',
      'MOSS_PROMPT_CACHE_ENABLED (legacy alias)',
      'MOSS_PROMPT_PREFIX_DEBUG (legacy alias)',
      'MOSS_PRICE_IN',
      'MOSS_PRICE_OUT',
      'MOSS_DISABLE_CONN_WARMUP',
      'MOSS_CONNECT_TIMEOUT_MS (ms; proxy connect timeout; default 30000 when HTTPS_PROXY/HTTP_PROXY is set; 0 = library default)',
      'MOSS_LLM_FIRST_CHUNK_TIMEOUT_MS',
      'MOSS_PI_AI_FIRST_EVENT_TIMEOUT_MS',
      'MOSS_PI_AI_INTER_EVENT_TIMEOUT_MS',
      'MOSS_PI_AI_TOOL_CHOICE',
      'MOSS_TRACE_PI_AI_STREAM',
      'MOSS_DEBUG_EXIT',
    ],
  },
  {
    group: 'tools, exec & guardrails',
    vars: [
      'MOSS_EXEC_BACKEND',
      'MOSS_EXEC_TIMEOUT_MS',
      'MOSS_NET_ALLOW_HOSTS',
      'MOSS_TOOL_RETRY_MAX',
      'MOSS_TOOL_RETRY_BACKOFF_BASE_MS',
      'MOSS_TOOL_RETRY_BACKOFF_MAX_MS',
      'MOSS_TOOL_LOOP_DISCOVERY_FAILURE_LIMIT',
      'MOSS_TOOL_LOOP_EDIT_PATH_FAILURE_LIMIT',
      'MOSS_TOOL_LOOP_FAILURE_LIMIT',
      'MOSS_TOOL_LOOP_IDENTICAL_LIMIT',
      'MOSS_TOOL_LOOP_SAME_COMMAND_LIMIT (same-command consecutive failure limit; all MOSS_TOOL_LOOP_* limits are off unless set)',
      'MOSS_TOOL_LOOP_SINGLE_TOOL_LIMIT',
      'MOSS_TOOL_LOOP_TOTAL_LIMIT',
      'MOSS_TOOL_NAME',
      'MOSS_TUI_LOCAL_SHELL',
      'MOSS_OVERFLOW_PATTERNS',
      'MOSS_HOOK_EVENT',
    ],
  },
  {
    group: 'ui, logging & notifications',
    vars: [
      'MOSS_NO_TUI',
      'MOSS_TUI_DEBUG',
      'MOSS_TUI_HW_CURSOR',
      'MOSS_TUI_INCREMENTAL',
      'MOSS_TUI_RENDERER',
      'MOSS_TUI_RENDERER_CONFIG',
      'MOSS_TUI_THEME',
      'MOSS_LANG (auto|en|zh; process env or --lang; a project .env cannot set this; flag > env > config language > system locale)',
      'MOSS_LOCALE (optional zh locale hint for protected-path notices; falls back to system locale)',
      'MOSS_NO_COLOR',
      'MOSS_LOG_LEVEL',
      'MOSS_LOG_JSON',
      'MOSS_JEV_ENABLED (off without a selected service, 0 disables it, startup env only)',
      'MOSS_JEV_INTENT (active steering with a service, shadow observes prompts)',
      'MOSS_JEV_APPROVAL (shadow observes ordinary prompts; active is an observation-only alias)',
      'MOSS_JEV_COMPLETION (active with a service when verification is needed)',
      'MOSS_JEV_CONSTRAINT / MOSS_JEV_OUTPUT / MOSS_JEV_PROGRESS (off|shadow|active; default off)',
      'MOSS_JEV_SYSTEMONE_URL (full HTTPS endpoint for an explicit relay; startup env only)',
      'MOSS_JEV_RELAY_KEY (credential dedicated to the explicit relay; startup env only)',
      'MOSS_JEV_MODEL (relay model override; defaults to jev-latest)',
      'MOSS_JEV_PROVIDER (opt in with typesafe / openrouter / opencode)',
      'TYPESAFE_API_KEY (for the TypeSafe Jev provider; startup env only)',
      'OPENROUTER_API_KEY (for the OpenRouter Jev provider; startup env only)',
      'OPENCODE_API_KEY (optional for the OpenCode Jev free model; startup env only)',
      'MOSS_SHOW_THINKING',
      'MOSS_CLI_DETAIL',
      'MOSS_VERBOSE_CLI',
      'MOSS_VERBOSE_TOOLS',
      'MOSS_QUIET',
      'MOSS_NOTIFY',
    ],
  },
  {
    group: 'network & telemetry',
    vars: ['MOSS_TELEMETRY_ALLOW', 'MOSS_WEB_SEARCH_VARIATION_LIMIT'],
  },
  {
    group: 'test-only',
    vars: ['MOSS_TEST_PIPED_STDIN_CAP'],
  },
  {
    group: 'read but IGNORED (model settings are config-only)',
    vars: ['MOSS_PROVIDER', 'MOSS_MODEL', 'MOSS_BASE_URL', 'MOSS_API_KEY'],
  },
];

const ENV_GROUP_ZH: Record<string, string> = {
  'config & identity': '配置与身份',
  'safety & approval (v0.26: these are MODE overrides — read-only arms the read-only ceiling, never/ full, prompt/manual; rules live in permissions.*, not env)':
    '安全与审批（这些是模式覆盖：只读会打开只读上限，从不询问对应完全访问，每次询问对应手动确认；规则在权限表里，不在环境变量里）',
  'runs, loops & budgets': '运行、循环与预算',
  'device (robotics closed loop)': '设备（机器人闭环）',
  'context & compaction': '上下文与压缩',
  'providers, models & fallback': '服务商、模型与回退',
  'tools, exec & guardrails': '工具、执行与护栏',
  'ui, logging & notifications': '界面、日志与通知',
  'network & telemetry': '网络与遥测',
  'test-only': '仅测试',
  'read but IGNORED (model settings are config-only)': '会读到但忽略（模型设置只来自配置）',
};

const ENV_NOTE_ZH: Record<string, string> = {
  'internal worker credential forwarding; never persisted': '内部执行进程的凭据传递；不持久化',
  'off|adaptive|high|max; overrides config agent.reasoningBudget':
    'off|adaptive|high|max；优先于配置 agent.reasoningBudget',
  'process env only; a project .env cannot set this': '仅进程环境；项目 .env 不能设置',
  'process env or --config-file; a project .env cannot set this':
    '进程环境或 --config-file；项目 .env 不能设置',
  'legacy alias of MOSS_CONFIG_FILE; a project .env cannot set this':
    'MOSS_CONFIG_FILE 的旧别名；项目 .env 不能设置',
  'legacy alias of MOSS_PROFILE; a project .env cannot set this':
    'MOSS_PROFILE 的旧别名；项目 .env 不能设置',
  'project .env applies only after that folder is trusted': '项目 .env 仅在该文件夹被信任后生效',
  'legacy alias of MOSS_SAFETY_MODE': 'MOSS_SAFETY_MODE 的旧别名',
  'legacy alias of MOSS_APPROVAL_POLICY': 'MOSS_APPROVAL_POLICY 的旧别名',
  'legacy — translated to allow rules on read': '旧键 — 读取时译成允许规则',
  'legacy — translated to deny rules on read': '旧键 — 读取时译成拒绝规则',
  'legacy alias of MOSS_CLI_AUTO_APPROVE': 'MOSS_CLI_AUTO_APPROVE 的旧别名',
  'comma-separated nudge ids to suppress; unset leaves every nudge on':
    '逗号分隔的要关掉的提示编号；不设置则全部开启',
  '1 stops the per-turn external-edit and date-rollover notice':
    '设为 1 关闭每轮的外部文件变更与跨天日期提示',
  '1 enables the /plan approval gate; default off': '设为 1 打开 /plan 审批门；默认关闭',
  'prefix of the MOSS_BUDGET_MAX_* keys': 'MOSS_BUDGET_MAX_* 键的前缀',
  '1 enables the project-local experience experiment': '设为 1 打开项目本地经验实验',
  'full|1|true|yes opts this process into destructive device operations':
    'full|1|true|yes 让本进程允许毁灭性设备操作',
  '1|true|yes|on; process env or --trust-workspace only, never a project .env':
    '1|true|yes|on；仅进程环境或 --trust-workspace，不能写进项目 .env',
  'comma-separated host or device-id allowlist': '逗号分隔的主机或设备标识允许列表',
  'prefix of every MOSS_DEVICE_* key': '所有 MOSS_DEVICE_* 键的前缀',
  '1|true|yes|on skips the built-in rdk-docs MCP server':
    '1|true|yes|on 跳过内置 rdk-docs MCP 服务器',
  '1 waits for the in-flight MCP connect before shutdown; default does not':
    '设为 1 时，退出前等待进行中的 MCP 连接；默认不等待',
  'npm spec or local path; process env only, not project config or .env':
    'npm 规格或本地路径；仅进程环境，不是项目配置或 .env',
  '1|true|yes|on asks npm if rdk-docs-mcp latest is newer than the pin; off by default, not used at startup':
    '1|true|yes|on 向 npm 查询文档包的最新版是否新于钉住的版本；默认关闭，启动时不用',
  '0 stops acceptance commands from appending the login-shell PATH':
    '设为 0 时，验收命令不再追加登录环境里的 PATH',
  'ms; proxy connect timeout; default 30000 when HTTPS_PROXY/HTTP_PROXY is set; 0 = library default':
    '毫秒；代理连接超时；设置 HTTPS_PROXY/HTTP_PROXY 时默认 30000；0 = 库默认',
  'legacy alias': '旧别名',
  'auto|en|zh; process env or --lang; a project .env cannot set this; flag > env > config language > system locale':
    'auto|en|zh；进程环境或 --lang；项目 .env 不能设置；优先级为参数、环境变量、配置 language、系统区域',
  'checkout for moss update; --dir wins': 'moss update 要升级的克隆；--dir 优先',
  'same-command consecutive failure limit; default 3': '同命令连续失败上限；默认 3',
  'optional zh locale hint for protected-path notices; falls back to system locale':
    '可选；受保护路径提示的中文区域启发，未设时回退到系统语言环境',
};

function localizeEnvEntry(entry: string): string {
  if (!isZhLocale()) return entry;
  const withLimit = entry.replace(WORKSPACE_WRITE_LIMIT_EN, WORKSPACE_WRITE_LIMIT_ZH);
  return withLimit.replace(/\(([^)]*)\)/g, (full, inner: string) => {
    const note = ENV_NOTE_ZH[inner];
    if (note) return `（${note}）`;
    if (/[\u4e00-\u9fff]/.test(inner)) return `（${inner}）`;
    return full;
  });
}

export function renderConfigEnv(): string {
  const zh = isZhLocale();
  const lines: string[] = [
    zh ? 'Moss 实际读取的 MOSS_* 环境变量：' : 'MOSS_* environment variables moss actually reads:',
  ];
  for (const { group, vars } of MOSS_ENV_REFERENCE) {
    lines.push('', `  ${zh ? (ENV_GROUP_ZH[group] ?? group) : group}`);
    for (const v of vars) lines.push(`    ${localizeEnvEntry(v)}`);
  }
  lines.push(
    '',
    zh
      ? '凭据放在配置文件或服务商自己的密钥变量里 — 不要写进命令历史。'
      : 'Credentials belong in the config file or a provider-specific key var — never in shell history.',
    zh
      ? '审批、配置档、目标验收、信任、脱敏、钩子和工具权限变量只认真实进程环境和命令行。项目或上级目录的 .env 不能设置它们。'
      : 'Approval, profile, goal-verify, trust, redaction, hook, and tool-permission variables are read from the real process environment and CLI flags only. A project or ancestor .env cannot set them.'
  );
  return lines.join('\n');
}

/** Full reference — the single home for settable keys and examples. */
export function renderConfigHelp(zh = false): string {
  if (zh) return renderConfigHelpZh();
  return [
    'Usage:',
    '  moss config',
    '  moss config init [--project] [--force]',
    '  moss config show',
    '  moss config show --json',
    '  moss config validate [--strict] [--json]',
    '  moss config set <provider|model|baseUrl|apiKey|apiKeyEnv> <value>              # model',
    '  moss config set <profile|safetyMode|approvalPolicy|trustedTools|deniedTools|promptCache|promptCacheDebug|guardrails.*|agent.*> <value>   # operational',
    '  moss config set pricing.models.<model>.<input|output|cached|cacheWrite|currency> <value>   # cost display',
    '  moss config set <key>=<value> [<key>=<value>...]                               # batch',
    '  moss config set --project <key>=<value> [<key>=<value>...]',
    '  moss config set --project <key> <value>',
    '  moss config unset <key>',
    '  moss config unset --project <key>',
    '',
    'Config file:',
    '  Without an explicit file, Moss reads the user config and merges',
    '  .moss/config.json from the current workspace as project defaults.',
    '  --config-file and MOSS_CONFIG_FILE load only that file; the project',
    '  .moss/config.json layer is not loaded.',
    '  moss --config-file /path/to/config.json config show',
    '  set MOSS_CONFIG_FILE=/path/to/config.json to use an explicit config file',
    '',
    'Examples:',
    '  moss config init --project',
    '  moss config validate --strict',
    '  moss config set profile autonomous',
    '  moss config set pricing.models.deepseek-flash@latest.input 0.14',
    '  moss config set provider openai-compatible',
    '  moss config set model <your-model>',
    '  moss config set baseUrl https://your-gateway.example   # /v1 is optional (https://host/v1 also works); /chat/completions is not needed',
    '  moss setup                                     # stores the API key (hidden prompt, safer than command line)',
    '  moss config set --project safetyMode workspace-write',
    `  # ${WORKSPACE_WRITE_LIMIT_EN}`,
    '  moss config set approvalPolicy prompt',
    '  moss config set trustedTools exec,filesystem__*',
    '  moss config set deniedTools write_file,exec',
    '  moss config set guardrails.input.redactPatterns SECRET=[^\\\\s]+',
    '  moss config set agent.maxTurns 96',
    '  moss config set agent.contextTokens 200000',
    '  # agent.supportsImages — declare whether the configured model accepts image input.',
    '  # A model the catalog knows defaults to what it says (deepseek-v4-pro takes',
    '  # text only); any other model defaults to true. false makes read_image explain',
    '  # the limitation instead of attaching an image the provider would drop or reject.',
    '  moss config set agent.supportsImages false',
    '  # agent.reasoningBudget — pins the reasoning level of outbound calls (off|adaptive|high|max).',
    '  # high and max force that level on every call. off and adaptive keep the',
    '  # configured level (adaptive no longer raises it after a failed verification).',
    '  # A level chosen for one call (`/thinking`) is sent as chosen, whatever the budget.',
    "  # It does not turn off the model's own thinking: `off` keeps the provider default.",
    '  # Higher budgets spend more tokens, take longer, and cost more.',
    '  # An untrusted project can only lower it; a raise is ignored with a notice.',
    '  moss config set agent.reasoningBudget high      # off|adaptive|high|max',
    '  # review.mode — independent review policy: off (never ask), manual (default;',
    '  # the model or /review decides), auto (a run that changed files must call',
    '  # review_changes before it may end). verificationGate=false disables the L1',
    '  # "you changed files but never checked" completion gate.',
    '  moss config set review.mode auto      # off|manual|auto',
    '  moss config set verificationGate false',
    '  # outputStyle — model voice: default | explanatory | learning. Explanatory',
    '  # explains tradeoffs as it works; learning teaches as it goes. Neither relaxes',
    '  # tool contracts, approval rules, or the L1 completion gate.',
    '  moss config set outputStyle explanatory',
    '  moss config set agent.compaction.reserveTokens 20000',
    '  moss config set rdkDocs false',
    '  moss config set rdkDocs.package ../rdk-docs-mcp',
    '  moss config set language auto|en|zh   # user config only (not --project, not a project .env)',
    '  # UI language precedence: --lang > MOSS_LANG > language > system locale. auto = zh only when the locale starts with zh.',
    '',
    'Options:',
    '  --project              init/set/unset write .moss/config.json in the workspace',
    '  --force                init overwrites an existing config file',
    '  --json                 machine-readable show or validate output',
    '  --strict               validate fails on warnings',
    '  --config-file <path>   load only that file; the project layer is not merged',
  ].join('\n');
}

function renderConfigHelpZh(): string {
  return [
    '用法：',
    '  moss config',
    '  moss config init [--project] [--force]',
    '  moss config show',
    '  moss config show --json',
    '  moss config validate [--strict] [--json]',
    '  moss config set <provider|model|baseUrl|apiKey|apiKeyEnv> <值>',
    '  moss config set <profile|safetyMode|approvalPolicy|trustedTools|deniedTools|promptCache|promptCacheDebug|guardrails.*|agent.*> <值>',
    '  moss config set <key>=<值> [<key>=<值>...]',
    '  moss config set --project <key>=<值> [<key>=<值>...]',
    '  moss config unset <key>',
    '  moss config unset --project <key>',
    '',
    '配置文件：',
    '  未指定文件时，Moss 读取用户配置，并把当前工作区的',
    '  .moss/config.json 当作项目默认值合并。',
    '  --config-file 与 MOSS_CONFIG_FILE 只加载那个文件，',
    '  项目 .moss/config.json 这一层不会进入本次配置。',
    '',
    '选项：',
    '  --project              init/set/unset 写入工作区 .moss/config.json',
    '  --force                init 覆盖已有配置文件',
    '  --json                 show / validate 的机器可读输出',
    '  --strict               validate 把警告也当成失败',
    '  --config-file <path>   只加载该文件，不合并项目层',
    '',
    '示例：',
    '  moss config init --project',
    '  moss config validate --strict',
    '  `moss config set --project safetyMode workspace-write`',
    `  # ${WORKSPACE_WRITE_LIMIT_ZH}`,
    '  `moss config set provider openai-compatible`',
    '  `moss config set model <模型>`',
    '  `moss config set baseUrl https://your-gateway.example`   # /v1 可写可不写（https://主机/v1 也可以）；不必带 /chat/completions',
    '  `moss config set rdkDocs false`',
    '  `moss config set rdkDocs.package ../rdk-docs-mcp`',
    '  `moss config set agent.maxTurns 96`',
    '  `moss config set agent.contextTokens 200000`',
    '  # agent.reasoningBudget — 固定出站调用的推理档位（可选值 off|adaptive|high|max）。',
    '  # high 与 max：每次调用都用该档位；off 与 adaptive：保留配置的档位',
    '  #（adaptive 不再在验证失败后升档）。`/thinking` 为单次调用选的档位按原值发出，不受预算影响。',
    '  # 它不会关掉模型自带的思考。档位越高越慢、费用越高。',
    '  # 未信任的项目只能把它调低；调高会被忽略并提示。',
    '  `moss config set agent.reasoningBudget high`   # 可选值：off|adaptive|high|max',
    '  # review.mode — 独立评审策略：off（从不要求）、manual（默认，由模型或 /review 决定）、',
    '  # auto（改过文件的 run 必须调用 review_changes 才能结束）。',
    '  # verificationGate=false 关闭 L1「改了文件却没检查」完成门。',
    '  `moss config set review.mode auto`   # 可选值：off|manual|auto',
    '  `moss config set verificationGate false`',
    '  # outputStyle — 模型语气：default | explanatory | learning。explanatory 边做边解释',
    '  # 取舍，learning 边做边讲概念；两者都不放松工具契约、审批规则或 L1 完成门。',
    '  `moss config set outputStyle explanatory`',
    '  `moss config set language auto|en|zh`   # 只写用户配置（不能 --project，项目 .env 也不能设置）',
    '  # 界面语言优先级：--lang > MOSS_LANG > `language` > 系统区域。auto 仅在区域以 zh 开头时用中文。',
  ].join('\n');
}

export function configHelpHint(): string {
  return uiText(
    'Run `moss config --help` for supported keys and usage.',
    '运行 `moss config --help` 查看支持的键和用法。'
  );
}
