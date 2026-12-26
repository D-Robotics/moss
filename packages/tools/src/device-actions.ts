import { randomUUID } from 'node:crypto';
import type { DeploymentRecord } from '@rdk-moss/contracts/deployment.js';
import { runProcess } from '@rdk-moss/foundation/utils/run-process.js';
import { safeChildEnv } from '@rdk-moss/foundation/utils/safe-child-env.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DeviceConnection, DeviceTarget } from '@rdk-moss/contracts/device.js';
import { errorMessage, MossError } from '@rdk-moss/foundation/errors.js';
import { classifyDeviceOperation } from '@rdk-moss/foundation/safety/device-risk.js';
import { permitDeviceOperation } from '@rdk-moss/foundation/safety/device-trust.js';
import { tokenize } from '@rdk-moss/foundation/safety/shell-write-detect.js';
import type { Tool, ToolContext } from '@rdk-moss/core/tools/tool-types.js';
import { getDeviceConnection } from '@rdk-moss/device/device-registry.js';
import {
  appendDeploymentRecord,
  listDeploymentRecords,
  formatDeploymentRecord,
  runDeployment,
} from '@rdk-moss/device/deployment.js';
import {
  deviceTargetKey,
  formatDeviceTarget,
  missingTargetHelp,
  resolveDefaultDeviceTarget,
} from '@rdk-moss/device/device-target.js';
import {
  DEFAULT_SYNC_EXCLUDES,
  formatBytes,
  formatSyncPlan,
  listLocalWorkspaceFiles,
  inspectWorkspace,
  checkedSyncCommand,
  workspaceVersion,
  DEFAULT_MAX_FILE_BYTES,
  planWorkspaceSync,
  shellQuote as syncShellQuote,
} from '@rdk-moss/device/workspace-sync.js';
import {
  INFO_PROBE_SCRIPT,
  PROCESSES_PROBE_SCRIPT,
  RESOURCES_PROBE_SCRIPT,
  ROBOTICS_PROBE_SCRIPT,
  TEMPERATURE_PROBE_SCRIPT,
  NETWORK_PROBE_SCRIPT,
  CAMERAS_PROBE_SCRIPT,
  formatInfoSnapshot,
  formatProcessList,
  formatResourceSnapshot,
  formatRoboticsSnapshot,
  formatTemperatureSnapshot,
  formatNetworkSnapshot,
  formatCamerasSnapshot,
  parseInfoProbe,
  parseProcessesProbe,
  parseResourcesProbe,
  parseRoboticsProbe,
  parseTemperatureProbe,
  parseNetworkProbe,
  parseCamerasProbe,
} from '@rdk-moss/device/observation.js';
import { EXEC_DEFAULT_TIMEOUT_MS, looksBinary, safePath } from './tool-helpers.js';
import { createDeviceExecutionAdapter, formatCommandResult } from './execution-adapter.js';
import { tryAppendTaskEvent } from '@rdk-moss/core/task/task-store.js';
import { evidenceTask, recordDeviceMeasurement } from './evidence-tools.js';

// Track the transport call itself: deployment and sync may catch and format
// connection errors before the executor sees them. Do not wrap observations.
function mutationConnection(conn: DeviceConnection, ctx: ToolContext): DeviceConnection {
  const unknown = ctx.reportUnknownMutation;
  if (!unknown) return conn;
  const failed = (error: unknown): never => {
    if (!(error instanceof MossError && error.context?.deviceDispatch === 'not_started')) unknown();
    throw error;
  };
  const command =
    (exec: DeviceConnection['exec']): DeviceConnection['exec'] =>
    async (...args) => {
      try {
        const result = await exec.apply(conn, args);
        if (result.timedOut || result.exitCode === null) unknown();
        return result;
      } catch (error) {
        return failed(error);
      }
    };
  return {
    get target() {
      return conn.target;
    },
    get status() {
      return conn.status;
    },
    exec: command(conn.exec),
    ...(conn.execPersistent ? { execPersistent: command(conn.execPersistent) } : {}),
    async writeFile(...args) {
      try {
        await conn.writeFile(...args);
      } catch (error) {
        return failed(error);
      }
    },
    readFile: (...args) => conn.readFile(...args),
    listDir: (...args) => conn.listDir(...args),
    disconnect: (...args) => conn.disconnect(...args),
  };
}

