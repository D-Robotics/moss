/**
 * MCP host contract — one server configuration the host hands to moss, and the
 * ports through which moss asks that host for the things only the host knows.
 *
 * The machinery behind the ports lives in `packages/core/src/mcp/`: the
 * pi-mcp client wrapper, the per-server status and catalogs, the lazy reveal
 * policy, the search/resources/prompts meta-tools and the system-prompt layer.
 * A host supplies the server list plus these answers and gets that back; it
 * does not re-implement transports, naming or lifecycle.
 *
 * Design rules (the same ones the device contract follows):
 * - Pure types only; no runtime imports from other layers.
 * - Credentials are resolved at connect time and never stored in the config: a
 *   server config stays loggable, the host's token minting does not.
 * - A per-server failure never takes the other servers down with it.
 */

/** Transport configured for one MCP server. Protocol transport is implemented by pi-mcp. */
export type McpTransportKind = 'stdio' | 'http';

/** Moss-owned server configuration. This is what the host hands to the registry. */
export interface McpServerConfig {
  name: string;
  transport: McpTransportKind;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Use the environment captured before project .env loading. */
  startupEnvOnly?: boolean;
  url?: string;
  headers?: Record<string, string>;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
  deferStart?: boolean;
  alwaysLoadTools?: string[];
  deferTools?: string[];
}

/**
 * What one connection may add on top of the config it came from: `env` for a
 * stdio child process, `headers` for a streamable-http request. These are
 * secrets; they are used once per connect and never logged or cached.
 */
export interface McpServerCredentials {
  env?: Record<string, string>;
  headers?: Record<string, string>;
}

/** What a `McpCredentialResolver` is asked, once per connection attempt. */
export interface McpCredentialRequest {
  /** The config being connected. Read its identity, never expect a secret in it. */
  server: McpServerConfig;
  /** The workspace the host gave the registry, when it gave one. */
  workspaceDir?: string;
}

/**
 * Host-supplied credentials for one server connection. A host that mints an
 * OAuth token, reads a per-account key, or forwards the caller's bearer token
 * supplies this instead of baking a secret into `McpServerConfig`: the config
 * may be serialized, logged and shared, the answer is used once.
 *
 * `env` is merged over the config's `env` for a stdio child and `headers` over
 * the config's `headers` for an http request; the resolver's values win per
 * key. It is asked once per connect and once for the lazy reconnect, and may
 * be async. A throw fails that server's connection with the resolver's message
 * like any other connect failure; the other servers keep running. `undefined`
 * means the config is enough.
 */
export type McpCredentialResolver = (
  request: McpCredentialRequest
) => McpServerCredentials | undefined | Promise<McpServerCredentials | undefined>;

/** What a `McpToolApprovalPolicy` is asked about one server tool call. */
export interface McpToolApprovalRequest {
  /** Registry wire name the model called: `mcp__<server>__<tool>`. */
  toolName: string;
  /** The server's own tool name (not the wire name). */
  serverTool: string;
  /** Server name as configured. */
  server: string;
  /** Arguments the caller passed through to the server. */
  input: Record<string, unknown>;
  /** The run's workspace, when the registry or the caller's tool context has one. */
  workspaceDir?: string;
  /** The caller's tool call id, when it has one. */
  toolCallId?: string;
}

/**
 * Host-supplied approval for one real MCP server tool call — not for the
 * server's search / resources / prompts meta-tools, which only read the
 * server's index and never reach a server-side tool. The registry's real
 * tools deliberately declare no side-effect class, so the agent approval layer
 * routes every call through approval; this port is for a host that executes
 * registry tools outside an agent run, or that wants its own standing decision
 * applied at the last moment before the server is called.
 *
 * `true` approves every call; a predicate approves exactly the calls it
 * returns `true` for and receives `{ toolName, serverTool, server, input,
 * workspaceDir, toolCallId }`. Only an exact `true` grants — `false`,
 * `undefined` and a truthy non-boolean from a JavaScript host all leave the
 * call unapproved. The predicate may be async. A denied call throws before the
 * server sees anything; it does not change that server's status and is not a
 * connection failure. Undefined leaves the registry exactly as it is today (no
 * registry-level gate; the agent approval layer still governs an agent run).
 */
export type McpToolApprovalPolicy =
  | boolean
  | ((request: McpToolApprovalRequest) => boolean | Promise<boolean>);

/** What an `McpToolVisibilityFilter` is asked about one server tool. */
export interface McpToolVisibilityRequest {
  /** Server name as configured. */
  server: string;
  /** The server's own tool name (not the wire name). */
  serverTool: string;
  /** `mcp__<server>__<tool>` — the name the model would call. */
  wireName: string;
}

