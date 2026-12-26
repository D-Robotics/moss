/** Decide the initialization phase before importing the agent graph. */
import { argv, c, parsedArgs } from './cli/bootstrap.js';
import {
  ensureKeepAliveDispatcherInstalled,
  hasProxyConfigured,
} from '@rdk-moss/ai/provider/keep-alive-dispatcher.js';
import { configureWindowsUtf8Console } from '@rdk-moss/foundation/utils/run-process.js';
import { safeProcessCwd } from './cli/config.js';
import {
  CliPhase,
  getPhaseForCommand,
  getCommandConfig,
  isUnimplementedCommand,
} from './cli/command-dispatcher.js';
import { runCommandWithoutAgent } from './cli/command-phase.js';
import { ExitCode } from './cli/exit-codes.js';
import { handleFatal } from './cli/fatal.js';
import { createStartupTiming } from './cli/startup-timing.js';

export { c };

async function runCli(): Promise<void> {
  const startupTiming = createStartupTiming();
  // O83: a configured proxy must be in place before ANY request — setup probe,
  // model list, doctor, MCP over HTTP — not only when the agent loop starts.
  // B18: without a proxy the install can wait for the first real request
  // (`fetchWithConnectionContext` installs it there), which keeps undici's 110
  // modules and its dispatcher setup off the path to the composer.
  if (hasProxyConfigured()) await ensureKeepAliveDispatcherInstalled();
  startupTiming.mark('proxy');
  if (process.platform === 'win32') {
    try {
      configureWindowsUtf8Console();
    } catch {
      /* best-effort UTF-8 */
    }
  }

  const fallbackStartDir =
    parsedArgs.configOverrides.workspace ||
    process.env.MOSS_WORKSPACE ||
    safeProcessCwd(process.env);

  // Known-but-unimplemented subcommands must hard-fail instead of silently
  // falling through into chat.
  if (isUnimplementedCommand(parsedArgs.command)) {
    console.error(
      `moss: "${parsedArgs.command}" is not implemented in this build — the subsystem was removed. Run "moss --help" for available commands.`
    );
    process.exit(ExitCode.USAGE);
  }

  // Some subcommands (task list vs task run) need different phases.
  const requiredPhase = getPhaseForCommand(parsedArgs.command, parsedArgs.commandArgs);
  const commandConfig = getCommandConfig(parsedArgs.command);
  if (commandConfig && requiredPhase !== CliPhase.AgentReady) {
    await runCommandWithoutAgent({
      phase: requiredPhase,
      handler: commandConfig.handler,
      argv,
      commandArgs: parsedArgs.commandArgs,
      configOverrides: parsedArgs.configOverrides,
      trustFlag: parsedArgs.trustWorkspace,
      fallbackStartDir,
    });
    return;
  }
  const { runAgentCommand } = await import('./cli/runtime.js');
  startupTiming.mark('runtime');
  await runAgentCommand(startupTiming, fallbackStartDir, commandConfig);
}

runCli().catch(handleFatal);