interface ResolvedDevice {
  conn: DeviceConnection;
  target: DeviceTarget;
  endpoint: string;
}

/**
 * Resolve the device target and ensure a live connection. Failures return
 * tool-result strings (prefix `Error:`) so failure gates see them — the same
 * convention as the exec tool. A host resolver on the context owns the answer,
 * `null` included: no caller may fall through to the process-wide target. A
 * host connection factory on the context owns the transport for whichever
 * target was answered; only without one does moss build the SSH connection.
 */
async function connectDefaultDevice(
  toolName: string,
  ctx: Pick<ToolContext, 'workspaceDir'> &
    Partial<
      Pick<ToolContext, 'deviceTargetResolver' | 'deviceConnectionFactory' | 'reportExecutionFacts'>
    >
): Promise<ResolvedDevice | string> {
  const resolver = ctx.deviceTargetResolver;
  const factory = ctx.deviceConnectionFactory;
  try {
    const target = resolver
      ? await resolver({ toolName, workspaceDir: ctx.workspaceDir })
      : resolveDefaultDeviceTarget();
    if (!target) return missingTargetHelp(toolName);
    const conn = factory
      ? await factory(target, { toolName, workspaceDir: ctx.workspaceDir })
      : await getDeviceConnection(target);
    if (
      conn.target.deviceId !== target.deviceId ||
      deviceTargetKey(conn.target) !== deviceTargetKey(target)
    )
      return 'Error: connection does not match the requested device.';
    ctx.reportExecutionFacts?.({ target: target.deviceId });
    return { conn, target, endpoint: formatDeviceTarget(target) };
  } catch (err) {
    return `Error: ${toolName}: ${errorMessage(err)}`;
  }
}

function deviceConnectionDown(toolName: string, endpoint: string, err: unknown): string {
  return (
    `Error: ${toolName}: device ${endpoint} connection failed: ${errorMessage(err)}\n` +
    `(hint: the connection may have dropped; retrying reconnects automatically)`
  );
}

export const deviceExec: Tool['execute'] = async (input, ctx) => {
  const resolved = await connectDefaultDevice('device_exec', ctx);
  if (typeof resolved === 'string') return resolved;
  const command = String(input.command ?? '');
  if (!command.trim()) {
    return 'Error: device_exec needs a command. Nothing ran on the device — pass the shell command to execute.';
  }
  const classification = classifyDeviceOperation({
    toolName: 'device_exec',
    sideEffect: 'device_mutation',
    command,
    remoteUser: resolved.target.user,
  });
  if (
    classification &&
    !permitDeviceOperation(
      classification,
      'device_exec',
      process.env,
      ctx.toolCallId,
      ctx.deviceApprovalPolicy
    )
  ) {
    return `Command blocked: ${classification.reason}`;
  }
  // A non-positive SSH timeout means no deadline.
  let timeoutMs = Number(input.timeout_ms);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) timeoutMs = EXEC_DEFAULT_TIMEOUT_MS;
  const conn = resolved.conn;
  const metric = String(input.metric ?? '').trim();
  const deviceId = conn.target.deviceId;
  const targetKey = deviceTargetKey(conn.target);
  const task = await evidenceTask(ctx, input.task_id, deviceId);
  if (typeof task === 'string') return task;
  const criterion = task?.acceptanceCriteria.find(
    (c) => c.metric === metric && c.scope !== 'local'
  );
  if (metric && (ctx.taskContracts === 'deny' || !criterion || task?.targetDeviceId !== deviceId))
    return 'Error: device_exec: measurement requires a target task_id and a device metric.';
  const deployment = metric
    ? (await listDeploymentRecords(ctx.workspaceDir, Number.MAX_SAFE_INTEGER)).find(
        (d) => d.deviceId === deviceId
      )
    : undefined;
  if (deployment && deployment.status !== 'running' && deployment.status !== 'uploaded')
    return 'Error: device_exec: target deployment is not ready for measurements.';
  let result;
  try {
    if (
      deployment &&
      ((deployment.targetKey && deployment.targetKey !== targetKey) ||
        (deployment.taskId &&
          (deployment.taskId !== task?.taskId ||
            (deployment.taskRevision ?? 0) !== (task?.revision ?? 0))))
    )
      return 'Error: device_exec: deployment target or task revision mismatch.';
    const pipeline =
      metric &&
      tokenize(command).tokens.some((t) => t.kind === 'op' && (t.text === '|' || t.text === '|&'));
    const script = pipeline ? `(set -o pipefail && eval ${syncShellQuote(command)})` : command;
    if (deployment?.sync) await verifySyncedVersion(conn, deployment, ctx);
    const measured = await createDeviceExecutionAdapter(mutationConnection(conn, ctx), {
      persistent: !deployment?.sync && input.persistent !== false,
    }).execute({
      command: deployment?.sync
        ? `cd ${syncShellQuote(deployment.remotePath)} || exit 1\n${script}`
        : script,
      workspaceDir: ctx.workspaceDir,
      timeoutMs,
      ...(ctx.abortSignal ? { signal: ctx.abortSignal } : {}),
    });
    ctx.reportProcessExit?.(measured.exitCode, measured.timedOut);
    if (deployment?.sync) await verifySyncedVersion(conn, deployment, ctx);
    ctx.abortSignal?.throwIfAborted();
    if (conn.target.deviceId !== deviceId || deviceTargetKey(conn.target) !== targetKey) {
      ctx.markResultError?.();
      return 'Error: device_exec: device changed during measurement.';
    }
    if (deployment) ctx.reportExecutionFacts?.({ version: deployment.deploymentId });
    result = measured;
    return formatCommandResult(result, {
      command,
      workspaceDir: ctx.workspaceDir,
      device: true,
      timeoutMs,
    });
  } catch (err) {
    ctx.markResultError?.();
    return `Command failed (device ${resolved.endpoint}): ${errorMessage(err)}`;
  } finally {
    if (metric && task && criterion) {
      const observed = result?.stdout.trim();
      await recordDeviceMeasurement(ctx, {
        taskId: task.taskId,
        taskRevision: task.revision ?? 0,
        deviceId,
        metric,
        expected: criterion.expected,
        observed:
          observed && observed.length <= 80000 && !looksBinary(observed) ? observed : undefined,
        deviceExecution: {
          deploymentId: deployment?.deploymentId ?? null,
          exitCode: result?.exitCode ?? null,
          timedOut: result?.timedOut ?? false,
        },
        details: command,
      });
    }
  }
};

