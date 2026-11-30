/** Reading, merging and writing config files. */

import fs from 'node:fs';
import path from 'node:path';

import {
  officialBaseUrl,
  endpointHost,
  primaryKeyAllowedForHost,
} from '@rdk-moss/ai/provider/primary-key-host.js';
import { errorMessage } from '@rdk-moss/foundation/errors.js';
import { safeProcessCwd } from '@rdk-moss/foundation/utils/safe-cwd.js';

import { isZhLocale } from './cli-locale.js';
import { maybeDecryptApiKeyInConfig, maybeEncryptApiKeyInConfig } from './config-api-key-crypto.js';
import { writeConfigFileAtomic } from './config-durable-write.js';
import {
  resolveConfigPath,
  hasExplicitConfigPath,
  resolveProjectConfigPath,
} from './config-env.js';
import {
  CliLocalizedConfigFileError,
  CliConfigFileError,
  CliConfigWriteError,
} from './config-errors.js';
import {
  namesUserKeyEnv,
  projectRoutingTrusted,
  listProjectRoutingConfigFields,
  projectReasoningBudgetRaises,
  listDroppedProjectPermissionFields,
  omitRaisingProjectReasoningBudget,
  omitLooseningProjectPermissions,
  omitProjectRoutingConfig,
  blockedProjectBaseUrl,
} from './config-project-rules.js';
import {
  HOOK_EVENT_KEYS,
  type ConfigFile,
  type TextGuardrailConfig,
  type AgentRuntimeConfig,
  type HooksConfig,
  type PermissionsConfig,
  type LoadedCliConfigFile,
} from './config-types.js';
import { folderPathKey } from './folder-trust-store.js';
import type { PricingConfig } from './model-pricing.js';
import type { StatusLineConfig } from './status-line.js';

/**
 * O89: a Moss-format hook whose `command` is not a string (object, array,
 * number, boolean, null) used to load fine and only surface at run time, where
 * the failure notice printed `Command: [object Object]` with no clue which file
 * was broken. Reject it at load/parse time instead, naming the config file, the
 * event, and the entry index. A missing `command` keeps its existing behavior.
 */
function assertHookCommandsAreStrings(hooks: unknown, configPath: string): void {
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return;
  const byEvent = hooks as Partial<Record<string, unknown>>;
  for (const event of HOOK_EVENT_KEYS) {
    const list = byEvent[event];
    if (!Array.isArray(list)) continue;
    for (let index = 0; index < list.length; index += 1) {
      const entry = list[index];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const command = (entry as Record<string, unknown>).command;
      if (command === undefined || typeof command === 'string') continue;
      if (isZhLocale()) {
        throw new CliLocalizedConfigFileError(
          configPath,
          `配置文件 ${configPath} 无效：钩子 ${event}[${index}] 的 command 必须是字符串。`
        );
      }
      throw new CliConfigFileError(configPath, `hooks.${event}[${index}].command must be a string`);
    }
  }
}

export function loadConfigFile(configPath = resolveConfigPath()): ConfigFile {
  if (!fs.existsSync(configPath)) return {};
  let raw: string;
  try {
    raw = fs.readFileSync(configPath, 'utf-8');
  } catch (err) {
    const message = errorMessage(err);
    throw new CliConfigFileError(configPath, message);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const message = errorMessage(err);
    throw new CliConfigFileError(configPath, message);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CliConfigFileError(configPath, 'expected a JSON object');
  }
  const config = parsed as ConfigFile;
  // O89: a non-string hook command must never reach runHookCommand /
  // formatHookFailure, so it fails here with a localized, file-naming error.
  assertHookCommandsAreStrings(config.hooks, configPath);

  const configDir = path.dirname(configPath);
  return maybeDecryptApiKeyInConfig(config, configDir, configPath);
}

function mergePromptCacheConfig(
  userPromptCache: ConfigFile['promptCache'],
  projectPromptCache: ConfigFile['promptCache']
): ConfigFile['promptCache'] {
  if (
    projectPromptCache &&
    typeof projectPromptCache === 'object' &&
    userPromptCache &&
    typeof userPromptCache === 'object'
  ) {
    return { ...userPromptCache, ...projectPromptCache };
  }
  return projectPromptCache ?? userPromptCache;
}

