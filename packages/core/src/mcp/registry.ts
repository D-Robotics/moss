/**
 * McpToolRegistry — turns connected MCP servers into moss tools with lazy
 * loading (the "CC MCPSearch" shape):
 *
 *  - one `mcp__<server>__search` meta-tool per server (readonly): lists the
 *    server's tool names + descriptions, no schemas. This is the ONLY thing
 *    the system prompt advertises, so a 50-tool server costs ~one line, not
 *    50 tool declarations;
 *  - real `mcp__<server>__<tool>` tools are registered on demand when search
 *    lists them: loose `{type:'object'}` schema first, the true server schema
 *    is attached after the first call (fetched from the cached tools/list).
 *    They deliberately declare NO sideEffectClass — the approval layer's
 *    default (local_write) routes every MCP call through approval.
 */
import { normalizeMcpInputSchema } from '@earendil-works/pi-mcp';
import type {
  StructuredToolResult,
  Tool,
  ToolContentBlock,
  ToolContext,
} from '../tools/tool-types.js';
import { MossError, ErrorCode, errorMessage, isMossError } from '@rdk-moss/foundation/errors.js';
import { getRootLogger } from '@rdk-moss/foundation/logger.js';
import { uiText } from '@rdk-moss/foundation/utils/ui-language.js';
import { McpClient } from './pi-client.js';
import type { McpPromptMessage, McpToolCallResult, McpToolDescriptor } from './pi-client.js';
import type {
  McpBinaryContent,
  McpCredentialResolver,
  McpFailureReporter,
  McpServerConfig,
  McpServerFailure,
  McpToolApprovalRequest,
  McpToolVisibilityFilter,
} from '@rdk-moss/contracts/mcp.js';

const log = getRootLogger().child('mcp:registry');

/** Providers cap tool names at 64 chars ([a-zA-Z0-9_-]). */
const MAX_TOOL_NAME_LENGTH = 64;

export interface McpRegistryOptions {
  /** Host hook that installs an on-demand MCP tool into the live registry. */
  registerTool?: (tool: Tool) => void;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  /** Called after a server reaches connected or failed. */
  onStatusChange?: (status: McpServerStatus) => void;
  /**
   * The workspace this registry's servers belong to, answered by the host. A
   * stdio server without its own `cwd` starts here, and every host port
   * (`resolveCredentials`, `reportFailure`) is asked with it. Not a global:
   * a multi-tenant host creates one registry per workspace instead of relying
   * on the process cwd.
   */
  workspaceDir?: string;
  /**
   * Host-supplied credentials, asked once per server connection (the contracts
   * `McpCredentialResolver` port). Lets a host mint an OAuth token or a
   * per-account key at connect time instead of putting it in the config.
   */
  resolveCredentials?: McpCredentialResolver;
  /**
   * Host-supplied sink for connect / reconnect / call failures (the contracts
   * `McpFailureReporter` port). The per-server status entry stays the source
   * of truth; the reporter is what a host routes to telemetry or a banner.
   */
  reportFailure?: McpFailureReporter;
  /**
   * Host-supplied visibility filter for real server tools (the contracts
   * `McpToolVisibilityFilter` port). A hidden tool never enters the catalog,
   * the search listing, the prompt/status counts, or the callable set; the
   * registry asks the filter again at call time. Omitted = every tool visible,
   * exactly as before.
   */
  isToolVisible?: McpToolVisibilityFilter;
}

export interface McpServerStatus {
  name: string;
  state: string;
  toolCount?: number;
  error?: string;
}

interface ServerEntry {
  client: McpClient;
  status: McpServerStatus;
  searchTool: Tool;
  /** Per-server `resources/list` + `resources/read` meta-tool (D4). */
  resourceTool: Tool;
  /** Per-server `prompts/list` + `prompts/get` meta-tool (D4). */
  promptTool: Tool;
  /** Real tools created on demand, keyed by wire name (stable identity so the
   *  post-first-call schema upgrade mutates the registered object). */
  realTools: Map<string, Tool>;
  /**
   * Descriptors from the `tools/list` call already made at connect time. Kept
   * so capability discovery can select tools per task without revealing (and
   * paying prompt tokens for) the whole server catalog.
   */
  descriptors: McpToolDescriptor[];
  /** Server config, kept so a dropped connection can be re-established. */
  config: McpServerConfig;
  /** Reconnect attempts already made for the current down period (max 1). */
  reconnectAttempts: number;
  /** True after a handshake has succeeded. A first failure is not a drop. */
  connectedOnce: boolean;
  /** Initial handshake/list operation. Always settles; failures live in status. */
  ready: Promise<void>;
}

/** One selectable server tool, as seen by capability discovery. */
export interface McpCatalogEntry {
  server: string;
  /** Server-side tool name (not the wire name). */
  tool: string;
  /** `mcp__<server>__<tool>` — what the model would call. */
  wireName: string;
  description: string;
}

/**
 * Prompt catalog for user-invoked slash commands (Claude Code exposes MCP
 * prompts as `/<server>:<prompt>`; Moss keeps one `/mcp` command and lists the
 * templates under it, so a server cannot grow the slash namespace).
 */
export interface McpPromptCatalogEntry {
  server: string;
  name: string;
  description?: string;
  arguments: { name: string; description?: string; required: boolean }[];
}

export interface McpPromptCatalog {
  prompts: McpPromptCatalogEntry[];
  failures: { server: string; error: string }[];
}

/** [a-zA-Z0-9_-] segment for wire names; anything else collapses to '_'. */
function sanitizeSegment(value: string): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]/g, '_');
  return cleaned || '_';
}

/**
 * First non-empty line of a server-provided description, capped. The line is
 * embedded verbatim in the revealed tool's schema description, so a verbose or
 * hostile server must not be able to blow the provider payload.
 */
