/** Where config lives, which environment it sees, and the `.env` files it loads. */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { endpointHost, primaryKeyAllowedForHost } from '@rdk-moss/ai/provider/primary-key-host.js';
import {
  PROVIDER_PRESETS,
  type CliProviderPreset,
  isOfficialPresetBaseUrl,
} from '@rdk-moss/ai/provider/provider-presets.js';
import {
  isDotenvSafetyEnvKey,
  noteDotenvSafetyEnvKey,
} from '@rdk-moss/foundation/safety/dotenv-safety-env.js';
import { isDotenvDeniedEnvKey } from '@rdk-moss/foundation/utils/dotenv-denied-env.js';
import { getPackageJsonPath } from '@rdk-moss/foundation/utils/package-info.js';
import { isProjectRoutingEnvKey } from '@rdk-moss/foundation/utils/project-routing-env.js';
import { resolvePathFromSafeCwd, safeProcessCwd } from '@rdk-moss/foundation/utils/safe-cwd.js';
import {
  envBeforeDotenv,
  isStartupEnvCaptured,
  recordDotenvOrigin,
  captureEnvBeforeDotenv,
} from '@rdk-moss/foundation/utils/startup-env.js';
import { getMossWorkspacePaths } from '@rdk-moss/foundation/utils/workspace-paths.js';

import type {
  ConfigFile,
  CliConfigOverrides,
  DeferredRoutingAssignment,
  IgnoredProjectRoutingEnv,
} from './config-types.js';
import { folderPathKey, isFolderTrusted } from './folder-trust-store.js';

/**
 * Copy of `process.env` taken before any project `.env` is applied.
 * Trust and config-dir resolution read this, so a project `.env` cannot
 * redirect `XDG_CONFIG_HOME`, `HOME`, `APPDATA`, or `USERPROFILE`.
 * `MOSS_CONFIG_DIR` / `FILE` / `PATH` stay live: `.env` cannot set them, and
 * in-process overrides (approval persist, tests) must still select a directory.
 * The object itself lives in `startup-env.ts` so child spawns can see it.
 */
let homeBeforeDotenv = '';

const LIVE_CONFIG_LOCATION_KEYS = [
  'MOSS_CONFIG_DIR',
  'MOSS_CONFIG_FILE',
  'MOSS_CONFIG_PATH',
] as const;

export function startupHomeDir(): string {
  return homeBeforeDotenv;
}

function locationEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env !== process.env && env !== envBeforeDotenv) return env;
  const source: NodeJS.ProcessEnv = { ...envBeforeDotenv };
  for (const key of LIVE_CONFIG_LOCATION_KEYS) {
    const live = process.env[key];
    if (live === undefined) delete source[key];
    else source[key] = live;
  }
  return source;
}

function homeFrom(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string {
  const named = platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE;
  if (typeof named === 'string' && named.trim()) return named.trim();
  return homeBeforeDotenv;
}

export function resolveConfigDir(
  env: NodeJS.ProcessEnv = envBeforeDotenv,
  platform: NodeJS.Platform = process.platform
): string {
  const source = locationEnv(env);
  const explicit = source.MOSS_CONFIG_DIR;
  if (explicit) return explicit;
  const home = homeFrom(source, platform);
  const base =
    platform === 'win32'
      ? source.APPDATA || path.join(home, 'AppData', 'Roaming')
      : source.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(base, 'moss');
}

function readArgvValue(argv: string[], index: number): string | null {
  const arg = argv[index] || '';
  const eqIdx = arg.indexOf('=');
  if (eqIdx !== -1) return arg.slice(eqIdx + 1);
  const next = argv[index + 1];
  return next && !next.startsWith('-') ? next : null;
}

function resolveCliConfigFileArg(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env
): string | null {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') break;
    if (arg === '--config-file' || arg.startsWith('--config-file=')) {
      const value = readArgvValue(argv, i);
      return value && value.trim() ? resolvePathFromSafeCwd(value, env) : null;
    }
  }
  return null;
}

function resolveExplicitConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv.slice(2)
): string | null {
  const source = locationEnv(env);
  const fromArgv = resolveCliConfigFileArg(argv, source);
  if (fromArgv) return fromArgv;
  const explicit = source.MOSS_CONFIG_FILE || source.MOSS_CONFIG_PATH;
  return explicit && explicit.trim() ? resolvePathFromSafeCwd(explicit, source) : null;
}

export function hasExplicitConfigPath(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv.slice(2)
): boolean {
  return resolveExplicitConfigPath(env, argv) !== null;
}