export const deviceFileRead: Tool['execute'] = async (input, ctx) => {
  const resolved = await connectDefaultDevice('device_file_read', ctx);
  if (typeof resolved === 'string') return resolved;
  const path = String(input.path ?? '');
  const readRisk = classifyDeviceOperation({
    toolName: 'device_file_read',
    path,
    remoteUser: resolved.target.user,
  });
  if (
    readRisk &&
    !permitDeviceOperation(
      readRisk,
      'device_file_read',
      process.env,
      ctx.toolCallId,
      ctx.deviceApprovalPolicy
    )
  ) {
    return `Command blocked: ${readRisk.reason}`;
  }
  try {
    const content = await resolved.conn.readFile(String(input.path ?? ''), {
      maxBytes: Number(input.max_bytes) || undefined,
    });
    if (!content) return '(empty file)';
    if (looksBinary(content)) {
      return `(binary file, ${content.length} chars — suppressed; inspect on the device with hexdump/xxd via device_exec)`;
    }
    return content;
  } catch (err) {
    return `Error: device_file_read ${input.path}: ${errorMessage(err)}`;
  }
};

export const deviceFileList: Tool['execute'] = async (input, ctx) => {
  const resolved = await connectDefaultDevice('device_file_list', ctx);
  if (typeof resolved === 'string') return resolved;
  try {
    const entries = await resolved.conn.listDir(String(input.path ?? ''));
    if (entries.length === 0) return '(empty directory)';
    const rows = entries.slice(0, 400).map((e) => {
      const suffix = e.type === 'dir' ? '/' : e.type === 'symlink' ? '@' : '';
      const size = e.type === 'file' && e.sizeBytes !== undefined ? ` (${e.sizeBytes}B)` : '';
      return `${e.name}${suffix}${size}`;
    });
    const note = entries.length > 400 ? `\n(${entries.length - 400} more entries omitted)` : '';
    return `${resolved.endpoint}:${input.path} — ${entries.length} entries\n${rows.join('\n')}${note}`;
  } catch (err) {
    return `Error: device_file_list ${input.path}: ${errorMessage(err)}`;
  }
};