function firstDescriptionLine(text: string | undefined, max = 500): string {
  const line = (text ?? '')
    .split('\n')
    .find((candidate) => candidate.trim().length > 0)
    ?.trim();
  if (!line) return '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** FNV-1a 32-bit → 8 hex chars (deterministic short hash for long names). */
function shortHash(value: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

/** Provider-safe tool wire name: `mcp__<server>__<tool>`. */
export function mcpToolWireName(server: string, tool: string): string {
  const base = `mcp__${sanitizeSegment(server)}__${sanitizeSegment(tool)}`;
  if (base.length <= MAX_TOOL_NAME_LENGTH) return base;
  const hash = shortHash(base);
  const room = MAX_TOOL_NAME_LENGTH - hash.length - 1 - 'mcp__'.length - '__'.length;
  const half = Math.floor(room / 2);
  const serverPart = sanitizeSegment(server).slice(0, half);
  const toolPart = sanitizeSegment(tool).slice(0, room - half);
  return `mcp__${serverPart}__${toolPart}_${hash}`;
}

export function mcpServerWirePrefix(server: string): string {
  return `mcp__${sanitizeSegment(server)}__`;
}

/** Flatten `prompts/get` messages into the text a turn receives. */
function formatPromptMessages(messages: readonly McpPromptMessage[]): string {
  return messages
    .map((message) => {
      const blocks = Array.isArray(message.content) ? message.content : [message.content];
      const text = blocks
        .map((block) => {
          if (block.type === 'text') return block.text;
          if (block.type === 'image')
            return `[image ${block.mimeType}, ${block.data.length} base64 chars]`;
          return '[resource content]';
        })
        .join('\n');
      return `${message.role}:\n${text}`;
    })
    .join('\n\n');
}

function toolCallResultToText(result: McpToolCallResult): string {
  const parts: string[] = [];
  for (const block of result.content ?? []) {
    if (block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    } else if (block.type === 'resource' && 'text' in block.resource) {
      parts.push(block.resource.text);
    } else if (block.type === 'image') {
      parts.push(`[image: ${typeof block.mimeType === 'string' ? block.mimeType : 'unknown'}]`);
    } else {
      parts.push(`[${block.type} content]`);
    }
  }
  return parts.length > 0 ? parts.join('\n') : '(no content)';
}

/** Marks where the `structuredContent` JSON starts inside the text fallback. */
const STRUCTURED_CONTENT_MARKER = '[structuredContent]';

/**
 * The legacy text for one MCP block. The converter below keeps the same text
 * before the richer block it adds, so a text-only result's text is unchanged.
 */
function imageBlockPlaceholder(mimeType: unknown): string {
  return `[image: ${typeof mimeType === 'string' ? mimeType : 'unknown'}]`;
}

/** Serialize `structuredContent` for the text fallback: marked, indented JSON. */
function structuredContentToText(value: unknown): string {
  let json: string;
  try {
    json = JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    json = String(value);
  }
  return `${STRUCTURED_CONTENT_MARKER}\n${json}`;
}

/**
 * One block the shared `ToolContentBlock` contract cannot carry: an MCP `audio`
 * block, or an embedded resource whose blob is not an image. The host sink gets
 * the bytes and returns the text to use; the converter keeps the legacy
 * placeholder when there is no sink (or the sink declines).
 */
type CarriedBinaryBlock =
  | { kind: 'audio'; data: string; mimeType?: string }
  | { kind: 'binary-resource'; data: string; mimeType?: string; uri: string };

/**
 * The full result of one MCP tool call, as the contracts' `ToolContentBlock`
 * list: the legacy text blocks in the legacy order, plus what the old text
 * flattening threw away.
 *
 * - `image` blocks (and embedded `image/*` resources) carry the server's
 *   base64 data and mimeType instead of only a `[image: mime]` placeholder.
 *   The placeholder text stays in front of the image so string-only consumers
 *   (and a text-only model) still see the same words as before;
 * - text resources keep their uri/mimeType, with the text projection unchanged;
 * - `structuredContent` is appended last as one text block beginning with
 *   {@link STRUCTURED_CONTENT_MARKER} and pretty-printed JSON. The shared
 *   `ToolContentBlock` contract has no raw-JSON member — adding one would
 *   change the transcript/session schema for every tool — so the marked JSON
 *   is the shape a host UI can render as text and a model can read as data.
 *   Servers that mirror structured content into text duplicate it here; the
 *   marker is what tells the two copies apart.
 *
 * A block the contract cannot carry (`audio`, binary non-image resources,
 * resource links without a text body) is handed to `carryBinary` when the host
 * supplied a sink: its reference text replaces the legacy placeholder. Without
 * a sink the block keeps the exact legacy placeholder, so nothing degrades
 * beyond what the old text already said.
 */
async function toolCallResultToContent(
  result: McpToolCallResult,
  options: {
    attachImages: boolean;
    carryBinary?: (block: CarriedBinaryBlock) => Promise<string | undefined>;
  }
): Promise<ToolContentBlock[]> {
  const blocks: ToolContentBlock[] = [];
  for (const block of result.content ?? []) {
    if (block.type === 'text' && typeof block.text === 'string') {
      blocks.push({ type: 'text', text: block.text });
    } else if (block.type === 'resource') {
      const resource = block.resource;
      if ('text' in resource) {
        blocks.push({
          type: 'resource',
          uri: resource.uri,
          ...(resource.mimeType ? { mimeType: resource.mimeType } : {}),
          text: resource.text,
        });
      } else if (options.attachImages && resource.mimeType?.startsWith('image/')) {
        // An embedded image resource is a picture too: carry the blob bytes.
        blocks.push({ type: 'text', text: `[${block.type} content]` });
        blocks.push({ type: 'image', data: resource.blob, mimeType: resource.mimeType });
      } else {
        // An image resource a text-only run declined above stays a placeholder:
        // the sink is for audio and non-image blobs, not for pixels.
        const carried = resource.mimeType?.startsWith('image/')
          ? undefined
          : await options.carryBinary?.({
              kind: 'binary-resource',
              data: resource.blob,
              ...(resource.mimeType ? { mimeType: resource.mimeType } : {}),
              uri: resource.uri,
            });
        blocks.push({ type: 'text', text: carried ?? `[${block.type} content]` });
      }
    } else if (
      block.type === 'image' &&
      typeof block.data === 'string' &&
      typeof block.mimeType === 'string'
    ) {
      blocks.push({ type: 'text', text: imageBlockPlaceholder(block.mimeType) });
      if (options.attachImages) {
        blocks.push({ type: 'image', data: block.data, mimeType: block.mimeType });
      }
    } else if (
      block.type === 'audio' &&
      typeof block.data === 'string' &&
      typeof block.mimeType === 'string'
    ) {
      const carried = await options.carryBinary?.({
        kind: 'audio',
        data: block.data,
        mimeType: block.mimeType,
      });
      blocks.push({ type: 'text', text: carried ?? `[${block.type} content]` });
    } else {
      blocks.push({ type: 'text', text: `[${block.type} content]` });
    }
  }
  if (result.structuredContent !== undefined) {
    blocks.push({ type: 'text', text: structuredContentToText(result.structuredContent) });
  }
  return blocks.length > 0 ? blocks : [{ type: 'text', text: '(no content)' }];
}

/**
 * Text projection of {@link toolCallResultToContent}: the same join the loop
 * uses for `StructuredToolResult.content`, so `execute()` and the model-facing
 * text of a registry tool agree. A text-only result projects to exactly
 * {@link toolCallResultToText}.
 */
function contentBlocksToText(blocks: readonly ToolContentBlock[]): string {
  const text = blocks
    .map((block) => {
      if (block.type === 'text') return block.text;
      if (block.type === 'resource' && typeof block.text === 'string') return block.text;
      return '';
    })
    .filter((part) => part.length > 0)
    .join('\n');
  return text;
}

/** A cancelled call is not a server failure: `USER_ABORTED` or an aborted signal. */
function isAbortFailure(error: unknown, signal: AbortSignal | undefined): boolean {
  return (isMossError(error) && error.code === ErrorCode.USER_ABORTED) || signal?.aborted === true;
}

export class McpToolRegistry {
  private entries: ServerEntry[] = [];
  private readonly registerTool: (tool: Tool) => void;
  private readonly connectTimeoutMs: number | undefined;
  private readonly requestTimeoutMs: number | undefined;
  private readonly onStatusChange: ((status: McpServerStatus) => void) | undefined;
  readonly workspaceDir: string | undefined;
  private readonly resolveCredentialsPort: McpCredentialResolver | undefined;
  private readonly reportFailurePort: McpFailureReporter | undefined;
  private readonly isToolVisiblePort: McpToolVisibilityFilter | undefined;

  private constructor(opts: McpRegistryOptions = {}) {
    this.registerTool = opts.registerTool ?? (() => {});
    this.connectTimeoutMs = opts.connectTimeoutMs;
    this.requestTimeoutMs = opts.requestTimeoutMs;
    this.onStatusChange = opts.onStatusChange;
    this.workspaceDir = opts.workspaceDir;
    this.resolveCredentialsPort = opts.resolveCredentials;
    this.reportFailurePort = opts.reportFailure;
    this.isToolVisiblePort = opts.isToolVisible;
  }

  /** Every client is built here so the host ports reach it the same way each connect. */
  private createClient(config: McpServerConfig): McpClient {
    return new McpClient(config, {
      connectTimeoutMs: this.connectTimeoutMs,
      requestTimeoutMs: this.requestTimeoutMs,
      ...(this.workspaceDir ? { workspaceDir: this.workspaceDir } : {}),
      ...(this.resolveCredentialsPort ? { resolveCredentials: this.resolveCredentialsPort } : {}),
    });
  }

  /**
   * Report one failure through the host port. The per-server status entry is
   * already recorded; a throwing reporter is logged and dropped, because
   * reporting must never break the registry or the run.
   */
  private reportServerFailure(failure: McpServerFailure): void {
    if (!this.reportFailurePort) return;
    try {
      this.reportFailurePort(failure);
    } catch (err) {
      log.warn(uiText('failure reporter failed', 'MCP 失败回调失败'), {
        server: failure.server,
        error: errorMessage(err),
      });
    }
  }

  /**
   * Ask the host whether one server tool belongs in the model-facing surface.
   * Only an exact `true` keeps it; a throwing filter hides it (the answer is
   * unknown, so moss does not offer what the host may refuse) and is logged.
   * Without a filter every tool is visible, so the CLI path is unchanged.
   */
  private toolVisible(serverName: string, serverTool: string): boolean {
    const filter = this.isToolVisiblePort;
    if (!filter) return true;
    try {
      return (
        filter({
          server: serverName,
          serverTool,
          wireName: mcpToolWireName(serverName, serverTool),
        }) === true
      );
    } catch (err) {
      log.warn(
        uiText(
          'tool visibility filter failed; hiding the tool',
          '工具可见性过滤器出错；隐藏该工具'
        ),
        {
          server: serverName,
          tool: serverTool,
          error: errorMessage(err),
        }
      );
      return false;
    }
  }

  /**
   * The one reason a hidden tool gives. `resolveCallableTool` throws it and
   * `missingToolReason` returns it, so a direct host call, the agent loop's
   * unknown-tool path and a search listing all explain the same decision.
   */
  private hiddenToolReason(serverName: string, serverTool: string): string {
    return uiText(
      `mcp tool "${mcpToolWireName(serverName, serverTool)}" on "${serverName}" is hidden by the host tool visibility policy; it is not listed to the model and its calls are refused.`,
      `宿主工具可见性策略隐藏了「${serverName}」上的 mcp 工具「${mcpToolWireName(serverName, serverTool)}」：它不进入模型面，调用一律被拒绝。`
    );
  }

  private hiddenToolError(serverName: string, serverTool: string): MossError {
    return new MossError({
      code: ErrorCode.TOOL_NOT_ALLOWED,
      message: this.hiddenToolReason(serverName, serverTool),
      hint: uiText(
        'The host hides tools its own policy denies. Do not retry this tool; choose another one, or ask the user to allow it.',
        '宿主隐藏了它自己的策略所拒绝的工具。不要重试；改用其他工具，或让用户放开该工具。'
      ),
      recoverable: false,
    });
  }

  /**
   * Connect every configured server. Never throws for a single server's
   * failure — that server degrades to a `failed` status entry and no tools,
   * so a broken MCP config can't take the CLI down.
   */
  static async connectAll(
    configs: McpServerConfig[],
    opts: McpRegistryOptions = {}
  ): Promise<McpToolRegistry> {
    const registry = McpToolRegistry.connectInBackground(configs, opts);
    await registry.waitForConnections();
    return registry;
  }

  /**
   * Create the registry immediately and perform handshakes in the background.
   * Search meta-tools are available while a server is connecting; invoking
   * one waits for that server's bounded initial connection.
   */
  static connectInBackground(
    configs: McpServerConfig[],
    opts: McpRegistryOptions = {}
  ): McpToolRegistry {
    const registry = new McpToolRegistry(opts);
    for (const config of configs) {
      const client = registry.createClient(config);
      const deferred = config.deferStart === true;
      const status: McpServerStatus = {
        name: config.name,
        state: deferred ? 'deferred' : 'connecting',
      };
      const entry: ServerEntry = {
        client,
        status,
        searchTool: registry.buildSearchTool(client),
        resourceTool: registry.buildResourceTool(client),
        promptTool: registry.buildPromptTool(client),
        realTools: new Map(),
        descriptors: [],
        config,
        reconnectAttempts: 0,
        connectedOnce: false,
        ready: Promise.resolve(),
      };
      registry.entries.push(entry);
      if (!deferred) {
        // Defer even the spawn to a microtask so registry construction and the
        // caller's first render are synchronous and independent of npx startup.
        entry.ready = Promise.resolve().then(() => registry.initialize(entry));
      }
    }
    return registry;
  }

  /**
   * Start servers that were registered with `deferStart` and have not spawned.
   * Idempotent. A name limits the warm to that server.
   */
  startDeferred(name?: string): void {
    for (const entry of this.entries) {
      if (name && entry.status.name !== name) continue;
      this.ensureStarted(entry);
    }
  }

  /** Flip `deferred` to `connecting` and run the handshake. No-op otherwise. */
  private ensureStarted(entry: ServerEntry): void {
    if (entry.status.state !== 'deferred') return;
    entry.status.state = 'connecting';
    entry.ready = this.initialize(entry);
  }

  async waitForConnections({ startDeferred = true } = {}): Promise<void> {
    if (startDeferred) this.startDeferred();
    await Promise.all(this.entries.map((entry) => entry.ready));
  }

  private async initialize(entry: ServerEntry): Promise<void> {
    try {
      await entry.client.connect();
      const tools = await entry.client.listTools();
      entry.descriptors = tools;
      // D4: alwaysLoadTools are installed before the first turn, so a
      // "must always be callable" tool costs one schema, not a search step.
      // ensureRealTool never installs a host-hidden tool.
      for (const descriptor of tools) {
        if (matchesToolPattern(entry.config.alwaysLoadTools, descriptor.name)) {
          this.ensureRealTool(entry.client, descriptor);
        }
      }
      entry.status.state = 'connected';
      entry.connectedOnce = true;
      entry.status.toolCount = this.exposedToolCount(entry);
      log.debug('server connected', { server: entry.config.name, tools: tools.length });
    } catch (err) {
      if (entry.client.isClosing) {
        entry.status.state = 'closed';
        entry.status.error = undefined;
        return;
      }
      entry.status.state = 'failed';
      entry.status.error =
        errorMessage(err).split('\n')[0] ?? uiText('connection failed', '连接失败');
      // A transport can fail after the child was successfully spawned (for
      // example, handshake or tools/list timeout). Reap it immediately rather
      // than leaving an idle npx process alive until the CLI exits.
      await entry.client.close().catch(() => undefined);
      log.warn(uiText('server connect failed', '服务器连接失败'), {
        server: entry.config.name,
        error: entry.status.error,
      });
      this.reportServerFailure({
        server: entry.config.name,
        phase: 'connect',
        state: entry.status.state,
        error: entry.status.error,
        ...(this.workspaceDir ? { workspaceDir: this.workspaceDir } : {}),
      });
    }
    try {
      this.onStatusChange?.({ ...entry.status });
    } catch (err) {
      log.warn(uiText('status callback failed', 'MCP 状态回调失败'), {
        server: entry.config.name,
        error: errorMessage(err),
      });
    }
  }

  /**
   * Tools the session can actually call: every visible `tools/list`
   * descriptor, plus the search meta-tool when its wire name is not already a
   * server tool.
   */
  private exposedToolCount(entry: ServerEntry): number {
    const names = new Set<string>([
      entry.searchTool.name,
      entry.resourceTool.name,
      entry.promptTool.name,
    ]);
    for (const descriptor of entry.descriptors) {
      if (!this.toolVisible(entry.status.name, descriptor.name)) continue;
      names.add(mcpToolWireName(entry.status.name, descriptor.name));
    }
    return names.size;
  }

  /** Status snapshot (order follows the config). */
  getStatuses(): McpServerStatus[] {
    return this.entries.map((entry) => {
      if (entry.status.state !== 'connected') return { ...entry.status };
      const toolCount = this.exposedToolCount(entry);
      entry.status.toolCount = toolCount;
      return { ...entry.status, toolCount };
    });
  }

  /**
   * Resolve a server to a live client for prompt work, reusing the meta-tool's
   * rules: a deferred server starts now, a connecting one is awaited, and a
   * dropped one gets the single reconnect attempt. Throws MossError otherwise.
   */
  private async promptClient(
    entry: ServerEntry,
    signal?: AbortSignal,
    surface: 'prompts' | 'resources' = 'prompts'
  ): Promise<McpClient> {
    if (entry.status.state === 'deferred') {
      this.ensureStarted(entry);
      await entry.ready;
    }
    await this.waitUntilReady(entry, signal);
    if (entry.status.state === 'connected') return entry.client;
    if (!entry.connectedOnce) throw this.serverDidNotStart(entry.status.name, entry.status.error);
    if (!(await this.reconnect(entry))) {
      throw new MossError({
        code: ErrorCode.TOOL_EXECUTION_FAILED,
        message: uiText(
          `mcp ${surface} on "${entry.status.name}" are not readable: server state is "${entry.status.state}".`,
          `「${entry.status.name}」的 MCP ${surface === 'prompts' ? '提示词' : '资源'}不可读：服务器状态为「${entry.status.state}」。`
        ),
        hint: uiText(
          `Run "moss mcp test ${entry.status.name}" to see the connection error, then retry.`,
          `运行 "moss mcp test ${entry.status.name}" 查看连接错误后重试。`
        ),
        recoverable: true,
      });
    }
    return entry.client;
  }

  /**
   * List every configured server's prompt templates for `/mcp prompts`.
   * A broken server becomes a per-server failure row instead of hiding the
   * prompts the healthy servers do expose.
   */
  async promptCatalog(signal?: AbortSignal): Promise<McpPromptCatalog> {
    const prompts: McpPromptCatalogEntry[] = [];
    const failures: { server: string; error: string }[] = [];
    for (const entry of this.entries) {
      try {
        const client = await this.promptClient(entry, signal);
        const list = await client.listPrompts({ signal });
        for (const prompt of list) {
          prompts.push({
            server: entry.status.name,
            name: prompt.name,
            ...(prompt.description ? { description: prompt.description } : {}),
            arguments: (prompt.arguments ?? []).map((argument) => ({
              name: argument.name,
              required: argument.required === true,
              ...(argument.description ? { description: argument.description } : {}),
            })),
          });
        }
      } catch (error) {
        failures.push({
          server: entry.status.name,
          error: errorMessage(error).split('\n')[0] ?? uiText('connection failed', '连接失败'),
        });
      }
    }
    return { prompts, failures };
  }

  /**
   * Expand one prompt into the text a turn receives (`/mcp prompt ...`).
   * Missing arguments are the server's business: `prompts/get` validates them.
   */
  async expandPrompt(
    server: string,
    name: string,
    args: Record<string, string>,
    signal?: AbortSignal
  ): Promise<{ text: string; messages: number }> {
    const entry = this.entryFor(server);
    if (!entry) {
      throw new MossError({
        code: ErrorCode.USER_INPUT_INVALID,
        message: uiText(`Unknown MCP server "${server}".`, `未知的 MCP 服务器「${server}」。`),
        hint: uiText(
          'List configured servers with "moss mcp list".',
          '用 "moss mcp list" 查看已配置的服务器。'
        ),
      });
    }
    const client = await this.promptClient(entry, signal);
    const result = await client.getPrompt(name, args, { signal });
    if (result.messages.length === 0) {
      throw new MossError({
        code: ErrorCode.TOOL_EXECUTION_FAILED,
        message: uiText(
          `MCP prompt "${name}" on "${server}" returned no messages.`,
          `「${server}」上的 MCP 提示词「${name}」没有返回内容。`
        ),
        recoverable: true,
      });
    }
    return { text: formatPromptMessages(result.messages), messages: result.messages.length };
  }

  /**
   * Read one resource for a user mention (`@server:uri`) or a host attachment.
   * Same lifecycle rules as prompts: deferred starts now, connecting awaits,
   * dropped gets one reconnect; the text is what a turn would receive.
   */
  async readResourceText(
    server: string,
    uri: string,
    signal?: AbortSignal
  ): Promise<{ text: string; uri: string; mimeType?: string }> {
    const entry = this.entryFor(server);
    if (!entry) {
      throw new MossError({
        code: ErrorCode.USER_INPUT_INVALID,
        message: uiText(`Unknown MCP server "${server}".`, `未知的 MCP 服务器「${server}」。`),
        hint: uiText(
          'List configured servers with "moss mcp list".',
          '用 "moss mcp list" 查看已配置的服务器。'
        ),
      });
    }
    const wanted = uri.trim();
    if (!wanted) {
      throw new MossError({
        code: ErrorCode.USER_INPUT_INVALID,
        message: uiText('An MCP resource URI is required.', '需要 MCP 资源 URI。'),
        hint: uiText(
          `Call the server's resource tool with no uri to list what "${server}" exposes.`,
          `不带 uri 调用该服务器的资源工具，可列出「${server}」暴露的资源。`
        ),
      });
    }
    const client = await this.promptClient(entry, signal, 'resources');
    const result = await client.readResource(wanted, { signal });
    if (result.contents.length === 0) {
      throw new MossError({
        code: ErrorCode.TOOL_EXECUTION_FAILED,
        message: uiText(
          `MCP resource "${wanted}" on "${server}" returned no content.`,
          `「${server}」上的 MCP 资源「${wanted}」没有返回内容。`
        ),
        recoverable: true,
      });
    }
    let mimeType: string | undefined;
    const parts: string[] = [];
    for (const content of result.contents) {
      if (mimeType === undefined && content.mimeType) mimeType = content.mimeType;
      if ('text' in content) parts.push(content.text);
      else {
        parts.push(
          `[binary resource ${content.uri}${content.mimeType ? ` (${content.mimeType})` : ''}, base64 ${String(content.blob.length)} chars]`
        );
      }
    }
    return {
      text: parts.join('\n\n'),
      uri: wanted,
      ...(mimeType ? { mimeType } : {}),
    };
  }

  /**
   * Lazy reconnect for a dropped server: rebuild the client, retry the
   * handshake once, refresh descriptors. Only an unexpected drop ('failed')
   * heals — an explicit closeAll ('closed') stays closed, and the counter
   * caps retries at one per down period so a dead server can't loop.
   */
  private serverDidNotStart(name: string, detail: string | undefined): MossError {
    const why = detail?.trim() || uiText('connection failed', '连接失败');
    return new MossError({
      code: ErrorCode.TOOL_EXECUTION_FAILED,
      message: uiText(`"${name}" did not start: ${why}`, `「${name}」没有启动：${why}`),
      hint: uiText(
        'The server was not reachable. This session will not wait on another handshake. ' +
          `Run "moss mcp test ${name}" to see the connection error, then check the command in mcp.json.`,
        '服务器连不上。本会话不会再等一次握手。' +
          `运行 "moss mcp test ${name}" 查看连接错误，再检查 mcp.json 里的命令。`
      ),
      recoverable: true,
    });
  }

  private async reconnect(entry: ServerEntry): Promise<boolean> {
    if (!entry.connectedOnce) return false;
    if (entry.status.state !== 'failed' || entry.reconnectAttempts >= 1) return false;
    entry.reconnectAttempts += 1;
    entry.status.state = 'connecting';
    entry.status.error = undefined;
    let client: McpClient | undefined;
    try {
      await entry.client.close().catch(() => undefined);
      client = this.createClient(entry.config);
      await client.connect();
      entry.descriptors = await client.listTools();
      for (const descriptor of entry.descriptors) {
        if (matchesToolPattern(entry.config.alwaysLoadTools, descriptor.name)) {
          this.ensureRealTool(client, descriptor);
        }
      }
      entry.client = client;
      // The search tool and any revealed real tools captured the old client;
      // rebuild the wire tools so future calls hit the new connection.
      entry.searchTool = this.buildSearchTool(client);
      entry.resourceTool = this.buildResourceTool(client);
      entry.promptTool = this.buildPromptTool(client);
      entry.realTools.clear();
      entry.status.state = 'connected';
      entry.connectedOnce = true;
      entry.status.toolCount = this.exposedToolCount(entry);
      entry.reconnectAttempts = 0;
      log.info(uiText('server reconnected', 'MCP 服务器已重连'), { server: entry.config.name });
      return true;
    } catch (err) {
      await client?.close().catch(() => undefined);
      entry.status.state = 'failed';
      entry.status.error =
        errorMessage(err).split('\n')[0] ?? uiText('reconnect failed', '重连失败');
      log.warn(uiText('server reconnect failed', 'MCP 服务器重连失败'), {
        server: entry.config.name,
        error: entry.status.error,
      });
      this.reportServerFailure({
        server: entry.config.name,
        phase: 'reconnect',
        state: entry.status.state,
        error: entry.status.error,
        ...(this.workspaceDir ? { workspaceDir: this.workspaceDir } : {}),
      });
      return false;
    }
  }

  /** Search tools are available immediately; calls await a bounded handshake. */
  getTools(): Tool[] {
    return this.entries
      .filter(
        (e) =>
          e.status.state === 'deferred' ||
          e.status.state === 'connecting' ||
          e.status.state === 'connected'
      )
      .flatMap((e) => [e.searchTool, e.resourceTool, e.promptTool]);
  }

  getSearchTool(serverName: string): Tool | undefined {
    return this.entries.find((e) => e.status.name === serverName)?.searchTool;
  }

  /**
   * Every tool the connected servers expose, from the `tools/list` cache taken
   * at connect time — no extra round trip, no prompt cost. Tools the host's
   * `isToolVisible` filter hides are left out, so capability discovery cannot
   * reveal a tool the host would refuse at call time.
   *
   * Capability discovery scores this catalog against the goal and then calls
   * `revealTools` for the few that matched, so a 50-tool server costs one
   * prompt line per selected tool instead of 50 schemas.
   */
  getCatalog(): McpCatalogEntry[] {
    const catalog: McpCatalogEntry[] = [];
    for (const entry of this.entries) {
      if (entry.status.state !== 'connected') continue;
      for (const descriptor of entry.descriptors) {
        if (matchesToolPattern(entry.config.deferTools, descriptor.name)) continue;
        if (!this.toolVisible(entry.status.name, descriptor.name)) continue;
        catalog.push({
          server: entry.status.name,
          tool: descriptor.name,
          wireName: mcpToolWireName(entry.status.name, descriptor.name),
          description: capToolDescription(descriptor.description ?? ''),
        });
      }
    }
    return catalog;
  }

  /**
   * Install the named tools so they are directly callable, without the model
   * having to run the search meta-tool first. Unknown, unreachable and
   * host-hidden wire names are ignored (a stale catalog must not throw
   * mid-run). Returns what was actually revealed, so the caller can report only
   * what exists.
   */
  revealTools(wireNames: readonly string[]): string[] {
    const revealed: string[] = [];
    for (const wireName of wireNames) {
      for (const entry of this.entries) {
        if (entry.status.state !== 'connected') continue;
        const matches = entry.descriptors.filter(
          (descriptor) => mcpToolWireName(entry.status.name, descriptor.name) === wireName
        );
        if (matches.length === 0) continue;
        for (const descriptor of matches) {
          if (!this.toolVisible(entry.status.name, descriptor.name)) continue;
          revealed.push(this.ensureRealTool(entry.client, descriptor));
        }
        break;
      }
    }
    return revealed;
  }

  /** Close every connection (stdio children terminated). Never throws. */
  async closeAll(): Promise<void> {
    for (const entry of this.entries) {
      // Mark deferred before close so a never-started server does not spawn.
      if (entry.status.state === 'deferred') entry.status.state = 'closed';
    }
    await Promise.allSettled(this.entries.map((e) => e.client.close()));
    await Promise.allSettled(this.entries.map((e) => e.ready));
    for (const entry of this.entries) {
      if (entry.status.state === 'connected' || entry.status.state === 'connecting') {
        entry.status.state = 'closed';
      }
    }
  }

  /** The system-prompt index layer: one line per server, no tool schemas. */
  buildPromptLayer(): string {
    return buildMcpPromptLayer(this);
  }

  /** Connected server names (failed servers are excluded). */
  connectedServerNames(): string[] {
    return this.entries.filter((e) => e.status.state === 'connected').map((e) => e.status.name);
  }

  /**
   * Resolve a wire name that was not in the turn's tool list yet.
   * A server still connecting is awaited (bounded by its connect timeout,
   * and by `signal`). After the handshake, a catalog hit is registered and
   * returned. Unknown names and servers that failed return undefined;
   * `missingToolReason` explains the failure. A tool the host hides is refused
   * with a `TOOL_NOT_ALLOWED` error carrying that same reason, so the model
   * cannot spend a turn on a call the host would deny.
   */
  async resolveCallableTool(wireName: string, signal?: AbortSignal): Promise<Tool | undefined> {
    const entry = this.entryForWireName(wireName);
    if (!entry) return undefined;
    this.ensureStarted(entry);
    await this.waitUntilReady(entry, signal);
    if (entry.status.state !== 'connected') return undefined;
    if (wireName === entry.searchTool.name) return entry.searchTool;
    if (wireName === entry.resourceTool.name) return entry.resourceTool;
    if (wireName === entry.promptTool.name) return entry.promptTool;
    const descriptor = entry.descriptors.find(
      (candidate) => mcpToolWireName(entry.status.name, candidate.name) === wireName
    );
    if (descriptor && !this.toolVisible(entry.status.name, descriptor.name)) {
      throw this.hiddenToolError(entry.status.name, descriptor.name);
    }
    const existing = entry.realTools.get(wireName);
    if (existing) return existing;
    if (!descriptor) return undefined;
    this.ensureRealTool(entry.client, descriptor);
    return entry.realTools.get(wireName);
  }

  /**
   * Replaces "Unknown tool" when the server is down or closed, or when the host
   * hidden the tool. For a hidden tool this is the same reason
   * `resolveCallableTool` refuses with.
   */
  missingToolReason(wireName: string): string | undefined {
    const entry = this.entryForWireName(wireName);
    if (!entry) return undefined;
    const serverTool = entry.descriptors.find(
      (candidate) => mcpToolWireName(entry.status.name, candidate.name) === wireName
    )?.name;
    if (serverTool !== undefined && !this.toolVisible(entry.status.name, serverTool)) {
      return this.hiddenToolReason(entry.status.name, serverTool);
    }
    if (entry.status.state === 'failed') {
      const reason = entry.status.error?.trim() || 'connection failed';
      return `MCP server "${entry.status.name}" failed to connect: ${reason}. Its tools are not available.`;
    }
    if (entry.status.state === 'closed') {
      return `MCP server "${entry.status.name}" is closed. Its tools are not available.`;
    }
    return undefined;
  }

  private entryForWireName(wireName: string): ServerEntry | undefined {
    if (!wireName.startsWith('mcp__')) return undefined;
    let match: ServerEntry | undefined;
    let matchLength = 0;
    for (const entry of this.entries) {
      const prefix = mcpServerWirePrefix(entry.status.name);
      if (wireName.startsWith(prefix) && prefix.length > matchLength) {
        match = entry;
        matchLength = prefix.length;
      }
    }
    return match;
  }

  /** Handshake wait. `ready` already rejects nothing and is connect-timeout bounded. */
  private async waitUntilReady(entry: ServerEntry, signal?: AbortSignal): Promise<void> {
    if (entry.status.state !== 'connecting') return;
    if (signal?.aborted) {
      throw new MossError({ code: ErrorCode.USER_ABORTED, message: 'Operation aborted' });
    }
    if (!signal) {
      await entry.ready;
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        signal.removeEventListener('abort', onAbort);
        reject(new MossError({ code: ErrorCode.USER_ABORTED, message: 'Operation aborted' }));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      entry.ready.then(
        () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        (err: unknown) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
    });
  }

  /** Create (or reuse) the real moss Tool wrapping a server tool, and install
   *  it through the host registerTool hook. Returns the wire name. A hidden
   *  tool is never created or registered; callers filter it out too, so the
   *  returned name is not a promise that the tool exists. */
  private ensureRealTool(client: McpClient, descriptor: McpToolDescriptor): string {
    const serverName = this.entryFor(client.name)?.status.name ?? client.name;
    const wireName = mcpToolWireName(client.name, descriptor.name);
    if (!this.toolVisible(serverName, descriptor.name)) return wireName;
    const existing = this.entryFor(client.name)?.realTools.get(wireName);
    if (existing) return wireName;

    const firstLine =
      capToolDescription(firstDescriptionLine(descriptor.description)) ||
      `MCP tool "${descriptor.name}" on server "${client.name}"`;

    const tool: Tool = {
      name: wireName,
      description:
        `${firstLine}\n\nMCP tool "${descriptor.name}" on server "${client.name}". ` +
        'Arguments are passed through to the server; the exact schema is fetched on first call. ' +
        'Find tools with the mcp__<server>__search meta-tool.',
      // No sideEffectClass: MCP tools are unknown external effects, so the
      // approval default (local_write) routes every call through approval.
      // retainResult: documentation and other MCP payloads stay in full when
      // older tool results are folded (rdk-docs search_docs / get_page included).
      metadata: { retainResult: true },
      inputSchema: { type: 'object', properties: {} },
      execute: (input: Record<string, unknown>, ctx: ToolContext) =>
        this.executeRealTool(client, descriptor, tool, input, ctx),
      // The loop prefers this over execute(): it receives the image blocks and
      // the structuredContent the server sent, instead of only the flattened
      // text. execute() stays as the string form for callers that want text.
      executeStructured: (input: Record<string, unknown>, ctx: ToolContext) =>
        this.executeRealToolStructured(client, descriptor, tool, input, ctx),
    };
    this.entryFor(client.name)?.realTools.set(wireName, tool);
    this.registerTool(tool);
    return wireName;
  }

  private entryFor(serverName: string): ServerEntry | undefined {
    return this.entries.find((e) => e.status.name === serverName);
  }

  /**
   * `execute()` for a real server tool: the string form. It runs the same call
   * as {@link executeRealToolStructured} and projects the structured content to
   * text, so a caller that only wants text sees the same words as the agent
   * loop (which prefers `executeStructured`) and a text-only result is
   * byte-identical to the pre-fidelity output.
   */
  private async executeRealTool(
    client: McpClient,
    descriptor: McpToolDescriptor,
    tool: Tool,
    input: Record<string, unknown>,
    ctx: ToolContext
  ): Promise<string> {
    const result = await this.callRealTool(client, descriptor, tool, input, ctx);
    const text = contentBlocksToText(
      await toolCallResultToContent(result, {
        attachImages: ctx.supportsImages !== false,
        carryBinary: this.binaryCarrier(client.name, descriptor, tool, ctx),
      })
    );
    return (
      text ||
      uiText(
        `(no content from mcp tool "${descriptor.name}")`,
        `（mcp 工具「${descriptor.name}」没有内容）`
      )
    );
  }

  /**
   * The host sink bridge for one call: asks `ctx.mcpBinaryContentSink` for every
   * block the shared contract cannot carry and returns its reference text.
   * A missing sink, a `undefined` answer and a throw all leave the legacy
   * placeholder in place; a throwing sink is logged and never fails the call.
   */
  private binaryCarrier(
    serverName: string,
    descriptor: McpToolDescriptor,
    tool: Tool,
    ctx: ToolContext
  ): ((block: CarriedBinaryBlock) => Promise<string | undefined>) | undefined {
    const sink = ctx.mcpBinaryContentSink;
    if (!sink) return undefined;
    return async (block) => {
      const content: McpBinaryContent = {
        server: serverName,
        serverTool: descriptor.name,
        toolName: tool.name,
        kind: block.kind,
        data: block.data,
        ...(block.mimeType ? { mimeType: block.mimeType } : {}),
        ...(block.kind === 'binary-resource' ? { uri: block.uri } : {}),
        ...(ctx.workspaceDir ? { workspaceDir: ctx.workspaceDir } : {}),
        ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
        ...(ctx.sessionKey ? { sessionKey: ctx.sessionKey } : {}),
      };
      try {
        const reference = await sink(content);
        const text = reference?.text?.trim();
        return text ? text : undefined;
      } catch (err) {
        log.warn(uiText('binary content sink failed', '二进制内容保存回调失败'), {
          server: content.server,
          tool: content.toolName,
          error: errorMessage(err),
        });
        return undefined;
      }
    };
  }

  /**
   * `executeStructured()` for a real server tool: the image blocks and the
   * marked `structuredContent` JSON the server sent, carried instead of being
   * flattened to text. A model the run declared text-only (`ctx.supportsImages
   * === false`) keeps the placeholder text only, the same guard `read_image`
   * applies, so an image block is never attached where the provider would
   * reject it.
   */
  private async executeRealToolStructured(
    client: McpClient,
    descriptor: McpToolDescriptor,
    tool: Tool,
    input: Record<string, unknown>,
    ctx: ToolContext
  ): Promise<StructuredToolResult> {
    const result = await this.callRealTool(client, descriptor, tool, input, ctx);
    return {
      content: await toolCallResultToContent(result, {
        attachImages: ctx.supportsImages !== false,
        carryBinary: this.binaryCarrier(client.name, descriptor, tool, ctx),
      }),
    };
  }

  /**
   * The one call path both execute forms use: reconnect, approval, lazy schema,
   * transport, failure reporting and the server's `isError` verdict. Keeping it
   * single means the text and structured results can never drift.
   */
  private async callRealTool(
    client: McpClient,
    descriptor: McpToolDescriptor,
    tool: Tool,
    input: Record<string, unknown>,
    ctx: ToolContext
  ): Promise<McpToolCallResult> {
    // A revealed tool outlives its connection in the host registry; a dropped
    // server gets one lazy reconnect attempt before the call fails with a
    // clear reason. The reconnect swaps entry.client, so re-resolve it.
    const entryBefore = this.entryFor(client.name);
    if (entryBefore && entryBefore.status.state !== 'connected') {
      if (entryBefore.status.state === 'deferred') {
        this.ensureStarted(entryBefore);
        await entryBefore.ready;
      }
      if (entryBefore.status.state !== 'connected' && !entryBefore.connectedOnce) {
        throw this.serverDidNotStart(client.name, entryBefore.status.error);
      }
      const reconnected =
        entryBefore.status.state === 'connected' ? true : await this.reconnect(entryBefore);
      if (!reconnected) {
        throw new MossError({
          code: ErrorCode.TOOL_EXECUTION_FAILED,
          message: uiText(
            `mcp tool "${descriptor.name}" on "${client.name}" is not callable: server state is "${entryBefore.status.state}".`,
            `「${client.name}」上的 mcp 工具「${descriptor.name}」不可调用：服务器状态为「${entryBefore.status.state}」。`
          ),
          hint: uiText(
            'The MCP connection dropped and a reconnect attempt failed; check the server, then retry.',
            'MCP 连接已断开且重连失败；请检查服务器后再试。'
          ),
          recoverable: true,
        });
      }
    }
    const entry = this.entryFor(client.name);
    const liveClient = entry?.client ?? client;
    const serverName = entry?.status.name ?? client.name;
    const workspaceDir = ctx.workspaceDir || this.workspaceDir;
    // A revealed tool can outlive the host's decision: re-ask visibility at the
    // call boundary so a tool hidden after it was installed cannot run either.
    if (!this.toolVisible(serverName, descriptor.name)) {
      throw this.hiddenToolError(serverName, descriptor.name);
    }
    await this.assertToolApproved(serverName, descriptor, tool, input, ctx);
    // First call is the lazy-schema trigger: pull the (already cached)
    // descriptor and attach the true schema so subsequent requests render it.
    if (tool.inputSchema.properties && Object.keys(tool.inputSchema.properties).length === 0) {
      const fresh = liveClient.findCachedTool(descriptor.name) ?? undefined;
      const schema = (fresh ?? descriptor).inputSchema;
      const normalized = normalizeMcpInputSchema(schema);
      if (
        normalized.type === 'object' &&
        typeof normalized.properties === 'object' &&
        normalized.properties !== null &&
        !Array.isArray(normalized.properties)
      ) {
        tool.inputSchema = {
          ...normalized,
          type: 'object',
          properties: normalized.properties as Record<string, unknown>,
          ...(Array.isArray(normalized.required)
            ? {
                required: normalized.required.filter(
                  (name): name is string => typeof name === 'string'
                ),
              }
            : {}),
        };
      }
    }
    let result: McpToolCallResult;
    try {
      result = await liveClient.callTool(descriptor.name, input ?? {}, {
        signal: ctx.abortSignal,
      });
    } catch (error) {
      // A cancellation is the caller's decision, not a server failure.
      if (!isAbortFailure(error, ctx.abortSignal)) {
        this.reportServerFailure({
          server: serverName,
          phase: 'call',
          state: entry?.status.state ?? 'failed',
          error: errorMessage(error).split('\n')[0] ?? 'call failed',
          toolName: tool.name,
          serverTool: descriptor.name,
          ...(workspaceDir ? { workspaceDir } : {}),
        });
      }
      throw error;
    }
    if (result.isError) {
      const text = toolCallResultToText(result);
      throw new MossError({
        code: ErrorCode.TOOL_EXECUTION_FAILED,
        message: uiText(
          `mcp tool "${descriptor.name}" on "${client.name}" reported an error: ${text}`,
          `「${client.name}」上的 mcp 工具「${descriptor.name}」返回错误：${text}`
        ),
        hint: uiText(
          'The server executed the call and returned isError=true; fix the arguments or server state.',
          '服务器已执行调用并返回 isError=true；请修正参数或服务器状态。'
        ),
        recoverable: true,
        // An isError result is an exception, so its blocks cannot ride the
        // structured result; keep the machine-readable payload on the error for
        // hosts/diagnostics instead of dropping it.
        ...(result.structuredContent !== undefined
          ? { context: { structuredContent: result.structuredContent } }
          : {}),
      });
    }
    return result;
  }

  /**
   * The host's last-moment approval for one real server tool call (contracts
   * `McpToolApprovalPolicy`, threaded per call through `ToolContext` the way
   * the device ports are). The search / resources / prompts meta-tools never
   * reach a server-side tool, so they are never gated. Only an exact `true`
   * grants; a missing policy leaves the registry exactly as it was and the
   * agent approval layer still governs an agent run.
   */
  private async assertToolApproved(
    server: string,
    descriptor: McpToolDescriptor,
    tool: Tool,
    input: Record<string, unknown>,
    ctx: ToolContext
  ): Promise<void> {
    const policy = ctx.mcpToolApprovalPolicy;
    if (policy === undefined) return;
    const workspaceDir = ctx.workspaceDir || this.workspaceDir;
    const request: McpToolApprovalRequest = {
      toolName: tool.name,
      serverTool: descriptor.name,
      server,
      input,
      ...(workspaceDir ? { workspaceDir } : {}),
      ...(ctx.toolCallId ? { toolCallId: ctx.toolCallId } : {}),
    };
    let approved = false;
    if (policy === true) {
      approved = true;
    } else if (typeof policy === 'function') {
      try {
        approved = (await policy(request)) === true;
      } catch (error) {
        throw new MossError({
          code: ErrorCode.TOOL_EXECUTION_FAILED,
          message: uiText(
            `mcp tool "${descriptor.name}" on "${server}" approval check failed: ${errorMessage(error)}`,
            `「${server}」上的 mcp 工具「${descriptor.name}」审批检查失败：${errorMessage(error)}`
          ),
          cause: error,
          recoverable: false,
        });
      }
    }
    if (!approved) {
      throw new MossError({
        code: ErrorCode.TOOL_EXECUTION_FAILED,
        message: uiText(
          `mcp tool "${descriptor.name}" on "${server}" was not approved by the host; the server was not called.`,
          `「${server}」上的 mcp 工具「${descriptor.name}」未获宿主批准；服务器未被调用。`
        ),
        hint: uiText(
          'The host approval policy denied this call. Ask the user to approve it or use another tool.',
          '宿主审批策略拒绝了这次调用。请让用户批准后再试，或改用其他工具。'
        ),
        recoverable: false,
      });
    }
  }

  private async readyMetaClient(
    client: McpClient,
    operation: { en: string; zh: string; plural?: boolean; reconnectHint?: boolean }
  ): Promise<McpClient> {
    const entry = this.entryFor(client.name);
    let liveClient = entry?.client ?? client;
    if (entry && (entry.status.state === 'deferred' || entry.status.state === 'connecting')) {
      this.ensureStarted(entry);
      await entry.ready;
    }
    if (entry && entry.status.state !== 'connected') {
      if (!entry.connectedOnce) throw this.serverDidNotStart(client.name, entry.status.error);
      if (!(await this.reconnect(entry))) {
        throw new MossError({
          code: ErrorCode.TOOL_EXECUTION_FAILED,
          message: uiText(
            `${operation.en} on "${client.name}" ${operation.plural ? 'are' : 'is'} not callable: server state is "${entry.status.state}".`,
            `「${client.name}」${operation.zh}不可调用：服务器状态为「${entry.status.state}」。`
          ),
          ...(operation.reconnectHint
            ? {
                hint: uiText(
                  'The MCP connection dropped and a reconnect attempt failed; check the server, then retry.',
                  'MCP 连接已断开且重连失败；请检查服务器后再试。'
                ),
              }
            : {}),
          recoverable: true,
        });
      }
      liveClient = entry.client;
    }
    return liveClient;
  }

  /**
   * D4: per-server resources meta-tool. List with no uri; read with a uri.
   * Resources are read-only context the server publishes (docs, device state),
   * so this tool is readonly and never requires approval.
   */
  /**
   * D4: per-server prompts meta-tool. With no name it lists prompt templates;
   * with a name it expands one through `prompts/get` (arguments are strings).
   */
  private buildPromptTool(client: McpClient): Tool {
    const declared = mcpPromptToolDeclaration(client.name);
    return {
      name: declared.name,
      description: declared.description,
      metadata: {
        sideEffectClass: 'readonly',
        planMode: 'allow',
        permissionBoundary: 'Expands an MCP prompt template; no server-side mutation.',
        retainResult: true,
      },
      inputSchema: declared.inputSchema,
      execute: async (
        input: { name?: string; arguments?: Record<string, string> },
        ctx: ToolContext
      ) => {
        const liveClient = await this.readyMetaClient(client, {
          en: 'mcp prompts',
          zh: '的提示词',
          plural: true,
        });
        const name = typeof input?.name === 'string' ? input.name.trim() : '';
        if (!name) {
          const prompts = await liveClient.listPrompts({ signal: ctx.abortSignal });
          if (prompts.length === 0) {
            return `MCP server "${client.name}" exposes no prompts.`;
          }
          const lines = prompts.map((prompt) => {
            const args = (prompt.arguments ?? [])
              .map((arg) => `${arg.name}${arg.required ? '' : '?'}`)
              .join(', ');
            const suffix = args ? ` (${args})` : '';
            return `- ${prompt.name}${suffix}${prompt.description ? ` — ${prompt.description}` : ''}`;
          });
          return `MCP server "${client.name}" prompts (${prompts.length}):\n${lines.join('\n')}\n\nCall again with name="<prompt>" and arguments={...} to expand one.`;
        }
        const args: Record<string, string> = {};
        if (
          input?.arguments &&
          typeof input.arguments === 'object' &&
          !Array.isArray(input.arguments)
        ) {
          for (const [key, value] of Object.entries(input.arguments)) {
            if (typeof value === 'string') args[key] = value;
            else if (value !== undefined && value !== null) args[key] = String(value);
          }
        }
        const result = await liveClient.getPrompt(name, args, { signal: ctx.abortSignal });
        if (result.messages.length === 0) {
          return `MCP prompt "${name}" returned no messages.`;
        }
        return formatPromptMessages(result.messages);
      },
    };
  }

  private buildResourceTool(client: McpClient): Tool {
    const declared = mcpResourceToolDeclaration(client.name);
    return {
      name: declared.name,
      description: declared.description,
      metadata: {
        sideEffectClass: 'readonly',
        planMode: 'allow',
        permissionBoundary: 'Reads resources the MCP server publishes; no server-side mutation.',
        retainResult: true,
      },
      inputSchema: declared.inputSchema,
      execute: async (input: { uri?: string; refresh?: boolean }, ctx: ToolContext) => {
        const live = await this.readyMetaClient(client, {
          en: 'mcp resources',
          zh: '的资源',
          plural: true,
        });
        const uri = typeof input?.uri === 'string' ? input.uri.trim() : '';
        if (!uri) {
          const resources = await live.listResources({
            refresh: input?.refresh === true,
            signal: ctx.abortSignal,
          });
          if (resources.length === 0) {
            return `MCP server "${client.name}" exposes no resources.`;
          }
          const lines = resources.map((resource) => {
            const label =
              resource.name && resource.name !== resource.uri ? ` ${resource.name}` : '';
            const mime = resource.mimeType ? ` [${resource.mimeType}]` : '';
            return `- ${resource.uri}${label}${mime}${
              resource.description ? ` — ${resource.description}` : ''
            }`;
          });
          return `MCP server "${client.name}" resources (${resources.length}):\n${lines.join('\n')}\n\nCall this tool again with uri="<uri>" to read one.`;
        }
        const result = await live.readResource(uri, { signal: ctx.abortSignal });
        if (result.contents.length === 0) {
          return `MCP resource "${uri}" returned no content.`;
        }
        const parts = result.contents.map((content) => {
          if ('text' in content) return content.text;
          return `[binary resource ${content.uri}${content.mimeType ? ` (${content.mimeType})` : ''}, base64 ${content.blob.length} chars]`;
        });
        return parts.join('\n\n');
      },
    };
  }

  private buildSearchTool(client: McpClient): Tool {
    const declared = mcpSearchToolDeclaration(client.name);
    return {
      name: declared.name,
      description: declared.description,
      metadata: {
        sideEffectClass: 'readonly',
        planMode: 'allow',
        permissionBoundary:
          'Reads the tool index of a connected MCP server; no server-side effects.',
        // Search listings and server pages (search_docs, get_page, and every
        // other MCP result) are the evidence the answer cites. Do not fold them.
        retainResult: true,
      },
      inputSchema: declared.inputSchema,
      execute: async (input: { query?: string; refresh?: boolean }, ctx: ToolContext) => {
        const liveClient = await this.readyMetaClient(client, {
          en: 'mcp search',
          zh: '上的 mcp 搜索',
          reconnectHint: true,
        });
        const entry = this.entryFor(client.name);
        const query = typeof input?.query === 'string' ? input.query.trim().toLowerCase() : '';
        const tools = await liveClient.listTools({
          refresh: input?.refresh === true,
          signal: ctx.abortSignal,
        });
        if (entry && entry.status.state === 'connected') {
          entry.descriptors = tools;
          entry.status.toolCount = this.exposedToolCount(entry);
        }
        // A hidden tool is not listed, so the model cannot reveal a call the
        // host would refuse. The counts say how many the host keeps out.
        const visible = tools.filter((tool) => this.toolVisible(client.name, tool.name));
        const hiddenCount = tools.length - visible.length;
        const hiddenNote = hiddenCount > 0 ? ` (${hiddenCount} hidden by the host)` : '';
        if (tools.length === 0) {
          return `MCP server "${client.name}" exposes no tools.`;
        }
        if (visible.length === 0) {
          return `MCP server "${client.name}" exposes ${tools.length} tool(s), but the host hides all of them; none are callable here.`;
        }
        const matched = visible.filter((t) => {
          if (!query) return true;
          return (
            t.name.toLowerCase().includes(query) ||
            (t.description ?? '').toLowerCase().includes(query)
          );
        });
        // Lazy registration: whatever the model can see here becomes callable.
        const lines: string[] = [];
        for (const t of matched) {
          const wireName = this.ensureRealTool(liveClient, t);
          const desc = capToolDescription(
            (t.description ?? '(no description)').split('\n')[0] ?? ''
          );
          lines.push(
            `- ${wireName}: ${desc}${wireName.endsWith(`__${t.name}`) ? '' : ` (server tool: ${t.name})`}`
          );
        }
        const header =
          `MCP server "${client.name}": ${matched.length}/${visible.length} tool(s)` +
          hiddenNote +
          (query ? ` matching "${(input.query ?? '').trim()}"` : '') +
          '. All of them are now registered and callable by the names below.';
        if (matched.length === 0) {
          return `MCP server "${client.name}": no tools match "${(input.query ?? '').trim()}" (${visible.length} visible${hiddenNote}). Drop the query or set refresh=true.`;
        }
        return `${header}\n${lines.join('\n')}`;
      },
    };
  }
}

/**
 * D4: `alwaysLoadTools` / `deferTools` matcher. Exact names, plus `prefix*`
 * and a bare `*` (which matches everything — useful for a tiny server).
 */
export function matchesToolPattern(
  patterns: readonly string[] | undefined,
  toolName: string
): boolean {
  if (!patterns || patterns.length === 0) return false;
  return patterns.some((pattern) => {
    const trimmed = pattern.trim();
    if (!trimmed) return false;
    if (trimmed === '*') return true;
    if (trimmed.endsWith('*')) return toolName.startsWith(trimmed.slice(0, -1));
    return trimmed === toolName;
  });
}

/** Description budget for one MCP tool in the prompt/catalog (D4). */
export const MAX_MCP_TOOL_DESCRIPTION_CHARS = 4096;

export function capToolDescription(
  description: string,
  max = MAX_MCP_TOOL_DESCRIPTION_CHARS
): string {
  if (description.length <= max) return description;
  return `${description.slice(0, max - 1)}…`;
}

/**
 * Schema of the per-server prompts meta-tool (D4). Lists prompt templates with
 * no name; expands one prompt with a name + string arguments.
 */
export function mcpPromptToolDeclaration(serverName: string): {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: {
      name: { type: 'string'; description: string };
      arguments: { type: 'object'; description: string; additionalProperties: { type: 'string' } };
    };
  };
} {
  return {
    name: `${mcpServerWirePrefix(serverName)}prompts`,
    description:
      `List or expand MCP prompts on "${serverName}". Call with no name to list the ` +
      'server prompt templates; call with name + arguments to get the prompt messages.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Prompt name to expand; omit to list prompts.' },
        arguments: {
          type: 'object',
          description: 'String arguments for the prompt template.',
          additionalProperties: { type: 'string' },
        },
      },
    },
  };
}

