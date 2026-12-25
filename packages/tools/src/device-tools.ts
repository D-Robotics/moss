import { randomUUID } from 'node:crypto';
import type { DeploymentRecord } from '@rdk-moss/contracts/deployment.js';
import { runProcess } from '@rdk-moss/foundation/utils/run-process.js';
import { safeChildEnv } from '@rdk-moss/foundation/utils/safe-child-env.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { DeviceConnection, DeviceTarget } from '@rdk-moss/contracts/device.js';

import { errorMessage } from '@rdk-moss/foundation/errors.js';
import { classifyDeviceOperation } from '@rdk-moss/foundation/safety/device-risk.js';
import { permitDeviceOperation } from '@rdk-moss/foundation/safety/device-trust.js';
import type { Tool, ToolContext } from '@rdk-moss/core/tools/tool-types.js';
import { getDeviceConnection } from '@rdk-moss/device/device-registry.js';
import {
  appendDeploymentRecord,
  listDeploymentRecords,
  formatDeploymentRecord,
  runDeployment,
} from '@rdk-moss/device/deployment.js';
import {
  DEVICE_CREDENTIAL_RULE,
  DEVICE_PROBE_FIRST,
} from '@rdk-moss/device/device-probe-prompt.js';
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
    Partial<Pick<ToolContext, 'deviceTargetResolver' | 'deviceConnectionFactory'>>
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

const DEVICE_TOOLS_DESCRIPTION_NOTE =
  'The device target comes from MOSS_DEVICE_HOST/PORT/USER/KIND plus MOSS_DEVICE_PASSWORD or MOSS_DEVICE_KEY (env / .env). ' +
  DEVICE_CREDENTIAL_RULE;

export const deviceInfoTool: Tool = {
  name: 'device_info',
  description:
    'Connect to the configured device (RDK board or Linux host) and report identity + system facts: hostname, OS, kernel, arch, CPU, memory, uptime, load. Also serves as the connectivity probe — call this first when the user asks about the board or device.\n' +
    DEVICE_PROBE_FIRST +
    '\n' +
    DEVICE_TOOLS_DESCRIPTION_NOTE,
  metadata: {
    hiddenFromModel: true,
    classification: { discovery: true },
    sideEffectClass: 'readonly',
    transientRetry: true,
  },
  inputSchema: {
    type: 'object',
    properties: {},
  },
  async execute(_input, ctx) {
    const resolved = await connectDefaultDevice('device_info', ctx);
    if (typeof resolved === 'string') return resolved;
    let stdout: string;
    try {
      const result = await resolved.conn.exec(INFO_PROBE_SCRIPT, { timeoutMs: 30_000 });
      stdout = result.stdout;
    } catch (err) {
      return deviceConnectionDown('device_info', resolved.endpoint, err);
    }
    const snapshot = parseInfoProbe(stdout, resolved.target);
    return formatInfoSnapshot(snapshot, resolved.endpoint);
  },
};

