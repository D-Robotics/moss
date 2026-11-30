/** `moss config init`: where the file goes and what is written into it. */

import fs from 'node:fs';
import path from 'node:path';

import { uiText } from './cli-locale.js';
import { resolveProjectConfigPath, resolveConfigPath } from './config-env.js';
import { saveConfigFileAtPath } from './config-file.js';
import { renderConfigUsage } from './config-help.js';
import type { ConfigFile } from './config-types.js';
import { resolveCliConfig } from './config.js';
import { print } from './setup-wizard.js';

function resolveConfigInitTarget(
  args: string[],
  startDir: string
): { configPath: string; scope: 'user' | 'project'; force: boolean } | null {
  let scope: 'user' | 'project' = 'user';
  let force = false;
  for (const arg of args) {
    if (arg === '--project') {
      scope = 'project';
    } else if (arg === '--force') {
      force = true;
    } else {
      print(renderConfigUsage());
      process.exitCode = 1;
      return null;
    }
  }
  const root = path.resolve(startDir);
  return {
    scope,
    force,
    configPath:
      scope === 'project'
        ? (resolveProjectConfigPath(root) ?? path.join(root, '.moss', 'config.json'))
        : resolveConfigPath(),
  };
}

function buildUserConfigTemplate(): ConfigFile {
  const resolved = resolveCliConfig(process.env, {});
  return removeEmptyNestedConfig({
    profile: resolved.profile,
    provider: resolved.provider,
    model: resolved.model,
    baseUrl: resolved.baseUrl,
    workspace: resolved.workspaceSource === 'cwd' ? undefined : resolved.workspace,
    safetyMode: resolved.safetyMode,
    approvalPolicy: resolved.approvalPolicy,
    trustedTools: [...resolved.trustedTools],
    deniedTools: [...resolved.deniedTools],
    promptCache: {
      enabled: resolved.promptCacheEnabled,
      debug: resolved.promptCacheDebug,
    },
    agent: {
      maxTurns: resolved.maxAgentTurns,
      contextTokens: resolved.contextTokens,
      compaction: { ...resolved.compactionSettings },
    },
    _examples: {
      customModel: {
        provider: 'openai-compatible',
        baseUrl: 'https://your-gateway.example',
        model: 'your-model-name',
        apiKey: 'paste-your-api-key',
      },
    },
  });
}

function buildProjectConfigTemplate(): ConfigFile {
  const resolved = resolveCliConfig(process.env, {});
  return removeEmptyNestedConfig({
    profile: resolved.profile,
    safetyMode: resolved.safetyMode,
    approvalPolicy: resolved.approvalPolicy,
    trustedTools: [...resolved.trustedTools],
    deniedTools: [...resolved.deniedTools],
    promptCache: {
      enabled: resolved.promptCacheEnabled,
      debug: resolved.promptCacheDebug,
    },
    agent: {
      maxTurns: resolved.maxAgentTurns,
      contextTokens: resolved.contextTokens,
      compaction: { ...resolved.compactionSettings },
    },

    _examples: {
      customModel: {
        _comment: 'set these via moss config set --project provider|model|baseUrl <value>',
        _apiKey: 'use moss setup for the key (hidden prompt); stored in config file (0600)',
      },
    },
  });
}

export function removeEmptyNestedConfig(config: ConfigFile): ConfigFile {
  const next = { ...config };
  if (
    next.promptCache &&
    typeof next.promptCache === 'object' &&
    Object.keys(next.promptCache).length === 0
  ) {
    delete next.promptCache;
  }
  if (next.agent?.compaction && Object.keys(next.agent.compaction).length === 0) {
    next.agent = { ...next.agent };
    delete next.agent.compaction;
  }
  if (next.agent && Object.keys(next.agent).length === 0) {
    delete next.agent;
  }
  if (next.guardrails) {
    const guardrails = { ...next.guardrails };
    if (guardrails.input && Object.keys(guardrails.input).length === 0) delete guardrails.input;
    if (guardrails.output && Object.keys(guardrails.output).length === 0) delete guardrails.output;
    if (Object.keys(guardrails).length === 0) delete next.guardrails;
    else next.guardrails = guardrails;
  }
  if (
    typeof next.rdkDocs === 'object' &&
    next.rdkDocs !== null &&
    Object.keys(next.rdkDocs).length === 0
  ) {
    delete next.rdkDocs;
  }
  return next;
}

export function runConfigInit(args: string[], startDir = process.cwd()): void {
  const target = resolveConfigInitTarget(args, startDir);
  if (!target) return;
  if (fs.existsSync(target.configPath) && !target.force) {
    print(
      uiText(
        `[config] ${target.configPath} already exists. Use --force to overwrite.`,
        `[配置] ${target.configPath} 已存在。加上 --force 可以覆盖。`
      )
    );
    process.exitCode = 1;
    return;
  }
  const template =
    target.scope === 'project' ? buildProjectConfigTemplate() : buildUserConfigTemplate();
  saveConfigFileAtPath(template, target.configPath);
  const scope = target.scope === 'project' ? 'project ' : '';
  print(
    uiText(
      `[config] ${scope}config initialized in ${target.configPath}`,
      target.scope === 'project'
        ? `[配置] 项目配置已初始化：${target.configPath}`
        : `[配置] 配置已初始化：${target.configPath}`
    )
  );
}