/**
 * Schema of the per-server resources meta-tool (D4). Lists resources with no
 * uri, reads one resource with a uri.
 */
export function mcpResourceToolDeclaration(serverName: string): {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: {
      uri: { type: 'string'; description: string };
      refresh: { type: 'boolean'; description: string };
    };
  };
} {
  return {
    name: `${mcpServerWirePrefix(serverName)}resources`,
    description:
      `List or read MCP resources on "${serverName}". Call with no uri to list ` +
      'the resources the server publishes (files, docs, device state); call with a uri ' +
      'to read that resource.',
    inputSchema: {
      type: 'object',
      properties: {
        uri: { type: 'string', description: 'Resource URI to read; omit to list resources.' },
        refresh: { type: 'boolean', description: 'Re-fetch the resource list (default: cached).' },
      },
    },
  };
}

/**
 * Schema of the per-server search meta-tool. The registry's search tool and
 * the context report both use this so the measured schema is the one sent.
 */
export function mcpSearchToolDeclaration(serverName: string): {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: {
      query: { type: 'string'; description: string };
      refresh: { type: 'boolean'; description: string };
    };
  };
} {
  return {
    name: `${mcpServerWirePrefix(serverName)}search`,
    description:
      `List MCP tools on "${serverName}" (name + description, no schemas). ` +
      'Optional query filters by substring. Each listed tool is then callable as ' +
      `mcp__${sanitizeSegment(serverName)}__<tool>.`,
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Optional substring filter on tool name or description.',
        },
        refresh: {
          type: 'boolean',
          description: 'Re-fetch the tool list from the server (default: cached).',
        },
      },
    },
  };
}

