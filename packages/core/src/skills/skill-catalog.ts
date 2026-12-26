/**
 * Every turn pays for the skill index. Keep its Markdown deterministic and
 * budget descriptions before dropping names. Bodies stay behind the loader.
 */
import type { SkillManifest, SkillScope } from '@rdk-moss/contracts/skill.js';
import type { SkillUsage } from './skill-usage.js';

/** Reserve about 1% of the context window and bound the result in characters. */
export const SKILL_CATALOG_DEFAULT_BUDGET_CHARS = 8_000;
export const SKILL_CATALOG_WINDOW_SHARE = 0.01;
export const SKILL_CATALOG_CHARS_PER_TOKEN = 4;
export const SKILL_CATALOG_BUDGET_FLOOR_CHARS = 800;

/** Budget in characters for a known context window; the default when unknown. */
export function skillCatalogBudgetForWindow(contextTokens?: number): number {
  if (contextTokens === undefined || !Number.isFinite(contextTokens) || contextTokens <= 0) {
    return SKILL_CATALOG_DEFAULT_BUDGET_CHARS;
  }
  const chars = Math.round(
    contextTokens * SKILL_CATALOG_WINDOW_SHARE * SKILL_CATALOG_CHARS_PER_TOKEN
  );
  return Math.min(
    SKILL_CATALOG_DEFAULT_BUDGET_CHARS,
    Math.max(SKILL_CATALOG_BUDGET_FLOOR_CHARS, chars)
  );
}
export const SKILL_CATALOG_DESCRIPTION_MAX_CHARS = 200;
export const SKILL_CATALOG_DESCRIPTION_COMPACT_CHARS = 120;
/** Bound long activation hints and pathological entries separately. */
export const SKILL_CATALOG_WHEN_MAX_CHARS = 240;
export const SKILL_CATALOG_ENTRY_MAX_CHARS = 1_536;

export type SkillCatalogStrategy = 'full' | 'compact' | 'name-only' | 'mixed';

export interface SkillCatalogStats {
  skills: number;
  renderedChars: number;
  /** What the same catalog would cost with full descriptions and no budget. */
  uncappedChars: number;
  omitted: number;
  truncatedDescriptions: number;
  strategy: SkillCatalogStrategy;
  /** True when at least one skill had recorded use and the order reflects it. */
  usageAware: boolean;
}

export interface SkillCatalogResult {
  /** Undefined when there are no skills. */
  text?: string;
  stats: SkillCatalogStats;
}

export interface SkillCatalogOptions {
  budgetChars?: number;
  /** Names of already registered host tools. Rendering does not grant access. */
  loaderToolName?: string;
  searchToolName?: string;
  /** Host preference. Auto adds a 60-character tier before mixing names and descriptions. */
  detail?: 'auto' | 'short' | 'names';
  /**
   * Local use counters (`.moss/skills-usage.json`). When present, entries a
   * session actually loaded rank before unused ones inside their scope, most
   * recent first — the least-recently-used skill is the first to lose its
   * description or be omitted, instead of whichever name sorts first.
   */
  usage?: SkillUsage;
}

const SCOPE_RANK: Record<SkillScope, number> = {
  workspace: 0,
  shared: 1,
  bundled: 2,
  user: 3,
};

// Listing available capabilities does not require access to their files or bodies.
type CatalogEntry = Pick<SkillManifest, 'name' | 'description' | 'scope' | 'when'> &
  Partial<Pick<SkillManifest, 'modelInvocable'>>;

const DESCRIPTION_WIDTH = {
  full: SKILL_CATALOG_DESCRIPTION_MAX_CHARS,
  compact: SKILL_CATALOG_DESCRIPTION_COMPACT_CHARS,
  short: 60,
};
type DescriptionMode = keyof typeof DESCRIPTION_WIDTH;

