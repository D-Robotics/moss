/**
 * Device contract (robotics closed loop P0) — the shared, host-stable types for
 * connecting moss to remote devices (RDK boards, generic Linux hosts).
 *
 * Design rules:
 * - Pure types + constants only; no runtime imports from other layers.
 * - Credentials are referenced, never embedded: targets carry env-var names or
 *   key-file paths, and the connection layer resolves them at connect time so
 *   a serialized DeviceTarget never contains a secret.
 */

import type { CommandExecutionResult } from './execution.js';

/** Device family. `rdk` targets get RDK-specific behavior later; both speak SSH today. */
export type DeviceKind = 'rdk' | 'linux';

/** How to authenticate against the device. Secrets stay in env vars / files. */
export interface DeviceAuthConfig {
  /**
   * `ssh-agent` borrows the host's running agent (SSH_AUTH_SOCK). With no
   * `privateKeyPath` nothing is read from disk — the method that needs no
   * secret reference at all. When a `privateKeyPath` is also given it is tried
   * first, which covers the usual `~/.ssh/config` IdentityFile setup where the
   * agent holds no identities.
   */
  method: 'password' | 'private-key' | 'ssh-agent';
  /** Env var holding the password (read at connect time). */
  passwordEnvVar?: string;
  /** Path to a private key file on the moss host; `~/` is expanded at connect time. */
  privateKeyPath?: string;
  /** Env var holding the private key passphrase, if any. */
  passphraseEnvVar?: string;
}

/** A connectable device endpoint. Loggable — contains no secret material. */
export interface DeviceTarget {
  deviceId: string;
  kind: DeviceKind;
  host: string;
  port?: number;
  user?: string;
  auth?: DeviceAuthConfig;
  labels?: Record<string, string>;
}

/**
 * Host-supplied device target, answered per tool call. The process-wide
 * sources are one answer for the whole process, so a multi-tenant host (one
 * process, many accounts, one board per run) answers here instead of leaking
 * one account's board to everyone. May be async (the board can need a lookup).
 * `null` is final — "this caller has no device", never a fall-through.
 */
export type DeviceTargetResolver = (request: {
  toolName: string;
  workspaceDir?: string;
}) => DeviceTarget | null | Promise<DeviceTarget | null>;

/**
 * Host-supplied transport for a device tool call. It receives the target the
 * resolver (or the process-wide sources) just answered and returns a live
 * connection, or a promise of one. A host with its own path to the board (a
 * relay, ordered credential candidates, per-device queues) supplies this
 * instead of letting moss build an SSH connection from env credentials; the
 * returned connection is the only thing the tool runs on. A throw surfaces
 * as the tool's `Error:` result, like a failed connect.
 */
export type DeviceConnectionFactory = (
  target: DeviceTarget,
  request: { toolName: string; workspaceDir?: string }
) => DeviceConnection | Promise<DeviceConnection>;

/**
 * The one gated device operation a host approval policy is asked about, as
 * the device risk classifier named it. Only the gated tiers — `sensitive`
 * and `destructive` — ever reach a policy; `readonly` and `reversible`
 * operations are never gated. `operand` is the command, path or deploy
 * target the classifier judged.
 */
export interface DeviceOperationClassification {
  tier: 'sensitive' | 'destructive';
  /** Stable id for evidence (`reboot`, `package-remove`, `credential-read`, …). */
  signal: string;
  reason: string;
  operand: string;
}

/** What a `DeviceApprovalPolicy` is asked: the calling tool and its classification. */
export interface DeviceApprovalRequest {
  toolName: string;
  operation: DeviceOperationClassification;
}

/**
 * Host-supplied trust for the device risk gate — not a transport. The gate
 * admits a `sensitive` or `destructive` device operation only on env trust,
 * a device allowlist, or the CLI approval hook's one-shot grant, so a host
 * with its own approval layer (which already approved the call in
 * `onBeforeToolExec`) was refused anyway and had to reach into the trust
 * ledger to reproduce that grant. This port hands over the decision the host
 * already made: `true` approves both gated tiers, a predicate approves
 * exactly the operations it returns `true` for, and it is consulted nowhere
 * else — readonly and reversible operations are never gated, and it cannot
 * revoke anything (a denial is the approval layer's job and wins there).
 * Undefined leaves the gate exactly as the CLI knows it (fail-closed).
 */
export type DeviceApprovalPolicy = boolean | ((request: DeviceApprovalRequest) => boolean);

export type DeviceConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error';

/** Result of one command executed on a device. */
export interface DeviceCommandResult extends CommandExecutionResult {
  command: string;
  durationMs: number;
}

