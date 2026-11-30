/** Transport configured for one Moss MCP server. */
export type McpTransportKind = 'stdio' | 'http';

/** Moss-owned server configuration. Protocol transport is implemented by pi-mcp. */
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
