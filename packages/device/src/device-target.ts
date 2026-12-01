import type { DeviceAuthConfig, DeviceKind, DeviceTarget } from '@rdk-moss/contracts/device.js';
import { loadDeviceRegistry } from './device-registry-file.js';
import { dotenvOriginOf } from '@rdk-moss/foundation/utils/startup-env.js';

/**
 * A project `.env` (even in a trusted folder) may name the board, but the
 * user's own MOSS_DEVICE_PASSWORD (real env, ~/.env, install .env) is not sent
 * to a host that project chose. The password must come from that same file.
 * Returns the project `.env` path when the password is withheld.
 */
export function projectDeviceHostWithholdsPassword(): string | undefined {
  const host = dotenvOriginOf('MOSS_DEVICE_HOST');
  if (!host || host.userSource || !process.env.MOSS_DEVICE_HOST?.trim()) return undefined;
  if (process.env.MOSS_DEVICE_PASSWORD === undefined) return undefined;
  const pw = dotenvOriginOf('MOSS_DEVICE_PASSWORD');
  return pw && pw.file === host.file ? undefined : host.file;
}

/**
 * Device target resolution. Source 0 is per call and host-owned: a
 * `DeviceTargetResolver` on the agent config answers for each tool call and,
 * when present, is the only source (a multi-tenant host cannot share the
 * sources below); its `null` is final. The process-wide sources, in order:
 *  1. a host-installed programmatic target (configureDefaultDeviceTarget),
 *  2. MOSS_DEVICE_* environment variables (credentials in .env only),
 *  3. the workspace device registry `.moss/devices.json` (persisted by
 *     `moss device add`; auth stored as env-var references, never values).
 *
 * The moss process reads MOSS_DEVICE_* directly. safeChildEnv strips every
 * MOSS_DEVICE_* variable from child processes. Reports list names only.
 */

let hostConfiguredTarget: DeviceTarget | null = null;
/** Workspace whose .moss/devices.json backs the registry fallback. */
let hostConfiguredWorkspace: string | null = null;

/** Host API: install a default device target programmatically (overrides env). */
export function configureDefaultDeviceTarget(target: DeviceTarget | null): void {
  hostConfiguredTarget = target;
}

/**
 * Host API: declare the workspace whose `.moss/devices.json` backs the
 * registry fallback in resolveDefaultDeviceTarget. Without it the registry
 * tier is inert (env/host sources still work).
 */
export function configureDeviceWorkspace(workspaceDir: string | null): void {
  hostConfiguredWorkspace = workspaceDir;
}

function envAuth(): DeviceAuthConfig | undefined {
  // Explicit agent selection wins: borrow SSH_AUTH_SOCK, plus an explicit key
  // file when one is named (tried first). No secret on disk otherwise.
  if (/^(?:1|true|yes)$/i.test(process.env.MOSS_DEVICE_SSH_AGENT?.trim() ?? '')) {
    const privateKeyPath = process.env.MOSS_DEVICE_KEY?.trim();
    return {
      method: 'ssh-agent',
      ...(privateKeyPath ? { privateKeyPath } : {}),
      ...(process.env.MOSS_DEVICE_KEY_PASSPHRASE
        ? { passphraseEnvVar: 'MOSS_DEVICE_KEY_PASSPHRASE' }
        : {}),
    };
  }
  const privateKeyPath = process.env.MOSS_DEVICE_KEY?.trim();
  if (privateKeyPath) {
    return {
      method: 'private-key',
      privateKeyPath,
      ...(process.env.MOSS_DEVICE_KEY_PASSPHRASE
        ? { passphraseEnvVar: 'MOSS_DEVICE_KEY_PASSPHRASE' }
        : {}),
    };
  }
  if (process.env.MOSS_DEVICE_PASSWORD && !projectDeviceHostWithholdsPassword()) {
    return { method: 'password', passwordEnvVar: 'MOSS_DEVICE_PASSWORD' };
  }
  return undefined;
}

