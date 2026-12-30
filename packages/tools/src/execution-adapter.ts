import type { DeviceConnection } from '@rdk-moss/contracts/device.js';
import { presentToolOutput } from '@rdk-moss/foundation/safety/tool-output-redact.js';
import { runProcess } from '@rdk-moss/foundation/utils/run-process.js';
import { looksBinary } from './tool-helpers.js';
import { spillToolOutput } from '@rdk-moss/context/tool-output-spill.js';
import type {
  CommandExecutionAdapter,
  CommandExecutionResult,
  LocalCommandInvocation,
} from '@rdk-moss/contracts/execution.js';

export type {
  CommandExecutionAdapter,
  CommandExecutionResult,
  LocalCommandInvocation,
} from '@rdk-moss/contracts/execution.js';

export function createLocalExecutionAdapter(options: {
  invocation(command: string): LocalCommandInvocation;
  env?: Record<string, string>;
}): CommandExecutionAdapter {
  return {
    async execute(spec) {
      const invocation = options.invocation(spec.command);
      const result = await runProcess(invocation.cmd, {
        args: invocation.args,
        windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        timeout: spec.timeoutMs,
        maxBuffer: 10 * 1024 * 1024,
        signal: spec.signal,
        env: options.env,
        cwd: spec.workspaceDir,
        ...(spec.onOutput
          ? { onStdoutChunk: (chunk: string) => spec.onOutput!(chunk, 'stdout') }
          : {}),
      });
      return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        truncated: !!(result.stdoutOverflow || result.stderrOverflow),
        timedOut: false,
      };
    },
  };
}

export function createDeviceExecutionAdapter(
  connection: DeviceConnection,
  options: { persistent?: boolean } = {}
): CommandExecutionAdapter {
  return {
    execute(spec) {
      const exec =
        options.persistent !== false && connection.execPersistent
          ? connection.execPersistent.bind(connection)
          : connection.exec.bind(connection);
      return exec(spec.command, { timeoutMs: spec.timeoutMs, signal: spec.signal });
    },
  };
}

export function formatCommandResult(
  result: CommandExecutionResult,
  options: {
    command: string;
    workspaceDir: string;
    device?: boolean;
    timeoutMs?: number;
    /** Preformatted event output from the local collector. */
    eventText?: string;
  }
): string {
  const stdout = result.stdout.trim();
  const binary = looksBinary(stdout);
  let outText = binary
    ? options.device
      ? `(binary output, ${stdout.length} chars — suppressed; pipe through hexdump/xxd on the device if needed)`
      : `(binary output, ${stdout.length} chars — suppressed to avoid flooding context; use hexdump or xxd if you need to inspect it)`
    : (options.eventText ?? stdout);
  const stdoutMax = 80_000;
  if (!binary && options.eventText === undefined && outText.length > stdoutMax) {
    const toolName = options.device ? 'device-exec' : 'exec';
    const spilled = spillToolOutput({
      workspaceDir: options.workspaceDir,
      toolName,
      text: presentToolOutput({
        toolName: options.device ? 'device_exec' : 'exec',
        input: { command: options.command },
        text: outText,
        workspaceDir: options.workspaceDir,
      }),
    });
    const head = outText.slice(0, Math.floor(stdoutMax * 0.7));
    const tail = outText.slice(-Math.floor(stdoutMax * 0.25));
    const note = options.device
      ? spilled
        ? `(device stdout truncated to ~${stdoutMax} chars; full output: ${spilled} — read the omitted region from there)`
        : `(device stdout truncated to ~${stdoutMax} chars; re-run with a narrower command)`
      : spilled
        ? `(stdout truncated to ~${stdoutMax} chars; full output: ${spilled} — read the omitted region from there)`
        : `(stdout truncated to ~${stdoutMax} chars; re-run with a narrower command or pipe through tail/head/rg)`;
    outText =
      `${head}\n\n... [${outText.length - stdoutMax} chars omitted] ...\n\n${tail}\n` + note;
  }
  if (options.device && result.timedOut) {
    return (
      `Command failed (device timeout after ${options.timeoutMs ?? 0}ms):\n${outText || '(no output)'}\n\n` +
      '(check the original device with a read-only tool before taking further action)'
    );
  }
  const stderr = result.stderr.trim();
  const stderrMax = 4096;
  const stderrText = stderr
    ? stderr.length > stderrMax
      ? `--- stderr (truncated ${stderr.length}→${stderrMax} chars) ---\n${stderr.slice(0, stderrMax)}`
      : `--- stderr ---\n${stderr}`
    : '';
  // A silent foreground verification (e.g. tsc --noEmit) has a useful
  // result. A missing status is different from a process that exited zero.
  if (!options.device && !outText && !stderrText && result.exitCode === 0) return 'exit_code: 0';
  const exitNote =
    result.exitCode !== null && result.exitCode !== 0 ? `exit_code: ${result.exitCode}\n` : '';
  const parts =
    options.eventText === undefined
      ? [exitNote + (outText || '(no output)'), stderrText].filter(Boolean)
      : [exitNote + outText];
  return parts.join('\n\n') || '(no output)';
}
