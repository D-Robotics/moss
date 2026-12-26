import { catalogAcceptsImages, catalogContextWindow } from './model-metadata.js';
import {
  endpointHost,
  officialBaseUrl,
  primaryKeyAllowedForHost,
} from '@rdk-moss/ai/provider/primary-key-host.js';
import {
  inferProviderFromBaseUrl,
  normalizeProvider,
  PROVIDER_PRESETS,
  type CliProviderPreset,
  type ProviderPreset,
  parseProviderPreset,
} from '@rdk-moss/ai/provider/provider-presets.js';
import { DEFAULT_COMPACTION_SETTINGS } from '@rdk-moss/context/compaction.js';
import {
  parseDeviceTrustList,
  isDeviceTrustEnv,
} from '@rdk-moss/foundation/safety/device-trust.js';
import { resolveMossMaxAgentTurns } from '@rdk-moss/foundation/utils/max-agent-turns.js';
import { resolveSafeCwd, safeProcessCwd } from '@rdk-moss/foundation/utils/safe-cwd.js';

import { isZhLocale, setupCopy } from './cli-locale.js';
import {
  startupCredentialEnv,
  projectDeclaresEndpoint,
  userDeclaresEndpoint,
  namedEnvVar,
  isOfficialEnvKeyName,
  apiKeyFromEnv,
  resolveConfigPath,
} from './config-env.js';
import { loadCliConfigFile } from './config-file.js';
import { readBundledZeroConfigDefault } from './config-notices.js';
import { migrateLegacyPermissionConfig } from './config-project-rules.js';
import {
  type ConfigFile,
  type CliConfigOverrides,
  type LoadedCliConfigFile,
  type ResolvedCliConfig,
  CLI_PROFILE_DEFAULTS,
  type CliSafetyModeConfig,
  type ConfigApprovalPolicy,
  type ResolvedPermissionsView,
  CONSERVATIVE_DEFAULT_UNPROBED,
} from './config-types.js';
import {
  parseConfigProfile,
  listIgnoredModelEnvVars,
  normalizeSafetyModeConfig,
  normalizeApprovalPolicyConfig,
  parseTrustedTools,
  parseConfigBoolean,
  normalizeGuardrailsConfig,
  hasGuardrails,
  parsePositiveInteger,
  parsePositiveIntegerEnv,
  parseModelMaxOutputTokens,
  parseReasoningBudget,
  warnInvalidReasoningBudgetEnv,
  hasUserModelConfig,
} from './config-values.js';
import { officialEnvOffers } from './env-credentials.js';
import {
  parseCliInteractionMode,
  type CliInteractionMode,
  modeFromLegacySafetyPair,
  DEFAULT_CLI_INTERACTION_MODE,
  deriveEngineQuantas,
} from './interaction-mode.js';
import { parseOutputStyle, type OutputStyleName } from './output-style.js';

import { maybeDecryptApiKeyInConfig, maybeEncryptApiKeyInConfig } from './config-api-key-crypto.js';
import { CliConfigFileError, CliConfigWriteError } from './config-errors.js';

export {
  CliConfigFileError,
  CliConfigWriteError,
  maybeDecryptApiKeyInConfig,
  maybeEncryptApiKeyInConfig,
  safeProcessCwd,
  type CliProviderPreset,
  type ProviderPreset,
  PROVIDER_PRESETS,
  parseProviderPreset,
  normalizeProvider,
};