/**
 * Cache-stable MCP index. Names only: no tool counts and no connection state,
 * both of which change when a handshake finishes and bust the prefix.
 * Empty when nothing is configured.
 */
export function buildMcpStableIndex(serverNames: readonly string[]): string {
  const names = [
    ...new Set(serverNames.map((name) => name.trim()).filter((name) => name.length > 0)),
  ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (names.length === 0) return '';
  const lines = names.map((name) => `- ${name}: \`${mcpServerWirePrefix(name)}search\``);
  return [
    '## MCP Tool Servers',
    'Server tools are not inlined. Call `mcp__<server>__search`, then `mcp__<server>__<tool>`.',
    ...lines,
  ].join('\n');
}

/**
 * Prompt layer for servers that have finished connecting. Still empty while
 * a server is connecting or failed, so a late handshake test can tell the
 * states apart. The CLI caches {@link buildMcpStableIndex} from config names
 * separately; this function must not grow a count or a connecting line.
 */
export function buildMcpPromptLayer(registry: {
  getStatuses(): readonly { name: string; state: string; toolCount?: number }[];
}): string {
  const servers = registry.getStatuses().filter((s) => s.state === 'connected');
  if (servers.length === 0) return '';
  return buildMcpStableIndex(servers.map((server) => server.name));
}