export const deviceExecTool: Tool = {
  name: 'device_exec',
  description:
    'Execute a shell command on the configured remote device (RDK board / Linux host) over SSH and return stdout + stderr with the exit code. Use for device-side work: builds, service control, diagnostics, ROS commands.\n' +
    '- By default the command runs in ONE persistent shell per device: `cd`, `export` and `source` persist across calls, and the TROS/ROS overlay is sourced automatically the first time a ROS command needs it (reported as `ROS_ENV_SOURCED`). Pass persistent=false for a one-shot process.\n' +
    '- Prefer one focused command per call; prefer the read-only device_* tools for standard observation (info/processes/resources/temperature/files).\n' +
    '- Destructive or lockout-risk commands (reboot/shutdown, flashing, rm of system paths, writes to /boot or /etc, network changes, package removal, systemctl stop/disable/mask, ssh or account edits) stay gated even in full mode until the user confirms or opts into device trust.\n' +
    '- Start long-running/background processes with ALL fds redirected or the SSH channel hangs until the timeout: `nohup CMD > run.log 2>&1 < /dev/null & echo $! > run.pid; sleep 1; cat run.log`. Never bare `CMD &`. To stop one: `kill \"$(cat run.pid)\"`. A grep in a pipeline exiting 1 (no match) is NOT a failure — add `|| true` when you chain commands.\n' +
    DEVICE_TOOLS_DESCRIPTION_NOTE,
  metadata: {
    leanDescription:
      'Run a shell command on the device (persistent shell, ROS auto-sourced); destructive ones gated. Not for observation.',
    // Not `discovery`: this is a mutation-capable tool, and the discovery
    // failure limit (2) is too tight for device work where a pipeline grep
    // exiting 1 is routine. The read-only device probes keep discovery.
    classification: { execLike: true },
    maxResultTokens: 6_000,
    truncationHint: 'output was cut — narrow the remote command to the slice you need',
    sideEffectClass: 'device_mutation',
    planMode: 'requires_user_confirmation',
    permissionBoundary:
      'Host enforces the device safety policy via AgentHooks.onBeforeToolExec. Read-only and reversible mutations run in full mode; the destructive tier requires confirmation or an explicit trust grant (MOSS_DEVICE_TRUST, --trust-device, permissions.deviceTrust, trustedDevices, or an allow rule).',
  },
  inputSchema: {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Shell command to execute on the device' },
      task_id: { type: 'string', description: 'Task to measure on its target device.' },
      metric: {
        type: 'string',
        description:
          'With task_id, record stdout as the value of this device criterion. Use a command printing just the measurement.',
      },
      persistent: {
        type: 'boolean',
        description:
          'Run inside the per-device persistent shell (default true). false = fresh one-shot process.',
      },
      timeout_ms: {
        type: 'number',
        description: `Timeout in ms (default ${EXEC_DEFAULT_TIMEOUT_MS}).`,
      },
      reason: {
        type: 'string',
        description:
          'One line on why this device mutation is needed for the task (shown to the user in the approval prompt)',
      },
    },
    required: ['command'],
  },
  async execute(input, ctx) {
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
    const requestedTimeout = Number(input.timeout_ms);
    // A non-positive value would reach the SSH exec as "no deadline"; treat it
    // as the caller forgetting to pass one instead.
    const timeoutMs =
      Number.isFinite(requestedTimeout) && requestedTimeout > 0
        ? requestedTimeout
        : EXEC_DEFAULT_TIMEOUT_MS;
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
      if (deployment?.sync) await verifySyncedVersion(conn, deployment, ctx);
      const measured = await createDeviceExecutionAdapter(conn, {
        persistent: !deployment?.sync && input.persistent !== false,
      }).execute({
        command: deployment?.sync
          ? `cd ${syncShellQuote(deployment.remotePath)} || exit 1\n${command}`
          : command,
        workspaceDir: ctx.workspaceDir,
        timeoutMs,
        ...(ctx.abortSignal ? { signal: ctx.abortSignal } : {}),
      });
      if (deployment?.sync) await verifySyncedVersion(conn, deployment, ctx);
      ctx.abortSignal?.throwIfAborted();
      if (conn.target.deviceId !== deviceId || deviceTargetKey(conn.target) !== targetKey) {
        return 'Error: device_exec: device changed during measurement.';
      }
      result = measured;
      return formatCommandResult(result, {
        command,
        workspaceDir: ctx.workspaceDir,
        device: true,
        timeoutMs,
      });
    } catch (err) {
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
  },
};

export const deviceFileReadTool: Tool = {
  name: 'device_file_read',
  description:
    'Read a text file from the configured device over SFTP. Returns the file content (use device_exec for binaries or huge files).\n' +
    DEVICE_TOOLS_DESCRIPTION_NOTE,
  metadata: {
    leanDescription:
      'Read a text file from the device over SFTP; device_exec for binaries. Not for local files.',
    classification: { singleCallExempt: true, discovery: true },
    maxResultTokens: 10_000,
    truncationHint: 'the dropped region is not in context — page it with offset/limit',
    sideEffectClass: 'readonly',
    transientRetry: true,
  },
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute path on the device' },
      max_bytes: {
        type: 'number',
        description: 'Read cap in bytes (default 262144).',
      },
    },
    required: ['path'],
  },
  async execute(input, ctx) {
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
  },
};

