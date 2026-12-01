import fs from 'node:fs';
import path from 'node:path';
import {
  McpClient as PiMcpClient,
  StdioTransport,
  StreamableHttpTransport,
  type CallToolResult,
  type ReadResourceResult,
  type Resource,
  type Tool as PiTool,
  type McpTransport,
} from '@earendil-works/pi-mcp';
import { ErrorCode, errorMessage, MossError } from '@rdk-moss/foundation/errors.js';
import { ensureKeepAliveDispatcherInstalled } from '@rdk-moss/ai/provider/keep-alive-dispatcher.js';
import { getPackageVersion } from '@rdk-moss/foundation/utils/package-info.js';
import { trustedSearchDirs } from '@rdk-moss/foundation/utils/resolve-executable.js';
import {
  pinNpmUserConfig,
  safeChildEnv,
  startupChildEnv,
} from '@rdk-moss/foundation/utils/safe-child-env.js';
import type {
  McpCredentialResolver,
  McpServerConfig,
  McpServerCredentials,
} from '@rdk-moss/contracts/mcp.js';

export type McpToolDescriptor = PiTool;
export type McpResourceDescriptor = Resource;
export type McpToolCallResult = CallToolResult;
export type McpReadResourceResult = ReadResourceResult;

export type McpPromptContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'resource'; resource: unknown };

export interface McpPromptMessage {
  role: 'user' | 'assistant';
  content: McpPromptContentBlock | McpPromptContentBlock[];
}

export interface McpPromptDescriptor {
  name: string;
  description?: string;
  arguments?: { name: string; description?: string; required?: boolean }[];
}

export interface McpGetPromptResult {
  description?: string;
  messages: McpPromptMessage[];
}

export interface McpClientOptions {
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  /**
   * Host-answered workspace. A stdio server without its own `cwd` starts here,
   * and every host port is asked with it. Undefined keeps the process cwd.
   */
  workspaceDir?: string;
  /**
   * Host-supplied credentials for this server, resolved at connect time and
   * merged over the config's `env` / `headers` (resolver values win). The
   * config itself never carries a secret the host mints per connection.
   */
  resolveCredentials?: McpCredentialResolver;
}

export function resolveMcpClientTimeouts(
  config: McpServerConfig,
  opts: McpClientOptions = {}
): { connectTimeoutMs: number; requestTimeoutMs: number } {
  return {
    connectTimeoutMs: opts.connectTimeoutMs ?? config.connectTimeoutMs ?? 20_000,
    requestTimeoutMs: opts.requestTimeoutMs ?? config.requestTimeoutMs ?? 120_000,
  };
}

export interface McpListToolsOptions {
  refresh?: boolean;
  signal?: AbortSignal;
}

/** Moss configuration and resource caches over pi-mcp's protocol client. */
export class McpClient {
  readonly name: string;
  readonly workspaceDir: string | undefined;
  private readonly connectTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly resolveCredentialsPort: McpCredentialResolver | undefined;
  private peer: PiMcpClient | undefined;
  private initPromise: Promise<void> | undefined;
  private closing = false;
  private lastErrorValue: string | undefined;
  private toolsCache: McpToolDescriptor[] | null = null;
  private resourcesCache: McpResourceDescriptor[] | null = null;
  private promptsCache: McpPromptDescriptor[] | null = null;

  constructor(
    readonly config: McpServerConfig,
    opts: McpClientOptions = {}
  ) {
    this.name = config.name;
    const timeouts = resolveMcpClientTimeouts(config, opts);
    this.connectTimeoutMs = timeouts.connectTimeoutMs;
    this.requestTimeoutMs = timeouts.requestTimeoutMs;
    this.workspaceDir = opts.workspaceDir;
    this.resolveCredentialsPort = opts.resolveCredentials;
  }

  get state(): string {
    if (this.closing) return 'closed';
    switch (this.peer?.connectionState) {
      case 'connected':
        return 'connected';
      case 'connecting':
        return 'connecting';
      case 'closed':
        return 'closed';
      default:
        return 'disconnected';
    }
  }

  get isClosing(): boolean {
    return this.closing;
  }

  get lastError(): string | undefined {
    return this.lastErrorValue;
  }

  get serverInfo(): { name: string; version: string } | undefined {
    return this.peer?.serverInfo;
  }

