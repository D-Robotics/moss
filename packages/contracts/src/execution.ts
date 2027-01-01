/**
 * Seam for running one shell command. The local `exec` tool and its host
 * replacement share this shape; `device_exec` keeps `DeviceConnection` because
 * it owns the persistent device shell and trust rules.
 */
export interface CommandExecutionSpec {
  command: string;
  /** Why Moss is asking. The host still authorizes the actual command. */
  purpose?:
    | 'exec'
    | 'test-discovery'
    | 'test'
    | 'verify'
    | 'acceptance'
    | 'background'
    | 'diagnostics';
  workspaceDir: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Adapters that support streaming call this for output chunks. */
  onOutput?: (chunk: string, stream: 'stdout' | 'stderr') => void;
}

export interface CommandExecutionResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** The capture discarded output before verification. UI clipping does not set this. */
  truncated?: boolean;
}

/**
 * Adapters may report an ordinary non-zero exit either way:
 *
 * - reject with `ProcessError`, which keeps the exec tool's historical
 *   `Command failed (exit N)` / `timed out after Nms` / `Command killed by …`
 *   wording and shell-fault classification; or
 * - resolve the result, which is rendered as the `exit_code: N` failure form
 *   other tools use.
 *
 * Both are encoded as tool failures. The default local adapter rejects with
 * `ProcessError` so existing output and loop-guard classification do not move.
 * Reject when no exit code can be reported; `abortSignal` cancellation should
 * reject rather than resolve `timedOut: true`.
 */
export interface CommandExecutionAdapter {
  /** Stable non-secret identifier for the execution environment. */
  readonly target?: string;
  execute(spec: CommandExecutionSpec): Promise<CommandExecutionResult>;
  /** Optional preflight for exec and background commands. Do not launch or
   * reserve a job here. Bind the returned function to the checked request.
   * The caller supplies live output and cancellation when dispatch starts. */
  prepareCommand?(spec: CommandExecutionSpec): Promise<CommandExecutionAdapter['execute']>;
  /** Optional authoritative test plan for a remote workspace. An empty plan runs nothing. */
  discoverTests?(
    spec: Pick<CommandExecutionSpec, 'workspaceDir' | 'signal' | 'timeoutMs'> & { file?: string }
  ): Promise<{ run: readonly string[]; skipped?: readonly string[] }>;
}

export interface CommandExecutionPolicy {
  executionAdapter?: CommandExecutionAdapter;
  /** Disallow local Moss subprocesses, including fallback when the adapter is missing. */
  requireExecutionAdapter?: boolean;
}

export interface LocalCommandInvocation {
  cmd: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}
