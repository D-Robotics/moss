/** Commands over per-session preferences: thinking level, language, output style. */

import { envBeforeDotenv } from '@rdk-moss/foundation/utils/startup-env.js';
import { errorMessage } from '@rdk-moss/foundation/errors.js';

import {
  isZhLocale as isZh,
  formatUiLanguageStatus,
  uiText,
  parseLanguageSetting,
  setSessionUiLanguage,
  writeUserLanguageSetting,
  effectiveUiLanguage,
  uiLanguageResolution,
} from '../cli-locale.js';
import {
  currentOutputStyle,
  OUTPUT_STYLE_NAMES,
  parseOutputStyle,
  setOutputStyle,
} from '../output-style.js';
import {
  THINKING_CYCLE,
  getSessionThinkingLevel,
  parseThinkingLevel,
  setSessionThinkingLevel,
} from '../thinking-level.js';
import { setTuiLocale } from '../tui/copy.js';
import type { CommandSpec } from './command-types.js';

export const styleCommand: CommandSpec = {
  name: '/style',
  aliases: ['/output-style'],
  summary: 'show or switch the output style for this session (default | explanatory | learning)',
  run(ctx, args) {
    const zh = isZh(ctx.locale);
    const requested = args.trim().toLowerCase();
    if (!requested) {
      const current = currentOutputStyle();
      ctx.say(
        'system',
        zh
          ? `输出风格：${current}（本次会话）· 可选：${OUTPUT_STYLE_NAMES.join(' / ')} · 永久保存：moss config set outputStyle <name>`
          : `output style: ${current} (this session) · options: ${OUTPUT_STYLE_NAMES.join(' / ')} · persist: moss config set outputStyle <name>`
      );
      return;
    }
    const style = parseOutputStyle(requested);
    if (!style) {
      ctx.say(
        'system',
        zh
          ? `未知输出风格：${requested}。可选：${OUTPUT_STYLE_NAMES.join(' / ')}`
          : `unknown output style: ${requested}. Options: ${OUTPUT_STYLE_NAMES.join(' / ')}`
      );
      return;
    }
    setOutputStyle(style);
    ctx.say(
      'system',
      zh
        ? `输出风格已切换为 ${style}（仅本次会话；永久保存：moss config set outputStyle ${style}）`
        : `output style switched to ${style} (this session; persist with moss config set outputStyle ${style})`
    );
  },
};

export const languageCommand: CommandSpec = {
  name: '/language',
  aliases: ['/lang'],
  summary: 'show or switch the UI language for this session',
  run(ctx, args) {
    const tokens = args.split(/\s+/).filter((token) => token.length > 0);
    const save = tokens.some((token) => token === 'save' || token === '--save');
    const choice = tokens.find((token) => token !== 'save' && token !== '--save');
    if (!choice) {
      const status = formatUiLanguageStatus();
      ctx.say(
        'system',
        [
          uiText(
            `UI language: ${status.name} (${status.detail})`,
            `界面语言：${status.name}（${status.detail}）`
          ),
          uiText(
            '  /language en|zh|auto     switch for this session',
            '  /language en|zh|auto     只切换本会话'
          ),
          uiText(
            '  /language en save        remember it in the user config',
            '  /language en save        记到用户配置'
          ),
          uiText('  /lang                    alias', '  /lang                    别名'),
        ].join('\n')
      );
      return;
    }
    const setting = parseLanguageSetting(choice);
    if (!setting) {
      ctx.say(
        'error',
        uiText('Usage: /language [en|zh|auto] [save]', '用法：/language [en|zh|auto] [save]')
      );
      return;
    }
    if (setting === 'auto') setSessionUiLanguage('system');
    else setSessionUiLanguage(setting);
    setTuiLocale(isZh());
    if (save) {
      try {
        writeUserLanguageSetting(setting);
      } catch (err) {
        ctx.say(
          'error',
          uiText(
            `Could not save language: ${errorMessage(err)}`,
            `无法保存语言：${errorMessage(err)}`
          )
        );
        return;
      }
    }
    const language = effectiveUiLanguage();
    const languageName = language === 'zh' ? uiText('Chinese', '中文') : uiText('English', '英语');
    const resolution = uiLanguageResolution();
    const notes: string[] = [];
    if (save && resolution?.source === 'flag') {
      notes.push(
        uiText(
          ` --lang=${resolution.language} overrides the saved setting for this process. The next start uses the saved setting unless --lang or MOSS_LANG is set.`,
          ` 本次进程的 --lang=${resolution.language} 会覆盖已保存的设置。下次启动若不带 --lang、也不设 MOSS_LANG，则使用已保存的值。`
        )
      );
    }
    const envLang = envBeforeDotenv.MOSS_LANG?.trim().toLowerCase();
    if (save && (envLang === 'en' || envLang === 'zh')) {
      notes.push(
        uiText(
          ` MOSS_LANG=${envLang} will override this on the next start.`,
          ` 下次启动时 MOSS_LANG=${envLang} 会覆盖它。`
        )
      );
    }
    const override = notes.join('');
    const savedZh = setting === 'auto' ? '自动' : setting === 'zh' ? '中文' : '英语';
    ctx.say(
      'system',
      uiText(
        `UI language: ${languageName}${save ? ` (saved ${setting} to the user config${setting === 'auto' ? ': follows the system locale' : ''})` : ' (this session)'}${override}`,
        `界面语言：${languageName}${save ? `（已把「${savedZh}」写入用户配置${setting === 'auto' ? '，跟随系统区域' : ''}）` : '（仅本会话）'}${override}`
      )
    );
  },
};

export const thinkingCommand: CommandSpec = {
  name: '/thinking',
  summary: 'show or set how much reasoning the model uses in this session',
  run(ctx, args) {
    const zh = isZh(ctx.locale);
    const configured = ctx.agent.config.reasoning ?? null;
    const name = (level: typeof configured): string => level ?? (zh ? '模型默认' : 'model default');
    const levels = `${THINKING_CYCLE.join(' | ')} | default`;
    if (args.length === 0) {
      const current = getSessionThinkingLevel();
      const source = current ? (zh ? '本会话' : 'session') : configured ? 'config' : '';
      ctx.say(
        'system',
        [
          zh
            ? `推理档位：${name(current)}${source ? `（${source}）` : ''}`
            : `thinking: ${name(current)}${source ? ` (${source})` : ''}`,
          zh
            ? `可选：${levels}。TUI 里 Alt+T 循环。`
            : `levels: ${levels}. Alt+T cycles in the TUI.`,
        ].join('\n')
      );
      return;
    }
    const level = parseThinkingLevel(args);
    if (level === undefined) {
      ctx.say(
        'error',
        zh
          ? `不认识的档位「${args}」。可选：${levels}。`
          : `unknown level "${args}". levels: ${levels}.`
      );
      return;
    }
    setSessionThinkingLevel(level);
    ctx.say(
      'system',
      level === null
        ? zh
          ? `推理档位回到配置值（${name(configured)}），下一次请求起生效。`
          : `thinking follows the config again (${name(configured)}) from the next turn.`
        : zh
          ? `推理档位：${level}（本会话），下一次请求起生效。`
          : `thinking: ${level} (this session) from the next turn.`
    );
  },
};
