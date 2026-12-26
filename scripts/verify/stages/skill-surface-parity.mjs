/**
 * One skill count across every surface.
 *
 * `/context` used to spell its own discovery list (`<workspace>/.config/skills`
 * instead of `<configDir>/skills`, and no `~/.claude/skills`) and pass an empty
 * array as the skills, so a workspace with installed skills reported zero. This
 * stage plants two skills, then compares what the context report puts in the
 * system prompt against what `moss skill list --json` reports.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { captureProcess } from '../lib/proc.mjs';

export const stage = {
  name: 'skill-surface-parity',
  requires: ['build'],
  description: '/context and `moss skill list` report the same installed skills',
  async run(context) {
    const root = context.root;
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-skill-parity-'));
    const workspace = path.join(tempRoot, 'workspace');
    const configDir = path.join(tempRoot, 'config');
    const homeDir = path.join(tempRoot, 'home');
    // User-level discovery (`~/.claude/skills`, `~/.agents/skills`) would pull in
    // whatever the machine running the gate has installed, so both processes
    // see an empty home.
    const savedHome = process.env.HOME;
    const savedProfile = process.env.USERPROFILE;
    try {
      const names = ['demo-alpha', 'demo-beta'];
      for (const name of names) {
        const dir = path.join(workspace, '.moss', 'skills', name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
          path.join(dir, 'SKILL.md'),
          `---\nname: ${name}\ndescription: fixture skill ${name}\n---\n\nBody for ${name}.\n`,
          'utf8'
        );
      }
      fs.mkdirSync(configDir, { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });
      process.env.HOME = homeDir;
      process.env.USERPROFILE = homeDir;

      // Surface 1: the CLI list.
      const cliEntry = process.env.MOSS_VERIFY_CLI_ENTRY ?? path.join(root, 'dist', 'cli.js');
      const listed = await captureProcess(process.execPath, [cliEntry, 'skill', 'list', '--json'], {
        cwd: workspace,
        env: { ...process.env, MOSS_CONFIG_DIR: configDir, HOME: homeDir, USERPROFILE: homeDir },
        timeoutMs: 60_000,
      });
      if (listed.status !== 0) {
        throw new Error(`moss skill list failed (${String(listed.status)}): ${listed.stderr}`);
      }
      const payload = JSON.parse(listed.stdout);
      const count = payload.summary?.count ?? payload.rows?.length ?? 0;
      if (count !== names.length) {
        throw new Error(`skill list saw ${count} skills, expected ${names.length}`);
      }

      // Surface 2: the system prompt the context report builds.
      const { buildFreshSessionContextReport } = await import(
        pathToFileURL(path.join(root, 'scripts/lib/context-report.mjs')).href
      );
      const report = await buildFreshSessionContextReport({
        workspaceDir: workspace,
        configDir,
        contextTokens: 131_072,
      });
      if (!report.systemPrompt.includes('131072 tokens'))
        throw new Error('Context report must preserve exact capacity');
      const withDocs = await buildFreshSessionContextReport({
        workspaceDir: workspace,
        configDir,
        contextTokens: 128_000,
        rdkDocsConnected: true,
      });
      for (const tool of [
        'skill',
        'mcp__rdk-docs__search',
        'mcp__rdk-docs__resources',
        'mcp__rdk-docs__prompts',
      ]) {
        if (!withDocs.tools.some((row) => row.name === tool))
          throw new Error('Missing declaration: ' + tool);
      }
      if (!report.tools.some((row) => row.name === 'skill'))
        throw new Error('Installed skills need a loader even without rdk-docs');
      if (!report.systemPrompt.includes('## Tool guidelines'))
        throw new Error('Missing tool prompt contributions');
      const section = report.sections.find((entry) => entry.name === 'skills');
      if (!section) throw new Error('the context report has no skills section');
      const missing = names.filter((name) => !report.systemPrompt.includes(name));
      if (missing.length > 0) {
        throw new Error(`/context omitted ${missing.join(', ')} from the prompt`);
      }
      console.log(
        `[skill-surface-parity] skill list ${count}; /context skills ${section.chars} chars, both names present`
      );
      return { ok: true };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
      if (savedProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = savedProfile;
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  },
};
