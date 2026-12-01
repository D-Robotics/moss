/**
 * Built-in rdk-docs MCP server — the default source for RDK board facts.
 *
 * The default package is pinned to the version audited in
 * docs/superpowers/plans/2026-10-09-rdk-knowledge-via-mcp.md. It can be
 * overridden by the user config or the real process env while an unpublished
 * server build is being tested. A project config cannot set `package`.
 * A loaded mcp.json entry named `rdk-docs` replaces this definition entirely
 * (command, args, and timeouts). Project files are loaded only after workspace
 * trust; this builtin is what Moss injects when they are not.
 *
 * There is no disk cache and no bundled manual. A failed connect is a failed
 * connect.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { envBeforeDotenv, isStartupEnvCaptured } from '@rdk-moss/foundation/utils/startup-env.js';
import type { McpServerConfig } from '@rdk-moss/contracts/mcp.js';

export const RDK_DOCS_SERVER_NAME = 'rdk-docs';

/** Audited default. Keep this as the single bump point; never use `@latest`. */
export const DEFAULT_RDK_DOCS_MCP_PACKAGE = 'rdk-docs-mcp@0.3.0';

const RDK_DOCS_NPM_VERSION = /^rdk-docs-mcp@(\d+\.\d+\.\d+)$/;

/** `0.3.0` from `rdk-docs-mcp@0.3.0`. Undefined when the spec is not that shape. */
export function rdkDocsPinnedNpmVersion(
  spec: string = DEFAULT_RDK_DOCS_MCP_PACKAGE
): string | undefined {
  return RDK_DOCS_NPM_VERSION.exec(spec)?.[1];
}

export type RdkDocsPinDrift = 'same' | 'latest-newer' | 'pin-newer' | 'unparsed';

function parseSemver(version: string): [number, number, number] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!match) return undefined;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Compare the pinned release with the version npm reports as latest. No I/O. */
export function rdkDocsPinDrift(pinnedVersion: string, latestVersion: string): RdkDocsPinDrift {
  const pinned = parseSemver(pinnedVersion);
  const latest = parseSemver(latestVersion);
  if (!pinned || !latest) return 'unparsed';
  for (let index = 0; index < 3; index += 1) {
    if (latest[index] > pinned[index]) return 'latest-newer';
    if (latest[index] < pinned[index]) return 'pin-newer';
  }
  return 'same';
}

/**
 * One lazy handshake. A cold `npx` is a few seconds; 15s fails clearly
 * instead of two 45s attempts. A single search or get_page is well under 20s.
 */
export const RDK_DOCS_LAZY_CONNECT_TIMEOUT_MS = 15_000;
export const RDK_DOCS_REQUEST_TIMEOUT_MS = 20_000;

let npxCwd: string | undefined;

/**
 * Home from the pre-`.env` snapshot. `os.tmpdir()` follows `TMPDIR`, which a
 * project `.env` could point at the workspace.
 */
function mossCacheHome(): string {
  const env = isStartupEnvCaptured() ? envBeforeDotenv : process.env;
  const named =
    process.platform === 'win32' ? env.USERPROFILE || env.HOME : env.HOME || env.USERPROFILE;
  if (typeof named === 'string' && named.trim()) return named.trim();
  return os.homedir();
}

/**
 * Empty directory under the Moss cache, not the process temp dir. npm loads a
 * project `.npmrc` by walking up from the child cwd when it finds a
 * `package.json`. This directory has neither, so the user's `~/.npmrc` and
 * pre-`.env` `npm_config_registry` stay in effect.
 */
export function rdkDocsNpxCwd(): string {
  if (npxCwd && fs.existsSync(npxCwd)) return npxCwd;
  const root = path.join(mossCacheHome(), '.moss', 'cache', 'npx');
  fs.mkdirSync(root, { recursive: true });
  npxCwd = fs.mkdtempSync(path.join(root, 'run-'));
  return npxCwd;
}

export function builtinRdkDocsServerConfig(
  packageSpec = DEFAULT_RDK_DOCS_MCP_PACKAGE
): McpServerConfig {
  return {
    name: RDK_DOCS_SERVER_NAME,
    transport: 'stdio',
    command: 'npx',
    cwd: rdkDocsNpxCwd(),
    // --package=<value> keeps a user-supplied spec/path in one argv token.
    // --ignore-scripts prevents package lifecycle hooks; the selected MCP bin
    // still executes, so package overrides must be treated as executable code.
    // No --registry: a mirror in the user's ~/.npmrc (or pre-.env
    // npm_config_registry) must still be used. The cwd above has no project
    // .npmrc, so a workspace registry is not consulted.
    args: ['--yes', '--ignore-scripts', `--package=${packageSpec}`, '--', 'rdk-docs-mcp'],
    // Project `.env` must not reach this child. It starts with no trust prompt.
    startupEnvOnly: true,
    connectTimeoutMs: RDK_DOCS_LAZY_CONNECT_TIMEOUT_MS,
    requestTimeoutMs: RDK_DOCS_REQUEST_TIMEOUT_MS,
    // The search tool is registered immediately. The process starts on the
    // first rdk-docs call, or from the one background warm after session start.
    deferStart: true,
  };
}

/**
 * Usage pointer injected only when `rdk-docs` is connected. The skill body
 * holds the longer procedure; this stays a short system-prompt line.
 */
export const RDK_DOCS_CONNECTED_LAYER = [
  '### RDK manuals',
  'For a question: call `mcp__rdk-docs__search` once, open at most 2 pages, then answer with the source link. Stop.',
  "Pass board and manual-worded alt_queries when the search schema has them; do not answer from another board's page.",
  'Judge the snippet: title, url, anchor. role=official-start is verbose-only; forum loses to the manual.',
  'Open the hit url with its anchor. full reads the whole page. Cite the page URL. Do not invent pin tables. Probes and approval do not wait on docs.',
].join(' ');

/** Injected when the server was configured but the connect failed. No usage guide. */
export const RDK_DOCS_UNAVAILABLE_LAYER =
  'RDK manual server is unavailable this session. Do not invent board procedures from memory; say the manual could not be checked.';

export function rdkDocsKnowledgeLayer(
  statuses: readonly { name: string; state: string }[]
): string {
  const status = statuses.find((entry) => entry.name === RDK_DOCS_SERVER_NAME);
  if (!status) return '';
  // Connecting is not connected: the usage guide appears on the next model
  // call after the handshake, not while npx is still starting.
  if (status.state === 'connected') return RDK_DOCS_CONNECTED_LAYER;
  if (status.state === 'failed') return RDK_DOCS_UNAVAILABLE_LAYER;
  return '';
}
