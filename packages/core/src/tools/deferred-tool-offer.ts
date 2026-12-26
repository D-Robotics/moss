import { taskStorageRoot } from '@rdk-moss/foundation/utils/task-storage.js';
import fs from 'node:fs';
import path from 'node:path';
import type { Tool } from './tool-types.js';
import { ErrorCode, MossError } from '@rdk-moss/foundation/errors.js';

export const TOOL_SEARCH_NAME = 'tool_search';

export const SUBAGENT_DEFERRED_TOOLS = [
  'create_subagent',
  'fan_out_subagents',
  'subagent_status',
  'subagent_resume',
  'subagent_stop',
  'merge_subagent_patch',
] as const;

/**
 * Task OS ledger (goal → evidence → acceptance). These six tools are the
 * vocabulary of a verifiable-task run; a plain chat or a small fix never calls
 * them, yet they used to sit in every headless prompt (~5.6 KB of schemas,
 * measured in backlog B05). They stay deferred until an explicit task command,
 * the workspace already has a ledger, or the host explicitly asks for task flow.
 */
export const TASK_DEFERRED_TOOLS = [
  'task_define',
  'task_acceptance',
  'task_plan_update',
  'record_evidence',
  'record_failure',
  'record_repair',
] as const;

export type DeferredToolGroups = Readonly<Record<string, readonly string[]>>;

// These tools stay direct when a narrow host or skill scope omits discovery.
const ON_DEMAND_TOOLS = {
  web: ['web_search', 'web_fetch'],
  media: ['read_image', 'read_pdf'],
  background: ['exec_logs', 'exec_wait', 'exec_input', 'exec_stop'],
  review: ['review_changes'],
  checklist: ['todo_write'],
  diagnostics: ['diagnostics'],
  move: ['move_file'],
} as const;

export const DEFAULT_DEFERRED_TOOL_GROUPS = {
  subagent: SUBAGENT_DEFERRED_TOOLS,
  task: TASK_DEFERRED_TOOLS,
  ...ON_DEMAND_TOOLS,
} satisfies DeferredToolGroups;

function invalidGroups(message: string): MossError {
  return new MossError({ code: ErrorCode.USER_INPUT_INVALID, message });
}

export function normalizeDeferredToolGroups(
  groups: DeferredToolGroups = DEFAULT_DEFERRED_TOOL_GROUPS
): DeferredToolGroups {
  if (groups === DEFAULT_DEFERRED_TOOL_GROUPS) return groups;
  const normalized: Record<string, readonly string[]> = {};
  const owners = new Map<string, string>();
  for (const [rawGroup, rawNames] of Object.entries(groups)) {
    const group = rawGroup.trim();
    if (!group) throw invalidGroups('Deferred tool group names must not be empty');
    if (normalized[group]) {
      throw invalidGroups(`Deferred tool group "${group}" is declared more than once`);
    }
    const names = rawNames.map((name) => {
      const trimmed = name.trim();
      if (!trimmed) throw invalidGroups(`Deferred tool group "${group}" has an empty tool name`);
      const previous = owners.get(trimmed);
      if (previous) {
        throw invalidGroups(
          `Deferred tool "${trimmed}" is assigned to both "${previous}" and "${group}"`
        );
      }
      owners.set(trimmed, group);
      return trimmed;
    });
    normalized[group] = Object.freeze([...new Set(names)]);
  }
  return Object.freeze(normalized);
}

export function isDeferredToolName(
  name: string,
  groups: DeferredToolGroups = DEFAULT_DEFERRED_TOOL_GROUPS
): boolean {
  return deferredGroupFor(name, groups) !== null;
}

/** Group a deferred tool belongs to, for the "load this first" error path. */
export function deferredGroupFor(
  name: string,
  groups: DeferredToolGroups = DEFAULT_DEFERRED_TOOL_GROUPS
): string | null {
  for (const [group, names] of Object.entries(groups)) {
    if (names.includes(name)) return group;
  }
  return null;
}

export function deferredToolGroupNames(
  groups: DeferredToolGroups = DEFAULT_DEFERRED_TOOL_GROUPS
): readonly string[] {
  return Object.keys(groups);
}

export class DeferredToolOffer {
  private readonly groups: DeferredToolGroups;
  private readonly revealed = new Set<string>();

  constructor(
    groups: DeferredToolGroups = DEFAULT_DEFERRED_TOOL_GROUPS,
    options: { revealOnStart?: readonly string[] } = {}
  ) {
    this.groups = normalizeDeferredToolGroups(groups);
    for (const group of options.revealOnStart ?? []) {
      const name = group.trim();
      if (!this.groupNames().includes(name)) {
        throw invalidGroups(
          `Error: unknown tool group "${name}". Groups: ${this.groupNames().join(', ')}.`
        );
      }
      this.reveal(name);
    }
  }

  /** A load changes this run only. Startup reveals are copied into each run. */
  forRun(): DeferredToolOffer {
    return new DeferredToolOffer(this.groups, { revealOnStart: [...this.revealed] });
  }

