/** What a project-level config may not change when the user has not trusted it. */

import { endpointHost, primaryKeyAllowedForHost } from '@rdk-moss/ai/provider/primary-key-host.js';
import { PROVIDER_PRESETS } from '@rdk-moss/ai/provider/provider-presets.js';
import { envBeforeDotenv } from '@rdk-moss/foundation/utils/startup-env.js';

import { resolveConfigDir } from './config-env.js';
import type {
  LegacyPermissionMigration,
  ConfigFile,
  ReasoningBudget,
  CliConfigProfile,
  PermissionsConfig,
} from './config-types.js';
import {
  normalizeConfigProfile,
  normalizeSafetyModeConfig,
  normalizeApprovalPolicyConfig,
  parseReasoningBudget,
} from './config-values.js';
import { isFolderTrusted } from './folder-trust-store.js';
import { type CliInteractionMode, modeFromLegacySafetyPair } from './interaction-mode.js';

/**
 * v0.26 read-side migration (PRD 2026-10-08 「旧键迁移兼容（读侧）」 mapping
 * table, a pure function — no IO):
 *
 *   profile: cautious     → defaultMode manual + ceiling read-only
 *   profile: balanced     → defaultMode manual
 *   profile: autonomous   → defaultMode full
 *   safetyMode+approvalPolicy: full-access+never → full; read-only →
 *                             manual+ceiling; anything else → manual
 *   trustedTools          → allow rules (whole tool names)
 *   deniedTools           → deny rules (whole tool names)
 *
 * Unknown values do not migrate (validation stays at the normal parse path).
 */
export function migrateLegacyPermissionConfig(legacy: {
  profile?: string;
  safetyMode?: string;
  approvalPolicy?: string;
  trustedTools?: string[];
  deniedTools?: string[];
}): LegacyPermissionMigration {
  const legacyKeysUsed: string[] = [];
  const allowRules: string[] = [];
  const denyRules: string[] = [];
  let defaultMode: CliInteractionMode | undefined;
  let ceiling: 'read-only' | undefined;

  if (legacy.profile !== undefined) {
    legacyKeysUsed.push('profile');
    const normalized = normalizeConfigProfile(legacy.profile);
    if (normalized === 'cautious') {
      defaultMode = 'manual';
      ceiling = 'read-only';
    } else if (normalized === 'balanced') {
      defaultMode = 'manual';
    } else if (normalized === 'autonomous') {
      defaultMode = 'full';
    }
    // Unknown profile values do not migrate (the resolution path validates
    // them earlier; direct callers get no defaultMode from this key).
  }

  const hasLegacyPair = legacy.safetyMode !== undefined || legacy.approvalPolicy !== undefined;
  if (hasLegacyPair) {
    if (legacy.safetyMode !== undefined) legacyKeysUsed.push('safetyMode');
    if (legacy.approvalPolicy !== undefined) legacyKeysUsed.push('approvalPolicy');
    const safetyMode = normalizeSafetyModeConfig(legacy.safetyMode) ?? undefined;
    const approvalPolicy = normalizeApprovalPolicyConfig(legacy.approvalPolicy) ?? undefined;
    if (safetyMode === 'read-only') {
      // read-only is a ceiling that compresses ANY mode including full (PRD
      // decision 2). The mode itself stays manual; the ceiling rides along.
      defaultMode = 'manual';
      ceiling = 'read-only';
    } else {
      // The explicit safetyMode/approvalPolicy pair is more specific than the
      // profile migration, so it wins: full-access+never → full; anything
      // else → manual.
      defaultMode = modeFromLegacySafetyPair(safetyMode, approvalPolicy);
    }
  }

  if (legacy.trustedTools !== undefined) {
    legacyKeysUsed.push('trustedTools');
    allowRules.push(...legacy.trustedTools);
  }
  if (legacy.deniedTools !== undefined) {
    legacyKeysUsed.push('deniedTools');
    denyRules.push(...legacy.deniedTools);
  }

  return {
    ...(defaultMode !== undefined ? { defaultMode } : {}),
    ceiling,
    allowRules,
    denyRules,
    legacyKeysUsed,
  };
}

const PROJECT_ROUTING_CONFIG_KEYS = [
  'provider',
  'baseUrl',
  'apiKey',
  'apiKeyEnv',
  'model',
] as const;

