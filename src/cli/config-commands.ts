import path from 'node:path';
import { stdout as standardOutput } from 'node:process';

import { parsePermissionRuleSpec } from '@rdk-moss/core/agent/permission-rules.js';
import { errorMessage } from '@rdk-moss/foundation/errors.js';

import { isZhLocale, parseLanguageSetting, uiText } from './cli-locale.js';
import { auditResolvedCliConfig } from './config-audit.js';
import { resolveConfigPath, resolveProjectConfigPath } from './config-env.js';
import { loadCliConfigFile, loadConfigFile, saveConfigFileAtPath } from './config-file.js';
import { renderConfigEnv, renderConfigUsage, configHelpHint } from './config-help.js';
import { removeEmptyNestedConfig } from './config-init.js';
import { renderConfigJson, serializeConfigValidation } from './config-serialize.js';
import { applyConfigSetPair, supportedConfigKeys } from './config-set.js';
import {
  type CliConfigOverrides,
  REASONING_BUDGET_VALUES,
  type ConfigFile,
} from './config-types.js';
import { resolveCliConfig } from './config.js';
import { parseCliInteractionMode } from './interaction-mode.js';
import { renderAuthStatus, print } from './setup-wizard.js';
import { untrustedFolderLine } from './workspace-trust.js';

export function runConfigEnv(): void {
  standardOutput.write(`${renderConfigEnv()}\n`);
}

export function runConfigShow(
  startDir = process.cwd(),
  options: { json?: boolean; overrides?: CliConfigOverrides } = {}
): void {
  const overrides = options.overrides ?? {};
  // Tip when an untrusted project tried to set routing fields (incl. reasoningBudget).
  const loaded = loadCliConfigFile(process.env, process.argv.slice(2), startDir);
  const ignored = loaded.ignoredProjectRouting ?? [];
  if (ignored.length > 0) {
    const line = untrustedFolderLine(ignored, isZhLocale());
    if (line) console.error(line);
  }
  if (options.json) {
    // Pass undefined so renderConfigJson reloads with fieldSources intact.
    standardOutput.write(`${renderConfigJson(undefined, process.env, startDir, overrides)}\n`);
    return;
  }

  standardOutput.write(
    `${renderAuthStatus(undefined, process.env, startDir, overrides, '[config]')}\n`
  );
}