export const deviceFileListTool: Tool = {
  name: 'device_file_list',
  description:
    'List one directory on the configured device over SFTP (names, types, sizes).\n' +
    DEVICE_TOOLS_DESCRIPTION_NOTE,
  metadata: {
    leanDescription:
      'List a directory on the device over SFTP. Not for local directories (list_directory).',
    classification: { singleCallExempt: true, discovery: true },
    sideEffectClass: 'readonly',
    transientRetry: true,
  },
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute directory path on the device' },
    },
    required: ['path'],
  },
  async execute(input, ctx) {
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
  },
};

export const deviceFileWriteTool: Tool = {
  name: 'device_file_write',
  description:
    'Write a file on the configured device over SFTP — either inline content or by uploading a local workspace file (artifact deploy). Parent directories must already exist (create them with device_exec mkdir -p first).\n' +
    DEVICE_TOOLS_DESCRIPTION_NOTE,
  metadata: {
    leanDescription:
      'Write a file on the device over SFTP (parents must exist). Not for local files (write_file).',
    sideEffectClass: 'device_mutation',
    planMode: 'requires_user_confirmation',
    permissionBoundary:
      'Host must enforce approval via AgentHooks.onBeforeToolExec (device_mutation class).',
  },
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute destination path on the device' },
      content: {
        type: 'string',
        description: 'Text content to write (omit when using local_path)',
      },
      local_path: {
        type: 'string',
        description: 'Workspace-relative (or in-workspace absolute) local file to upload',
      },
      reason: {
        type: 'string',
        description:
          'One line on why this device file change is needed for the task (shown to the user in the approval prompt)',
      },
      mode: {
        type: 'number',
        description: 'Unix permission bits as a decimal (e.g. 493 = 0o755).',
      },
    },
    required: ['path'],
  },
  async execute(input, ctx) {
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
      await resolved.conn.writeFile(remotePath, {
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
  },
};

export const deviceProcessesTool: Tool = {
  name: 'device_processes',
  description:
    'List the top processes on the configured device (pid, user, CPU%, MEM%, RSS, command), sorted by CPU.\n' +
    DEVICE_TOOLS_DESCRIPTION_NOTE,
  metadata: {
    hiddenFromModel: true,
    classification: { discovery: true },
    sideEffectClass: 'readonly',
    transientRetry: true,
  },
  inputSchema: {
    type: 'object',
    properties: {},
  },
  async execute(_input, ctx) {
    const resolved = await connectDefaultDevice('device_processes', ctx);
    if (typeof resolved === 'string') return resolved;
    try {
      const result = await resolved.conn.exec(PROCESSES_PROBE_SCRIPT, { timeoutMs: 20_000 });
      return formatProcessList(
        parseProcessesProbe(result.stdout, resolved.target.deviceId),
        resolved.endpoint
      );
    } catch (err) {
      return deviceConnectionDown('device_processes', resolved.endpoint, err);
    }
  },
};

export const deviceResourcesTool: Tool = {
  name: 'device_resources',
  description:
    'Report memory, load average, and per-mount disk usage on the configured device.\n' +
    DEVICE_TOOLS_DESCRIPTION_NOTE,
  metadata: {
    hiddenFromModel: true,
    classification: { discovery: true },
    sideEffectClass: 'readonly',
    transientRetry: true,
  },
  inputSchema: {
    type: 'object',
    properties: {},
  },
  async execute(_input, ctx) {
    const resolved = await connectDefaultDevice('device_resources', ctx);
    if (typeof resolved === 'string') return resolved;
    try {
      const result = await resolved.conn.exec(RESOURCES_PROBE_SCRIPT, { timeoutMs: 20_000 });
      return formatResourceSnapshot(
        parseResourcesProbe(result.stdout, resolved.target.deviceId),
        resolved.endpoint
      );
    } catch (err) {
      return deviceConnectionDown('device_resources', resolved.endpoint, err);
    }
  },
};

export const deviceTemperatureTool: Tool = {
  name: 'device_temperature',
  description:
    'Read thermal zones (°C) from /sys/class/thermal on the configured device — the first check when diagnosing throttling or stability issues.\n' +
    DEVICE_TOOLS_DESCRIPTION_NOTE,
  metadata: {
    hiddenFromModel: true,
    classification: { discovery: true },
    sideEffectClass: 'readonly',
    transientRetry: true,
  },
  inputSchema: {
    type: 'object',
    properties: {},
  },
  async execute(_input, ctx) {
    const resolved = await connectDefaultDevice('device_temperature', ctx);
    if (typeof resolved === 'string') return resolved;
    try {
      const result = await resolved.conn.exec(TEMPERATURE_PROBE_SCRIPT, { timeoutMs: 20_000 });
      return formatTemperatureSnapshot(
        parseTemperatureProbe(result.stdout, resolved.target.deviceId)
      );
    } catch (err) {
      return deviceConnectionDown('device_temperature', resolved.endpoint, err);
    }
  },
};

export const deviceDeployTool: Tool = {
  name: 'device_deploy',
  description:
    'Deploy a workspace artifact to the configured device as one recorded lifecycle: mkdir → SFTP upload → (chmod +x) → (start command) → (health check). The full record is appended to .moss/deployments.jsonl — a deploy only reports success when every requested step passed (health check included).\n' +
    `- artifact_path must live inside the workspace.\n` +
    `- start_command: how to launch on the device (e.g. a systemd restart or nohup invocation). Omit for file-only deploys.\n` +
    `- health_command: device command proving the deployment is alive (exit 0 required); health_expect: optional regex its output must match.\n` +
    DEVICE_TOOLS_DESCRIPTION_NOTE,
  metadata: {
    leanDescription:
      'Deploy an artifact as one recorded lifecycle. Not for file-only copies (device_file_write).',
    sideEffectClass: 'device_mutation',
    planMode: 'requires_user_confirmation',
    permissionBoundary:
      'Host must enforce approval via AgentHooks.onBeforeToolExec (device_mutation class).',
  },
  inputSchema: {
    type: 'object',
    properties: {
      artifact_path: { type: 'string', description: 'Workspace-relative artifact path to deploy' },
      remote_path: { type: 'string', description: 'Absolute destination path on the device' },
      executable: { type: 'boolean', description: 'chmod +x the artifact on the device' },
      start_command: {
        type: 'string',
        description: 'Device command that starts the artifact (optional)',
      },
      health_command: {
        type: 'string',
        description: 'Device command proving the deployment is alive (optional)',
      },
      health_expect: {
        type: 'string',
        description: 'Regex the health command output must match (optional)',
      },
      task_id: {
        type: 'string',
        description: 'Task this deployment belongs to (default: bound task)',
      },
      reason: {
        type: 'string',
        description:
          'One line on why this deployment is needed for the task (shown to the user in the approval prompt)',
      },
      timeout_ms: { type: 'number', description: 'Per-step timeout in ms (default 60000)' },
    },
    required: ['artifact_path', 'remote_path'],
  },
  async execute(input, ctx) {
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
      resolved.conn,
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
  },
};

export const deviceRoboticsStatusTool: Tool = {
  name: 'device_robotics_status',
  description:
    'Detect the robotics stack on the configured device: TROS (/opt/tros, D-Robotics RDK) or upstream ROS2 (/opt/ros/<distro>) installations, the ros2 binary path, TROS version, and hbm presence. Call this before any ROS work — on a plain Linux host it reports "none detected" so you do not chase missing tools.\n' +
    'ROS commands themselves run through device_exec after verifying and sourcing <installation>/setup.bash (for example, `test -f /opt/tros/setup.bash && source /opt/tros/setup.bash`). If that file is absent, check the TROS manual and cite its page URL.\n' +
    DEVICE_TOOLS_DESCRIPTION_NOTE,
  metadata: {
    leanDescription:
      'Detect the device TROS/ROS2 stack before ROS work. Not for general facts (device_probe).',
    hiddenFromModel: true,
    classification: { discovery: true },
    sideEffectClass: 'readonly',
    transientRetry: true,
  },
  inputSchema: {
    type: 'object',
    properties: {},
  },
  async execute(_input, ctx) {
    const resolved = await connectDefaultDevice('device_robotics_status', ctx);
    if (typeof resolved === 'string') return resolved;
    try {
      const result = await resolved.conn.exec(ROBOTICS_PROBE_SCRIPT, { timeoutMs: 20_000 });
      return formatRoboticsSnapshot(
        parseRoboticsProbe(result.stdout, resolved.target.deviceId),
        resolved.endpoint
      );
    } catch (err) {
      return deviceConnectionDown('device_robotics_status', resolved.endpoint, err);
    }
  },
};

export const deviceNetworkTool: Tool = {
  name: 'device_network',
  description:
    'Report the network state of the configured device: interfaces with link state, global addresses (inet/inet6), and the default route. First stop when diagnosing connectivity to a robot.\n' +
    DEVICE_TOOLS_DESCRIPTION_NOTE,
  metadata: {
    hiddenFromModel: true,
    classification: { discovery: true },
    sideEffectClass: 'readonly',
    transientRetry: true,
  },
  inputSchema: {
    type: 'object',
    properties: {},
  },
  async execute(_input, ctx) {
    const resolved = await connectDefaultDevice('device_network', ctx);
    if (typeof resolved === 'string') return resolved;
    try {
      const result = await resolved.conn.exec(NETWORK_PROBE_SCRIPT, { timeoutMs: 20_000 });
      return formatNetworkSnapshot(
        parseNetworkProbe(result.stdout, resolved.target.deviceId),
        resolved.endpoint
      );
    } catch (err) {
      return deviceConnectionDown('device_network', resolved.endpoint, err);
    }
  },
};

export const deviceCamerasTool: Tool = {
  name: 'device_cameras',
  description:
    'Enumerate v4l2 camera devices on the configured device (/sys/class/video4linux names + /dev/video* nodes). On RDK boards sensor names appear here — use before any camera/pipeline debugging.\n' +
    DEVICE_TOOLS_DESCRIPTION_NOTE,
  metadata: {
    hiddenFromModel: true,
    classification: { discovery: true },
    sideEffectClass: 'readonly',
    transientRetry: true,
  },
  inputSchema: {
    type: 'object',
    properties: {},
  },
  async execute(_input, ctx) {
    const resolved = await connectDefaultDevice('device_cameras', ctx);
    if (typeof resolved === 'string') return resolved;
    try {
      const result = await resolved.conn.exec(CAMERAS_PROBE_SCRIPT, { timeoutMs: 20_000 });
      return formatCamerasSnapshot(
        parseCamerasProbe(result.stdout, resolved.target.deviceId),
        resolved.endpoint
      );
    } catch (err) {
      return deviceConnectionDown('device_cameras', resolved.endpoint, err);
    }
  },
};

// One model-facing observation tool instead of seven empty-schema probes. The old
// names stay registered (subagent scopes, truncation budgets, old transcripts and
// SDK hosts reference them by name) but are no longer offered to the model.
const DEVICE_PROBES = {
  info: deviceInfoTool,
  processes: deviceProcessesTool,
  resources: deviceResourcesTool,
  temperature: deviceTemperatureTool,
  network: deviceNetworkTool,
  cameras: deviceCamerasTool,
  robotics_status: deviceRoboticsStatusTool,
} as const;

type DeviceProbeKind = keyof typeof DEVICE_PROBES;
const DEVICE_PROBE_KINDS = Object.keys(DEVICE_PROBES) as DeviceProbeKind[];

export const deviceProbeTool: Tool = {
  name: 'device_probe',
  description:
    'Read-only device observation over SSH. kind=info connects and reports identity/system facts (call this first); ' +
    'processes/resources/temperature/network/cameras/robotics_status return one structured snapshot each. ' +
    'Use these before device_exec for standard observation; they are readonly, parallel-safe and retried on transport errors.\n' +
    DEVICE_PROBE_FIRST +
    '\n' +
    DEVICE_TOOLS_DESCRIPTION_NOTE,
  metadata: {
    leanDescription:
      'Read-only device SSH observation (info/processes/resources/temperature/network/cameras); prefer over device_exec.',
    classification: { discovery: true, singleCallExempt: true },
    sideEffectClass: 'readonly',
    transientRetry: true,
    maxResultTokens: 6_000,
  },
  inputSchema: {
    type: 'object',
    properties: {
      kind: {
        type: 'string',
        enum: DEVICE_PROBE_KINDS,
        description: 'Which observation to read. info is the connectivity probe.',
      },
    },
    required: ['kind'],
  },
  async execute(input, ctx) {
    const kind = typeof input.kind === 'string' ? input.kind.trim() : '';
    if (!DEVICE_PROBE_KINDS.includes(kind as DeviceProbeKind)) {
      return `Error: device_probe kind must be one of ${DEVICE_PROBE_KINDS.join('|')}.`;
    }
    return DEVICE_PROBES[kind as DeviceProbeKind].execute({}, ctx);
  },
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

export const deviceSyncTool: Tool = {
  name: 'device_sync',
  description:
    'Sync the local workspace (or a sub-directory) to a directory on the device in one call — the way `rsync`/`torq deploy`/cargo-device do it, instead of uploading files one by one. ' +
    'Compares relative paths, sizes, executable bits and SHA-256, uploads only what changed through one tar stream, keeps executable bits, and (opt-in) deletes stale remote files. ' +
    'Build outputs, VCS data and caches (build/ install/ log/ .git/ node_modules/ __pycache__ …) are excluded by default. ' +
    'With a metric, device_exec verifies the synced version and runs in the synced directory in a fresh shell. ' +
    'Use it whenever the task is "deploy / push / run this project on the board", then run the board-side step with device_exec.\n' +
    DEVICE_TOOLS_DESCRIPTION_NOTE,
  metadata: {
    leanDescription:
      'Sync the workspace to a device directory in one call (changed files only). Not for single files.',
    classification: {},
    maxResultTokens: 4_000,
    sideEffectClass: 'device_mutation',
    planMode: 'requires_user_confirmation',
    permissionBoundary:
      'Host must enforce approval via AgentHooks.onBeforeToolExec (device_mutation class); remote_dir is always a project directory, never a system root.',
  },
  inputSchema: {
    type: 'object',
    properties: {
      task_id: { type: 'string', description: 'Task to bind to this sync.' },
      remote_dir: {
        type: 'string',
        description: 'Absolute destination directory on the device (project root on the board)',
      },
      local_dir: {
        type: 'string',
        description: 'Workspace-relative source directory (default: the workspace root)',
      },
      delete_removed: {
        type: 'boolean',
        description:
          'Also delete remote files that no longer exist locally (mirror). Default false.',
      },
      excludes: {
        type: 'array',
        items: { type: 'string' },
        description: `Replace the default exclude list (${DEFAULT_SYNC_EXCLUDES.slice(0, 6).join(', ')} …). Segment names or *.ext.`,
      },
      max_file_mb: {
        type: 'number',
        description: 'Skip files above this size and report them (default 64).',
      },
      dry_run: { type: 'boolean', description: 'Only report what would change; transfer nothing.' },
      reason: {
        type: 'string',
        description:
          'One line on why this sync is needed for the task (shown to the user in the approval prompt)',
      },
    },
    required: ['remote_dir'],
  },
  async execute(input, ctx) {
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
      localAbs = await safePath(
        String(input.local_dir ?? '.'),
        ctx.workspaceDir,
        ctx.fileWriteRoots
      );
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
          conn,
          record,
          plan.uploads.map((f) => f.rel),
          signal
        );
        await verifySyncedVersion(conn, record, ctx);
      }
      if (plan.deletes.length) {
        // The NUL-framed listing rejects absolute paths and traversal segments.
        const targets = plan.deletes.map((rel) => syncShellQuote(remoteDir + '/' + rel));
        await checkedSyncCommand(conn, `rm -f -- ${targets.join(' ')}`, signal);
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
  },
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

export const deviceTools: Tool[] = [
  deviceInfoTool,
  deviceExecTool,
  deviceSyncTool,
  deviceFileReadTool,
  deviceFileListTool,
  deviceFileWriteTool,
  deviceDeployTool,
  deviceProcessesTool,
  deviceResourcesTool,
  deviceTemperatureTool,
  deviceRoboticsStatusTool,
  deviceNetworkTool,
  deviceCamerasTool,
  deviceProbeTool,
];
