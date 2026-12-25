/**
 * When the built-in rdk-docs server is part of a session.
 *
 * Enabled for configured RDK targets or explicit docs configuration.
 * Opt out with MOSS_NO_RDK_DOCS=1 or `rdkDocs: false` (either
 * wins). A loaded mcp.json entry of the same name replaces the builtin. An
 * untrusted project entry is not loaded.
 */
import {
  DEFAULT_RDK_DOCS_MCP_PACKAGE,
  RDK_DOCS_SERVER_NAME,
  builtinRdkDocsServerConfig,
} from '@rdk-moss/core/mcp/rdk-docs.js';
import { isFolderTrusted } from '@rdk-moss/foundation/utils/folder-trust-store.js';
import { loadDeviceRegistry } from '@rdk-moss/device/device-registry-file.js';
import type { McpServerConfig } from '@rdk-moss/contracts/mcp.js';
import { ErrorCode, throwMoss } from '@rdk-moss/foundation/errors.js';
import { tui } from './ui-copy.js';
import { loadMcpConfigs, type LoadMcpConfigOptions } from './mcp-config.js';

interface RdkDocsConfigValue {
  enabled?: boolean;
  package?: string;
}

function readRdkDocsFlag(value: unknown): boolean | undefined {
  if (value === true || value === false) return value;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const enabled = (value as RdkDocsConfigValue).enabled;
  return enabled === true || enabled === false ? enabled : undefined;
}

/**
 * Resolve the executable package spec. Env is useful for a one-off checkout;
 * config is persistent. The value is one argv token, never a command string.
 */
function resolveRdkDocsPackage(value: unknown, env: NodeJS.ProcessEnv): string {
  const configPackage =
    typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as RdkDocsConfigValue).package
      : undefined;
  const candidate = (
    env.MOSS_RDK_DOCS_PACKAGE ?? (typeof configPackage === 'string' ? configPackage : '')
  ).trim();
  if (!candidate) return DEFAULT_RDK_DOCS_MCP_PACKAGE;
  if (
    candidate.length > 2_048 ||
    candidate.startsWith('-') ||
    candidate.includes('\0') ||
    candidate.includes('\r') ||
    candidate.includes('\n')
  ) {
    throwMoss({
      code: ErrorCode.USER_INPUT_INVALID,
      message: 'Invalid rdk-docs package spec.',
      hint: 'Use an npm spec (for example rdk-docs-mcp@0.3.0) or a local directory/tarball path.',
    });
  }
  return candidate;
}

/** CLI startup, capabilities, list and test share the same server definitions. */
export function effectiveMcpConfigs(input: {
  workspaceDir: string;
  configDir: string;
  env?: NodeJS.ProcessEnv;
  rdkDocs?: unknown;
  /** Startup already resolved a target with the live workspace trust policy. */
  rdkTarget?: boolean;
  /** Where mcp.json parse warnings go; the run logs them, listing does not. */
  onWarning?: (message: string) => void;
  /** Project trust decides whether workspace mcp.json and .mcp.json are read. */
  loadOptions?: LoadMcpConfigOptions;
}): McpServerConfig[] {
  const env = input.env ?? process.env;
  const rdkDocs = readRdkDocsFlag(input.rdkDocs);
  const loaded = loadMcpConfigs(
    input.workspaceDir,
    input.configDir,
    env,
    input.onWarning,
    input.loadOptions
  );
  const raw = (env.MOSS_NO_RDK_DOCS ?? '').trim().toLowerCase();
  if (
    ['1', 'true', 'yes', 'on'].includes(raw) ||
    rdkDocs === false ||
    loaded.some((config) => config.name === RDK_DOCS_SERVER_NAME)
  )
    return loaded;
  const configuredPackage = (input.rdkDocs as RdkDocsConfigValue | undefined)?.package;
  if (
    !rdkDocs &&
    !env.MOSS_RDK_DOCS_PACKAGE?.trim() &&
    !(typeof configuredPackage === 'string' && configuredPackage.trim())
  ) {
    const rdkTarget =
      input.rdkTarget ??
      (env.MOSS_DEVICE_HOST?.trim()
        ? env.MOSS_DEVICE_KIND?.toLowerCase() === 'rdk'
        : isFolderTrusted(input.configDir, input.workspaceDir) &&
          loadDeviceRegistry(input.workspaceDir)[0]?.kind === 'rdk');
    if (!rdkTarget) return loaded;
  }
  return [builtinRdkDocsServerConfig(resolveRdkDocsPackage(input.rdkDocs, env)), ...loaded];
}

/** One status line for /mcp and TUI notices. */
export function formatMcpStatusLine(
  status: { name: string; state: string; toolCount?: number; error?: string },
  toolsLabel?: string
): string {
  if (status.state === 'deferred')
    return tui('○ {name} — starts on first use', { name: status.name });
  const countLabel =
    toolsLabel !== undefined
      ? toolsLabel
      : status.state === 'connected' && status.toolCount !== undefined
        ? tui(' ({count} tools, lazy)', { count: status.toolCount })
        : '';
  if (status.state === 'failed') {
    const reason = status.error?.trim().split('\n')[0]?.slice(0, 160) || tui('connection failed');
    // H5: a failure line that only names the reason leaves the user guessing what
    // to do next. Name the retry surface and the file to inspect.
    return `${tui('○ {name} — failed: {reason}', {
      name: status.name,
      reason,
    })}${tui(' — next: /mcp to retry; check the server command in mcp.json')}`;
  }
  if (status.state === 'connected') {
    return `${tui('● {name} — connected', { name: status.name })}${countLabel}`;
  }
  if (status.state === 'connecting' && !status.error?.trim()) {
    return tui('○ {name} — connecting', { name: status.name });
  }
  const extra = status.error?.trim().split('\n')[0]?.slice(0, 160);
  return `○ ${status.name} — ${status.state}${extra ? `: ${extra}` : ''}`;
}

/** Same wording as `formatMcpStatusLine`. Quiet mode skips a connected server. */
export function formatMcpStartupLine(
  status: { name: string; state: string; toolCount?: number; error?: string },
  detail: string
): string | undefined {
  if (status.state === 'connected' && detail === 'quiet') return undefined;
  return formatMcpStatusLine(status);
}