  async connect(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    if (this.closing) {
      throw new MossError({
        code: ErrorCode.TOOL_EXECUTION_FAILED,
        message: `mcp server "${this.name}" connection closed`,
      });
    }
    this.initPromise = this.doConnect();
    return this.initPromise;
  }

  private async doConnect(): Promise<void> {
    const peer = new PiMcpClient({
      name: 'moss',
      version: getPackageVersion(),
      requestTimeoutMs: this.requestTimeoutMs,
    });
    this.peer = peer;
    try {
      const credentials = await this.resolveCredentials();
      // A host that gave the registry a workspace gets stdio children that
      // start there instead of in the host process's own cwd. An explicit
      // server `cwd` still wins.
      const cwd = this.config.cwd ?? this.workspaceDir;
      if (this.config.transport === 'http') {
        if (!this.config.url) throw new Error('http transport requires url');
        await ensureKeepAliveDispatcherInstalled();
        const headers = { ...this.config.headers, ...credentials.headers };
        await this.connectPeer(
          peer,
          new StreamableHttpTransport({
            url: this.config.url,
            ...(Object.keys(headers).length > 0 ? { headers } : {}),
          })
        );
      } else {
        const command = this.config.command;
        if (!command) throw new Error('stdio transport requires command');
        const mergedEnv = { ...this.config.env, ...credentials.env };
        const env = this.config.startupEnvOnly
          ? pinNpmUserConfig(startupChildEnv(mergedEnv))
          : safeChildEnv(mergedEnv);
        if (cwd) fs.mkdirSync(cwd, { recursive: true });
        const npxScript =
          process.platform === 'win32' && command === 'npx'
            ? [...trustedSearchDirs({ env, cwd }), path.dirname(process.execPath)]
                .map((dir) => path.join(dir, 'node_modules', 'npm', 'bin', 'npx-cli.js'))
                .find((candidate) => fs.existsSync(candidate))
            : undefined;
        await this.connectPeer(
          peer,
          new StdioTransport({
            command: npxScript ? process.execPath : command,
            args: [...(npxScript ? [npxScript] : []), ...(this.config.args ?? [])],
            env,
            inheritEnv: false,
            ...(cwd ? { cwd } : {}),
            maxMessageBytes: 4 * 1024 * 1024,
            maxStderrBytes: 16 * 1024,
          })
        );
      }
    } catch (error) {
      this.lastErrorValue = errorMessage(error);
      throw new MossError({
        code: ErrorCode.TOOL_EXECUTION_FAILED,
        message: `mcp server "${this.name}" failed to start: ${this.lastErrorValue}`,
        cause: error,
      });
    }
  }

  /**
   * Ask the host for this server's credentials. A resolver throw is a connect
   * failure for this server only: the registry reports it and the other
   * servers keep running.
   */
  private async resolveCredentials(): Promise<McpServerCredentials> {
    if (!this.resolveCredentialsPort) return {};
    try {
      return (
        (await this.resolveCredentialsPort({
          server: this.config,
          ...(this.workspaceDir ? { workspaceDir: this.workspaceDir } : {}),
        })) ?? {}
      );
    } catch (error) {
      throw new MossError({
        code: ErrorCode.TOOL_EXECUTION_FAILED,
        message: `credential resolution failed: ${errorMessage(error)}`,
        cause: error,
      });
    }
  }