/** One entry from a remote directory listing. */
export interface DeviceFileEntry {
  name: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
  sizeBytes?: number;
  mtimeMs?: number;
}

/** Static identity + system facts about a device, from one observation probe. */
export interface DeviceInfoSnapshot {
  deviceId: string;
  kind: DeviceKind;
  connectedAt: number;
  sysname?: string;
  hostname?: string;
  kernel?: string;
  arch?: string;
  osPrettyName?: string;
  cpuModel?: string;
  /** Board hardware line (RDK boards expose this in /proc/cpuinfo). */
  hardware?: string;
  /** `/proc/device-tree/model` when that file is readable. */
  boardModel?: string;
  cpuCores?: number;
  memTotalBytes?: number;
  memAvailableBytes?: number;
  uptimeSeconds?: number;
  loadavg?: [number, number, number];
}

export interface DeviceProcessSnapshot {
  pid: number;
  user?: string;
  cpuPercent?: number;
  memPercent?: number;
  rssKb?: number;
  command: string;
}

export interface DeviceProcessListSnapshot {
  deviceId: string;
  collectedAt: number;
  processes: DeviceProcessSnapshot[];
  /** True when the device `ps` did not support the column format we asked for. */
  psUnsupported?: boolean;
}

export interface DeviceDiskUsage {
  filesystem: string;
  mount: string;
  totalBytes?: number;
  availableBytes?: number;
  usedPercent?: number;
}

export interface DeviceResourceSnapshot {
  deviceId: string;
  collectedAt: number;
  memTotalBytes?: number;
  memAvailableBytes?: number;
  loadavg?: [number, number, number];
  disks: DeviceDiskUsage[];
}

export interface DeviceThermalZone {
  zone: string;
  label?: string;
  celsius: number;
}

export interface DeviceTemperatureSnapshot {
  deviceId: string;
  collectedAt: number;
  zones: DeviceThermalZone[];
}

/** Live state of one managed device connection (for /doctor, registries). */
export interface DeviceConnectionSnapshot {
  target: DeviceTarget;
  status: DeviceConnectionStatus;
  connectedAt?: number;
  lastActiveAt?: number;
  execCount: number;
  lastError?: string;
}

export type DeviceConnectionEvent = 'connected' | 'disconnected' | 'error' | 'reconnecting';

/**
 * The device connection port. Implementations (SSH today) provide command
 * execution and file transfer; observation snapshots build on top of it.
 */
export interface DeviceConnection {
  readonly target: DeviceTarget;
  readonly status: DeviceConnectionStatus;
  exec(command: string, options?: DeviceExecOptions): Promise<DeviceCommandResult>;
  /**
   * Run `command` inside one long-lived shell for this connection. `cd`, `export`
   * and `source` carry over between calls, so a ROS overlay is sourced once per
   * session instead of once per command. Implementations without a shell fall
   * back to {@link exec}; the result is the same shape with merged output.
   */
  execPersistent?(command: string, options?: DeviceExecOptions): Promise<DeviceCommandResult>;
  readFile(remotePath: string, options?: DeviceReadFileOptions): Promise<string>;
  writeFile(remotePath: string, options: DeviceWriteFileOptions): Promise<void>;
  listDir(remotePath: string): Promise<DeviceFileEntry[]>;
  disconnect(): Promise<void>;
}

export interface DeviceExecOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface DeviceReadFileOptions {
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface DeviceWriteFileOptions {
  /** Inline content to write. */
  content?: string | Uint8Array;
  /** Local file to upload (faster path for artifacts). */
  localPath?: string;
  /** Unix permission bits, e.g. 0o755. */
  mode?: number;
  signal?: AbortSignal;
}

/**
 * Fleet MVP (v0.25) — one device's slot in a read-only fan-out. `status`
 * distinguishes a real result from a per-device failure so one unreachable
 * device can never erase the others; `endpoint` is the loggable
 * `user@host:port` identity (never a secret).
 */
export interface FleetDeviceResult<T> {
  deviceId: string;
  endpoint: string;
  status: 'pass' | 'fail';
  result?: T;
  error?: string;
}

/** Aggregate of a read-only fleet run: `selector` echoes the resolved ids in
 *  order; `outcome` is the three-state verdict (see {@link FleetOutcome}). */
export interface FleetResult<T> {
  selector: string[];
  outcome: FleetOutcome;
  results: FleetDeviceResult<T>[];
}

export type FleetOutcome = 'all-pass' | 'partial' | 'all-fail';