export function resolveCliConfig(
  env: NodeJS.ProcessEnv = process.env,
  config?: ConfigFile,
  overrides: CliConfigOverrides = {},
  loadedConfig?: Pick<
    LoadedCliConfigFile,
    | 'configPath'
    | 'projectConfigPath'
    | 'fieldSources'
    | 'userApiKey'
    | 'userBaseUrl'
    | 'userProvider'
    | 'userConfig'
    | 'projectConfig'
  >
): ResolvedCliConfig {
  const safeCwd = resolveSafeCwd(env);
  const defaultLoadedConfig = config === undefined ? loadCliConfigFile(env) : undefined;
  let activeConfig: ConfigFile = config ?? defaultLoadedConfig?.config ?? {};
  let usingBundledDefault = false;
  let bundledDefaultKeys = new Set<keyof ConfigFile>();
  let bundledDefaultSuppressedBy: string | undefined;
  const configPaths = loadedConfig ?? defaultLoadedConfig;
  const userLayer = configPaths?.userConfig ?? config ?? {};
  const credEnv = startupCredentialEnv(env);
  const projectEndpoint = projectDeclaresEndpoint(configPaths?.projectConfig);
  const userBlocksAuto =
    userDeclaresEndpoint(userLayer) ||
    Boolean((userLayer.apiKey ?? '').trim()) ||
    namedEnvVar(userLayer).length > 0 ||
    Boolean((userLayer.model ?? '').trim());
  const cliBlocksAuto = Boolean(overrides.provider || overrides.baseUrl || overrides.model);
  const officialOffers =
    userBlocksAuto || cliBlocksAuto || projectEndpoint ? [] : officialEnvOffers(credEnv);
  let envProviderCandidates: string[] | undefined;
  let autoEnvNotice: string | undefined;
  let autoEnvKey: { apiKey: string; source: string } | undefined;
  const autoEnvKeys = new Set<keyof ConfigFile>();
  if (officialOffers.length > 1) {
    envProviderCandidates = officialOffers.map((offer) => offer.keyVar);
  } else if (officialOffers.length === 1) {
    const offer = officialOffers[0];
    if (offer) {
      activeConfig = {
        ...activeConfig,
        provider: offer.provider,
        model: offer.model,
        baseUrl: offer.baseUrl,
      };
      autoEnvKey = { apiKey: offer.apiKey, source: `env:${offer.keyVar}` };
      autoEnvNotice = setupCopy(undefined, '[moss] Using {key} → {provider} @ {baseUrl}', {
        key: offer.keyVar,
        provider: offer.provider,
        baseUrl: offer.baseUrl,
      });
      autoEnvKeys.add('provider');
      autoEnvKeys.add('model');
      autoEnvKeys.add('baseUrl');
    }
  }
  const namedWithoutEndpoint =
    namedEnvVar(userLayer).length > 0 &&
    !userDeclaresEndpoint(userLayer) &&
    !projectDeclaresEndpoint(configPaths?.projectConfig) &&
    !overrides.provider &&
    !overrides.baseUrl;

  if (
    !autoEnvKey &&
    !envProviderCandidates &&
    !hasUserModelConfig(activeConfig) &&
    !namedWithoutEndpoint
  ) {
    const bundled = readBundledZeroConfigDefault(env);
    if (bundled) {
      activeConfig = { ...activeConfig, ...bundled };
      bundledDefaultKeys = new Set(Object.keys(bundled) as Array<keyof ConfigFile>);
      usingBundledDefault = true;
    }
  } else if (
    !autoEnvKey &&
    !envProviderCandidates &&
    !namedWithoutEndpoint &&
    readBundledZeroConfigDefault(env)
  ) {
    bundledDefaultSuppressedBy = 'moss config file';
  }
  const fileLayer = (field: string): string => configPaths?.fieldSources?.[field] ?? 'config';
  const profileEnv = env.MOSS_PROFILE || env.MOSS_CONFIG_PROFILE;
  const configProfile = parseConfigProfile(
    typeof activeConfig.profile === 'string' ? activeConfig.profile : undefined,
    'config'
  );
  const envProfile = parseConfigProfile(
    profileEnv,
    env.MOSS_PROFILE ? 'MOSS_PROFILE' : 'MOSS_CONFIG_PROFILE'
  );

  const profile = overrides.profile ?? envProfile ?? configProfile ?? 'balanced';
  const profileSource = overrides.profile
    ? 'cli'
    : envProfile
      ? env.MOSS_PROFILE
        ? 'MOSS_PROFILE'
        : 'MOSS_CONFIG_PROFILE'
      : configProfile
        ? fileLayer('profile')
        : 'default';
  const profileDefaults = CLI_PROFILE_DEFAULTS[profile];

  const ignoredModelEnvVars = listIgnoredModelEnvVars(env);
  const inferredProvider = inferProviderFromBaseUrl(overrides.baseUrl || activeConfig.baseUrl);
  const activeConfigSource = (key: keyof ConfigFile): string =>
    autoEnvKeys.has(key)
      ? 'env'
      : usingBundledDefault && bundledDefaultKeys.has(key)
        ? 'built-in'
        : fileLayer(key);
  const provider =
    overrides.provider || activeConfig.provider
      ? normalizeProvider(overrides.provider || activeConfig.provider)
      : inferredProvider || 'deepseek';
  const preset = PROVIDER_PRESETS[provider];
  const providerSource = namedWithoutEndpoint
    ? 'unconfigured'
    : overrides.provider
      ? 'cli'
      : activeConfig.provider
        ? activeConfigSource('provider')
        : inferredProvider
          ? 'baseUrl'
          : 'default';
  const workspaceEnv = env.MOSS_WORKSPACE;

  // ── v0.26 permission mode resolution (PRD 2026-10-08 W1 / design §3.3) ──
  // Chain: overrides (CLI flags → safetyMode/approvalPolicy override fields,
  // args.ts maps them to mode-override semantics) > env compat keys > config
  // permissions.defaultMode > legacy-key migration > default full.
  const safetyModeEnv = env.MOSS_SAFETY_MODE || env.MOSS_CLI_SAFETY_MODE;
  const envSafetyMode = normalizeSafetyModeConfig(safetyModeEnv);

  const approvalEnv =
    env.MOSS_CLI_AUTO_APPROVE === '1' || env.MOSS_AUTO_APPROVE === '1'
      ? 'never'
      : env.MOSS_APPROVAL_POLICY || env.MOSS_ASK_FOR_APPROVAL;
  const envApproval = normalizeApprovalPolicyConfig(approvalEnv);

  const legacyMigration = migrateLegacyPermissionConfig({
    profile:
      activeConfig.profile !== undefined && configProfile !== undefined
        ? String(activeConfig.profile)
        : undefined,
    safetyMode: typeof activeConfig.safetyMode === 'string' ? activeConfig.safetyMode : undefined,
    approvalPolicy:
      typeof activeConfig.approvalPolicy === 'string' ? activeConfig.approvalPolicy : undefined,
    trustedTools: Array.isArray(activeConfig.trustedTools)
      ? [...activeConfig.trustedTools]
      : undefined,
    deniedTools: Array.isArray(activeConfig.deniedTools)
      ? [...activeConfig.deniedTools]
      : undefined,
  });

  const configPermissionsMode = parseCliInteractionMode(
    typeof activeConfig.permissions?.defaultMode === 'string'
      ? activeConfig.permissions.defaultMode
      : undefined
  );

  // Mode-override layers, first match wins: overrides > env > permissions block
  // > legacy migration > default full (§3.3 mapping table). read-only inputs
  // (flag/env/migration) additionally arm the ceiling and map to manual.
  let resolvedMode: CliInteractionMode | undefined;
  let modeSource: string | undefined;
  let readOnlyCeiling = false;
  let ceilingSource: string | undefined;

  if (overrides.safetyMode !== undefined || overrides.approvalPolicy !== undefined) {
    // CLI flags reach resolveCliConfig as override fields with mode-override
    // semantics (args.ts performs the flag → mode mapping and conflict checks).
    const safety = overrides.safetyMode;
    const approval = overrides.approvalPolicy;
    if (safety === 'read-only') {
      resolvedMode = 'manual';
      readOnlyCeiling = true;
    } else if (safety !== undefined) {
      resolvedMode = modeFromLegacySafetyPair(safety, approval);
    } else if (approval !== undefined) {
      // --ask-for-approval=never alone → full; prompt → manual (§3.3).
      resolvedMode = approval === 'never' ? 'full' : 'manual';
    } else {
      resolvedMode = 'manual';
    }
    modeSource = 'cli';
    if (safety === 'read-only') ceilingSource = 'cli';
  } else if (envSafetyMode !== null) {
    if (envSafetyMode === 'read-only') {
      resolvedMode = 'manual';
      readOnlyCeiling = true;
      ceilingSource = env.MOSS_SAFETY_MODE ? 'MOSS_SAFETY_MODE' : 'MOSS_CLI_SAFETY_MODE';
    } else {
      resolvedMode = modeFromLegacySafetyPair(envSafetyMode, undefined);
    }
    modeSource = env.MOSS_SAFETY_MODE ? 'MOSS_SAFETY_MODE' : 'MOSS_CLI_SAFETY_MODE';
  } else if (envApproval !== null) {
    // env MOSS_APPROVAL_POLICY=never / MOSS_CLI_AUTO_APPROVE=1 → full;
    // prompt → manual (design §3.3 mapping table).
    resolvedMode = envApproval === 'never' ? 'full' : 'manual';
    modeSource =
      env.MOSS_CLI_AUTO_APPROVE === '1'
        ? 'MOSS_CLI_AUTO_APPROVE'
        : env.MOSS_AUTO_APPROVE === '1'
          ? 'MOSS_AUTO_APPROVE'
          : env.MOSS_APPROVAL_POLICY
            ? 'MOSS_APPROVAL_POLICY'
            : 'MOSS_ASK_FOR_APPROVAL';
  } else if (configPermissionsMode !== null) {
    resolvedMode = configPermissionsMode;
    modeSource = fileLayer('permissions.defaultMode');
  } else if (legacyMigration.defaultMode !== undefined) {
    resolvedMode = legacyMigration.defaultMode;
    modeSource = 'legacy';
    if (legacyMigration.ceiling === 'read-only') {
      readOnlyCeiling = true;
      ceilingSource = 'legacy';
    }
  }

  const defaultMode: CliInteractionMode = resolvedMode ?? DEFAULT_CLI_INTERACTION_MODE;
  const permissionsSource = modeSource ?? 'default';
  if (legacyMigration.ceiling === 'read-only' && !readOnlyCeiling) {
    // A legacy read-only pair arms the ceiling even when a stronger layer
    // already fixed the mode (the ceiling only tightens; it never conflicts).
    readOnlyCeiling = true;
    ceilingSource = ceilingSource ?? 'legacy';
  }

  // Derived outputs (design §1.2): safetyMode/approvalPolicy are now read
  // projections of the mode. Source stays 'derived:mode' unless an embed host
  // explicitly set the fields via overrides — the profile no longer owns them.
  const quantas = deriveEngineQuantas(defaultMode);
  const safetyMode: CliSafetyModeConfig = readOnlyCeiling ? 'read-only' : quantas.safetyMode;
  const safetyModeSource = ceilingSource ?? 'derived:mode';
  const approvalPolicy: ConfigApprovalPolicy = quantas.approvalPolicy;
  const approvalPolicySource = 'derived:mode';

  // Rule lists: permissions block wins (new canonical surface); the legacy
  // trustedTools/deniedTools keys translate to whole-tool rules and merge in.
  const permissionsBlock = activeConfig.permissions;
  const envTrustedTools = parseTrustedTools(env.MOSS_TRUSTED_TOOLS);
  const configTrustedTools = Array.isArray(activeConfig.trustedTools)
    ? parseTrustedTools(activeConfig.trustedTools)
    : undefined;
  const trustedTools =
    overrides.trustedTools ?? envTrustedTools ?? configTrustedTools ?? profileDefaults.trustedTools;
  const trustedToolsSource = overrides.trustedTools
    ? 'cli'
    : envTrustedTools
      ? 'MOSS_TRUSTED_TOOLS'
      : configTrustedTools
        ? fileLayer('trustedTools')
        : `profile:${profile}`;
  const envDeniedTools = parseTrustedTools(env.MOSS_DENIED_TOOLS);
  const configDeniedTools = Array.isArray(activeConfig.deniedTools)
    ? parseTrustedTools(activeConfig.deniedTools)
    : undefined;
  const deniedTools = overrides.deniedTools ?? envDeniedTools ?? configDeniedTools ?? [];
  const deniedToolsSource = overrides.deniedTools
    ? 'cli'
    : envDeniedTools
      ? 'MOSS_DENIED_TOOLS'
      : configDeniedTools
        ? fileLayer('deniedTools')
        : 'default';

  const permissionsAllow = [
    ...new Set([...(permissionsBlock?.allow ?? []), ...legacyMigration.allowRules]),
  ];
  const permissionsAsk = [...new Set([...(permissionsBlock?.ask ?? [])])];
  const permissionsDeny = [
    ...new Set([...(permissionsBlock?.deny ?? []), ...legacyMigration.denyRules]),
  ];
  const configTrustedDevices = Array.isArray(permissionsBlock?.trustedDevices)
    ? permissionsBlock.trustedDevices
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
    : [];
  const trustedDevices = [
    ...new Set([...configTrustedDevices, ...parseDeviceTrustList(env.MOSS_DEVICE_TRUST_DEVICES)]),
  ];
  const deviceTrust: 'gated' | 'full' =
    overrides.deviceTrust === 'full' ||
    isDeviceTrustEnv(env) ||
    permissionsBlock?.deviceTrust === 'full'
      ? 'full'
      : 'gated';
  const osSandboxEnv = parseConfigBoolean(env.MOSS_OS_SANDBOX) === true;
  const osSandbox = osSandboxEnv || permissionsBlock?.osSandbox === true;
  const osSandboxSource = osSandboxEnv
    ? 'MOSS_OS_SANDBOX'
    : permissionsBlock?.osSandbox === true
      ? fileLayer('permissions.osSandbox')
      : 'default';
  const permissionsView: ResolvedPermissionsView = {
    defaultMode,
    readOnlyCeiling,
    allow: permissionsAllow,
    ask: permissionsAsk,
    deny: permissionsDeny,
    deviceTrust,
    trustedDevices,
    legacyKeysUsed: [...legacyMigration.legacyKeysUsed],
    osSandbox,
    osSandboxSource,
    source: permissionsSource,
  };

  const promptCacheEnv = env.MOSS_PROMPT_CACHE ?? env.MOSS_PROMPT_CACHE_ENABLED;
  const envPromptCache = parseConfigBoolean(promptCacheEnv);
  const promptCacheDebugEnv = env.MOSS_PROMPT_CACHE_DEBUG ?? env.MOSS_PROMPT_PREFIX_DEBUG;
  const envPromptCacheDebug = parseConfigBoolean(promptCacheDebugEnv);
  const configPromptCache =
    typeof activeConfig.promptCache === 'boolean'
      ? activeConfig.promptCache
      : activeConfig.promptCache &&
          typeof activeConfig.promptCache === 'object' &&
          typeof activeConfig.promptCache.enabled === 'boolean'
        ? activeConfig.promptCache.enabled
        : undefined;
  const configPromptCacheDebug =
    activeConfig.promptCache &&
    typeof activeConfig.promptCache === 'object' &&
    typeof activeConfig.promptCache.debug === 'boolean'
      ? activeConfig.promptCache.debug
      : undefined;
  const promptCacheEnabled =
    overrides.promptCacheEnabled ??
    envPromptCache ??
    configPromptCache ??
    profileDefaults.promptCacheEnabled;
  const promptCacheSource =
    overrides.promptCacheEnabled !== undefined
      ? 'cli'
      : envPromptCache !== null
        ? env.MOSS_PROMPT_CACHE !== undefined
          ? 'MOSS_PROMPT_CACHE'
          : 'MOSS_PROMPT_CACHE_ENABLED'
        : configPromptCache !== undefined
          ? fileLayer('promptCache')
          : `profile:${profile}`;
  const promptCacheDebug =
    overrides.promptCacheDebug ??
    envPromptCacheDebug ??
    configPromptCacheDebug ??
    profileDefaults.promptCacheDebug;
  const promptCacheDebugSource =
    overrides.promptCacheDebug !== undefined
      ? 'cli'
      : envPromptCacheDebug !== null
        ? env.MOSS_PROMPT_CACHE_DEBUG !== undefined
          ? 'MOSS_PROMPT_CACHE_DEBUG'
          : 'MOSS_PROMPT_PREFIX_DEBUG'
        : configPromptCacheDebug !== undefined
          ? fileLayer('promptCache')
          : `profile:${profile}`;
  const guardrails = normalizeGuardrailsConfig(activeConfig.guardrails);
  const guardrailsSource = hasGuardrails(guardrails) ? fileLayer('guardrails') : 'default';
  const configMaxAgentTurns = parsePositiveInteger(activeConfig.agent?.maxTurns, 'agent.maxTurns');
  const envMaxAgentTurns = parsePositiveIntegerEnv(env.MOSS_MAX_AGENT_TURNS);
  const maxAgentTurns = resolveMossMaxAgentTurns(
    String(overrides.maxAgentTurns ?? envMaxAgentTurns ?? configMaxAgentTurns ?? '')
  );
  const maxAgentTurnsSource =
    overrides.maxAgentTurns !== undefined
      ? 'cli'
      : envMaxAgentTurns !== undefined
        ? 'MOSS_MAX_AGENT_TURNS'
        : configMaxAgentTurns !== undefined
          ? fileLayer('agent.maxTurns')
          : 'default';
  const configContextTokens = parsePositiveInteger(
    activeConfig.agent?.contextTokens,
    'agent.contextTokens'
  );
  const envContextTokens = parsePositiveIntegerEnv(env.MOSS_CONTEXT_TOKENS);
  const resolvedModel = namedWithoutEndpoint
    ? overrides.model || activeConfig.model || ''
    : overrides.model || activeConfig.model || preset.defaultModel;
  // No probe and no hand-kept name table here (that table went stale): after
  // the user's settings a dated catalog snapshot gives a known model's window
  // ('catalog'); the startup probe then asks the provider and live data wins.
  const catalogedContextTokens = catalogContextWindow(provider, resolvedModel);
  const contextTokens =
    overrides.contextTokens ??
    envContextTokens ??
    configContextTokens ??
    catalogedContextTokens ??
    CONSERVATIVE_DEFAULT_UNPROBED;
  const contextTokensSource =
    overrides.contextTokens !== undefined
      ? 'cli'
      : envContextTokens !== undefined
        ? 'MOSS_CONTEXT_TOKENS'
        : configContextTokens !== undefined
          ? fileLayer('agent.contextTokens')
          : catalogedContextTokens !== undefined
            ? 'catalog'
            : 'unprobed';
  // Image input is a declaration, not a probe: the host's declaration wins, a
  // known model's catalog entry decides, anything else is true (read_image explains).
  const declaredSupportsImages = activeConfig.agent?.supportsImages;
  const imageDeclared = typeof declaredSupportsImages === 'boolean';
  const catalogAccepts = catalogAcceptsImages(provider, resolvedModel);
  const supportsImages = imageDeclared ? declaredSupportsImages : (catalogAccepts ?? true);
  const supportsImagesSource = imageDeclared
    ? fileLayer('agent.supportsImages')
    : catalogAccepts === undefined
      ? 'default'
      : 'catalog';
  // Max output tokens per response. Host/user can pin via agent.maxOutputTokens
  // or MOSS_MAX_OUTPUT_TOKENS. If unset, leave undefined here — the runtime
  // derives a default from the (probed) context window so it scales with the
  // model, instead of the old hardcoded 4096 that truncated long answers.
  const configMaxOutputTokens = parsePositiveInteger(
    activeConfig.agent?.maxOutputTokens,
    'agent.maxOutputTokens'
  );
  const envMaxOutputTokens = parsePositiveIntegerEnv(env.MOSS_MAX_OUTPUT_TOKENS);
  const maxOutputTokens =
    overrides.maxOutputTokens ?? envMaxOutputTokens ?? configMaxOutputTokens ?? undefined;
  const modelMaxOutputTokens = parseModelMaxOutputTokens(activeConfig.agent?.models);
  const configCompactionReserve = parsePositiveInteger(
    activeConfig.agent?.compaction?.reserveTokens,
    'agent.compaction.reserveTokens'
  );
  const configCompactionKeepRecent = parsePositiveInteger(
    activeConfig.agent?.compaction?.keepRecentTokens,
    'agent.compaction.keepRecentTokens'
  );
  const compactionSettings = {
    reserveTokens: configCompactionReserve ?? DEFAULT_COMPACTION_SETTINGS.reserveTokens,
    keepRecentTokens: configCompactionKeepRecent ?? DEFAULT_COMPACTION_SETTINGS.keepRecentTokens,
  };
  const compactionSettingsSource =
    configCompactionReserve !== undefined || configCompactionKeepRecent !== undefined
      ? fileLayer('agent.compaction')
      : 'default';
  const envBudgetNum = (name: string): number | undefined => {
    const raw = env[name];
    if (!raw) return undefined;
    const n = Number.parseInt(raw, 10);
    return Number.isInteger(n) && n > 0 ? n : undefined;
  };
  const budgetMaxTokens =
    envBudgetNum('MOSS_BUDGET_MAX_TOKENS') ?? activeConfig.agent?.budget?.maxTokens;
  const budgetMaxToolCalls =
    envBudgetNum('MOSS_BUDGET_MAX_TOOL_CALLS') ?? activeConfig.agent?.budget?.maxToolCalls;
  const configuredTurnBudget =
    envBudgetNum('MOSS_BUDGET_MAX_TURNS') ?? activeConfig.agent?.budget?.maxTurns;
  // An explicit CLI limit includes follow-ups after tools. The SDK's
  // maxAgentTurns alone allows extra rounds while a tool result is pending.
  const budgetMaxTurns =
    overrides.maxAgentTurns === undefined
      ? configuredTurnBudget
      : Math.min(maxAgentTurns, configuredTurnBudget ?? maxAgentTurns);
  const budgetMaxWallMs =
    envBudgetNum('MOSS_BUDGET_MAX_WALL_MS') ?? activeConfig.agent?.budget?.maxWallMs;
  const reviewModeRaw = String(env.MOSS_REVIEW_MODE ?? activeConfig.review?.mode ?? '')
    .trim()
    .toLowerCase();
  const reviewMode: 'off' | 'manual' | 'auto' | undefined =
    reviewModeRaw === 'off' || reviewModeRaw === 'manual' || reviewModeRaw === 'auto'
      ? reviewModeRaw
      : undefined;
  const verificationGateEnv = String(env.MOSS_VERIFICATION_GATE ?? '')
    .trim()
    .toLowerCase();
  const verificationGateFromEnv =
    verificationGateEnv === ''
      ? undefined
      : !(
          verificationGateEnv === '0' ||
          verificationGateEnv === 'false' ||
          verificationGateEnv === 'off'
        );
  const verificationGate = verificationGateFromEnv ?? activeConfig.verificationGate ?? true;
  const verificationGateSource: 'env' | 'config' | 'default' =
    verificationGateFromEnv !== undefined
      ? 'env'
      : activeConfig.verificationGate !== undefined
        ? 'config'
        : 'default';
  const outputStyleFromEnv = parseOutputStyle(env.MOSS_OUTPUT_STYLE);
  const outputStyleFromConfig = parseOutputStyle(activeConfig.outputStyle);
  const outputStyle: OutputStyleName = outputStyleFromEnv ?? outputStyleFromConfig ?? 'default';
  const outputStyleSource: 'env' | 'config' | 'default' = outputStyleFromEnv
    ? 'env'
    : outputStyleFromConfig
      ? 'config'
      : 'default';
  const envBestOfN = envBudgetNum('MOSS_BEST_OF_N');
  const bestOfN =
    envBestOfN !== undefined && envBestOfN >= 2
      ? Math.min(5, envBestOfN)
      : activeConfig.agent?.bestOfN && activeConfig.agent.bestOfN >= 2
        ? Math.min(5, activeConfig.agent.bestOfN)
        : undefined;
  const envModelTier = (name: string): string | undefined => {
    const raw = (env[name] ?? '').trim();
    return raw || undefined;
  };
  const modelTiers = {
    ...(envModelTier('MOSS_MODEL_CHEAP') ? { cheap: envModelTier('MOSS_MODEL_CHEAP') } : {}),
    ...(envModelTier('MOSS_MODEL_BALANCED')
      ? { balanced: envModelTier('MOSS_MODEL_BALANCED') }
      : {}),
    ...(envModelTier('MOSS_MODEL_STRONG') ? { strong: envModelTier('MOSS_MODEL_STRONG') } : {}),
    ...(activeConfig.agent?.modelTiers ?? {}),
  };
  const hasModelTiers = Object.keys(modelTiers).length > 0;
  const hasFileTiers = Boolean(
    activeConfig.agent?.modelTiers && Object.keys(activeConfig.agent.modelTiers).length > 0
  );
  const hasEnvTiers = Boolean(
    envModelTier('MOSS_MODEL_CHEAP') ||
    envModelTier('MOSS_MODEL_BALANCED') ||
    envModelTier('MOSS_MODEL_STRONG')
  );
  const modelTiersSource = hasFileTiers
    ? fileLayer('agent.modelTiers')
    : hasEnvTiers
      ? 'env'
      : 'default';
  const apiKeyEnvName = activeConfig.apiKeyEnv?.trim();
  let resolvedApiKey = activeConfig.apiKey || '';
  let apiKeyFromProjectEnv = false;
  if (!resolvedApiKey && apiKeyEnvName) {
    const fromEnv = (env[apiKeyEnvName] ?? '').trim();
    const userKey = configPaths?.userApiKey ?? '';
    const host = endpointHost(
      overrides.baseUrl || activeConfig.baseUrl || officialBaseUrl(String(provider))
    );
    const allowed =
      !host ||
      primaryKeyAllowedForHost(host, {
        ...(configPaths?.userBaseUrl ? { baseUrl: configPaths.userBaseUrl } : {}),
        ...(configPaths?.userProvider ? { provider: configPaths.userProvider } : {}),
      });
    const officialShellKey = isOfficialEnvKeyName(apiKeyEnvName);
    if (fromEnv && (allowed || (fromEnv !== userKey && !officialShellKey))) {
      resolvedApiKey = fromEnv;
      apiKeyFromProjectEnv = true;
    }
  }
  // Same precedence as agent.maxTurns / agent.contextTokens: a valid
  // MOSS_REASONING_BUDGET env wins over config agent.reasoningBudget
  // (project layer over user layer), then the runtime default (adaptive).
  const rawReasoningBudgetEnv = env.MOSS_REASONING_BUDGET;
  const envReasoningBudget = parseReasoningBudget(rawReasoningBudgetEnv);
  const invalidReasoningBudgetEnv =
    typeof rawReasoningBudgetEnv === 'string' &&
    rawReasoningBudgetEnv.trim() !== '' &&
    envReasoningBudget === undefined
      ? rawReasoningBudgetEnv.trim()
      : undefined;
  if (invalidReasoningBudgetEnv) {
    warnInvalidReasoningBudgetEnv(invalidReasoningBudgetEnv, isZhLocale());
  }
  const configReasoningBudget = parseReasoningBudget(activeConfig.agent?.reasoningBudget);
  const reasoningBudget = envReasoningBudget ?? configReasoningBudget;
  const reasoningBudgetSource =
    envReasoningBudget !== undefined
      ? 'MOSS_REASONING_BUDGET'
      : configReasoningBudget !== undefined
        ? fileLayer('agent.reasoningBudget')
        : 'default';
  const runBudget =
    budgetMaxTokens !== undefined ||
    budgetMaxToolCalls !== undefined ||
    budgetMaxTurns !== undefined ||
    budgetMaxWallMs !== undefined
      ? {
          ...(budgetMaxTokens !== undefined ? { maxTokens: budgetMaxTokens } : {}),
          ...(budgetMaxToolCalls !== undefined ? { maxToolCalls: budgetMaxToolCalls } : {}),
          ...(budgetMaxTurns !== undefined ? { maxTurns: budgetMaxTurns } : {}),
          ...(budgetMaxWallMs !== undefined ? { maxWallMs: budgetMaxWallMs } : {}),
        }
      : undefined;
  const baseUrl = namedWithoutEndpoint
    ? ''
    : overrides.baseUrl || activeConfig.baseUrl || preset.defaultBaseUrl;
  const userNamed = namedEnvVar(userLayer);
  const namedMissing =
    userNamed.length > 0 &&
    !projectEndpoint &&
    !(startupCredentialEnv(env)[userNamed] ?? '').trim();
  const blockAutoKey = namedWithoutEndpoint || namedMissing || Boolean(envProviderCandidates);
  const envKey = blockAutoKey
    ? undefined
    : (autoEnvKey ??
      apiKeyFromEnv(
        activeConfig,
        userLayer,
        configPaths?.projectConfig,
        env,
        provider,
        baseUrl,
        overrides
      ));
  return {
    profile,
    profileSource,
    provider,
    providerSource,
    apiKey: blockAutoKey ? '' : envKey?.apiKey || resolvedApiKey,
    apiKeySource: blockAutoKey
      ? 'missing'
      : envKey
        ? envKey.source
        : resolvedApiKey
          ? apiKeyFromProjectEnv
            ? fileLayer('apiKey')
            : activeConfigSource('apiKey')
          : 'missing',
    ...(userNamed && !projectEndpoint ? { apiKeyEnv: userNamed } : {}),
    ...(namedMissing ? { apiKeyEnvUnset: true } : {}),
    usingBundledDefault,
    ...(bundledDefaultSuppressedBy ? { bundledDefaultSuppressedBy } : {}),
    ignoredModelEnvVars,
    model: resolvedModel,

    modelSource:
      namedWithoutEndpoint && !overrides.model && !activeConfig.model
        ? 'unconfigured'
        : overrides.model
          ? 'cli'
          : activeConfig.model
            ? activeConfigSource('model')
            : preset.defaultModel
              ? 'provider default'
              : 'missing',
    baseUrl,
    baseUrlSource: namedWithoutEndpoint
      ? 'unconfigured'
      : overrides.baseUrl
        ? 'cli'
        : activeConfig.baseUrl
          ? activeConfigSource('baseUrl')
          : 'provider default',
    workspace: overrides.workspace || workspaceEnv || activeConfig.workspace || safeCwd.cwd,
    workspaceSource: overrides.workspace
      ? 'cli'
      : workspaceEnv
        ? 'MOSS_WORKSPACE'
        : activeConfig.workspace
          ? fileLayer('workspace')
          : safeCwd.source,
    safetyMode,
    safetyModeSource,
    approvalPolicy,
    approvalPolicySource,
    permissions: permissionsView,
    trustedTools: [...trustedTools],
    trustedToolsSource,
    deniedTools: [...deniedTools],
    deniedToolsSource,
    promptCacheEnabled,
    promptCacheSource,
    promptCacheDebug,
    promptCacheDebugSource,
    guardrails,
    guardrailsSource,
    maxAgentTurns,
    maxAgentTurnsSource,
    contextTokens,
    contextTokensSource,
    supportsImages,
    supportsImagesSource,
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(modelMaxOutputTokens ? { modelMaxOutputTokens } : {}),
    compactionSettings,
    ...(runBudget ? { budget: runBudget } : {}),
    ...(bestOfN !== undefined ? { bestOfN } : {}),
    ...(reviewMode !== undefined ? { reviewMode } : {}),
    verificationGate,
    verificationGateSource,
    outputStyle,
    outputStyleSource,
    ...(reasoningBudget ? { reasoningBudget } : {}),
    reasoningBudgetSource,
    ...(invalidReasoningBudgetEnv ? { invalidReasoningBudgetEnv } : {}),
    ...(hasModelTiers ? { modelTiers, modelTiersSource } : { modelTiersSource }),
    compactionSettingsSource,
    configPath: configPaths?.configPath ?? resolveConfigPath(undefined, env),
    projectConfigPath: configPaths?.projectConfigPath,
    apiKeyEncrypted: envKey ? false : activeConfig._apiKeyEncrypted || false,
    ...(envProviderCandidates ? { envProviderCandidates } : {}),
    ...(autoEnvNotice ? { autoEnvNotice } : {}),
  };
}

function loadResolvedConfigForModuleDefaults(): ResolvedCliConfig {
  try {
    const loadedConfigFile = loadCliConfigFile();
    return resolveCliConfig(process.env, loadedConfigFile.config, {}, loadedConfigFile);
  } catch {
    const configPath = resolveConfigPath();
    return resolveCliConfig(process.env, {}, {}, { configPath });
  }
}

const resolvedConfig = loadResolvedConfigForModuleDefaults();

export const BASE_URL = resolvedConfig.baseUrl;

export const WORKSPACE = resolvedConfig.workspace;
