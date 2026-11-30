/** How `moss config set` applies one key: parsing, permissions, guardrails. */

import path from 'node:path';

import { isHttpUrl } from '@rdk-moss/ai/provider/api-v1-url.js';
import { parsePermissionRuleSpec } from '@rdk-moss/core/agent/permission-rules.js';
import { errorMessage } from '@rdk-moss/foundation/errors.js';

import { uiText, parseLanguageSetting, isZhLocale } from './cli-locale.js';
import { isBroadTrustedToolPattern } from './config-audit.js';
import { resolveConfigPath } from './config-env.js';
import { loadConfigFile, saveConfigFileAtPath } from './config-file.js';
import { configHelpHint } from './config-help.js';
import { type ConfigFile, REASONING_BUDGET_VALUES } from './config-types.js';
import {
  normalizeConfigProfile,
  normalizeSafetyModeConfig,
  normalizeApprovalPolicyConfig,
  parseTrustedTools,
  parseConfigBoolean,
  parseReasoningBudget,
} from './config-values.js';
import { parseProviderPreset, PROVIDER_PRESETS, type CliProviderPreset } from './config.js';
import { parseCliInteractionMode } from './interaction-mode.js';
import { parseOutputStyle, OUTPUT_STYLE_NAMES } from './output-style.js';
import { guessModelProvider, sanitizeBaseUrl } from './setup-wizard.js';

function parseConfigPositiveInteger(
  value: string,
  key: string
): { ok: true; value: number } | { ok: false; error: string } {
  const parsed = Number(value.trim());
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return { ok: false, error: `Supported ${key} value: positive integer` };
  }
  return { ok: true, value: parsed };
}

function parseConfigPatternList(value: string, key: string): string[] {
  const patterns = value
    .split(',')
    .map((pattern) => pattern.trim())
    .filter(Boolean);
  const unique = [...new Set(patterns)];
  for (const pattern of unique) {
    if (pattern.length > 500) {
      throw new Error(`Unsupported ${key} pattern: values must be 500 characters or less`);
    }
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, 'g');
    } catch (err) {
      const message = errorMessage(err);
      throw new Error(`Invalid ${key} pattern "${pattern}": ${message}`);
    }
    if (regex.test('')) {
      throw new Error(`Invalid ${key} pattern "${pattern}": pattern must not match empty text`);
    }
  }
  return unique;
}

function setGuardrailPatternList(config: ConfigFile, key: string, value: string): boolean {
  if (
    key !== 'guardrails.input.blockPatterns' &&
    key !== 'guardrails.input.redactPatterns' &&
    key !== 'guardrails.output.blockPatterns' &&
    key !== 'guardrails.output.redactPatterns'
  ) {
    return false;
  }
  const [, direction, listKey] = key.split('.') as [
    'guardrails',
    'input' | 'output',
    'blockPatterns' | 'redactPatterns',
  ];
  config.guardrails = {
    ...config.guardrails,
    [direction]: {
      ...config.guardrails?.[direction],
      [listKey]: parseConfigPatternList(value, key),
    },
  };
  return true;
}

// ── v0.26 permissions write side (T04) ───────────────────────────────────────

/**
 * Append one rule spec to the user config's permissions.<level> list
 * (dedup; `moss config set permissions.allow=...` REPLACES the whole list —
 * this helper is the additive path /permissions persist uses).
 */
export function appendUserPermissionRule(
  spec: string,
  level: 'allow' | 'ask' | 'deny'
): { ok: true; message: string } | { ok: false; message: string } {
  try {
    // Validate the spec BEFORE touching the file (parse throws MossError).
    parsePermissionRuleSpecPublic(spec, level);
    const configPath = resolveConfigPath();
    const current = loadConfigFile(configPath);
    const permissions = current.permissions ?? {};
    const list = [...new Set([...(permissions[level] ?? []), spec])];
    if (list.length === (permissions[level] ?? []).length) {
      return { ok: true, message: `already present in ${configPath}` };
    }
    saveConfigFileAtPath(
      { ...current, permissions: { ...permissions, [level]: list } },
      configPath
    );
    return { ok: true, message: `saved to ${configPath}` };
  } catch (err) {
    return { ok: false, message: errorMessage(err) };
  }
}