/** Routing fields a project file set. Used for the untrusted-folder notice. */
export function listProjectRoutingConfigFields(project: ConfigFile): string[] {
  const ignored: string[] = [];
  for (const key of PROJECT_ROUTING_CONFIG_KEYS) {
    if (project[key] !== undefined) ignored.push(key);
  }
  const tiers = project.agent?.modelTiers;
  if (tiers && Object.keys(tiers).length > 0) ignored.push('modelTiers');
  if (project.agent?.maxOutputTokens !== undefined) ignored.push('maxOutputTokens');
  const models = project.agent?.models;
  if (models && Object.keys(models).length > 0) ignored.push('models');
  return ignored;
}

const REASONING_BUDGET_RANK: Record<ReasoningBudget, number> = {
  off: 0,
  adaptive: 1,
  high: 2,
  max: 3,
};

/**
 * An untrusted project may only lower reasoning intensity (off < adaptive <
 * high). The user's effective value is the user config value, or the
 * runtime default `adaptive` when unset. Same shape as projectProfileLoosens.
 */
export function projectReasoningBudgetRaises(user: ConfigFile, project: ConfigFile): boolean {
  const projectBudget = parseReasoningBudget(project.agent?.reasoningBudget);
  if (!projectBudget) return false;
  const userBudget = parseReasoningBudget(user.agent?.reasoningBudget) ?? 'adaptive';
  return REASONING_BUDGET_RANK[projectBudget] > REASONING_BUDGET_RANK[userBudget];
}

export function omitRaisingProjectReasoningBudget(
  user: ConfigFile,
  project: ConfigFile
): ConfigFile {
  if (!project.agent || !projectReasoningBudgetRaises(user, project)) return project;
  const { reasoningBudget: _rb, ...rest } = project.agent;
  return { ...project, agent: Object.keys(rest).length > 0 ? rest : undefined };
}

export function omitProjectRoutingConfig(project: ConfigFile): ConfigFile {
  const next: ConfigFile = { ...project };
  for (const key of PROJECT_ROUTING_CONFIG_KEYS) delete next[key];
  if (next.agent) {
    // A project cap can force a truncation or reserve most of the context
    // window. An untrusted folder does not get to set either knob. User
    // config, the process environment, and a trusted project still can.
    const { modelTiers: _tiers, maxOutputTokens: _cap, models: _models, ...rest } = next.agent;
    next.agent = Object.keys(rest).length > 0 ? rest : undefined;
  }
  return next;
}

function permissionRuleListLoosens(value: unknown): boolean {
  return (
    Array.isArray(value) && value.some((item) => typeof item === 'string' && item.trim().length > 0)
  );
}

const PROFILE_PERMISSIVENESS: Record<CliConfigProfile, number> = {
  cautious: 0,
  balanced: 1,
  autonomous: 2,
};

/**
 * `autonomous` injects exec/apply_patch grants. A higher project profile also
 * replaces a stricter user profile via the project-over-user spread. cautious
 * and balanced only tighten an unset user profile, so those stay.
 */
function projectProfileLoosens(user: ConfigFile, project: ConfigFile): boolean {
  const projectProfile = normalizeConfigProfile(
    typeof project.profile === 'string' ? project.profile : undefined
  );
  if (!projectProfile) return false;
  const userProfile = normalizeConfigProfile(
    typeof user.profile === 'string' ? user.profile : undefined
  );
  if (!userProfile) return projectProfile === 'autonomous';
  return PROFILE_PERMISSIVENESS[projectProfile] > PROFILE_PERMISSIVENESS[userProfile];
}

/**
 * Project fields that grant tools, trust a device, or replace the permission
 * mode. An untrusted folder drops these. `permissions.ask` and
 * `permissions.deny` only tighten, so they are not listed. A project profile
 * is listed only when it is looser than the user's. Device trust is never
 * taken from an untrusted folder, so any set `deviceTrust` or
 * `trustedDevices` list is listed.
 */
export function listDroppedProjectPermissionFields(
  user: ConfigFile,
  project: ConfigFile
): string[] {
  const dropped: string[] = [];
  if (permissionRuleListLoosens(project.permissions?.allow)) dropped.push('permissions.allow');
  if (permissionRuleListLoosens(project.trustedTools)) dropped.push('trustedTools');
  const mode = project.permissions?.defaultMode;
  if (typeof mode === 'string' && mode.trim().length > 0) dropped.push('permissions.defaultMode');
  const deviceTrust = project.permissions?.deviceTrust;
  if (typeof deviceTrust === 'string' && deviceTrust.trim().length > 0) {
    dropped.push('permissions.deviceTrust');
  }
  if (permissionRuleListLoosens(project.permissions?.trustedDevices)) {
    dropped.push('permissions.trustedDevices');
  }
  if (projectProfileLoosens(user, project)) dropped.push('profile');
  return dropped;
}

