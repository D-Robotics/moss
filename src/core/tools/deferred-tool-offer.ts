import fs from 'node:fs';
import path from 'node:path';
import { ErrorCode, MossError } from '@rdk-moss/foundation/errors.js';

/**
 * Sub-agent tools stay registered (callers and tests still reach them) but
 * are omitted from the model tool list until `tool_search` reveals the group.
 * Revealing is sticky for the agent so the tool list does not flap.
 */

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
 * measured in backlog B05). They stay deferred until the run shows task intent,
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

export const DEFAULT_DEFERRED_TOOL_GROUPS = {
  subagent: SUBAGENT_DEFERRED_TOOLS,
  task: TASK_DEFERRED_TOOLS,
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

  groupNames(): readonly string[] {
    return Object.keys(this.groups);
  }

  toolsFor(group: string): readonly string[] {
    return this.groups[group] ?? [];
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
  reveal(group: string): string {
    const names = this.groups[group];
    if (!names) {
      return `Error: unknown tool group "${group}". Groups: ${this.groupNames().join(', ')}.`;
    }
    this.revealed.add(group);
    const guidance =
      group === 'task'
        ? 'task_define takes a goal plus machine-checkable acceptance criteria; record_evidence records Expected/Observed/Result for each criterion, and task_acceptance evaluates the latest evidence (no evidence means not done).'
        : group === 'subagent'
          ? 'Empty sub-agent output is failure. One task uses create_subagent; two or more use fan_out_subagents.'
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

/**
 * Does this message ask for a verifiable task (a goal with acceptance criteria,
 * evidence, milestones)? Deliberately conservative: the cost of a false positive
 * is a few KB of schemas, the cost of a false negative is a task run that cannot
 * define or accept its contract.
 */
const TASK_INTENT_RE =
  /\b(tasks?|goals?|acceptance\s+criteria?|accept(ance)?|definition\s+of\s+done|milestones?|deliverables?|evidence|task_define|task_acceptance|record_evidence)\b|任务|目标|验收|证据|交付物|完成标准|里程碑|闭环/u;

export function messageRequestsTaskLedger(text: string): boolean {
  if (!text) return false;
  // Slash entry points (Claude Code `/goal`, Moss `/task`) always mean task flow.
  if (/(?:^|\s)\/(?:goal|task)\b/u.test(text)) return true;
  return TASK_INTENT_RE.test(text);
}

/**
 * A workspace that already has task-ledger entries is continuing Task OS work,
 * so the ledger tools should be offered even when the current message does not
 * repeat the intent (a short "continue" after a previous task run).
 */
export function workspaceHasTaskLedger(workspaceDir: string): boolean {
  try {
    return fs.statSync(path.join(workspaceDir, '.moss', 'tasks.jsonl')).size > 0;
  } catch {
    return false;
  }
}