export const deviceFileWrite: Tool['execute'] = async (input, ctx) => {
  const resolved = await connectDefaultDevice('device_file_write', ctx);
  if (typeof resolved === 'string') return resolved;
  const remotePath = String(input.path ?? '');
  const writeRisk = classifyDeviceOperation({
    toolName: 'device_file_write',
    sideEffect: 'device_mutation',
    path: remotePath,
    remoteUser: resolved.target.user,
  });
  if (
    writeRisk &&
    !permitDeviceOperation(
      writeRisk,
      'device_file_write',
      process.env,
      ctx.toolCallId,
      ctx.deviceApprovalPolicy
    )
  ) {
    return `Command blocked: ${writeRisk.reason}`;
  }
  let localAbs: string | undefined;
  if (input.content === undefined) {
    if (!input.local_path) {
      return 'Error: device_file_write requires content or local_path.';
    }
    try {
      localAbs = await safePath(String(input.local_path), ctx.workspaceDir, ctx.fileWriteRoots);
      await fs.access(localAbs);
    } catch (err) {
      return `Error: device_file_write local_path ${input.local_path}: ${errorMessage(err)}`;
    }
  }
  const mode =
    typeof input.mode === 'number' && Number.isInteger(input.mode) && input.mode > 0
      ? input.mode
      : undefined;
  try {
    // Invalidate before I/O: a lost connection can hide a completed write.
    const current = (await listDeploymentRecords(ctx.workspaceDir, Number.MAX_SAFE_INTEGER)).find(
      (d) => d.deviceId === resolved.target.deviceId
    );
    if (
      current?.sync &&
      (!path.posix.isAbsolute(remotePath) ||
        path.posix.normalize(remotePath).startsWith(current.remotePath + '/'))
    ) {
      await appendDeploymentRecord(ctx.workspaceDir, {
        ...current,
        deploymentId: 'invalidated_' + randomUUID(),
        status: 'stopped',
        startedAt: Date.now(),
        completedAt: Date.now(),
        error: 'Direct write to synced workspace. Sync again before measuring.',
      });
    }
    await mutationConnection(resolved.conn, ctx).writeFile(remotePath, {
      ...(input.content !== undefined ? { content: String(input.content) } : {}),
      ...(localAbs ? { localPath: localAbs } : {}),
      ...(mode !== undefined ? { mode } : {}),
    });
  } catch (err) {
    return `Error: device_file_write ${remotePath}: ${errorMessage(err)}`;
  }
  const source = localAbs
    ? `uploaded ${path.relative(ctx.workspaceDir, localAbs) || localAbs} (${(await fs.stat(localAbs)).size} bytes)`
    : `wrote ${String(input.content ?? '').length} chars`;
  return `Wrote ${remotePath} on ${resolved.endpoint} — ${source}.`;
};

export const deviceDeploy: Tool['execute'] = async (input, ctx) => {
  const resolved = await connectDefaultDevice('device_deploy', ctx);
  if (typeof resolved === 'string') return resolved;
  let artifactAbs: string;
  try {
    artifactAbs = await safePath(
      String(input.artifact_path ?? ''),
      ctx.workspaceDir,
      ctx.fileWriteRoots
    );
    await fs.access(artifactAbs);
  } catch (err) {
    return `Error: device_deploy artifact_path ${input.artifact_path}: ${errorMessage(err)}`;
  }
  const remotePath = String(input.remote_path ?? '');
  const deployRisk = classifyDeviceOperation({
    toolName: 'device_deploy',
    sideEffect: 'device_mutation',
    remotePath,
    startCommand: input.start_command ? String(input.start_command) : undefined,
    healthCommand: input.health_command ? String(input.health_command) : undefined,
    remoteUser: resolved.target.user,
  });
  if (
    deployRisk &&
    !permitDeviceOperation(
      deployRisk,
      'device_deploy',
      process.env,
      ctx.toolCallId,
      ctx.deviceApprovalPolicy
    )
  ) {
    return `Command blocked: ${deployRisk.reason}`;
  }
  const task = await evidenceTask(ctx, input.task_id, resolved.conn.target.deviceId);
  if (typeof task === 'string') return task;
  const record = await runDeployment(
    mutationConnection(resolved.conn, ctx),
    {
      artifactPath: artifactAbs,
      remotePath: String(input.remote_path ?? ''),
      ...(input.executable === true ? { executable: true } : {}),
      ...(input.start_command ? { startCommand: String(input.start_command) } : {}),
      ...(input.health_command ? { healthCommand: String(input.health_command) } : {}),
      ...(input.health_expect ? { healthExpect: String(input.health_expect) } : {}),
      ...(input.timeout_ms ? { timeoutMs: Number(input.timeout_ms) } : {}),
    },
    {
      ...(ctx.abortSignal ? { signal: ctx.abortSignal } : {}),
      // Invalidate the previous measurements before the first remote side effect.
      onStart: async (pending) => {
        pending.targetKey = deviceTargetKey(resolved.target);
        if (task) {
          pending.taskId = task.taskId;
          pending.taskRevision = task.revision ?? 0;
        }
        await appendDeploymentRecord(ctx.workspaceDir, pending);
      },
    }
  );
  await appendDeploymentRecord(ctx.workspaceDir, record);
  if (record.taskId) {
    await tryAppendTaskEvent(ctx.workspaceDir, record.taskId, 'deployment_recorded', {
      deploymentId: record.deploymentId,
      deviceId: record.deviceId,
      remotePath: record.remotePath,
      status: record.status,
    }).catch(() => undefined);
  }
  const text = formatDeploymentRecord(record);
  return record.status === 'failed'
    ? `Error: device_deploy failed — see steps below.\n${text}`
    : text;
};