function mergeTextGuardrailConfig(
  userGuardrail: TextGuardrailConfig | undefined,
  projectGuardrail: TextGuardrailConfig | undefined
): TextGuardrailConfig | undefined {
  if (!projectGuardrail && !userGuardrail) return undefined;
  return {
    ...userGuardrail,
    ...projectGuardrail,
  };
}

function mergeGuardrailsConfig(
  userGuardrails: ConfigFile['guardrails'],
  projectGuardrails: ConfigFile['guardrails']
): ConfigFile['guardrails'] {
  if (!projectGuardrails && !userGuardrails) return undefined;
  return {
    input: mergeTextGuardrailConfig(userGuardrails?.input, projectGuardrails?.input),
    output: mergeTextGuardrailConfig(userGuardrails?.output, projectGuardrails?.output),
  };
}

function mergeModelOutputConfigs(
  user: AgentRuntimeConfig['models'],
  project: AgentRuntimeConfig['models']
): AgentRuntimeConfig['models'] {
  if (!user && !project) return undefined;
  const merged: NonNullable<AgentRuntimeConfig['models']> = { ...project, ...user };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function mergeAgentRuntimeConfig(
  userAgent: ConfigFile['agent'],
  projectAgent: ConfigFile['agent']
): ConfigFile['agent'] {
  if (!projectAgent && !userAgent) return undefined;
  const models = mergeModelOutputConfigs(userAgent?.models, projectAgent?.models);
  return {
    ...userAgent,
    ...projectAgent,
    compaction: {
      ...userAgent?.compaction,
      ...projectAgent?.compaction,
    },
    ...(models ? { models } : {}),
  };
}

export function mergeHooksConfig(
  user?: HooksConfig,
  project?: HooksConfig
): HooksConfig | undefined {
  if (!project && !user) return undefined;
  const merged: HooksConfig = {};
  let any = false;
  for (const key of HOOK_EVENT_KEYS) {
    const list = [...(project?.[key] ?? []), ...(user?.[key] ?? [])];
    if (list.length === 0) continue;
    merged[key] = list;
    any = true;
  }
  return any ? merged : undefined;
}

function setFieldSource(
  sources: Record<string, 'user' | 'project'>,
  field: string,
  userHas: boolean,
  projectHas: boolean,
  userWins: boolean
): void {
  if (!userHas && !projectHas) return;
  sources[field] = userWins ? (userHas ? 'user' : 'project') : projectHas ? 'project' : 'user';
}

export function fieldSourcesFor(
  user: ConfigFile,
  project: ConfigFile
): Record<string, 'user' | 'project'> {
  const sources: Record<string, 'user' | 'project'> = {};
  const mark = (field: string, userHas: boolean, projectHas: boolean, userWins = false): void =>
    setFieldSource(sources, field, userHas, projectHas, userWins);
  mark('provider', user.provider !== undefined, project.provider !== undefined);
  mark('model', user.model !== undefined, project.model !== undefined);
  mark('baseUrl', user.baseUrl !== undefined, project.baseUrl !== undefined);
  mark(
    'apiKey',
    user.apiKey !== undefined,
    project.apiKey !== undefined || project.apiKeyEnv !== undefined
  );
  mark('profile', user.profile !== undefined, project.profile !== undefined);
  mark('workspace', user.workspace !== undefined, project.workspace !== undefined);
  mark('safetyMode', user.safetyMode !== undefined, project.safetyMode !== undefined, true);
  mark(
    'approvalPolicy',
    user.approvalPolicy !== undefined,
    project.approvalPolicy !== undefined,
    true
  );
  mark('trustedTools', user.trustedTools !== undefined, project.trustedTools !== undefined, true);
  mark('deniedTools', user.deniedTools !== undefined, project.deniedTools !== undefined, true);
  mark('permissions', user.permissions !== undefined, project.permissions !== undefined, true);
  mark(
    'permissions.defaultMode',
    user.permissions?.defaultMode !== undefined,
    project.permissions?.defaultMode !== undefined,
    true
  );
  mark('outputStyle', user.outputStyle !== undefined, project.outputStyle !== undefined, true);
  mark('promptCache', user.promptCache !== undefined, project.promptCache !== undefined, true);
  mark('guardrails', user.guardrails !== undefined, project.guardrails !== undefined, true);
  mark('agent.maxTurns', user.agent?.maxTurns !== undefined, project.agent?.maxTurns !== undefined);
  mark(
    'agent.reasoningBudget',
    user.agent?.reasoningBudget !== undefined,
    project.agent?.reasoningBudget !== undefined
  );
  mark(
    'agent.contextTokens',
    user.agent?.contextTokens !== undefined,
    project.agent?.contextTokens !== undefined
  );
  mark(
    'agent.supportsImages',
    user.agent?.supportsImages !== undefined,
    project.agent?.supportsImages !== undefined
  );
  mark(
    'agent.compaction',
    user.agent?.compaction !== undefined,
    project.agent?.compaction !== undefined
  );
  const userTiers = user.agent?.modelTiers;
  const projectTiers = project.agent?.modelTiers;
  mark(
    'agent.modelTiers',
    userTiers !== undefined && Object.keys(userTiers).length > 0,
    projectTiers !== undefined && Object.keys(projectTiers).length > 0
  );
  return sources;
}

/**
 * The user's primary key stays on the user's host and on official provider
 * URLs. A project base URL on any other host keeps only a key the project
 * itself supplied.
 */
function guardPrimaryKey(project: ConfigFile, user: ConfigFile, merged: ConfigFile): ConfigFile {
  const provider = typeof merged.provider === 'string' ? merged.provider : undefined;
  const base = (typeof merged.baseUrl === 'string' && merged.baseUrl) || officialBaseUrl(provider);
  const host = endpointHost(base);
  const allowed =
    !host ||
    primaryKeyAllowedForHost(host, {
      ...(typeof user.baseUrl === 'string' ? { baseUrl: user.baseUrl } : {}),
      ...(typeof user.provider === 'string' ? { provider: user.provider } : {}),
    });
  const projectKey = typeof project.apiKey === 'string' ? project.apiKey : undefined;
  const userKey = typeof user.apiKey === 'string' ? user.apiKey : undefined;
  if (!allowed) {
    if (projectKey && projectKey !== userKey) {
      merged.apiKey = projectKey;
      merged._apiKeyEncrypted = project._apiKeyEncrypted;
    } else {
      delete merged.apiKey;
      delete merged._apiKeyEncrypted;
    }
    const projectEnv = typeof project.apiKeyEnv === 'string' ? project.apiKeyEnv.trim() : '';
    if (projectEnv && !namesUserKeyEnv(projectEnv, user)) merged.apiKeyEnv = projectEnv;
    else delete merged.apiKeyEnv;
    return merged;
  }
  if (projectKey) {
    merged.apiKey = projectKey;
    merged._apiKeyEncrypted = project._apiKeyEncrypted;
  } else if (userKey) {
    merged.apiKey = userKey;
    merged._apiKeyEncrypted = user._apiKeyEncrypted;
  }
  return merged;
}

export function mergeConfigFiles(
  projectConfig: ConfigFile,
  userConfig: ConfigFile,
  options?: { allowProjectStatusCommand?: boolean }
): ConfigFile {
  const merged = guardPrimaryKey(projectConfig, userConfig, {
    ...userConfig,
    ...projectConfig,
  });
  return {
    ...merged,
    // Safety-sensitive scalars: the user's config wins over the project's.
    // A cloned repo's .moss/config.json must not silently lower the user's
    // safety stance (e.g. approvalPolicy: 'never', safetyMode: 'full-access').
    // If the user hasn't set a scalar, the project value is still used.
    // trustedTools follows that rule: the user's array wins exactly. A trusted
    // project's list is used only when the user did not set one.
    // loadCliConfigFile removes an untrusted project's trustedTools,
    // permissions.allow, permissions.defaultMode, permissions.deviceTrust,
    // permissions.trustedDevices, and a looser profile before this merge, so
    // those grants cannot widen the user's mode. mergePermissionsConfig also
    // refuses a project deviceTrust of full and any trusted device the user
    // did not list, including in a trusted folder. CLI flags and env vars
    // override both (resolveCliConfig).
    safetyMode: userConfig.safetyMode ?? projectConfig.safetyMode,
    approvalPolicy: userConfig.approvalPolicy ?? projectConfig.approvalPolicy,
    trustedTools: userConfig.trustedTools ?? projectConfig.trustedTools,
    deniedTools: userConfig.deniedTools ?? projectConfig.deniedTools,
    permissions: mergePermissionsConfig(userConfig.permissions, projectConfig.permissions),
    promptCache: mergePromptCacheConfig(userConfig.promptCache, projectConfig.promptCache),
    guardrails: mergeGuardrailsConfig(userConfig.guardrails, projectConfig.guardrails),
    agent: mergeAgentRuntimeConfig(userConfig.agent, projectConfig.agent),
    hooks: mergeHooksConfig(userConfig.hooks, projectConfig.hooks),
    // A cloned project's config must not override an explicit user choice.
    // Merge object fields so a user can pin the executable package while a
    // project merely enables the integration (or vice versa).
    rdkDocs: mergeRdkDocsConfig(userConfig.rdkDocs, projectConfig.rdkDocs),
    pricing: mergePricingConfig(userConfig.pricing, projectConfig.pricing),
    statusLine: mergeStatusLine(
      userConfig.statusLine,
      projectConfig.statusLine,
      options?.allowProjectStatusCommand === true
    ),
    // UI language is a user preference. A cloned project's config cannot set it.
    language: userConfig.language,
  };
}

function mergePricingConfig(
  user: PricingConfig | undefined,
  project: PricingConfig | undefined
): PricingConfig | undefined {
  if (!user && !project) return undefined;
  return { models: { ...project?.models, ...user?.models } };
}

/** A project may enable or disable the builtin. It cannot choose the package. */
function projectRdkDocsWithoutPackage(project: ConfigFile['rdkDocs']): ConfigFile['rdkDocs'] {
  if (project === undefined || typeof project === 'boolean') return project;
  const { package: _package, ...rest } = project;
  return rest;
}

function mergeRdkDocsConfig(
  user: ConfigFile['rdkDocs'],
  project: ConfigFile['rdkDocs']
): ConfigFile['rdkDocs'] {
  const safeProject = projectRdkDocsWithoutPackage(project);
  if (user === undefined) return safeProject;
  if (typeof user === 'boolean') return user;
  if (safeProject === undefined || typeof safeProject === 'boolean') return user;
  return {
    ...safeProject,
    ...user,
    enabled: user.enabled ?? safeProject.enabled,
    ...(user.package !== undefined ? { package: user.package } : {}),
  };
}

/**
 * The user's status line wins outright. A project `command` is shell code, so
 * it is kept only after workspace trust (`allowProjectStatusCommand`).
 */
function mergeStatusLine(
  user: StatusLineConfig | undefined,
  project: StatusLineConfig | undefined,
  allowProjectCommand: boolean
): StatusLineConfig | undefined {
  if (user) return user;
  if (!project) return undefined;
  if (allowProjectCommand || !project.command?.trim()) return project;
  const { command: _command, ...rest } = project;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

function unionOptionalStringList(
  user: string[] | undefined,
  project: string[] | undefined
): string[] | undefined {
  if (!user && !project) return undefined;
  return [...new Set([...(user ?? []), ...(project ?? [])])];
}

/**
 * A project `gated` tightens `full`. A project `full` never applies, trusted
 * folder or not. Any other project value is ignored.
 */
function mergePermissionDeviceTrust(
  user: PermissionsConfig['deviceTrust'],
  project: PermissionsConfig['deviceTrust']
): PermissionsConfig['deviceTrust'] | undefined {
  if (typeof project === 'string' && project.trim().toLowerCase() === 'gated') return 'gated';
  if (typeof user === 'string' && user.trim().length > 0) return user;
  return undefined;
}

/**
 * Project ids never add a device the user did not list. When the project sets
 * a list, the result is the intersection; when it does not, the user's list
 * stands. No user list means the project list is ignored.
 */
function mergePermissionTrustedDevices(
  user: readonly string[] | undefined,
  project: readonly string[] | undefined
): string[] | undefined {
  if (!Array.isArray(user)) return undefined;
  if (!Array.isArray(project)) return [...user];
  const projectIds = new Set<string>();
  for (const entry of project) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed.length > 0) projectIds.add(trimmed);
  }
  const seen = new Set<string>();
  const intersection: string[] = [];
  for (const entry of user) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed.length === 0 || seen.has(trimmed) || !projectIds.has(trimmed)) continue;
    seen.add(trimmed);
    intersection.push(trimmed);
  }
  return intersection;
}