  /** Project only eligible tools. Never advertise disabled or absent capabilities. */
  select(eligible: Tool[], runningJob = false): Tool[] {
    const allowed = new Set(eligible.map((tool) => tool.name));
    // An SDK host may extend the defaults. Match members, never object identity.
    for (const [group, defaults] of Object.entries(ON_DEMAND_TOOLS)) {
      if (allowed.has(TOOL_SEARCH_NAME) && !(runningJob && group === 'background')) continue;
      const names = this.toolsFor(group);
      if (names.length && names.every((name) => (defaults as readonly string[]).includes(name)))
        this.revealed.add(group);
    }
    const available: Record<string, readonly string[]> = {};
    for (const [group, names] of Object.entries(this.groups)) {
      const members = names.filter((name) => allowed.has(name));
      if (members.length) available[group] = members;
    }
    const result: Tool[] = [];
    for (const tool of eligible) {
      if (!this.isOffered(tool.name)) continue;
      if (tool.name === TOOL_SEARCH_NAME && tool.execute === search) {
        if (Object.keys(available).length) result.push(createToolSearchTool(available));
      } else result.push(tool);
    }
    return result;
  }

  groupNames(): readonly string[] {
    return Object.keys(this.groups);
  }

  toolsFor(group: string): readonly string[] {
    return Object.hasOwn(this.groups, group) ? this.groups[group]! : [];
  }

  groupFor(name: string): string | null {
    return deferredGroupFor(name, this.groups);
  }

  isRevealed(group: string): boolean {
    return this.revealed.has(group);
  }

  isOffered(name: string): boolean {
    const group = this.groupFor(name);
    return group === null || this.revealed.has(group);
  }

  /** Reveal one group. Returns the model-facing note. */
  reveal(
    group: string,
    allowed?: (name: string) => boolean,
    query?: string,
    onReveal?: (group: string, tools: readonly string[]) => void
  ): string {
    if (!group && query) {
      group =
        this.groupNames().find(
          (key) =>
            query.includes(key.toLowerCase()) ||
            this.toolsFor(key).some((name) => query.includes(name.toLowerCase()))
        ) ?? '';
    }
    const names = this.toolsFor(group).filter((name) => !allowed || allowed(name));
    if (!names.length) {
      const groups = this.groupNames().filter(
        (key) => !allowed || this.toolsFor(key).some(allowed)
      );
      return `Error: unknown tool group "${group}". Groups: ${groups.join(', ')}.`;
    }
    const fresh = !this.revealed.has(group);
    this.revealed.add(group);
    if (fresh) onReveal?.(group, names);
    const guidance =
      group === 'task' && TASK_DEFERRED_TOOLS.every((name) => names.includes(name))
        ? 'task_define takes a goal plus machine-checkable acceptance criteria; record_evidence records Expected/Observed/Result for each criterion, and task_acceptance evaluates the latest evidence (no evidence means not done).'
        : '';
    return [
      `Loaded ${group} tools: ${names.join(', ')}.`,
      'Their schemas are on the tool list for the next model call.',
      guidance,
    ]
      .filter(Boolean)
      .join(' ');
  }
}

// A mention in ordinary prose must not reveal tools for every later session.
export function messageRequestsTaskLedger(text: string): boolean {
  return /^\s*\/(?:goal|task)(?:\s|$)/u.test(text);
}

/**
 * A workspace that already has task-ledger entries is continuing Task OS work,
 * so the ledger tools should be offered even when the current message does not
 * repeat the intent (a short "continue" after a previous task run).
 */
export function workspaceHasTaskLedger(workspaceDir: string): boolean {
  try {
    return fs.statSync(path.join(taskStorageRoot(workspaceDir), '.moss', 'tasks.jsonl')).size > 0;
  } catch {
    return false;
  }
}

// Query is accepted for clients that send a tool name in place of a group.
const search: Tool['execute'] = async (input, ctx) => {
  if (!ctx.revealDeferredTools) return 'Error: deferred tools are not available in this context.';
  const group = typeof input.group === 'string' ? input.group.trim() : '';
  const query = typeof input.query === 'string' ? input.query.trim().toLowerCase() : '';
  return ctx.revealDeferredTools(group, query);
};

export function createToolSearchTool(
  groups: DeferredToolGroups = DEFAULT_DEFERRED_TOOL_GROUPS
): Tool {
  const names = Object.keys(groups);
  const index = Object.entries(groups)
    .map(([group, tools]) => group + ' (' + tools.join(', ') + ')')
    .join('; ');
  const description = 'Load a group for this run: ' + index + '.';
  const lean = description + ' Not for tools already declared.';
  return {
    name: TOOL_SEARCH_NAME,
    description,
    metadata: {
      sideEffectClass: 'readonly',
      noReplay: true,
      planMode: 'allow',
      leanDescription:
        lean.length <= 120
          ? lean
          : 'Load a group for this run. Not for tools already declared.' +
            (groups.media?.includes('read_pdf') && groups.media.includes('read_image')
              ? ' Media reads images and PDFs.'
              : ''),
    },
    inputSchema: {
      type: 'object',
      properties: { group: { type: 'string', enum: names } },
      required: ['group'],
    },
    execute: search,
  };
}