export function runConfigValidate(args: string[] = [], startDir = process.cwd()): void {
  let json = false;
  let strict = false;
  for (const arg of args) {
    if (arg === '--json') json = true;
    else if (arg === '--strict') strict = true;
    else {
      print(renderConfigUsage());
      process.exitCode = 1;
      return;
    }
  }

  const loaded = loadCliConfigFile(process.env, process.argv.slice(2), startDir);
  const resolved = resolveCliConfig(process.env, loaded.config, {}, loaded);
  const warnings = [...auditResolvedCliConfig(resolved)];
  for (const value of [loaded.userConfig?.language, loaded.projectConfig?.language]) {
    if (typeof value !== 'string' || value.trim() === '' || parseLanguageSetting(value)) continue;
    warnings.push({
      code: 'language.invalid',
      severity: 'warn',
      source: 'config',
      message: uiText(
        `language "${value}" is not auto|en|zh`,
        `语言「${value}」不是 auto、en 或 zh`
      ),
    });
  }
  if (!resolved.usingBundledDefault && !resolved.model) {
    warnings.push({
      code: 'model.missing',
      severity: 'warn',
      source: 'default',
      message: uiText(
        `no model configured for provider "${resolved.provider}"; run \`moss config set model=<name>\` or \`moss setup\``,
        `服务商「${resolved.provider}」没有配置模型；运行 \`moss config set model=<name>\` 或 \`moss setup\``
      ),
    });
  }
  if (!resolved.usingBundledDefault && !resolved.apiKey) {
    warnings.push({
      code: 'model.missing_api_key',
      severity: 'warn',
      source: 'default',
      message: uiText(
        `no API key configured for provider "${resolved.provider}"; moss will fail at runtime — run \`moss setup\` to add one`,
        `服务商「${resolved.provider}」没有配置 API key；运行时会失败 — 运行 \`moss setup\` 补上`
      ),
    });
  }
  // v0.26 (T04): validate the permissions block — spec syntax per rule and
  // the defaultMode enum (through the policy layer's own parser).
  {
    const permissions = loaded.config.permissions;
    if (permissions) {
      if (permissions.defaultMode !== undefined) {
        const mode = parseCliInteractionMode(String(permissions.defaultMode));
        if (!mode) {
          warnings.push({
            code: 'permissions.default_mode',
            severity: 'warn',
            source: 'config',
            message: `permissions.defaultMode "${permissions.defaultMode}" is not a mode; expected manual | acceptEdits | plan | full`,
          });
        }
      }
      if (
        permissions.deviceTrust !== undefined &&
        permissions.deviceTrust !== 'full' &&
        permissions.deviceTrust !== 'gated'
      ) {
        warnings.push({
          code: 'permissions.device_trust',
          severity: 'warn',
          source: 'config',
          message: `permissions.deviceTrust "${permissions.deviceTrust}" is not full or gated`,
        });
      }
      for (const level of ['allow', 'ask', 'deny'] as const) {
        for (const spec of permissions[level] ?? []) {
          try {
            parsePermissionRuleSpec(spec, 'user', level);
          } catch (err) {
            warnings.push({
              code: `permissions.${level}`,
              severity: 'warn',
              source: 'config',
              message: `invalid ${level} rule "${spec}": ${errorMessage(err)}`,
            });
          }
        }
      }
    }
  }
  if (strict && warnings.length > 0) process.exitCode = 1;

  if (json) {
    standardOutput.write(
      `${JSON.stringify(serializeConfigValidation(resolved, { strict, extraWarnings: warnings }), null, 2)}\n`
    );
    return;
  }

  if (isZhLocale()) {
    print(`[配置] 有效 ${resolved.configPath}`);
    if (resolved.projectConfigPath) print(`[配置] 项目配置 ${resolved.projectConfigPath}`);
    if (warnings.length === 0) {
      print('[配置] 警告 无');
      return;
    }
    for (const warning of warnings) {
      print(`[配置] 警告 ${warning.code}：${warning.message}`);
    }
    if (strict) print('[配置] 严格校验失败，因为存在警告。');
    return;
  }
  print(`[config] valid: ${resolved.configPath}`);
  if (resolved.projectConfigPath) print(`[config] project config: ${resolved.projectConfigPath}`);
  if (warnings.length === 0) {
    print('[config] warnings: none');
    return;
  }
  for (const warning of warnings) {
    print(`[config] warning ${warning.code}: ${warning.message}`);
  }
  if (strict) print('[config] strict validation failed because warnings are present.');
}

function resolveConfigEditTarget(
  args: string[],
  startDir: string
): { args: string[]; configPath: string; scope: 'user' | 'project' } {
  if (args[0] !== '--project') {
    return { args, configPath: resolveConfigPath(), scope: 'user' };
  }
  const root = path.resolve(startDir);
  return {
    args: args.slice(1),
    configPath: resolveProjectConfigPath(root) ?? path.join(root, '.moss', 'config.json'),
    scope: 'project',
  };
}