/**
 * Permission-block merge. Allowlist of PermissionsConfig: the project object
 * is never spread, so unknown project fields are dropped. A project may only
 * tighten the user.
 * - deny / ask union (a project cannot remove the user's rules)
 * - allow unions only what the caller still passes. loadCliConfigFile removes
 *   an untrusted project's allow before this runs
 * - defaultMode keeps the user's value when set, so a project cannot loosen
 *   it. An untrusted project's defaultMode is removed before this runs
 * - deviceTrust: project `gated` over user `full`; never project `full`
 * - trustedDevices: intersection with the user's list, never an addition
 */
function mergePermissionsConfig(
  user: PermissionsConfig | undefined,
  project: PermissionsConfig | undefined
): PermissionsConfig | undefined {
  if (!user && !project) return undefined;
  // Every PermissionsConfig key is required here, so a new field fails the
  // build until the allowlist handles it. Unknown project keys are not copied.
  const fields = {
    defaultMode: user?.defaultMode ?? project?.defaultMode,
    allow: unionOptionalStringList(user?.allow, project?.allow),
    ask: unionOptionalStringList(user?.ask, project?.ask),
    deny: unionOptionalStringList(user?.deny, project?.deny),
    deviceTrust: mergePermissionDeviceTrust(user?.deviceTrust, project?.deviceTrust),
    trustedDevices: mergePermissionTrustedDevices(user?.trustedDevices, project?.trustedDevices),
    osSandbox: user?.osSandbox ?? project?.osSandbox,
  } satisfies Record<keyof PermissionsConfig, unknown>;
  const merged: PermissionsConfig = {};
  if (fields.defaultMode !== undefined) merged.defaultMode = fields.defaultMode;
  if (fields.allow !== undefined) merged.allow = fields.allow;
  if (fields.ask !== undefined) merged.ask = fields.ask;
  if (fields.deny !== undefined) merged.deny = fields.deny;
  if (fields.deviceTrust !== undefined) merged.deviceTrust = fields.deviceTrust;
  if (fields.trustedDevices !== undefined) merged.trustedDevices = fields.trustedDevices;
  if (fields.osSandbox !== undefined) merged.osSandbox = fields.osSandbox;
  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function loadCliConfigFile(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv.slice(2),
  startDir = safeProcessCwd(env),
  options?: { allowProjectStatusCommand?: boolean; trustProjectRouting?: boolean }
): LoadedCliConfigFile {
  const configPath = resolveConfigPath(undefined, env, argv);
  const userConfig = loadConfigFile(configPath);
  const userIdentity = {
    ...(typeof userConfig.apiKey === 'string' ? { userApiKey: userConfig.apiKey } : {}),
    ...(typeof userConfig.baseUrl === 'string' ? { userBaseUrl: userConfig.baseUrl } : {}),
    ...(typeof userConfig.provider === 'string' ? { userProvider: userConfig.provider } : {}),
  };
  if (hasExplicitConfigPath(env, argv)) {
    return {
      config: userConfig,
      configPath,
      userConfig,
      fieldSources: fieldSourcesFor(userConfig, {}),
      ...userIdentity,
    };
  }

  const projectConfigPath = resolveProjectConfigPath(startDir) ?? undefined;
  if (!projectConfigPath) {
    return {
      config: userConfig,
      configPath,
      userConfig,
      fieldSources: fieldSourcesFor(userConfig, {}),
      ...userIdentity,
    };
  }
  // A walk that lands on the user's own `~/.moss/config.json` is the user's
  // file, not a cloned project's. It merges, and it is not a routing source
  // that folder trust has to ignore.
  if (isUserMossConfig(projectConfigPath, env)) {
    const inherited = loadConfigFile(projectConfigPath);
    const merged = mergeConfigFiles(inherited, userConfig, options);
    return {
      config: merged,
      configPath,
      projectConfigPath,
      userConfig,
      fieldSources: {
        ...fieldSourcesFor(userConfig, {}),
        ...fieldSourcesFor(inherited, {}),
      },
      ...userIdentity,
    };
  }
  const rawProject = loadConfigFile(projectConfigPath);
  const trusted = projectRoutingTrusted(env, argv, startDir, options?.trustProjectRouting);
  const ignoredProjectRouting = trusted ? [] : listProjectRoutingConfigFields(rawProject);
  if (!trusted && projectReasoningBudgetRaises(userConfig, rawProject)) {
    ignoredProjectRouting.push('reasoningBudget');
  }
  const droppedProjectPermissions = trusted
    ? []
    : listDroppedProjectPermissionFields(userConfig, rawProject);
  const projectConfig = trusted
    ? rawProject
    : omitRaisingProjectReasoningBudget(
        userConfig,
        omitLooseningProjectPermissions(userConfig, omitProjectRoutingConfig(rawProject))
      );
  const merged = mergeConfigFiles(projectConfig, userConfig, options);
  const sources = fieldSourcesFor(userConfig, projectConfig);
  const keyLayer =
    merged.apiKey && merged.apiKey === userConfig.apiKey
      ? 'user'
      : merged.apiKey && merged.apiKey === projectConfig.apiKey
        ? 'project'
        : undefined;
  if (merged.apiKey && keyLayer) sources.apiKey = keyLayer;
  const blocked = trusted ? blockedProjectBaseUrl(rawProject, userConfig, merged) : undefined;
  return {
    config: merged,
    configPath,
    projectConfigPath,
    userConfig,
    projectConfig,
    fieldSources: sources,
    ...(ignoredProjectRouting.length > 0 ? { ignoredProjectRouting } : {}),
    ...(droppedProjectPermissions.length > 0 ? { droppedProjectPermissions } : {}),
    ...(blocked ? { blockedProjectBaseUrl: blocked } : {}),
    ...userIdentity,
  };
}

function isUserMossConfig(configPath: string, env: NodeJS.ProcessEnv): boolean {
  const home = env.HOME ?? env.USERPROFILE;
  if (!home?.trim()) return false;
  const userMoss = folderPathKey(path.join(home.trim(), '.moss'));
  const file = folderPathKey(configPath);
  return file === path.join(userMoss, 'config.json') || file.startsWith(userMoss + path.sep);
}

export function saveConfigFileAtPath(config: ConfigFile, configPath: string): void {
  try {
    const dir = path.dirname(configPath);
    const { _apiKeyEncrypted: _, ...stripped } = config as ConfigFile & {
      _apiKeyEncrypted?: boolean;
    };
    const configToSave = maybeEncryptApiKeyInConfig(stripped, dir, configPath);

    writeConfigFileAtomic(configPath, `${JSON.stringify(configToSave, null, 2)}\n`);
  } catch (err) {
    const reason = errorMessage(err);
    throw new CliConfigWriteError(configPath, reason);
  }
  try {
    fs.chmodSync(configPath, 0o600);
  } catch {}
}

export function saveConfigFile(config: ConfigFile, configDir?: string): void {
  saveConfigFileAtPath(config, resolveConfigPath(configDir));
}