/** Remote paths a sync may write to: absolute, and deep enough that a mirror cannot hit a system root. */
function assertSyncRemoteDir(remoteDir: string): string | null {
  if (!remoteDir.startsWith('/')) {
    return `Error: device_sync remote_dir must be an absolute path on the device (got ${remoteDir}).`;
  }
  if (
    remoteDir.includes('\0') ||
    path.posix.normalize(remoteDir) !== remoteDir ||
    remoteDir.split('/').includes('..')
  )
    return 'Error: device_sync remote_dir must be a normalized absolute path.';
  const depth = remoteDir.split('/').filter(Boolean).length;
  if (depth < 2) {
    return `Error: device_sync refuses remote_dir=${remoteDir}: it must name a project directory at least two levels deep (e.g. /userdata/rdkstudio/projects/<id>), never a system root.`;
  }
  return null;
}

export const deviceSync: Tool['execute'] = async (input, ctx) => {
  // Validate the target before touching the network: a bad remote_dir is a
  // caller error, not a device error, and must not cost a connect round trip.
  const remoteDir = String(input.remote_dir ?? '')
    .trim()
    .replace(/(.+?)\/+$/, '$1');
  const dirError = assertSyncRemoteDir(remoteDir);
  if (dirError) return dirError;
  const resolved = await connectDefaultDevice('device_sync', ctx);
  if (typeof resolved === 'string') return resolved;
  let localAbs: string;
  try {
    localAbs = await safePath(String(input.local_dir ?? '.'), ctx.workspaceDir, ctx.fileWriteRoots);
    const stat = await fs.stat(localAbs);
    if (!stat.isDirectory()) {
      return `Error: device_sync local_dir ${input.local_dir} is not a directory.`;
    }
  } catch (err) {
    return `Error: device_sync local_dir ${input.local_dir}: ${errorMessage(err)}`;
  }
  const deleteRemoved = input.delete_removed === true;
  const risk = classifyDeviceOperation({
    toolName: 'device_sync',
    sideEffect: 'device_mutation',
    remotePath: remoteDir,
    remoteUser: resolved.target.user,
  });
  if (
    risk &&
    !permitDeviceOperation(
      risk,
      'device_sync',
      process.env,
      ctx.toolCallId,
      ctx.deviceApprovalPolicy
    )
  ) {
    return `Command blocked: ${risk.reason}`;
  }
  const excludes =
    Array.isArray(input.excludes) && input.excludes.length > 0
      ? (input.excludes as unknown[]).map((e) => String(e).trim()).filter(Boolean)
      : DEFAULT_SYNC_EXCLUDES;
  const maxFileBytes =
    Number.isFinite(Number(input.max_file_mb)) && Number(input.max_file_mb) > 0
      ? Number(input.max_file_mb) * 1024 * 1024
      : DEFAULT_MAX_FILE_BYTES;
  const { conn } = resolved;
  const task = await evidenceTask(ctx, input.task_id, conn.target.deviceId);
  if (typeof task === 'string') return task;
  const signal = ctx.abortSignal;
  const dry = input.dry_run === true;
  const record: DeploymentRecord = {
    deploymentId: 'sync_' + randomUUID(),
    deviceId: conn.target.deviceId,
    targetKey: deviceTargetKey(conn.target),
    artifactPath: localAbs,
    remotePath: remoteDir,
    status: 'pending',
    startedAt: Date.now(),
    steps: [],
    ...(task ? { taskId: task.taskId, taskRevision: task.revision ?? 0 } : {}),
  };
  if (!dry) await appendDeploymentRecord(ctx.workspaceDir, record);
  try {
    signal?.throwIfAborted();
    const local = await listLocalWorkspaceFiles(localAbs, excludes, maxFileBytes, signal);
    const remote = await inspectWorkspace(conn, remoteDir, local.files, signal);
    const plan = planWorkspaceSync({
      local: local.files,
      remote,
      excludes,
      deleteRemoved,
      maxFileBytes,
    });
    plan.excluded += local.excluded;
    const summary = formatSyncPlan(plan, { localDir: localAbs, remoteDir });
    const names = new Set(local.files.map((f) => f.rel));
    const stale = deleteRemoved ? 0 : remote.filter((f) => !names.has(f.rel)).length;
    if (dry)
      return `dry-run — nothing transferred.\n${summary}\n${describeSyncChanges(plan, stale)}`;
    if (plan.skippedLarge.length) throw new Error('Incomplete source set: ' + summary);
    record.sync = { version: workspaceVersion(local.files), maxFileBytes, excludes };
    let transferred = 0;
    if (plan.uploads.length) {
      transferred = await transferFiles(
        mutationConnection(conn, ctx),
        record,
        plan.uploads.map((f) => f.rel),
        signal
      );
      await verifySyncedVersion(conn, record, ctx);
    }
    if (plan.deletes.length) {
      // The NUL-framed listing rejects absolute paths and traversal segments.
      const targets = plan.deletes.map((rel) => syncShellQuote(remoteDir + '/' + rel));
      await checkedSyncCommand(
        mutationConnection(conn, ctx),
        `rm -f -- ${targets.join(' ')}`,
        signal
      );
      await verifySyncedVersion(conn, record, ctx, true);
    }
    if (
      conn.target.deviceId !== record.deviceId ||
      deviceTargetKey(conn.target) !== record.targetKey
    )
      throw new Error('Device changed during transfer');
    signal?.throwIfAborted();
    record.status = 'uploaded';
    return (
      `${summary}\ndeployment ${record.deploymentId}, version ${record.sync.version}, transferred ${transferred} bytes` +
      (stale ? `\n${stale} remote-only file(s) kept.` : '')
    );
  } catch (err) {
    record.status = 'failed';
    return `Error: device_sync unverified: ${errorMessage(err)}`;
  } finally {
    if (!dry) {
      record.completedAt = Date.now();
      await appendDeploymentRecord(ctx.workspaceDir, record);
    }
  }
};

