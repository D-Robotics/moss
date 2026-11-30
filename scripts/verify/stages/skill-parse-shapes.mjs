/**
 * SKILL.md shapes the parser must accept, and the diagnostics it must report.
 *
 * Each case below is a failure that was observed or is one edit away:
 * a BOM or a leading blank line used to erase the whole frontmatter (the skill
 * was then skipped as `empty` with a `missing-frontmatter` note), a block list
 * was recovered by a second regex pass that disagreed with the first, a typo
 * like `allowed_tools` loaded with no tool restriction and no warning, and the
 * same skill directory linked into two discovery scopes reported a bogus
 * duplicate. The stage drives the built loader, not a copy of the logic.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const stage = {
  name: 'skill-parse-shapes',
  requires: ['build'],
  description:
    'SKILL.md parsing accepts BOM, block lists and maps, and reports typos and real duplicates',
  async run(context) {
    const root = context.root;
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'moss-skill-shapes-'));
    const workspace = path.join(tempRoot, 'workspace');
    try {
      const registry = await import(
        pathToFileURL(path.join(root, 'packages/core/dist/skills/skill-registry.js')).href
      );
      const write = (scopeDir, name, text) => {
        const dir = path.join(scopeDir, name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'SKILL.md'), text, 'utf8');
        return dir;
      };
      const workspaceSkills = path.join(workspace, '.moss', 'skills');
      const sharedSkills = path.join(workspace, '.agents', 'skills');

      write(
        workspaceSkills,
        'bom',
        '\uFEFF---\nname: bom\ndescription: header after a byte order mark\n---\n\nBody.\n'
      );
      write(
        workspaceSkills,
        'leading-blank',
        '\n\n---\nname: leading-blank\ndescription: header after blank lines\n---\n\nBody.\n'
      );
      write(
        workspaceSkills,
        'block-list',
        [
          '---',
          'name: block-list',
          'description: block list of globs',
          'globs:',
          '  - src/**/*.ts',
          '  - scripts/**',
          'metadata:',
          '  owner: platform',
          '---',
          '',
          'Body.',
          '',
        ].join('\n')
      );
      write(
        workspaceSkills,
        'typo-tools',
        '---\nname: typo-tools\ndescription: misspelled allowed-tools\nallowed_tools:\n  - read_file\n---\n\nBody.\n'
      );

      const { loadSkillCatalog } = registry;
      const issues = [];
      const skips = [];
      const spec = [
        { dir: workspaceSkills, scope: 'workspace' },
        { dir: sharedSkills, scope: 'shared' },
      ];
      const skills = loadSkillCatalog(spec, {
        onIssue: (issue) => issues.push(issue),
        onSkip: (skip) => skips.push(skip),
      });
      const byName = new Map(skills.map((skill) => [skill.name, skill]));

      const failures = [];
      const check = (condition, message) => {
        if (!condition) failures.push(message);
      };

      for (const name of ['bom', 'leading-blank', 'block-list', 'typo-tools']) {
        check(
          byName.has(name),
          `${name} was dropped instead of loaded (skips: ${JSON.stringify(skips)})`
        );
      }
      const blockList = byName.get('block-list');
      check(
        JSON.stringify(blockList?.globs) === JSON.stringify(['src/**/*.ts', 'scripts/**']),
        `block list parsed as ${JSON.stringify(blockList?.globs)}`
      );
      check(
        blockList?.metadata?.owner === 'platform',
        `metadata map parsed as ${JSON.stringify(blockList?.metadata)}`
      );
      const typoIssues = issues.filter((issue) => issue.code === 'unknown-field');
      check(
        typoIssues.some((issue) => /allowed-tools/.test(issue.message)),
        `a misspelled field was not reported: ${JSON.stringify(typoIssues)}`
      );

      // The same directory linked into a second scope is one skill, not a
      // collision. A hard copy under another name is a real collision.
      fs.mkdirSync(sharedSkills, { recursive: true });
      let linked = false;
      try {
        fs.symlinkSync(
          path.join(workspaceSkills, 'block-list'),
          path.join(sharedSkills, 'block-list'),
          'dir'
        );
        linked = true;
      } catch {
        // Creating a symlink needs a privilege Windows does not grant by
        // default; the case is then untested there rather than failed.
      }
      if (linked) {
        const collisionIssues = [];
        loadSkillCatalog(spec, { onIssue: (issue) => collisionIssues.push(issue) });
        check(
          !collisionIssues.some((issue) => issue.code === 'duplicate-name'),
          `a symlinked skill reported a duplicate: ${JSON.stringify(collisionIssues)}`
        );
      }

      fs.mkdirSync(path.join(sharedSkills, 'block-list-copy'), { recursive: true });
      fs.writeFileSync(
        path.join(sharedSkills, 'block-list-copy', 'SKILL.md'),
        '---\nname: block-list\ndescription: same name from a different file\n---\n\nBody.\n',
        'utf8'
      );
      const duplicateIssues = [];
      loadSkillCatalog(spec, { onIssue: (issue) => duplicateIssues.push(issue) });
      const duplicate = duplicateIssues.find((issue) => issue.code === 'duplicate-name');
      check(Boolean(duplicate), 'a real name collision was not reported');
      check(
        Boolean(duplicate) &&
          duplicate.message.includes('block-list-copy') &&
          duplicate.message.includes('shared'),
        `the collision message names neither side: ${duplicate?.message}`
      );

      // The JSON surface keeps the code, not "[object Object]".
      const listJson = await import(
        pathToFileURL(path.join(root, 'dist/cli/skill-commands.js')).href
      );
      const data = await listJson.loadSkillListData(
        workspace,
        path.join(tempRoot, 'config'),
        128_000
      );
      const rows = data?.rows ?? [];
      const typed = rows.filter((row) => row.issues.length > 0);
      for (const row of typed) {
        for (const issue of row.issues) {
          check(
            typeof issue === 'object' && typeof issue.code === 'string',
            `skill list --json emitted ${JSON.stringify(issue)} for ${row.name}`
          );
        }
      }

      if (failures.length > 0) return { ok: false, detail: failures.join('; ') };
      console.log(
        `[skill-parse-shapes] ${skills.length} skills, ${issues.length} issues, ${skips.length} skips; shapes and diagnostics agree`
      );
      return { ok: true };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
    } finally {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  },
};
