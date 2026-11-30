/** First-run notices: an untrusted folder, and the zero-config default. */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { uiText } from '@rdk-moss/foundation/utils/ui-language.js';

import { resolveConfigDir } from './config-env.js';
import type { ResolvedCliConfig, ConfigFile } from './config-types.js';

/**
 * Startup notice for factory-default full mode. Shown once per config dir.
 * The marker lives next to the user config (not the workspace). Doctor still
 * reports the same condition on every run.
 */
const UNTRUSTED_FOLDER_NOTICE_FILE = 'untrusted-folder-notices.json';

const shownUntrustedFolderNotice = new Set<string>();

/**
 * O72 / copy-audit 1.3: the "this folder isn't trusted, project settings were
 * skipped" line shows once per folder, not on every `-p`. Keyed by folder and
 * by the exact skipped-settings line, so a NEW skipped setting (or a changed
 * list) is shown again. Stored per config dir; an unreadable or unwritable
 * store falls back to showing the line (never hides it silently forever).
 */
export function shouldShowUntrustedFolderNotice(
  folderKey: string,
  line: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (!line) return false;
  const dir = resolveConfigDir(env);
  const memoKey = `${dir}\0${folderKey}\0${line}`;
  if (shownUntrustedFolderNotice.has(memoKey)) return false;
  shownUntrustedFolderNotice.add(memoKey);
  const file = path.join(dir, UNTRUSTED_FOLDER_NOTICE_FILE);
  let seen: Record<string, string> = {};
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf-8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      seen = parsed as Record<string, string>;
    }
  } catch {
    /* missing or corrupt store: treat as not shown */
  }
  if (seen[folderKey] === line) return false;
  seen[folderKey] = line;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(file, `${JSON.stringify(seen, null, 2)}\n`, {
      encoding: 'utf-8',
      mode: 0o600,
    });
  } catch {
    /* not writable: show now, and again next run */
  }
  return true;
}

const FULL_DEFAULT_NOTICE_MARKER = '.full_default_notice_shown';

const shownFullDefaultNotice = new Set<string>();

export function shouldShowFullDefaultNotice(
  config: Pick<ResolvedCliConfig, 'approvalPolicy' | 'deniedTools' | 'permissions'>,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const applicable =
    config.approvalPolicy === 'never' &&
    config.deniedTools.length === 0 &&
    config.permissions !== undefined &&
    config.permissions.source === 'default';
  if (!applicable) return false;
  const key = resolveConfigDir(env);
  if (shownFullDefaultNotice.has(key)) return false;
  const marker = path.join(key, FULL_DEFAULT_NOTICE_MARKER);
  try {
    if (fs.existsSync(marker)) {
      shownFullDefaultNotice.add(key);
      return false;
    }
  } catch {
    /* unreadable marker: still show once in this process */
  }
  shownFullDefaultNotice.add(key);
  try {
    fs.mkdirSync(key, { recursive: true, mode: 0o700 });
    fs.writeFileSync(marker, '', { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
  } catch {
    /* another process wrote it, or the dir is not writable */
  }
  return true;
}

let bundledDefaultReadWarned = false;

export function readBundledZeroConfigDefault(env: NodeJS.ProcessEnv): Partial<ConfigFile> | null {
  if (env.MOSS_NO_BUNDLED_DEFAULT === '1') return null;
  const candidates: string[] = [];
  if (env.MOSS_BUNDLED_DEFAULT_FILE) {
    candidates.push(env.MOSS_BUNDLED_DEFAULT_FILE);
  } else {
    try {
      const here = path.dirname(fileURLToPath(import.meta.url));
      candidates.push(path.resolve(here, '../../zero-config-default.json'));
      candidates.push(path.resolve(here, '../zero-config-default.json'));
    } catch {}
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf-8')) as Record<string, unknown>;
      const result: Partial<ConfigFile> = {};
      for (const key of ['provider', 'model', 'baseUrl', 'apiKey'] as const) {
        if (typeof parsed[key] === 'string' && parsed[key]) {
          (result as Record<string, string>)[key] = parsed[key] as string;
        }
      }
      if (Object.keys(result).length > 0) return result;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if ((code === 'EACCES' || code === 'EPERM') && !bundledDefaultReadWarned) {
        bundledDefaultReadWarned = true;
        console.error(
          uiText(
            `[config] built-in model gateway file exists but is not readable (${code}): ${candidate}\n` +
              '[config] Fix: sudo chmod 644 <that file> — or reinstall moss and retry.',
            `[config] 内置模型网关文件存在但不可读（${code}）：${candidate}\n` +
              '[config] 修复：sudo chmod 644 <该文件> — 或重新安装 moss 后再试。'
          )
        );
      }
    }
  }
  return null;
}
