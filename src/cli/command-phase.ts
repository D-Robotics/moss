import fs from 'node:fs';
import { errorMessage } from '@rdk-moss/foundation/errors.js';
import { noteKnownSecret } from '@rdk-moss/foundation/safety/known-secrets.js';
import { resolveCliConfig } from './config.js';
import { loadEnvFromAncestors } from './config-env.js';
import type { CliConfigOverrides } from './config-types.js';
import { CliPhase, type CommandContext } from './command-dispatcher.js';
import { loadTrustedStartupConfig, migrateWorkspacePaths } from './bootstrap.js';
import { ExitCode } from './exit-codes.js';
import { deliverDotenvSafetyEnvNotices } from './safety-env-notice.js';

export interface CommandWithoutAgentInput {
  phase: CliPhase;
  handler: (ctx: CommandContext) => Promise<void> | void;
  argv: string[];
  commandArgs: string[];
  configOverrides: CliConfigOverrides;
  trustFlag: boolean;
  fallbackStartDir: string;
}

/**
 * Run a command that needs no agent: phase `None`, `ConfigOnly` or
 * `WorkspaceReady`. Each phase adds what its commands may read to the
 * context, in order, and nothing here builds an agent, a session or a model
 * client. The `AgentReady` phase is the runtime's own path.
 */
export async function runCommandWithoutAgent(input: CommandWithoutAgentInput): Promise<void> {
  const { phase, handler, argv, commandArgs, configOverrides, fallbackStartDir } = input;
  if (phase === CliPhase.None) {
    deliverDotenvSafetyEnvNotices(false, () => {});
    await handler({ argv, commandArgs, configOverrides });
    return;
  }
  if (phase !== CliPhase.ConfigOnly && phase !== CliPhase.WorkspaceReady) {
    throw new Error(`runCommandWithoutAgent: phase ${phase} needs an agent`);
  }

  if (configOverrides.workspace) {
    loadEnvFromAncestors(configOverrides.workspace as string);
  }
  const startup = await loadTrustedStartupConfig({
    startDir: fallbackStartDir,
    argv: process.argv.slice(2),
    trustFlag: input.trustFlag,
    prompt: false,
  });
  const loadedConfig = startup.loadedConfig;
  const resolvedConfig = resolveCliConfig(
    process.env,
    loadedConfig.config,
    configOverrides,
    loadedConfig
  );

  if (phase === CliPhase.ConfigOnly) {
    deliverDotenvSafetyEnvNotices(false, () => {});
    await handler({
      argv,
      commandArgs,
      configOverrides,
      fallbackStartDir,
      loadedConfig,
      resolvedConfig,
      workspacePathMigration: migrateWorkspacePaths(resolvedConfig.workspace as string),
    });
    return;
  }

  noteKnownSecret(resolvedConfig.apiKey);
  const workspace = resolvedConfig.workspace as string;
  let workspaceStat: fs.Stats;
  try {
    workspaceStat = fs.statSync(workspace);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      console.error(`[moss] workspace path does not exist: ${workspace}`);
      console.error(
        'Pass an existing directory with -C/--cd, or run moss from inside your project.'
      );
    } else {
      console.error(`[moss] cannot access workspace: ${errorMessage(err)}`);
    }
    process.exit(ExitCode.CONFIG);
  }
  if (!workspaceStat.isDirectory()) {
    console.error(`[moss] workspace path is not a directory: ${workspace}`);
    console.error('Pass a directory with -C/--cd.');
    process.exit(ExitCode.CONFIG);
  }

  deliverDotenvSafetyEnvNotices(false, () => {});
  await handler({
    argv,
    commandArgs,
    configOverrides,
    fallbackStartDir,
    loadedConfig,
    resolvedConfig,
    workspace,
    workspaceStat,
    workspacePathMigration: migrateWorkspacePaths(workspace),
  });
}