export function resolveConfigPath(
  configDir?: string,
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv.slice(2)
): string {
  const source = locationEnv(env);
  if (configDir) return path.join(configDir, 'config.json');
  return (
    resolveExplicitConfigPath(source, argv) || path.join(resolveConfigDir(source), 'config.json')
  );
}

export function resolveProjectConfigPath(startDir = safeProcessCwd(), maxHops = 16): string | null {
  let dir = resolvePathFromSafeCwd(startDir);
  for (let i = 0; i < maxHops; i++) {
    const paths = getMossWorkspacePaths(dir);
    if (fs.existsSync(paths.projectConfigPath)) return paths.projectConfigPath;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function projectDeclaresEndpoint(project: ConfigFile | undefined): boolean {
  return project?.provider !== undefined || project?.baseUrl !== undefined;
}

export function namedEnvVar(config: ConfigFile | undefined): string {
  const named = typeof config?.apiKeyEnv === 'string' ? config.apiKeyEnv.trim() : '';
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(named) ? named : '';
}

export function userDeclaresEndpoint(config: ConfigFile | undefined): boolean {
  return config?.provider !== undefined || config?.baseUrl !== undefined;
}

/** Official provider env names. A project host must not receive one of these. */
export function isOfficialEnvKeyName(name: string): boolean {
  return Object.values(PROVIDER_PRESETS).some((preset) => preset.envKeys?.includes(name));
}

/**
 * Keys are read from the process env captured before a project `.env`.
 * A caller that passes its own object (tests, an explicit env) is used as-is.
 */
export function startupCredentialEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (isStartupEnvCaptured() && (env === process.env || env === envBeforeDotenv)) {
    return envBeforeDotenv;
  }
  return env;
}

/**
 * An env key is sent only in these cases:
 * - the user file names `apiKeyEnv` AND a provider or base URL, and the
 *   request host is one `primaryKeyAllowedForHost` allows for that user, or
 * - the request URL is that provider's official preset, or a CLI `--provider`
 *   plus `--base-url` wrote the host, and the matching provider env var is set.
 * A base URL with no provider does not borrow an official key.
 * A named `apiKeyEnv` with neither provider nor base URL is not configured.
 * A project provider, base URL, or `apiKeyEnv` never triggers a read.
 * One official key on a blank config is applied by `resolveCliConfig` before
 * this function runs; several keys are not picked.
 */
export function apiKeyFromEnv(
  activeConfig: ConfigFile,
  userConfig: ConfigFile,
  projectConfig: ConfigFile | undefined,
  env: NodeJS.ProcessEnv,
  provider: CliProviderPreset,
  baseUrl: string,
  overrides: CliConfigOverrides
): { apiKey: string; source: string } | undefined {
  if (projectDeclaresEndpoint(projectConfig)) return undefined;
  const creds = startupCredentialEnv(env);
  const writtenBase = overrides.baseUrl || userConfig.baseUrl;
  const writtenProvider = overrides.provider || userConfig.provider;
  const host = endpointHost(baseUrl);
  const hostAllowed =
    host !== null &&
    primaryKeyAllowedForHost(host, {
      ...(writtenBase ? { baseUrl: writtenBase } : {}),
      ...(writtenProvider ? { provider: writtenProvider } : {}),
    });
  const named = namedEnvVar(userConfig);
  if (named && !userDeclaresEndpoint(userConfig)) return undefined;
  if (named) {
    if (!hostAllowed) return undefined;
    const value = (creds[named] ?? '').trim();
    if (value) return { apiKey: value, source: `env:${named}` };
  }
  if ((activeConfig.apiKey ?? '').trim()) return undefined;
  if ((writtenBase ?? '').trim() && !writtenProvider) return undefined;
  const cliHost = Boolean(overrides.provider && (overrides.baseUrl ?? '').trim() && hostAllowed);
  if (!isOfficialPresetBaseUrl(provider, baseUrl) && !cliHost) return undefined;
  if (!hostAllowed) return undefined;
  if (
    !activeConfig.provider &&
    !activeConfig.baseUrl &&
    !overrides.provider &&
    !overrides.baseUrl
  ) {
    return undefined;
  }
  for (const name of PROVIDER_PRESETS[provider].envKeys ?? []) {
    const value = (creds[name] ?? '').trim();
    if (value) return { apiKey: value, source: `env:${name}` };
  }
  return undefined;
}

/**
 * These decide which directory is the user's, which directory is the
 * workspace, or which rdk-docs package runs. A project `.env` must not set
 * them. `MOSS_TRUST_WORKSPACE` is refused with the other safety controls.
 * Interpreter and loader variables are refused by `isDotenvDeniedEnvKey`
 * (shared with child spawns). The process environment captured in
 * `envBeforeDotenv`, plus CLI flags, are the only sources for the keys in
 * this set. Matching is case-insensitive, because Windows environment names are.
 */
const ENV_FILE_IGNORED_KEYS = new Set(
  [
    'MOSS_WORKSPACE',
    'MOSS_CONFIG_DIR',
    'MOSS_CONFIG_FILE',
    'MOSS_CONFIG_PATH',
    'MOSS_RDK_DOCS_PACKAGE',
    'MOSS_LANG',
    'XDG_CONFIG_HOME',
    'HOME',
    'APPDATA',
    'USERPROFILE',
  ].map((key) => key.toUpperCase())
);

const deferredRoutingEnv: DeferredRoutingAssignment[] = [];

export function loadEnvFile(envPath: string): void {
  let content: string;
  try {
    content = fs.readFileSync(envPath, 'utf-8');
  } catch {
    return;
  }
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const value = trimmed
      .slice(eqIdx + 1)
      .trim()
      .replace(/^["']|["']$/g, '');
    // Safety controls never come from a project or ancestor .env, trusted or not.
    if (isDotenvSafetyEnvKey(key)) {
      noteDotenvSafetyEnvKey(envPath, key);
      continue;
    }
    if (!key || ENV_FILE_IGNORED_KEYS.has(key.toUpperCase()) || isDotenvDeniedEnvKey(key)) continue;
    if (process.env[key] !== undefined) continue;
    if (isProjectRoutingEnvKey(key)) {
      deferredRoutingEnv.push({ key, value, envFile: envPath });
      continue;
    }
    process.env[key] = value;
    recordDotenvOrigin(key, envPath, isUserRoutingEnvFile(envPath, homeBeforeDotenv));
  }
}

function pathIsInside(root: string, target: string): boolean {
  const base = folderPathKey(root);
  const child = folderPathKey(target);
  return child === base || child.startsWith(base + path.sep);
}

/**
 * `~/.env` and the Moss install directory's own `.env` are the user's.
 * A `.env` next to a parent of the install, or above the folder being
 * launched, is not.
 */
function isUserRoutingEnvFile(envFile: string, homeDir: string): boolean {
  const file = folderPathKey(envFile);
  const home = homeDir.trim();
  if (home && file === folderPathKey(path.join(home, '.env'))) return true;
  const installEnv = path.join(path.dirname(getPackageJsonPath()), '.env');
  return file === folderPathKey(installEnv);
}

export function commitProjectRoutingEnv(input: {
  trusted: boolean;
  folderKey: string;
  homeDir?: string;
  configDir?: string;
}): IgnoredProjectRoutingEnv {
  const homeDir = input.homeDir ?? homeBeforeDotenv;
  const configDir = input.configDir ?? resolveConfigDir();
  const ignored: Array<{ key: string; dir: string }> = [];
  const claimed = new Set<string>();
  for (const item of deferredRoutingEnv) {
    if (claimed.has(item.key) || process.env[item.key] !== undefined) {
      claimed.add(item.key);
      continue;
    }
    const allowed =
      isUserRoutingEnvFile(item.envFile, homeDir) ||
      (input.trusted && pathIsInside(input.folderKey, item.envFile)) ||
      isFolderTrusted(configDir, path.dirname(item.envFile));
    if (!allowed) {
      ignored.push({ key: item.key, dir: folderPathKey(path.dirname(item.envFile)) });
      continue;
    }
    process.env[item.key] = item.value;
    recordDotenvOrigin(item.key, item.envFile, isUserRoutingEnvFile(item.envFile, homeDir));
    claimed.add(item.key);
  }
  deferredRoutingEnv.length = 0;
  const keys = [...new Set(ignored.map((item) => item.key))].filter(
    (key) => process.env[key] === undefined
  );
  const pending = new Set(keys);
  const directories = [
    ...new Set(ignored.filter((item) => pending.has(item.key)).map((item) => item.dir)),
  ];
  return { keys, directories };
}

export function loadEnvFromAncestors(startDir: string, maxHops = 16): void {
  let dir = resolvePathFromSafeCwd(startDir);
  for (let i = 0; i < maxHops; i++) {
    loadEnvFile(path.join(dir, '.env'));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}

captureEnvBeforeDotenv(process.env);

homeBeforeDotenv = os.homedir();

loadEnvFromAncestors(safeProcessCwd());

loadEnvFromAncestors(path.dirname(fileURLToPath(import.meta.url)));