/** Thin re-export so config-commands keeps one import surface for the parser. */
function parsePermissionRuleSpecPublic(
  spec: string,
  level: 'allow' | 'ask' | 'deny'
): ReturnType<typeof parsePermissionRuleSpec> {
  return parsePermissionRuleSpec(spec, 'user', level);
}

/**
 * v0.26 `permissions.*` set keys. Array lists REPLACE the whole table (same
 * semantics as the guardrails array keys — comma-separated specs).
 * permissions.defaultMode validates against the mode enum.
 */
function setPermissionsKey(config: ConfigFile, key: string, value: string): boolean {
  if (
    key !== 'permissions.defaultMode' &&
    key !== 'permissions.allow' &&
    key !== 'permissions.ask' &&
    key !== 'permissions.deny' &&
    key !== 'permissions.deviceTrust' &&
    key !== 'permissions.trustedDevices' &&
    key !== 'permissions.osSandbox'
  ) {
    return false;
  }
  const subKey = key.split('.')[1] as
    | 'defaultMode'
    | 'allow'
    | 'ask'
    | 'deny'
    | 'deviceTrust'
    | 'trustedDevices'
    | 'osSandbox';
  const permissions = { ...(config.permissions ?? {}) };
  if (subKey === 'defaultMode') {
    permissions.defaultMode = value;
  } else if (subKey === 'osSandbox') {
    const raw = value.trim().toLowerCase();
    if (raw !== 'true' && raw !== 'false') {
      config.permissions = { ...(config.permissions ?? {}) };
      throw new Error('permissions.osSandbox accepts true or false');
    }
    permissions.osSandbox = raw === 'true';
  } else if (subKey === 'deviceTrust') {
    permissions.deviceTrust = value;
  } else if (subKey === 'trustedDevices') {
    permissions.trustedDevices = parseConfigPatternList(value, key);
  } else {
    permissions[subKey] = parseConfigPatternList(value, key);
  }
  config.permissions = permissions;
  return true;
}

export function supportedConfigKeys(): string {
  return uiText(
    'Supported keys — model: provider, model, baseUrl, apiKey, apiKeyEnv; operational: profile, workspace, safetyMode, approvalPolicy, trustedTools, deniedTools, permissions.defaultMode, permissions.allow, permissions.ask, permissions.deny, permissions.deviceTrust, permissions.trustedDevices, permissions.osSandbox, outputStyle, rdkDocs, rdkDocs.enabled, rdkDocs.package, promptCache, promptCacheDebug, guardrails.input.blockPatterns, guardrails.input.redactPatterns, guardrails.output.blockPatterns, guardrails.output.redactPatterns, agent.maxTurns, agent.contextTokens, agent.supportsImages, agent.reasoningBudget, agent.compaction.reserveTokens, agent.compaction.keepRecentTokens, language; pricing (per 1M tokens): pricing.models.<model>.input, .output, .cached, .cacheWrite, .currency (USD|CNY)',
    '支持的键：provider、model、baseUrl、apiKey、apiKeyEnv、profile、workspace、safetyMode、approvalPolicy、trustedTools、deniedTools、permissions.defaultMode、permissions.allow、permissions.ask、permissions.deny、permissions.deviceTrust、permissions.trustedDevices、outputStyle、rdkDocs、rdkDocs.enabled、rdkDocs.package、promptCache、promptCacheDebug、guardrails.input.blockPatterns、guardrails.input.redactPatterns、guardrails.output.blockPatterns、guardrails.output.redactPatterns、agent.maxTurns、agent.contextTokens、agent.supportsImages、agent.reasoningBudget、agent.compaction.reserveTokens、agent.compaction.keepRecentTokens、language；价格（每百万 token）：pricing.models.<模型>.input、.output、.cached、.cacheWrite、.currency（USD|CNY）'
  );
}