async function transferFiles(
  conn: DeviceConnection,
  record: DeploymentRecord,
  files: string[],
  signal?: AbortSignal
) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'moss-device-sync-'));
  const tarPath = path.join(tmpDir, 'payload.tgz');
  const listPath = path.join(tmpDir, 'files.txt');
  const dir = syncShellQuote(record.remotePath);
  const remoteTar = `${record.remotePath}/.moss-${record.deploymentId}.tgz`;
  try {
    await fs.writeFile(listPath, files.join('\0') + '\0');
    await runProcess('tar', {
      args: ['--null', '-czf', tarPath, '-C', record.artifactPath, '-T', listPath],
      timeout: 120000,
      signal,
      env: safeChildEnv({ COPYFILE_DISABLE: '1' }),
    });
    await checkedSyncCommand(conn, `mkdir -p ${dir}`, signal);
    const { size } = await fs.stat(tarPath);
    await conn.writeFile(remoteTar, { localPath: tarPath, signal });
    const tar = syncShellQuote(remoteTar);
    await checkedSyncCommand(conn, `tar -xzf ${tar} -C ${dir} && rm -f -- ${tar}`, signal);
    return size;
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

async function verifySyncedVersion(
  conn: DeviceConnection,
  record: DeploymentRecord,
  ctx: ToolContext,
  deleteRemoved = false
) {
  const sync = record.sync;
  if (!sync || assertSyncRemoteDir(record.remotePath)) throw new Error('Invalid sync record');
  const local = await safePath(record.artifactPath, ctx.workspaceDir, ctx.fileWriteRoots);
  const { files } = await listLocalWorkspaceFiles(
    local,
    sync.excludes,
    sync.maxFileBytes,
    ctx.abortSignal
  );
  if (workspaceVersion(files) !== sync.version)
    throw new Error('Local source changed. Sync again.');
  const remote = await inspectWorkspace(conn, record.remotePath, files, ctx.abortSignal);
  const plan = planWorkspaceSync({ ...sync, local: files, remote, deleteRemoved });
  if (plan.uploads.length || plan.deletes.length || plan.skippedLarge.length)
    throw new Error('Device content mismatch. Sync again.');
}

function describeSyncChanges(
  plan: { uploads: { rel: string; sizeBytes: number }[]; deletes: string[] },
  staleKept: number
): string {
  const lines: string[] = [];
  if (plan.uploads.length) {
    lines.push(
      `would upload (${plan.uploads.length}): ${plan.uploads
        .slice(0, 40)
        .map((f) => `${f.rel} (${formatBytes(f.sizeBytes)})`)
        .join(', ')}${plan.uploads.length > 40 ? ', …' : ''}`
    );
  }
  if (plan.deletes.length)
    lines.push(`would delete (${plan.deletes.length}): ${plan.deletes.slice(0, 20).join(', ')}`);
  if (staleKept > 0)
    lines.push(
      `${staleKept} remote file(s) exist only on the device and would be kept (delete_removed=false).`
    );
  return lines.join('\n');
}

function observation(
  name: string,
  script: string,
  render: (stdout: string, target: DeviceTarget, endpoint: string) => string
): Tool['execute'] {
  return async (_input, ctx) => {
    const resolved = await connectDefaultDevice(name, ctx);
    if (typeof resolved === 'string') return resolved;
    const { conn, target, endpoint } = resolved;
    try {
      const result = await conn.exec(script, {
        timeoutMs: name === 'device_info' ? 30_000 : 20_000,
        signal: ctx.abortSignal,
      });
      if (result.timedOut || result.exitCode !== 0 || ctx.abortSignal?.aborted)
        return `Error: ${name}: incomplete observation (${ctx.abortSignal?.aborted ? 'cancelled' : result.timedOut ? 'timeout' : 'exit ' + result.exitCode})`;
      return render(result.stdout, target, endpoint);
    } catch (err) {
      return deviceConnectionDown(name, endpoint, err);
    }
  };
}
export const deviceInfo = observation(
  'device_info',
  INFO_PROBE_SCRIPT,
  (stdout, target, endpoint) => formatInfoSnapshot(parseInfoProbe(stdout, target), endpoint)
);
export const deviceProcesses = observation(
  'device_processes',
  PROCESSES_PROBE_SCRIPT,
  (stdout, target, endpoint) =>
    formatProcessList(parseProcessesProbe(stdout, target.deviceId), endpoint)
);
export const deviceResources = observation(
  'device_resources',
  RESOURCES_PROBE_SCRIPT,
  (stdout, target, endpoint) =>
    formatResourceSnapshot(parseResourcesProbe(stdout, target.deviceId), endpoint)
);
export const deviceTemperature = observation(
  'device_temperature',
  TEMPERATURE_PROBE_SCRIPT,
  (stdout, target) => formatTemperatureSnapshot(parseTemperatureProbe(stdout, target.deviceId))
);
export const deviceRoboticsStatus = observation(
  'device_robotics_status',
  ROBOTICS_PROBE_SCRIPT,
  (stdout, target, endpoint) =>
    formatRoboticsSnapshot(parseRoboticsProbe(stdout, target.deviceId), endpoint)
);
export const deviceNetwork = observation(
  'device_network',
  NETWORK_PROBE_SCRIPT,
  (stdout, target, endpoint) =>
    formatNetworkSnapshot(parseNetworkProbe(stdout, target.deviceId), endpoint)
);
export const deviceCameras = observation(
  'device_cameras',
  CAMERAS_PROBE_SCRIPT,
  (stdout, target, endpoint) =>
    formatCamerasSnapshot(parseCamerasProbe(stdout, target.deviceId), endpoint)
);
