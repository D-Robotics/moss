/** Rendering a resolved configuration: `config show`, `auth status`, validation output. */

import { auditResolvedCliConfig } from './config-audit.js';
import { loadCliConfigFile } from './config-file.js';
import { withoutSecret } from './config-snapshot.js';
import type { ConfigFile, CliConfigOverrides } from './config-types.js';
import { safeProcessCwd, resolveCliConfig } from './config.js';

/**
 * B314: `moss auth status --json` — the same resolved facts the human status
 * prints, shaped for scripts (no secret: apiKeyConfigured only).
 */
export function renderAuthStatusJson(
  env: NodeJS.ProcessEnv = process.env,
  startDir = safeProcessCwd()
): string {
  const loaded = loadCliConfigFile(env, process.argv.slice(2), startDir);
  const resolved = resolveCliConfig(env, loaded?.config, {}, loaded);
  return `${JSON.stringify(
    { ...serializeResolvedConfig(resolved), schema: 'moss_auth_status.v1' },
    null,
    2
  )}\n`;
}

function serializeResolvedConfig(
  resolved: ReturnType<typeof resolveCliConfig>
): Record<string, unknown> {
  return {
    schema: 'moss_cli_config.v1',
    profile: resolved.profile,
    profileSource: resolved.profileSource,
    provider: resolved.provider,
    providerSource: resolved.providerSource,
    model: resolved.model,
    modelSource: resolved.modelSource,
    baseUrl: withoutSecret(resolved.baseUrl),
    baseUrlSource: resolved.baseUrlSource,
    apiKeyConfigured: Boolean(resolved.apiKey),
    apiKeySource: resolved.apiKeySource,
    ignoredModelEnvVars: [...resolved.ignoredModelEnvVars],
    workspace: resolved.workspace,
    workspaceSource: resolved.workspaceSource,
    safetyMode: resolved.safetyMode,
    safetyModeSource: resolved.safetyModeSource,
    approvalPolicy: resolved.approvalPolicy,
    approvalPolicySource: resolved.approvalPolicySource,
    // D14: additive field; older consumers ignore it. `config show --json`
    // must not hide an opt-in that changes where shell commands can write.
    permissions: { ...resolved.permissions },
    trustedTools: [...resolved.trustedTools],
    trustedToolsSource: resolved.trustedToolsSource,
    deniedTools: [...resolved.deniedTools],
    deniedToolsSource: resolved.deniedToolsSource,
    promptCacheEnabled: resolved.promptCacheEnabled,
    promptCacheSource: resolved.promptCacheSource,
    promptCacheDebug: resolved.promptCacheDebug,
    promptCacheDebugSource: resolved.promptCacheDebugSource,
    guardrails: {
      input: {
        blockPatterns: [...resolved.guardrails.input.blockPatterns],
        redactPatterns: [...resolved.guardrails.input.redactPatterns],
      },
      output: {
        blockPatterns: [...resolved.guardrails.output.blockPatterns],
        redactPatterns: [...resolved.guardrails.output.redactPatterns],
      },
    },
    guardrailsSource: resolved.guardrailsSource,
    maxAgentTurns: resolved.maxAgentTurns,
    maxAgentTurnsSource: resolved.maxAgentTurnsSource,
    contextTokens: resolved.contextTokens,
    contextTokensSource: resolved.contextTokensSource,
    // Read by read_image before it attaches an image; surfaced here so a user
    // who set it (or inherited it) can see the resolved value and where it came
    // from instead of guessing why images are refused.
    supportsImages: resolved.supportsImages ?? true,
    supportsImagesSource: resolved.supportsImagesSource ?? 'default',
    reviewMode: resolved.reviewMode ?? 'manual',
    reviewModeSource: resolved.reviewMode ? 'config-or-env' : 'default',
    verificationGate: resolved.verificationGate,
    verificationGateSource: resolved.verificationGateSource,
    outputStyle: resolved.outputStyle,
    outputStyleSource: resolved.outputStyleSource,
    reasoningBudget: resolved.reasoningBudget ?? 'adaptive',
    reasoningBudgetSource: resolved.reasoningBudgetSource ?? 'default',
    compactionSettings: { ...resolved.compactionSettings },
    compactionSettingsSource: resolved.compactionSettingsSource,
    configWarnings: auditResolvedCliConfig(resolved),
    configPath: resolved.configPath,
    projectConfigPath: resolved.projectConfigPath ?? null,
  };
}

export function serializeConfigValidation(
  resolved: ReturnType<typeof resolveCliConfig>,
  options: { strict: boolean; extraWarnings?: ReturnType<typeof auditResolvedCliConfig> }
): Record<string, unknown> {
  const warnings = options.extraWarnings ?? auditResolvedCliConfig(resolved);
  return {
    schema: 'moss_cli_config_validation.v1',
    ok: !options.strict || warnings.length === 0,
    strict: options.strict,
    warningCount: warnings.length,
    configWarnings: warnings,
    configPath: resolved.configPath,
    projectConfigPath: resolved.projectConfigPath ?? null,
  };
}

export function renderConfigJson(
  config?: ConfigFile,
  env: NodeJS.ProcessEnv = process.env,
  startDir = process.cwd(),
  overrides: CliConfigOverrides = {}
): string {
  const loaded =
    config === undefined ? loadCliConfigFile(env, process.argv.slice(2), startDir) : undefined;
  const resolved = resolveCliConfig(env, config ?? loaded?.config, overrides, loaded);
  const out = serializeResolvedConfig(resolved);
  // B352: pricing is a config-file surface (merged user+project), not part of
  // the resolved CLI scalars; without this `config show --json` omitted a key
  // that `config set` accepts.
  const pricing = (config ?? loaded?.config)?.pricing;
  if (pricing && Object.keys(pricing.models ?? {}).length > 0) out.pricing = pricing;
  return JSON.stringify(out, null, 2);
}
