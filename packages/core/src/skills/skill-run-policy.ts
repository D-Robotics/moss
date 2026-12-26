import type { SkillManifest } from '@rdk-moss/contracts/skill.js';
import type { ToolContext } from '../tools/tool-types.js';

export type SkillEffort = 'low' | 'medium' | 'high';
export interface SkillRunPolicy {
  model?: string;
  effort?: SkillEffort;
}

function matches(patterns: readonly string[], name: string): boolean {
  return patterns.some((pattern) => {
    const glob = pattern.trim();
    return glob.endsWith('*') ? name.startsWith(glob.slice(0, -1)) : glob === name;
  });
}

// Each loop owns a state object. Context spreads across tool calls preserve
// its identity without a process-wide run-id registry or explicit eviction.
const key = Symbol('skillRun');
type SkillContext = ToolContext & { [key]?: SkillRun };
export class SkillRun {
  constructor(readonly onLoaded?: (skill: SkillManifest) => void) {}
  readonly loaded = new Map<string, true | Promise<unknown>>();
  policy?: SkillRunPolicy;
  private readonly scopes: Pick<SkillManifest, 'allowedTools' | 'disallowedTools'>[] = [];

  context(ctx: ToolContext): SkillContext {
    return { ...ctx, [key]: this };
  }

  static from(ctx: SkillContext): SkillRun | undefined {
    return ctx[key];
  }

  allows(name: string): boolean {
    return this.scopes.every(
      ({ allowedTools, disallowedTools }) =>
        (!allowedTools.length || matches(allowedTools, name)) && !matches(disallowedTools, name)
    );
  }

  apply(skill: SkillManifest): string[] {
    const notes: string[] = [];
    const { allowedTools, disallowedTools, effort } = skill;
    if (allowedTools.length || disallowedTools.length) {
      // Each positive list must match, even when two lists have no shared tools.
      this.scopes.push({ allowedTools: [...allowedTools], disallowedTools: [...disallowedTools] });
      const parts = [];
      if (allowedTools.length) parts.push('only ' + allowedTools.join(', '));
      if (disallowedTools.length) parts.push('not ' + disallowedTools.join(', '));
      notes.push(`Tool scope for this run (from skill "${skill.name}"): ${parts.join('; ')}.`);
    }
    const model = skill.model?.trim();
    if (model || effort) {
      this.policy = { ...this.policy, ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
      const parts = [];
      if (model) parts.push('model ' + model);
      if (effort) parts.push('effort ' + effort);
      notes.push(`Skill policy active for the rest of this run: ${parts.join(', ')}.`);
    }
    return notes;
  }
}