/**
 * Host-supplied visibility filter for real MCP server tools. Return exactly
 * `true` to keep a tool; `false`, `undefined` and a truthy non-boolean from a
 * JavaScript host all hide it. A tool the filter hides is left out of
 * `getCatalog()`, out of the per-server search listing (so it is never revealed
 * into the model's tool list), and out of the prompt/status tool counts, and
 * `resolveCallableTool` refuses it with the same reason `missingToolReason`
 * gives. A filter that throws hides that tool (the host's answer is unknown, so
 * moss does not offer what the host may refuse) and is logged; it never breaks
 * the registry or the other tools.
 *
 * This is the catalog-side twin of `McpToolApprovalPolicy`: a host whose
 * approval layer denies a tool hands the same decision here, so the model never
 * sees a tool it would be refused at call time and spend a turn on it. The
 * filter is asked wherever the model-facing surface is built, before a server
 * is called, and again at call time, so a tool revealed before the host's
 * decision changed cannot run either. The per-server `search` / `resources` /
 * `prompts` meta-tools are moss's own index and are never hidden.
 */
export type McpToolVisibilityFilter = (request: McpToolVisibilityRequest) => boolean;

/** Where a server failed: the initial handshake, the lazy reconnect, or a tool call. */
export type McpFailurePhase = 'connect' | 'reconnect' | 'call';

/**
 * One failed server event. The registry's per-server status stays the source
 * of truth for state and tool counts; this record is what the host routes to
 * its own telemetry, banners or probe endpoints.
 */
export interface McpServerFailure {
  /** Server name as configured. */
  server: string;
  phase: McpFailurePhase;
  /** Registry state right after the failure (`failed`, or the state the call failed in). */
  state: string;
  /** First line of the error; safe to log. */
  error: string;
  /** Wire name of the tool whose call failed. Only for `phase: 'call'`. */
  toolName?: string;
  /** The server's own tool name. Only for `phase: 'call'`. */
  serverTool?: string;
  /** The workspace the host gave the registry, when it gave one. */
  workspaceDir?: string;
}

/**
 * Host-supplied sink for MCP failures. Without one, a failed server is only a
 * status entry and a log line — which is all the CLI needs, and not enough for
 * a host that shows per-server health or retries on its own schedule. A
 * throwing reporter is logged and ignored: reporting must never break the
 * registry or the run.
 */
export type McpFailureReporter = (failure: McpServerFailure) => void;

/**
 * One MCP content block the shared `ToolContentBlock` contract cannot carry: an
 * `audio` block, or an embedded resource whose blob is not an image. The shared
 * contract has text, image and resource members only, and the transcript and
 * provider paths are built around those; adding a bytes member here would put
 * base64 into every session JSONL and every model message for a payload the
 * provider types cannot accept anyway. Instead the host persists the bytes and
 * hands back a reference.
 */
export interface McpBinaryContent {
  /** Server name as configured. */
  server: string;
  /** The server's own tool name (not the wire name). */
  serverTool: string;
  /** `mcp__<server>__<tool>` — the tool the model called. */
  toolName: string;
  /** `audio` is an MCP audio block; `binary-resource` is a non-image resource blob. */
  kind: 'audio' | 'binary-resource';
  /** Base64 exactly as the server sent it. */
  data: string;
  /** The server-declared mime type, when it sent one. */
  mimeType?: string;
  /** Resource URI, for `binary-resource` only. */
  uri?: string;
  /** The run's workspace, when the registry or the tool context has one. */
  workspaceDir?: string;
  /** The caller's tool call id, when it has one. */
  toolCallId?: string;
  /** The caller's session key, when it has one. */
  sessionKey?: string;
}

/**
 * What the sink returns for one block: the text the model reads in place of the
 * bytes, e.g. `audio saved to /workspace/.moss/attachments/answer.wav (audio/wav)`.
 * Keep it short — it replaces the legacy `[audio content]` placeholder.
 */
export interface McpBinaryContentReference {
  text: string;
}

/**
 * Host-supplied persistence for MCP audio / binary blocks. A host that can save
 * the bytes and pass a reference through supplies this instead of receiving the
 * legacy placeholder: it is asked for every such block, may be async, and
 * returns the text to use. `undefined` (or a throw, which is logged) keeps the
 * exact legacy placeholder, so a host that only handles some mime types still
 * gets the old behaviour for the rest. This is a per-call port on
 * `MossAgentConfig` / `ToolContext`, like the approval and device ports, so a
 * multi-tenant host can save into the run's own directory.
 */
export type McpBinaryContentSink = (
  content: McpBinaryContent
) => McpBinaryContentReference | undefined | Promise<McpBinaryContentReference | undefined>;