export function applyConfigSetPair(
  next: ConfigFile,
  current: ConfigFile,
  key: string,
  value: string
): { ok: boolean; messages: string[] } {
  const messages: string[] = [];
  if (key === 'language') {
    const setting = parseLanguageSetting(value);
    if (!setting) {
      return {
        ok: false,
        messages: [
          uiText('Supported language values: auto, en, zh', 'language 只能是 auto、en 或 zh。'),
        ],
      };
    }
    next.language = setting;
  } else if (key === 'profile') {
    const profile = normalizeConfigProfile(value);
    if (!profile) {
      return { ok: false, messages: ['Supported profile values: cautious, balanced, autonomous'] };
    }
    next.profile = profile;
    // v0.26 (T04): deprecated write-side notice — the read side migrates
    // profile → defaultMode; the write stays for one release (PRD 决策 5).
    messages.push(
      '[config] NOTE: profile is a legacy key (deprecated next release) — cautious→manual(+read-only ceiling), balanced→manual, autonomous→full. Prefer `permissions.defaultMode`.'
    );
  } else if (key === 'provider') {
    const provider = parseProviderPreset(value);
    if (!provider) {
      return {
        ok: false,
        messages: [
          `Unknown provider: ${value}`,
          'Supported provider values: deepseek, qwen, openai, anthropic, openai-compatible, d-robotics',
          configHelpHint(),
        ],
      };
    }
    next.provider = provider;
    const existingModel = ((next.model ?? '') as string).toLowerCase().trim();
    if (existingModel && provider !== 'openai-compatible') {
      const guessed = guessModelProvider(existingModel);
      if (
        guessed &&
        guessed !== provider &&
        !(provider === 'd-robotics' && guessed === 'deepseek')
      ) {
        messages.push(
          `[config] Warning: model "${existingModel}" looks like a ${PROVIDER_PRESETS[guessed].displayName} model, but provider is ${PROVIDER_PRESETS[provider].displayName}. Mismatch?`
        );
      }
    }
  } else if (key === 'model') {
    next.model = value;
    const resolvedProvider = next.provider ?? current.provider;
    if (resolvedProvider && resolvedProvider !== 'openai-compatible') {
      const guessed = guessModelProvider(value);
      if (
        guessed &&
        guessed !== resolvedProvider &&
        !(resolvedProvider === 'd-robotics' && guessed === 'deepseek')
      ) {
        messages.push(
          `[config] Warning: model "${value}" looks like a ${PROVIDER_PRESETS[guessed].displayName} model, but provider is ${PROVIDER_PRESETS[resolvedProvider as CliProviderPreset].displayName}. Mismatch?`
        );
      }
    }
  } else if (key === 'apiKey') {
    next.apiKey = value;
  } else if (key === 'apiKeyEnv') {
    const name = value.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      return {
        ok: false,
        messages: [
          'apiKeyEnv must be an environment variable name (letters, digits, and underscore). The value is the name, not the key.',
        ],
      };
    }
    next.apiKeyEnv = name;
  } else if (key === 'baseUrl') {
    if (!isHttpUrl(value)) {
      return {
        ok: false,
        messages: [
          `Invalid baseUrl: ${value.trim()}`,
          uiText(
            'baseUrl must be a full http(s) URL, e.g. https://your-gateway.example or https://your-gateway.example/v1 (/v1 is optional)',
            'baseUrl 必须是完整的 http(s) URL，例如 https://your-gateway.example 或 https://your-gateway.example/v1（/v1 可写可不写）'
          ),
        ],
      };
    }
    const sanitized = sanitizeBaseUrl(value);
    const wasNormalized = sanitized !== value.trim().replace(/\/+$/, '');
    if (wasNormalized) {
      messages.push(`[config] baseUrl normalized to API root: ${sanitized}`);
      messages.push(
        '[config] (Moss appends /v1/chat/completions itself — endpoint paths, query strings, and credentials are stripped.)'
      );
    }
    next.baseUrl = sanitized;
  } else if (key === 'workspace') {
    next.workspace = path.resolve(value);
  } else if (key === 'permissions.defaultMode') {
    // v0.26 (T04): the canonical mode knob. Validates against the mode enum
    // through the policy layer's own parser (aliases accepted, resolved and
    // stored as the canonical name).
    const mode = parseCliInteractionMode(value);
    if (!mode) {
      return {
        ok: false,
        messages: [
          'Supported permissions.defaultMode values: manual, acceptEdits, plan, full',
          '(accepted aliases: default/d/normal, accept-edits, plan, full/bypass)',
        ],
      };
    }
    next.permissions = { ...next.permissions, defaultMode: mode };
  } else if (key === 'permissions.osSandbox') {
    if (!setPermissionsKey(next, key, value)) {
      return { ok: false, messages: [supportedConfigKeys()] };
    }
  } else if (key === 'permissions.deviceTrust') {
    const trust = value.trim().toLowerCase();
    if (trust !== 'full' && trust !== 'gated') {
      return {
        ok: false,
        messages: ['Supported permissions.deviceTrust values: gated, full'],
      };
    }
    next.permissions = { ...next.permissions, deviceTrust: trust };
  } else if (key === 'permissions.trustedDevices') {
    if (!setPermissionsKey(next, key, value)) {
      return { ok: false, messages: [supportedConfigKeys()] };
    }
  } else if (
    key === 'permissions.allow' ||
    key === 'permissions.ask' ||
    key === 'permissions.deny'
  ) {
    // Array lists REPLACE the whole table (guardrails-array-key semantics).
    // Every spec is validated through the permission-rules parser first.
    const specs = parseConfigPatternList(value, key);
    try {
      const level = key.split('.')[1] as 'allow' | 'ask' | 'deny';
      for (const spec of specs) parsePermissionRuleSpec(spec, 'user', level);
    } catch (err) {
      return {
        ok: false,
        messages: [
          `Invalid rule spec: ${errorMessage(err)}`,
          'Rules look like ToolName (whole tool) or ToolName(pattern), e.g. exec(npm run *), web_fetch(domain:example.com)',
        ],
      };
    }
    if (!setPermissionsKey(next, key, value)) {
      return { ok: false, messages: [supportedConfigKeys()] };
    }
  } else if (key === 'outputStyle') {
    const style = parseOutputStyle(value);
    if (!style) {
      return {
        ok: false,
        messages: [`Supported outputStyle values: ${OUTPUT_STYLE_NAMES.join(', ')}`],
      };
    }
    if (style === 'default') {
      delete next.outputStyle;
    } else {
      next.outputStyle = style;
    }
    messages.push(
      `[config] outputStyle ${style} — changes the model's voice; tool contracts, approval rules, and the completion gate are unchanged.`
    );
  } else if (key === 'safetyMode') {
    const mode = normalizeSafetyModeConfig(value);
    if (!mode) {
      return {
        ok: false,
        messages: ['Supported safetyMode values: read-only, workspace-write, full-access'],
      };
    }
    next.safetyMode = mode;
    // v0.26 (T04): deprecated write-side notice — one release of grace
    // (PRD 决策 5). The key still writes and the read side translates it.
    messages.push(
      '[config] NOTE: safetyMode is a legacy key (deprecated next release) — prefer `moss config set permissions.defaultMode=manual|acceptEdits|plan|full`.'
    );
  } else if (key === 'approvalPolicy') {
    const policy = normalizeApprovalPolicyConfig(value);
    if (!policy) {
      return { ok: false, messages: ['Supported approvalPolicy values: prompt, never'] };
    }
    next.approvalPolicy = policy;
    // v0.26 (T04): deprecated write-side notice (PRD 决策 6 收编).
    messages.push(
      '[config] NOTE: approvalPolicy is a legacy key (deprecated next release) — prefer `moss config set permissions.defaultMode=full` (never) or `=manual` (prompt).'
    );
  } else if (key === 'trustedTools') {
    try {
      const parsedTrusted = parseTrustedTools(value) ?? [];
      next.trustedTools = parsedTrusted;
      // v0.26 (T04): deprecated write-side notice + the synced translation
      // into permissions.allow (one release of grace — both surfaces stay
      // equivalent on read because the migration unions them).
      next.permissions = {
        ...next.permissions,
        allow: [...new Set([...(next.permissions?.allow ?? []), ...parsedTrusted])],
      };
      messages.push(
        '[config] NOTE: trustedTools is a legacy key (deprecated next release) — the same names were added to permissions.allow; prefer that key for new rules.'
      );
      const broad = parsedTrusted.filter(isBroadTrustedToolPattern);
      if (broad.length > 0) {
        messages.push(
          `[config] WARNING: broad trusted pattern(s) ${broad.join(', ')} auto-approve every mutating tool the safety mode allows; prefer exact tool names or narrow server__tool globs.`
        );
      }
    } catch (err) {
      return { ok: false, messages: [errorMessage(err)] };
    }
  } else if (key === 'deniedTools') {
    try {
      const parsedDenied = parseTrustedTools(value) ?? [];
      next.deniedTools = parsedDenied;
      // v0.26 (T04): deprecated write-side notice + synced translation.
      next.permissions = {
        ...next.permissions,
        deny: [...new Set([...(next.permissions?.deny ?? []), ...parsedDenied])],
      };
      messages.push(
        '[config] NOTE: deniedTools is a legacy key (deprecated next release) — the same names were added to permissions.deny; prefer that key for new rules.'
      );
    } catch (err) {
      return { ok: false, messages: [errorMessage(err)] };
    }
  } else if (key === 'rdkDocs') {
    const enabled = parseConfigBoolean(value);
    if (enabled === null) {
      return {
        ok: false,
        messages: ['Supported rdkDocs values: true/false (yes/no, on/off, 1/0 also accepted)'],
      };
    }
    next.rdkDocs = enabled;
  } else if (key === 'rdkDocs.enabled') {
    const enabled = parseConfigBoolean(value);
    if (enabled === null) {
      return {
        ok: false,
        messages: [
          'Supported rdkDocs.enabled values: true/false (yes/no, on/off, 1/0 also accepted)',
        ],
      };
    }
    const currentRdkDocs =
      typeof current.rdkDocs === 'object' && current.rdkDocs !== null ? current.rdkDocs : {};
    next.rdkDocs = { ...currentRdkDocs, enabled };
  } else if (key === 'rdkDocs.package') {
    const packageSpec = value.trim();
    if (!packageSpec) {
      return { ok: false, messages: ['rdkDocs.package must not be empty'] };
    }
    const currentRdkDocs =
      typeof current.rdkDocs === 'object' && current.rdkDocs !== null ? current.rdkDocs : {};
    next.rdkDocs = { ...currentRdkDocs, package: packageSpec };
  } else if (key === 'promptCache') {
    const enabled = parseConfigBoolean(value);
    if (enabled === null) {
      return {
        ok: false,
        messages: ['Supported promptCache values: true/false (yes/no, on/off, 1/0 also accepted)'],
      };
    }
    const previous =
      typeof next.promptCache === 'object' && next.promptCache !== null ? next.promptCache : {};
    next.promptCache = { ...previous, enabled };
  } else if (key === 'promptCacheDebug') {
    const debug = parseConfigBoolean(value);
    if (debug === null) {
      return {
        ok: false,
        messages: [
          'Supported promptCacheDebug values: true/false (yes/no, on/off, 1/0 also accepted)',
        ],
      };
    }
    const previous =
      typeof next.promptCache === 'object' && next.promptCache !== null
        ? next.promptCache
        : { enabled: typeof next.promptCache === 'boolean' ? next.promptCache : true };
    next.promptCache = { ...previous, debug };
  } else if (key.startsWith('guardrails.')) {
    try {
      if (!setGuardrailPatternList(next, key, value)) {
        return {
          ok: false,
          messages: [supportedConfigKeys(), configHelpHint()],
        };
      }
    } catch (err) {
      return { ok: false, messages: [errorMessage(err)] };
    }
  } else if (key === 'agent.supportsImages') {
    const supportsImages = parseConfigBoolean(value);
    if (supportsImages === null) {
      return {
        ok: false,
        messages: [
          'Supported agent.supportsImages values: true/false (yes/no, on/off, 1/0 also accepted)',
        ],
      };
    }
    next.agent = { ...next.agent, supportsImages };
  } else if (key === 'agent.reasoningBudget') {
    if (!value.trim()) {
      return {
        ok: false,
        messages: [
          isZhLocale()
            ? `agent.reasoningBudget：值不能为空。可选值：${REASONING_BUDGET_VALUES.join('、')}`
            : `agent.reasoningBudget: value must not be empty. Supported values: ${REASONING_BUDGET_VALUES.join(', ')}`,
        ],
      };
    }
    const budget = parseReasoningBudget(value);
    if (!budget) {
      return {
        ok: false,
        messages: [
          isZhLocale()
            ? `agent.reasoningBudget 取值无效：${value}。可选值：${REASONING_BUDGET_VALUES.join('、')}`
            : `Unsupported agent.reasoningBudget value: ${value}. Supported values: ${REASONING_BUDGET_VALUES.join(', ')}`,
        ],
      };
    }
    next.agent = { ...next.agent, reasoningBudget: budget };
  } else if (key === 'agent.maxTurns' || key === 'agent.contextTokens') {
    const parsed = parseConfigPositiveInteger(value, key);
    if (!parsed.ok) {
      return { ok: false, messages: [parsed.error] };
    }
    next.agent = { ...next.agent };
    if (key === 'agent.maxTurns') next.agent.maxTurns = parsed.value;
    else next.agent.contextTokens = parsed.value;
  } else if (
    key === 'agent.compaction.reserveTokens' ||
    key === 'agent.compaction.keepRecentTokens'
  ) {
    const parsed = parseConfigPositiveInteger(value, key);
    if (!parsed.ok) {
      return { ok: false, messages: [parsed.error] };
    }
    next.agent = {
      ...next.agent,
      compaction: {
        ...next.agent?.compaction,
      },
    };
    if (key === 'agent.compaction.reserveTokens') {
      next.agent.compaction = { ...next.agent.compaction, reserveTokens: parsed.value };
    } else {
      next.agent.compaction = { ...next.agent.compaction, keepRecentTokens: parsed.value };
    }
  } else if (key.startsWith('pricing.models.')) {
    // B347: `/usage` told people to set `pricing.models[...]`, but config set
    // rejected the key — the hint was not actionable.
    const rest = key.slice('pricing.models.'.length);
    const dot = rest.lastIndexOf('.');
    const model = dot > 0 ? rest.slice(0, dot) : '';
    const field = dot > 0 ? rest.slice(dot + 1) : '';
    const fields = new Set(['input', 'output', 'cached', 'cacheWrite', 'currency']);
    if (!model || !fields.has(field)) {
      return { ok: false, messages: [supportedConfigKeys(), configHelpHint()] };
    }
    const models = { ...(next.pricing?.models ?? {}) };
    const entry = { ...(models[model] ?? {}) };
    let amount = 0;
    if (field === 'currency') {
      const currency = value.trim().toUpperCase();
      if (currency !== 'USD' && currency !== 'CNY') {
        return { ok: false, messages: ['Supported pricing currency values: USD, CNY'] };
      }
      entry.currency = currency;
    } else {
      amount = Number(value.trim());
      if (!Number.isFinite(amount) || amount < 0) {
        return {
          ok: false,
          messages: [`${key} must be a non-negative number of currency units per 1M tokens`],
        };
      }
      if (field === 'input') entry.input = amount;
      else if (field === 'output') entry.output = amount;
      else if (field === 'cached') entry.cached = amount;
      else entry.cacheWrite = amount;
    }
    models[model] = entry;
    next.pricing = { ...(next.pricing ?? {}), models };
    messages.push(
      `[config] pricing for ${model}: ${field} = ${
        field === 'currency' ? String(entry.currency ?? '') : `${String(amount)} (per 1M tokens)`
      }`
    );
  } else {
    return {
      ok: false,
      messages: [supportedConfigKeys(), configHelpHint()],
    };
  }
  return { ok: true, messages };
}