export function runConfigSet(args: string[], startDir = process.cwd()): void {
  const target = resolveConfigEditTarget(args, startDir);
  args = target.args;

  const isBatch = args.length > 0 && args[0].includes('=');
  let pairs: { key: string; value: string }[];
  if (isBatch) {
    pairs = [];
    for (const arg of args) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx === -1) {
        print(`Batch config set: each argument must be key=value, got "${arg}"`);
        process.exitCode = 1;
        return;
      }
      pairs.push({ key: arg.slice(0, eqIdx), value: arg.slice(eqIdx + 1) });
    }
  } else {
    const [key, ...rest] = args;
    const value = rest.join(' ').trim();
    if (!key) {
      print(renderConfigUsage());
      process.exitCode = 1;
      return;
    }
    if (!value) {
      if (key === 'agent.reasoningBudget') {
        print(
          isZhLocale()
            ? `config agent.reasoningBudget：值不能为空。可选值：${REASONING_BUDGET_VALUES.join('、')}`
            : `config agent.reasoningBudget: value must not be empty. Supported values: ${REASONING_BUDGET_VALUES.join(', ')}`
        );
      } else {
        print(
          `config ${key}: value must not be empty. Run \`moss config --help\` for supported keys and usage.`
        );
      }
      process.exitCode = 1;
      return;
    }

    if (rest.length > 1) {
      print(
        `config set: "${key}" takes a single value (got ${rest.length}). Quote it if it contains spaces: moss config set ${key} "${value}".`
      );
      process.exitCode = 1;
      return;
    }
    pairs = [{ key, value }];
  }

  if (target.scope === 'project' && pairs.some((pair) => pair.key === 'language')) {
    print(
      uiText(
        'language is a user setting. Omit --project (`moss config set language auto|en|zh`). A project config and a project .env cannot set it.',
        'language 只能写在用户配置里。去掉 --project（`moss config set language auto|en|zh`）。项目配置和项目 .env 不能设置它。'
      )
    );
    process.exitCode = 1;
    return;
  }

  const current = loadConfigFile(target.configPath);
  const next = { ...current };
  const allMessages: string[] = [];
  let apiKeySet = false;

  for (const { key, value } of pairs) {
    if (!value) {
      print(
        `config ${key}: value must not be empty. Run \`moss config --help\` for supported keys and usage.`
      );
      process.exitCode = 1;
      return;
    }
    const result = applyConfigSetPair(next, current, key, value);
    if (!result.ok) {
      for (const msg of result.messages) print(msg);
      if (isBatch) print('[config] nothing saved — fix the error above and retry the batch.');
      process.exitCode = 1;
      return;
    }
    allMessages.push(...result.messages);
    if (key === 'apiKey') apiKeySet = true;
  }

  saveConfigFileAtPath(next, target.configPath);
  const scope = target.scope === 'project' ? 'project ' : '';
  const zh = isZhLocale();
  if (isBatch) {
    const keyList = pairs.map((p) => p.key).join(', ');
    print(
      zh
        ? `[config] ${scope}已更新 ${pairs.length} 项，文件 ${target.configPath}：${keyList}`
        : `[config] ${scope}updated ${pairs.length} key(s) in ${target.configPath}: ${keyList}`
    );
  } else {
    print(
      zh
        ? `[config] ${scope}${pairs[0].key} 已更新，文件 ${target.configPath}`
        : `[config] ${scope}${pairs[0].key} updated in ${target.configPath}`
    );
  }
  for (const msg of allMessages) print(msg);
  if (pairs.some((p) => p.key === 'baseUrl')) {
    print(zh ? `[config] 地址已保存：${next.baseUrl}` : `[config] baseUrl saved: ${next.baseUrl}`);
  }
  if (apiKeySet) {
    print(
      zh
        ? `[config] API key 已存入配置文件（0600）：${target.configPath}。`
        : `[config] API key stored in config file (0600) at ${target.configPath}.`
    );
    print(
      zh
        ? '[config] 注意：key 是从命令行传入的，可能留在 shell 历史里；下次用 `moss setup` 可以隐藏输入。'
        : '[config] NOTE: the key was sent via command line and may be in your shell history; for a hidden prompt, use `moss setup` next time.'
    );
  }
}

