import fs from 'node:fs/promises';
import { resolveExecutable } from '@rdk-moss/foundation/utils/resolve-executable.js';
import { runGit } from '@rdk-moss/foundation/utils/git-spawn.js';
import { formatDeviceEnvReport } from '@rdk-moss/foundation/utils/safe-child-env.js';

const GIT_TIMEOUT_MS = 3000;
const MAX_TREE_ENTRIES = 40;
const MAX_STATUS_LINES = 20;
const MAX_LOG_LINES = 5;

async function git(args: string[], cwd: string): Promise<string | null> {
  try {
    const r = await runGit(args, {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      env: { GIT_OPTIONAL_LOCKS: '0' },
    });
    return r.stdout.trim();
  } catch {
    return null;
  }
}

async function topLevelEntries(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries
      .filter((e) => !e.name.startsWith('.') && e.name !== 'node_modules')
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .sort()
      .slice(0, MAX_TREE_ENTRIES);
  } catch {
    return [];
  }
}

export interface EnvironmentContextOptions {
  now?: () => Date;

  includeGit?: boolean;

  /** `--add-dir` roots: extra directories file tools may read and write. */
  additionalDirectories?: readonly string[];
}

/** Current branch of the workspace, or null outside a git repo. */
export async function getGitBranch(cwd: string): Promise<string | null> {
  const inside = await git(['rev-parse', '--is-inside-work-tree'], cwd);
  if (inside !== 'true') return null;
  return git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd);
}

export async function buildEnvironmentContextLayer(
  workspaceDir: string,
  options: EnvironmentContextOptions = {}
): Promise<string> {
  const now = options.now ?? (() => new Date());
  const includeGit = options.includeGit !== false;
  const lines: string[] = [];

  lines.push(`- Working directory: ${workspaceDir}`);
  if (options.additionalDirectories && options.additionalDirectories.length > 0) {
    // Name them so the model can use them directly; say that discovery files
    // are NOT loaded from there, because the model would otherwise assume
    // AGENTS.md/skills from that tree are in effect.
    lines.push(
      `- Additional directories (file tools may read and write; AGENTS.md/skills are not loaded from them): ${options.additionalDirectories.join(', ')}`
    );
  }
  lines.push(`- Platform: ${process.platform}`);
  if (process.env.MOSS_DEVICE_HOST?.trim()) {
    lines.push(`- Device environment: ${formatDeviceEnvReport()}`);
  }
  lines.push(`- Today's date: ${now().toISOString().slice(0, 10)}`);

  const entries = await topLevelEntries(workspaceDir);
  if (entries.length > 0) {
    lines.push(`- Top-level entries: ${entries.join(', ')}`);
  }

  if (entries.includes('tsconfig.json') && resolveExecutable('tsc', { cwd: workspaceDir })) {
    lines.push('- On PATH: tsc (direct type check: tsc --noEmit)');
  }

  if (includeGit) {
    const insideRepo = (await git(['rev-parse', '--is-inside-work-tree'], workspaceDir)) === 'true';
    if (!insideRepo) {
      lines.push('- Git: not a git repository');
    } else {
      const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], workspaceDir);
      if (branch) lines.push(`- Git branch: ${branch}`);

      const status = await git(['status', '--porcelain'], workspaceDir);
      if (status !== null) {
        const changed = status ? status.split('\n').filter(Boolean) : [];
        if (changed.length === 0) {
          lines.push('- Git status: clean (no uncommitted changes)');
        } else {
          lines.push(`- Git status: ${changed.length} uncommitted change(s):`);
          for (const c of changed.slice(0, MAX_STATUS_LINES)) lines.push(`    ${c}`);
          if (changed.length > MAX_STATUS_LINES) {
            lines.push(`    ... and ${changed.length - MAX_STATUS_LINES} more`);
          }
        }
      }

      const log = await git(['log', '--oneline', '-n', String(MAX_LOG_LINES)], workspaceDir);
      if (log) {
        lines.push('- Recent commits:');
        for (const l of log.split('\n').slice(0, MAX_LOG_LINES)) lines.push(`    ${l}`);
      }
    }
  }

  return `# Environment\n\n${lines.join('\n')}`;
}