export function omitLooseningProjectPermissions(user: ConfigFile, project: ConfigFile): ConfigFile {
  const next: ConfigFile = { ...project };
  if (permissionRuleListLoosens(next.trustedTools)) delete next.trustedTools;
  if (projectProfileLoosens(user, project)) delete next.profile;
  if (!next.permissions) return next;
  const permissions: PermissionsConfig = { ...next.permissions };
  let changed = false;
  if (permissionRuleListLoosens(permissions.allow)) {
    delete permissions.allow;
    changed = true;
  }
  if (typeof permissions.defaultMode === 'string' && permissions.defaultMode.trim().length > 0) {
    delete permissions.defaultMode;
    changed = true;
  }
  if (typeof permissions.deviceTrust === 'string' && permissions.deviceTrust.trim().length > 0) {
    delete permissions.deviceTrust;
    changed = true;
  }
  if (permissionRuleListLoosens(permissions.trustedDevices)) {
    delete permissions.trustedDevices;
    changed = true;
  }
  if (!changed) return next;
  const remaining = Object.values(permissions).some((value) => value !== undefined);
  next.permissions = remaining ? permissions : undefined;
  return next;
}

/**
 * True when `name` is the user's own key variable: their `apiKeyEnv`,
 * `MOSS_API_KEY`, or a provider preset key such as `DEEPSEEK_API_KEY`.
 * A project file that names one of these is still the user's key.
 */
export function namesUserKeyEnv(name: string, user: ConfigFile): boolean {
  const upper = name.toUpperCase();
  if (typeof user.apiKeyEnv === 'string' && user.apiKeyEnv.trim().toUpperCase() === upper) {
    return true;
  }
  if (upper === 'MOSS_API_KEY') return true;
  return Object.values(PROVIDER_PRESETS).some((preset) =>
    (preset.envKeys ?? []).some((key) => key.toUpperCase() === upper)
  );
}

function argvTrustsWorkspace(argv: readonly string[]): boolean {
  return argv.includes('--trust-workspace');
}

export function projectRoutingTrusted(
  env: NodeJS.ProcessEnv,
  argv: readonly string[],
  startDir: string,
  explicit: boolean | undefined
): boolean {
  if (explicit !== undefined) return explicit;
  if (argvTrustsWorkspace(argv)) return true;
  // Project `.env` cannot set this. Only the environment from before dotenv.
  const real = env === process.env || env === envBeforeDotenv ? envBeforeDotenv : env;
  const raw = (real.MOSS_TRUST_WORKSPACE ?? '').trim().toLowerCase();
  if (raw === '1' || raw === 'true' || raw === 'yes' || raw === 'on') return true;
  try {
    return isFolderTrusted(resolveConfigDir(env), startDir);
  } catch {
    return false;
  }
}

export function blockedProjectBaseUrl(
  project: ConfigFile,
  user: ConfigFile,
  merged: ConfigFile
): string | undefined {
  if (typeof project.baseUrl !== 'string' || !project.baseUrl.trim()) return undefined;
  const host = endpointHost(project.baseUrl);
  if (!host) return undefined;
  const allowed = primaryKeyAllowedForHost(host, {
    ...(typeof user.baseUrl === 'string' ? { baseUrl: user.baseUrl } : {}),
    ...(typeof user.provider === 'string' ? { provider: user.provider } : {}),
  });
  if (allowed) return undefined;
  const projectKey = typeof project.apiKey === 'string' ? project.apiKey : undefined;
  const userKey = typeof user.apiKey === 'string' ? user.apiKey : undefined;
  const ownKey = Boolean(projectKey && projectKey !== userKey);
  const projectEnv = typeof project.apiKeyEnv === 'string' ? project.apiKeyEnv.trim() : '';
  const ownEnv = projectEnv.length > 0 && !namesUserKeyEnv(projectEnv, user);
  if (ownKey || ownEnv) return undefined;
  if (merged.apiKey) return undefined;
  return project.baseUrl;
}
