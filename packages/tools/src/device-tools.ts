import type { Tool } from '@rdk-moss/core/tools/tool-types.js';
import { EXEC_DEFAULT_TIMEOUT_MS } from './tool-helpers.js';
import {
  DEVICE_CREDENTIAL_RULE,
  DEVICE_PROBE_FIRST,
} from '@rdk-moss/device/device-probe-prompt.js';

function legacyProbe(
  name: string,
  description: string,
  execute: Tool['execute'],
  leanDescription?: string
): Tool {
  return {
    name,
    description,
    execute,
    metadata: {
      ...(leanDescription ? { leanDescription } : {}),
      hiddenFromModel: true,
      classification: { discovery: true },
      sideEffectClass: 'readonly',
      transientRetry: true,
    },
    inputSchema: { type: 'object', properties: {} },
  };
}

const DEVICE_TOOLS_DESCRIPTION_NOTE =
  'The device target comes from MOSS_DEVICE_HOST/PORT/USER/KIND plus MOSS_DEVICE_PASSWORD or MOSS_DEVICE_KEY (env / .env). ' +
  DEVICE_CREDENTIAL_RULE;
export const deviceInfoTool = legacyProbe(
  'device_info',
  'Connect to the configured device (RDK board or Linux host) and report identity + system facts: hostname, OS, kernel, arch, CPU, memory, uptime, load. Also serves as the connectivity probe — call this first when the user asks about the board or device.\n' +
    DEVICE_PROBE_FIRST +
    '\n' +
    DEVICE_TOOLS_DESCRIPTION_NOTE,
  async (...args) => (await import('./device-actions.js')).deviceInfo(...args)
);

export const deviceExecTool: Tool = {
  name: 'device_exec',
  description:
    'Execute a shell command on the configured remote device (RDK board / Linux host) over SSH and return stdout + stderr with the exit code. Use for device-side work: builds, service control, diagnostics, ROS commands.\n' +
    '- By default the command runs in ONE persistent shell per device: `cd`, `export` and `source` persist across calls, with ROS initialization only for configured boards. Pass persistent=false for a one-shot process.\n' +
    '- Prefer one focused command per call; prefer the read-only device_* tools for standard observation (info/processes/resources/temperature/files).\n' +
    '- Destructive or lockout-risk commands (reboot/shutdown, flashing, rm of system paths, writes to /boot or /etc, network changes, package removal, systemctl stop/disable/mask, ssh or account edits) stay gated even in full mode until the user confirms or opts into device trust.\n' +
    '- Start long-running/background processes with ALL fds redirected or the SSH channel hangs until the timeout: `nohup CMD > run.log 2>&1 < /dev/null & echo $! > run.pid; sleep 1; cat run.log`. Never bare `CMD &`. To stop one: `kill \"$(cat run.pid)\"`. A grep in a pipeline exiting 1 (no match) is NOT a failure — add `|| true` when you chain commands.\n' +
    DEVICE_TOOLS_DESCRIPTION_NOTE,
  metadata: {
    leanDescription:
      'Run a shell command on the device (persistent shell); destructive ones gated. Not for observation.',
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
  execute: async (...args) => (await import('./device-actions.js')).deviceExec(...args),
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
  execute: async (...args) => (await import('./device-actions.js')).deviceFileRead(...args),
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
  execute: async (...args) => (await import('./device-actions.js')).deviceFileList(...args),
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
  execute: async (...args) => (await import('./device-actions.js')).deviceFileWrite(...args),
};
export const deviceProcessesTool = legacyProbe(
  'device_processes',
  'List the top processes on the configured device (pid, user, CPU%, MEM%, RSS, command), sorted by CPU.\n' +
    DEVICE_TOOLS_DESCRIPTION_NOTE,
  async (...args) => (await import('./device-actions.js')).deviceProcesses(...args)
);
export const deviceResourcesTool = legacyProbe(
  'device_resources',
  'Report memory, load average, and per-mount disk usage on the configured device.\n' +
    DEVICE_TOOLS_DESCRIPTION_NOTE,
  async (...args) => (await import('./device-actions.js')).deviceResources(...args)
);
export const deviceTemperatureTool = legacyProbe(
  'device_temperature',
  'Read thermal zones (°C) from /sys/class/thermal on the configured device — the first check when diagnosing throttling or stability issues.\n' +
    DEVICE_TOOLS_DESCRIPTION_NOTE,
  async (...args) => (await import('./device-actions.js')).deviceTemperature(...args)
);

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
  execute: async (...args) => (await import('./device-actions.js')).deviceDeploy(...args),
};
export const deviceRoboticsStatusTool = legacyProbe(
  'device_robotics_status',
  'Detect the robotics stack on the configured device: TROS (/opt/tros, D-Robotics RDK) or upstream ROS2 (/opt/ros/<distro>) installations, the ros2 binary path, TROS version, and hbm presence. Call this before any ROS work — on a plain Linux host it reports "none detected" so you do not chase missing tools.\n' +
    'ROS commands themselves run through device_exec after verifying and sourcing <installation>/setup.bash (for example, `test -f /opt/tros/setup.bash && source /opt/tros/setup.bash`). If that file is absent, check the TROS manual and cite its page URL.\n' +
    DEVICE_TOOLS_DESCRIPTION_NOTE,
  async (...args) => (await import('./device-actions.js')).deviceRoboticsStatus(...args),
  'Detect the device TROS/ROS2 stack before ROS work. Not for general facts (device_probe).'
);
export const deviceNetworkTool = legacyProbe(
  'device_network',
  'Report the network state of the configured device: interfaces with link state, global addresses (inet/inet6), and the default route. First stop when diagnosing connectivity to a robot.\n' +
    DEVICE_TOOLS_DESCRIPTION_NOTE,
  async (...args) => (await import('./device-actions.js')).deviceNetwork(...args)
);
export const deviceCamerasTool = legacyProbe(
  'device_cameras',
  'Enumerate v4l2 camera devices on the configured device (/sys/class/video4linux names + /dev/video* nodes). On RDK boards sensor names appear here — use before any camera/pipeline debugging.\n' +
    DEVICE_TOOLS_DESCRIPTION_NOTE,
  async (...args) => (await import('./device-actions.js')).deviceCameras(...args)
);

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
        description: 'Override the default exclusions with segment names or *.ext.',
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
  execute: async (...args) => (await import('./device-actions.js')).deviceSync(...args),
};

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
