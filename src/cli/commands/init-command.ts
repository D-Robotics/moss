/** `/init`: detect the project and write AGENTS.md. */

import fs from 'node:fs';
import path from 'node:path';

import { GITIGNORE_SUGGESTION } from '../gitignore-suggestion.js';
import { detectProject } from '../init-command.js';
import type { CommandSpec } from './command-types.js';

/**
 * B158: `/init` is the model-drafted variant of `moss init`. The deterministic
 * CLI detection is passed in as verified starting points so the two modes agree
 * on the commands they claim, and the model never has to rediscover them.
 */
export function buildInitPrompt(workspace: string): string {
  const agentsPath = path.join(workspace, 'AGENTS.md');
  const detection = detectProject(workspace);
  const detected =
    detection.commands.length > 0
      ? [
          `Verified entry points detected from files (${detection.kind}):`,
          ...detection.commands.map((entry) => `- ${entry.label}: ${entry.command}`),
          'These were read from the repository; keep them verbatim unless running them proves otherwise.',
        ]
      : [
          'No build/test entry point was detected from package.json, Makefile, go.mod or pyproject.toml.',
          'Say so explicitly rather than inventing commands.',
        ];
  const gitignore = [
    'If you create or update .gitignore, include this suggestion so session logs are not committed:',
    '```',
    GITIGNORE_SUGGESTION,
    '```',
  ];
  if (!fs.existsSync(agentsPath)) {
    return [
      'Analyze this repository and create an AGENTS.md project memory file at the workspace root.',
      'Cover the build, test, and layout facts you can verify by reading the repo.',
      'Do not invent commands or conventions you did not observe.',
      ...detected,
      ...gitignore,
    ].join('\n');
  }
  return [
    'AGENTS.md already exists. Review it against the current repository and update it incrementally.',
    'Keep instructions that are still accurate, fix stale ones, and do not rewrite unrelated sections.',
    'Never delete a user instruction just because your review did not confirm it; mark it stale or ask.',
    'The file to edit is AGENTS.md.',
    ...detected,
    ...gitignore,
  ].join('\n');
}

export const initCommand: CommandSpec = {
  name: '/init',
  summary: 'create or incrementally review AGENTS.md',
  run(ctx) {
    if (!ctx.submitPrompt) {
      ctx.say('error', '/init needs a session that can start a run.');
      return;
    }
    ctx.say(
      'system',
      fs.existsSync(path.join(ctx.workspace, 'AGENTS.md'))
        ? 'Reviewing the existing AGENTS.md with the model… (the offline deterministic variant is `moss init`)'
        : 'Drafting AGENTS.md with the model… (the offline deterministic variant is `moss init`)'
    );
    ctx.submitPrompt(buildInitPrompt(ctx.workspace));
  },
};