  private async connectPeer(peer: PiMcpClient, transport: McpTransport): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        void peer.close().catch(() => {});
        reject(new Error(`MCP connection timed out after ${this.connectTimeoutMs}ms`));
      }, this.connectTimeoutMs);
      timer.unref();
    });
    try {
      await Promise.race([peer.connect(transport), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async listTools(opts: McpListToolsOptions = {}): Promise<McpToolDescriptor[]> {
    if (!opts.refresh && this.toolsCache) return this.toolsCache;
    await this.connect();
    const tools = await this.peer!.listTools({
      timeoutMs: this.requestTimeoutMs,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    this.toolsCache = tools;
    return tools;
  }

  async listResources(
    opts: { refresh?: boolean; signal?: AbortSignal } = {}
  ): Promise<McpResourceDescriptor[]> {
    if (!opts.refresh && this.resourcesCache) return this.resourcesCache;
    await this.connect();
    try {
      const resources = await this.peer!.listResources({
        timeoutMs: this.requestTimeoutMs,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      this.resourcesCache = resources;
      return resources;
    } catch (error) {
      if (!isMethodNotFound(error)) throw error;
      this.resourcesCache = [];
      return [];
    }
  }

  async readResource(
    uri: string,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {}
  ): Promise<McpReadResourceResult> {
    await this.connect();
    return this.peer!.readResource(uri, {
      timeoutMs: opts.timeoutMs ?? this.requestTimeoutMs,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  }

  async listPrompts(
    opts: { refresh?: boolean; signal?: AbortSignal } = {}
  ): Promise<McpPromptDescriptor[]> {
    if (!opts.refresh && this.promptsCache) return this.promptsCache;
    await this.connect();
    const prompts: McpPromptDescriptor[] = [];
    let cursor: string | undefined;
    try {
      for (let pages = 0; pages < 100; pages += 1) {
        const result = await this.peer!.request<unknown>('prompts/list', cursor ? { cursor } : {}, {
          timeoutMs: this.requestTimeoutMs,
          ...(opts.signal ? { signal: opts.signal } : {}),
        });
        const page = parsePromptsListResult(result);
        prompts.push(...page.prompts);
        cursor = page.nextCursor;
        if (!cursor) break;
      }
    } catch (error) {
      if (!isMethodNotFound(error)) throw error;
      this.promptsCache = [];
      return [];
    }
    this.promptsCache = prompts;
    return prompts;
  }

  async getPrompt(
    name: string,
    args: Record<string, string>,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {}
  ): Promise<McpGetPromptResult> {
    await this.connect();
    const result = await this.peer!.request<unknown>(
      'prompts/get',
      { name, arguments: args },
      {
        timeoutMs: opts.timeoutMs ?? this.requestTimeoutMs,
        ...(opts.signal ? { signal: opts.signal } : {}),
      }
    );
    return parseGetPromptResult(result);
  }

  getCachedTools(): McpToolDescriptor[] | undefined {
    return this.toolsCache ?? undefined;
  }

  findCachedTool(name: string): McpToolDescriptor | undefined {
    return this.toolsCache?.find((tool) => tool.name === name);
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {}
  ): Promise<McpToolCallResult> {
    if (!this.initPromise) {
      throw new MossError({
        code: ErrorCode.TOOL_EXECUTION_FAILED,
        message: `mcp client for "${this.name}" is not initialized`,
      });
    }
    await this.connect();
    return this.peer!.callTool(name, args, {
      timeoutMs: opts.timeoutMs ?? this.requestTimeoutMs,
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.peer?.close();
  }
}

function isMethodNotFound(error: unknown): boolean {
  const text = errorMessage(error);
  return /method not found|not supported|unsupported|-32601/i.test(text);
}

function parsePromptsListResult(value: unknown): {
  prompts: McpPromptDescriptor[];
  nextCursor?: string;
} {
  if (typeof value !== 'object' || value === null) return { prompts: [] };
  const raw = value as { prompts?: unknown; nextCursor?: unknown };
  const prompts = Array.isArray(raw.prompts)
    ? raw.prompts.filter(
        (item): item is McpPromptDescriptor =>
          typeof item === 'object' &&
          item !== null &&
          typeof (item as { name?: unknown }).name === 'string' &&
          (item as { name: string }).name.length > 0
      )
    : [];
  const nextCursor = typeof raw.nextCursor === 'string' ? raw.nextCursor : undefined;
  return { prompts, ...(nextCursor ? { nextCursor } : {}) };
}

function parseGetPromptResult(value: unknown): McpGetPromptResult {
  if (typeof value !== 'object' || value === null) return { messages: [] };
  const raw = value as { description?: unknown; messages?: unknown };
  const messages: McpPromptMessage[] = Array.isArray(raw.messages)
    ? raw.messages.flatMap((item): McpPromptMessage[] => {
        if (typeof item !== 'object' || item === null) return [];
        const message = item as { role?: unknown; content?: unknown };
        const role = message.role === 'assistant' ? 'assistant' : 'user';
        const content = message.content;
        const blocks: McpPromptContentBlock[] = Array.isArray(content)
          ? (content as McpPromptContentBlock[])
          : content && typeof content === 'object'
            ? [content as McpPromptContentBlock]
            : [];
        return [{ role, content: blocks }];
      })
    : [];
  return {
    ...(typeof raw.description === 'string' ? { description: raw.description } : {}),
    messages,
  };
}