function descriptionModes(detail: SkillCatalogOptions['detail']): DescriptionMode[] {
  switch (detail) {
    case 'names':
      return [];
    case 'short':
      return ['short'];
    case 'auto':
      return ['full', 'compact', 'short'];
    default:
      return ['full', 'compact'];
  }
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function clip(text: string, max: number): string {
  const collapsed = collapse(text);
  if (collapsed.length <= max) return collapsed;
  return `${collapsed.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

/**
 * Scope precedence is a declared contract and stays the primary key; usage only
 * orders entries *inside* a scope. Used entries come first (most recent load
 * first, then by count), unused ones follow alphabetically. Without usage this
 * is exactly the old scope-then-name order.
 */
export function rankSkillsForCatalog<T extends CatalogEntry>(
  skills: readonly T[],
  usage?: SkillUsage
): T[] {
  return [...skills].sort((a, b) => {
    const byScope = SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope];
    if (byScope !== 0) return byScope;
    const aUse = usage?.[a.name];
    const bUse = usage?.[b.name];
    if (aUse && !bUse) return -1;
    if (!aUse && bUse) return 1;
    if (aUse && bUse) {
      const byTime = (bUse.lastUsedAt ?? '').localeCompare(aUse.lastUsedAt ?? '');
      if (byTime !== 0) return byTime;
      const byCount = (bUse.count ?? 0) - (aUse.count ?? 0);
      if (byCount !== 0) return byCount;
    }
    return a.name.localeCompare(b.name);
  });
}

function hasUsage(usage: SkillUsage | undefined, skills: readonly CatalogEntry[]): boolean {
  if (!usage) return false;
  return skills.some((skill) => usage[skill.name] !== undefined);
}

function renderEntry(skill: CatalogEntry, mode: DescriptionMode | 'name-only'): string {
  if (mode === 'name-only') return `- ${skill.name}`;
  const description = clip(skill.description, DESCRIPTION_WIDTH[mode]);
  const whenText = skill.when ? clip(skill.when, SKILL_CATALOG_WHEN_MAX_CHARS) : '';
  if (!description && !whenText) return `- ${skill.name}`;
  const when = whenText ? ` (when: ${whenText})` : '';
  const line = `- ${skill.name}: ${description}${when}`;
  if (line.length <= SKILL_CATALOG_ENTRY_MAX_CHARS) return line;
  // Last-resort ceiling: a pathological name or description cannot exceed one
  // entry's share of the budget.
  return `${line.slice(0, SKILL_CATALOG_ENTRY_MAX_CHARS - 1).trimEnd()}…`;
}

/**
 * Render the L1 catalog under a character budget. Deterministic for a given
 * skill list: ranking is scope then name, and the degradation ladder is fixed.
 */
export function renderSkillCatalog(
  skills: readonly CatalogEntry[],
  options: SkillCatalogOptions = {}
): SkillCatalogResult {
  const budget = options.budgetChars ?? SKILL_CATALOG_DEFAULT_BUDGET_CHARS;
  const usageAware = hasUsage(options.usage, skills);
  if (skills.length === 0) {
    return {
      stats: {
        skills: 0,
        renderedChars: 0,
        uncappedChars: 0,
        omitted: 0,
        truncatedDescriptions: 0,
        strategy: 'full',
        usageAware: false,
      },
    };
  }
  const header = [
    '## Available skills',
    `Load a skill body on demand with the \`${options.loaderToolName ?? 'skill'}\` tool (input: {"name": "..."}).`,
  ];
  const renderText = (lines: readonly string[]) => [...header, ...lines].join('\n');
  const ranked = rankSkillsForCatalog(skills, options.usage);
  const full = renderText(ranked.map((skill) => renderEntry(skill, 'full')));

  const modes = descriptionModes(options.detail);
  for (const mode of modes) {
    const text =
      mode === 'full' ? full : renderText(ranked.map((skill) => renderEntry(skill, mode)));
    if (text.length <= budget) {
      return {
        text,
        stats: {
          skills: skills.length,
          renderedChars: text.length,
          uncappedChars: full.length,
          omitted: 0,
          truncatedDescriptions: ranked.filter(
            (skill) => collapse(skill.description).length > DESCRIPTION_WIDTH[mode]
          ).length,
          strategy: mode === 'short' ? 'compact' : mode,
          usageAware,
        },
      };
    }
  }

  // Mixed: first guarantee a name-only baseline (coverage beats detail), then
  // spend the remaining budget upgrading entries to their richest fit line in
  // ranked order. Omission only happens when even name-only lines do not fit.
  const headerCost = renderText([]).length;
  const nameOnlyLines = ranked.map((skill) => renderEntry(skill, 'name-only'));
  const baseline = nameOnlyLines.reduce((sum, line) => sum + line.length + 1, headerCost);
  const kept: string[] = [];
  let omitted = 0;
  let truncatedDescriptions = 0;
  if (baseline > budget) {
    let used = headerCost;
    for (const line of nameOnlyLines) {
      if (used + line.length + 1 > budget) {
        omitted += 1;
        continue;
      }
      kept.push(line);
      used += line.length + 1;
    }
  } else {
    let remaining = budget - baseline;
    for (let i = 0; i < ranked.length; i += 1) {
      const skill = ranked[i] as CatalogEntry;
      const nameOnly = nameOnlyLines[i] as string;
      let chosen = nameOnly;
      for (const mode of modes) {
        const line = renderEntry(skill, mode);
        const delta = line.length - nameOnly.length;
        if (delta <= remaining) {
          chosen = line;
          remaining -= delta;
          if (collapse(skill.description).length > DESCRIPTION_WIDTH[mode])
            truncatedDescriptions += 1;
          break;
        }
      }
      kept.push(chosen);
    }
  }
  const buildNotice = (count: number) =>
    options.searchToolName
      ? `…${count} more skill(s) are not listed; call \`${options.searchToolName}\` to search them.`
      : `…${count} more skill(s) hidden by the catalog budget`;
  let text = renderText(omitted > 0 ? [...kept, buildNotice(omitted)] : kept);
  // The hidden-skills notice is part of the budget; drop lines until it fits.
  while (text.length > budget && kept.length > 0) {
    kept.pop();
    omitted += 1;
    text = renderText([...kept, buildNotice(omitted)]);
  }
  if (kept.length === 0 && text.length > budget) {
    text = renderText([]);
  }
  const keptAnyDescription = kept.some((line) => line.startsWith('- ') && line.includes(': '));
  return {
    text,
    stats: {
      skills: skills.length,
      renderedChars: text.length,
      uncappedChars: full.length,
      omitted,
      truncatedDescriptions,
      strategy: keptAnyDescription ? 'mixed' : 'name-only',
      usageAware,
    },
  };
}

export interface ModelCatalogOptions extends SkillCatalogOptions {
  contextTokens?: number;
}

/** Filter non-invocable skills before budgeting the model-facing index. */
export function renderModelCatalog<T extends CatalogEntry>(
  skills: readonly T[],
  options: ModelCatalogOptions = {}
): SkillCatalogResult {
  const modelSkills = skills.filter((skill) => skill.modelInvocable !== false);
  return renderSkillCatalog(modelSkills, {
    ...options,
    budgetChars: options.budgetChars ?? skillCatalogBudgetForWindow(options.contextTokens),
  });
}
