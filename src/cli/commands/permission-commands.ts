/** Commands over permissions and folder trust. */

import { parsePermissionRuleSpec } from '@rdk-moss/core/agent/permission-rules.js';
import { MossError } from '@rdk-moss/foundation/errors.js';

import { getCliInteractionMode } from '../approval.js';
import { isZhLocale as isZh, uiText } from '../cli-locale.js';
import { appendUserPermissionRule } from '../config-set.js';
import { resolveConfigDir } from '../config-env.js';
import { isFilesystemRoot, rememberFolderTrust, forgetFolderTrust } from '../folder-trust-store.js';
import { renderCliPermissions } from '../onboarding.js';
import { resolveFolderKey } from '../workspace-trust.js';
import type { CommandSpec } from './command-types.js';

export const permissionsCommand: CommandSpec = {
  name: '/permissions',
  summary:
    'permission rule manager: view | add <level> <spec> | remove <spec> | persist <level> <spec>',
  run(ctx, args) {
    const zh = isZh(ctx.locale);
    const trimmed = args.trim();
    const [verb, ...rest] = trimmed.split(/\s+/);
    const runtime = ctx.runtime;

    // /permissions (default view) — defaultMode + 3-level counts + sources.
    if (!trimmed || verb === 'status' || verb === 'show' || verb === '--verbose') {
      ctx.say(
        'system',
        renderCliPermissions(runtime, {
          verbose: verb === '--verbose' || trimmed === 'verbose',
          locale: ctx.locale,
          currentMode: getCliInteractionMode(),
          knownToolNames: ctx.agent.tools.getAll().map((tool) => tool.name),
        })
      );
      return;
    }

    // Shared quoting: /permissions add deny "read_file(./.env)" — strip quotes.
    const unquote = (value: string): string =>
      value.startsWith('"') && value.endsWith('"') && value.length >= 2
        ? value.slice(1, -1)
        : value.startsWith("'") && value.endsWith("'") && value.length >= 2
          ? value.slice(1, -1)
          : value;
    const registry = runtime?.permissionRuleRegistry;

    if (verb === 'add' || verb === 'persist') {
      const [rawLevel, ...specParts] = rest;
      const spec = unquote(specParts.join(' ').trim());
      const level = (rawLevel ?? '').toLowerCase();
      if (!specParts.length || (level !== 'allow' && level !== 'ask' && level !== 'deny')) {
        ctx.say(
          'error',
          zh
            ? `用法：/permissions ${verb} <allow|ask|deny> "<ToolName(pattern)>"，例：/permissions ${verb} deny "read_file(./.env)"`
            : `Usage: /permissions ${verb} <allow|ask|deny> "<ToolName(pattern)>" — e.g. /permissions ${verb} deny "read_file(./.env)"`
        );
        return;
      }
      try {
        const rule = parsePermissionRuleSpec(spec, verb === 'add' ? 'session' : 'user', level);
        if (verb === 'add') {
          if (!registry) {
            ctx.say(
              'error',
              zh
                ? '会话规则注册表不可用（此会话未挂载 live 规则表）；改用 /permissions persist 写入用户配置。'
                : 'The session rule registry is unavailable in this session; use /permissions persist to write the user config instead.'
            );
            return;
          }
          registry.add(rule);
          ctx.say(
            'system',
            zh
              ? `已添加会话级 ${level} 规则：${spec}——下一次工具调用即生效（会话内有效，重启后失效）。`
              : `Session ${level} rule added: ${spec} — effective on the next tool call (session-scoped, resets on restart).`
          );
        } else {
          const result = appendUserPermissionRule(spec, level);
          if (!result.ok) {
            ctx.say('error', result.message);
            return;
          }
          ctx.say(
            'system',
            zh
              ? `已写入用户级 ${level} 规则：${spec}（${result.message}）——重启后仍生效。`
              : `User-level ${level} rule saved: ${spec} (${result.message}) — survives restarts.`
          );
        }
      } catch (err) {
        if (err instanceof MossError) {
          ctx.say('error', `${err.message}${err.hint ? `\n  → ${err.hint}` : ''}`);
          return;
        }
        throw err;
      }
      return;
    }

    if (verb === 'remove') {
      const target = unquote(rest.join(' ').trim());
      if (!target) {
        ctx.say(
          'error',
          zh
            ? '用法：/permissions remove "<spec 或序号>"（仅能移除会话级规则）'
            : 'Usage: /permissions remove "<spec or index>" (session rules only)'
        );
        return;
      }
      if (!registry) {
        ctx.say(
          'error',
          zh
            ? '会话规则注册表不可用；用户/工作区级规则请直接编辑配置文件。'
            : 'The session registry is unavailable; edit the config file for user/workspace rules.'
        );
        return;
      }
      const index = /^\d+$/.test(target) ? Number(target) : target;
      const removed = registry.remove(index);
      if (removed) {
        ctx.say(
          'system',
          zh
            ? `已移除会话规则：${target}。已保存的用户或工作区规则不受影响，重启后仍可能生效。`
            : `Session rule removed: ${target}. Saved user or workspace rules remain unchanged and may apply after restart.`
        );
        return;
      }
      // Honest boundary: the rule exists, but not at session level.
      const liveRules = runtime?.permissionsRules?.().rules ?? [];
      const elsewhere = liveRules.find((rule) => {
        const identity = rule.operandPattern
          ? `${rule.toolName}(${rule.operandPattern})`
          : rule.toolName;
        return identity === target;
      });
      if (elsewhere) {
        ctx.say(
          'error',
          zh
            ? `"${target}" 是${elsewhere.source === 'user' ? '用户级' : '工作区级'}规则——会话内不可移除；请编辑 ${elsewhere.source === 'user' ? '~/.config/moss/config.json' : '.moss/config.json'} 的 permissions.${elsewhere.level} 列表。`
            : `"${target}" is a ${elsewhere.source}-level rule and cannot be removed in-session; edit the permissions.${elsewhere.level} list in ${elsewhere.source === 'user' ? '~/.config/moss/config.json' : '.moss/config.json'}.`
        );
        return;
      }
      ctx.say('error', zh ? `未找到会话规则：${target}` : `No session rule matched: ${target}`);
      return;
    }

    ctx.say(
      'error',
      zh
        ? `未知子命令 "${verb}"。用法：/permissions [view|add|remove|persist|status|show] [--verbose]`
        : `Unknown subcommand "${verb}". Usage: /permissions [view|add|remove|persist|status|show] [--verbose]`
    );
  },
};

export const trustCommand: CommandSpec = {
  name: '/trust',
  summary: 'trust this folder for project settings',
  async run(ctx) {
    const key = await resolveFolderKey(ctx.workspace);
    if (isFilesystemRoot(key)) {
      ctx.say(
        'system',
        uiText(
          'The filesystem root is not remembered as trusted.',
          '文件系统根目录不会被记为已信任。'
        )
      );
      return;
    }
    const configDir = resolveConfigDir();
    rememberFolderTrust(configDir, key);
    ctx.say(
      'system',
      uiText(
        `Trusted ${key}. It applies the next time Moss starts.`,
        `已信任 ${key}。下次启动 Moss 时生效。`
      )
    );
  },
};

export const untrustCommand: CommandSpec = {
  name: '/untrust',
  summary: 'forget trust for this folder',
  async run(ctx) {
    const removed = forgetFolderTrust(resolveConfigDir(), ctx.workspace);
    ctx.say(
      'system',
      removed
        ? uiText(
            `Removed trust for ${removed}. It applies the next time Moss starts.`,
            `已取消对 ${removed} 的信任。下次启动 Moss 时生效。`
          )
        : uiText('This folder is not trusted.', '此文件夹未被信任。')
    );
  },
};