export function runConfigUnset(args: string[], startDir = process.cwd()): void {
  const target = resolveConfigEditTarget(args, startDir);
  args = target.args;
  const [key, ...rest] = args;
  if (!key || rest.length > 0) {
    print(renderConfigUsage());
    process.exitCode = 1;
    return;
  }
  if (key === 'language' && target.scope === 'project') {
    print(
      uiText(
        'language is a user setting. Omit --project (`moss config unset language`). A project config cannot set it.',
        'language 只能写在用户配置里。去掉 --project（`moss config unset language`）。项目配置不能设置它。'
      )
    );
    process.exitCode = 1;
    return;
  }
  const current = loadConfigFile(target.configPath);
  let next: ConfigFile = { ...current };
  if (key === 'language') delete next.language;
  else if (key === 'profile') delete next.profile;
  else if (key === 'outputStyle') delete next.outputStyle;
  else if (key === 'provider') delete next.provider;
  else if (key === 'model') delete next.model;
  else if (key === 'baseUrl') delete next.baseUrl;
  else if (key === 'apiKey') delete next.apiKey;
  else if (key === 'apiKeyEnv') delete next.apiKeyEnv;
  else if (key === 'workspace') delete next.workspace;
  else if (key === 'safetyMode') delete next.safetyMode;
  else if (key === 'approvalPolicy') delete next.approvalPolicy;
  else if (key === 'trustedTools') delete next.trustedTools;
  else if (key === 'deniedTools') delete next.deniedTools;
  else if (key === 'rdkDocs') delete next.rdkDocs;
  else if (key === 'rdkDocs.enabled' && typeof next.rdkDocs === 'object') {
    next.rdkDocs = { ...next.rdkDocs };
    delete next.rdkDocs.enabled;
  } else if (key === 'rdkDocs.package' && typeof next.rdkDocs === 'object') {
    next.rdkDocs = { ...next.rdkDocs };
    delete next.rdkDocs.package;
  } else if (key === 'permissions.deviceTrust') {
    next.permissions = { ...current.permissions };
    delete next.permissions.deviceTrust;
  } else if (key === 'permissions.trustedDevices') {
    next.permissions = { ...current.permissions };
    delete next.permissions.trustedDevices;
  } else if (key === 'permissions.osSandbox') {
    next.permissions = { ...current.permissions };
    delete next.permissions.osSandbox;
  } else if (key === 'promptCache') {
    if (typeof current.promptCache === 'object' && current.promptCache !== null) {
      next.promptCache = { ...current.promptCache };
      delete next.promptCache.enabled;
    } else {
      delete next.promptCache;
    }
  } else if (key === 'promptCacheDebug') {
    if (typeof current.promptCache === 'object' && current.promptCache !== null) {
      next.promptCache = { ...current.promptCache };
      delete next.promptCache.debug;
    }
  } else if (key === 'guardrails.input.blockPatterns') {
    next.guardrails = { ...current.guardrails, input: { ...current.guardrails?.input } };
    delete next.guardrails.input?.blockPatterns;
  } else if (key === 'guardrails.input.redactPatterns') {
    next.guardrails = { ...current.guardrails, input: { ...current.guardrails?.input } };
    delete next.guardrails.input?.redactPatterns;
  } else if (key === 'guardrails.output.blockPatterns') {
    next.guardrails = { ...current.guardrails, output: { ...current.guardrails?.output } };
    delete next.guardrails.output?.blockPatterns;
  } else if (key === 'guardrails.output.redactPatterns') {
    next.guardrails = { ...current.guardrails, output: { ...current.guardrails?.output } };
    delete next.guardrails.output?.redactPatterns;
  } else if (key === 'agent.maxTurns') {
    next.agent = { ...current.agent };
    delete next.agent.maxTurns;
  } else if (key === 'agent.contextTokens') {
    next.agent = { ...current.agent };
    delete next.agent.contextTokens;
  } else if (key === 'agent.supportsImages') {
    next.agent = { ...current.agent };
    delete next.agent.supportsImages;
  } else if (key === 'agent.reasoningBudget') {
    next.agent = { ...current.agent };
    delete next.agent.reasoningBudget;
  } else if (key === 'agent.compaction.reserveTokens') {
    next.agent = { ...current.agent, compaction: { ...current.agent?.compaction } };
    delete next.agent.compaction?.reserveTokens;
  } else if (key === 'agent.compaction.keepRecentTokens') {
    next.agent = { ...current.agent, compaction: { ...current.agent?.compaction } };
    delete next.agent.compaction?.keepRecentTokens;
  } else if (key === 'pricing') {
    delete next.pricing;
  } else if (key.startsWith('pricing.models.')) {
    // B348: a key you can set must be removable — `unset` rejected pricing and
    // forced hand-editing the config file.
    const rest = key.slice('pricing.models.'.length);
    const dot = rest.lastIndexOf('.');
    const model = rest === '' ? '' : dot > 0 ? rest.slice(0, dot) : rest;
    const field = dot > 0 ? rest.slice(dot + 1) : '';
    const models = { ...(current.pricing?.models ?? {}) };
    const entry = model ? { ...(models[model] ?? {}) } : undefined;
    if (!model || !entry || (field !== '' && !(field in entry))) {
      print(supportedConfigKeys());
      print(configHelpHint());
      process.exitCode = 1;
      return;
    }
    if (field === '') delete models[model];
    else {
      delete entry[field as keyof typeof entry];
      if (Object.keys(entry).length === 0) delete models[model];
      else models[model] = entry;
    }
    if (Object.keys(models).length === 0) delete next.pricing;
    else next.pricing = { ...current.pricing, models };
  } else {
    print(supportedConfigKeys());
    print(configHelpHint());
    process.exitCode = 1;
    return;
  }
  const changed = JSON.stringify(next) !== JSON.stringify(current);
  next = removeEmptyNestedConfig(next);
  saveConfigFileAtPath(next, target.configPath);
  const scope = target.scope === 'project' ? 'project ' : '';
  if (changed) {
    print(`[config] ${scope}${key} removed from ${target.configPath}`);
  } else {
    print(`[config] ${scope}${key}: not set (nothing to remove)`);
  }
}
