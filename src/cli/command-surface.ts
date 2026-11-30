/**
 * Subcommand and kind lists that user-visible text must agree on.
 *
 * `moss --help`, each command's own usage block, `docs/cli-reference.md` and
 * `docs/cli-commands.md` all spell these lists. Before this module each surface
 * had its own copy, and they drifted: `moss artifacts` had four different lists
 * (10 in code, 9 in docs, 8 in AGENTS.md, 7 in help), and `moss skill` help
 * omitted `validate` and `lock`.
 *
 * The lists live here, the help renders from them, and the readme-parity probe
 * asserts the docs carry every entry. Adding a subcommand means editing one
 * array; the probe fails until the docs follow.
 */

/** Kinds accepted by `moss artifacts` (the dispatcher switches on these). */
export const ARTIFACT_KINDS = [
  'contracts',
  'list',
  'tasks',
  'snapshots',
  'history',
  'evidence',
  'deployments',
  'acceptance',
  'device',
  'failures',
] as const;

export const RUNS_SUBCOMMANDS = ['list', 'show', 'export', 'follow', 'summary', 'prune'] as const;

export const SKILL_SUBCOMMANDS = [
  'create',
  'list',
  'validate',
  'install',
  'update',
  'lock',
] as const;

export const MCP_SUBCOMMANDS = ['add', 'list', 'remove', 'test'] as const;

export const DEVICE_SUBCOMMANDS = ['add', 'list', 'remove', 'test', 'fleet'] as const;

export const SESSIONS_SUBCOMMANDS = ['list', 'delete', 'search', 'export'] as const;