function normalizeKind(raw: string | undefined): DeviceKind {
  return raw?.toLowerCase() === 'rdk' ? 'rdk' : 'linux';
}

/**
 * Resolve the default device target: host override, then MOSS_DEVICE_* env,
 * then the workspace registry's first (or named) entry. Returns null when no
 * source is configured. The device tools reach this only without a resolver.
 */
export function resolveDefaultDeviceTarget(
  options: { workspaceDir?: string; registryDeviceId?: string } = {}
): DeviceTarget | null {
  if (hostConfiguredTarget) return hostConfiguredTarget;
  const host = process.env.MOSS_DEVICE_HOST?.trim();
  if (host) {
    const kind = normalizeKind(process.env.MOSS_DEVICE_KIND);
    const user = process.env.MOSS_DEVICE_USER?.trim() || 'root';
    const port = Number(process.env.MOSS_DEVICE_PORT) || 22;
    const auth = envAuth();
    return {
      deviceId: process.env.MOSS_DEVICE_ID?.trim() || `${kind}-${host}`,
      kind,
      host,
      port,
      user,
      ...(auth ? { auth } : {}),
    };
  }
  const workspaceDir = options.workspaceDir ?? hostConfiguredWorkspace ?? undefined;
  if (workspaceDir) {
    const registry = loadDeviceRegistry(workspaceDir);
    if (registry.length > 0) {
      return (
        registry.find((device) => device.deviceId === options.registryDeviceId) ?? registry[0]!
      );
    }
  }
  return null;
}

export { loadDeviceRegistry };

/** Outcome of resolving an explicit fleet selector against the workspace registry. */
export interface DeviceTargetSelection {
  /** Resolved targets in the user's (deduped) order. */
  targets: DeviceTarget[];
  /** Selector ids not present in the registry, in the user's order. */
  missing: string[];
  /** True when the selector carried no usable id (whitespace/empty). */
  empty: boolean;
}

/**
 * Resolve an explicit set of registry device ids (Fleet MVP v0.25). This is the
 * multi-target sibling of the single-target `resolveDefaultDeviceTarget`: it
 * NEVER falls back to a default or fans out the whole registry implicitly, so
 * "which devices ran" is always exactly what the user named.
 *
 * Selector ids are trimmed, deduped preserving order, and matched against the
 * workspace registry only. Unknown ids are collected (not thrown) so the caller
 * can report every missing id at once before connecting anything.
 */
export function resolveDeviceTargets(
  selector: readonly string[],
  options: { workspaceDir?: string } = {}
): DeviceTargetSelection {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const raw of selector) {
    const id = raw.trim();
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  if (ordered.length === 0) return { targets: [], missing: [], empty: true };
  const workspaceDir = options.workspaceDir ?? hostConfiguredWorkspace ?? undefined;
  const registry = workspaceDir ? loadDeviceRegistry(workspaceDir) : [];
  const byId = new Map(registry.map((device) => [device.deviceId, device]));
  const targets: DeviceTarget[] = [];
  const missing: string[] = [];
  for (const id of ordered) {
    const target = byId.get(id);
    if (target) targets.push(target);
    else missing.push(id);
  }
  return { targets, missing, empty: false };
}

/**
 * Short, terminal result when a device tool runs with nothing configured.
 * Not an `Error:` prefix: that marks a failure and invites another turn.
 * The tool name is unused; every device tool shares this one sentence.
 */
export function missingTargetHelp(_toolName: string): string {
  return 'no device configured, run /device add';
}

/** Loggable identity string for a target (no secrets). */
export function formatDeviceTarget(target: DeviceTarget): string {
  return `${target.user || 'root'}@${target.host}:${target.port ?? 22}`;
}

export function deviceTargetKey(target: DeviceTarget): string {
  return `${target.user || 'root'}@${target.host}:${target.port ?? 22}`;
}
