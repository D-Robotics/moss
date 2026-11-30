import {
  DEFAULT_DEFERRED_TOOL_GROUPS,
  TOOL_SEARCH_NAME,
  deferredToolGroupNames,
  normalizeDeferredToolGroups,
  type DeferredToolGroups,
} from '@rdk-moss/core/tools/deferred-tool-offer.js';
import type { Tool } from '@rdk-moss/core/tools/tool-types.js';

/**
 * Claude Code's `ToolSearch` takes `query`, so a model trained there emits
 * `{query: "subagent tools"}`. Moss takes `group`; without this the undeclared
 * key is dropped and the call answers `unknown tool group ""`.
 */
function groupFromQuery(query: string, groups: DeferredToolGroups): string | null {
  const q = query.toLowerCase();
  if (!q) return null;
  for (const group of deferredToolGroupNames(groups)) {
    if (q.includes(group.toLowerCase())) return group;
    if (groups[group]?.some((name) => q.includes(name.toLowerCase()))) return group;
  }
  return null;
}

function groupUsage(groups: DeferredToolGroups): string {
  return deferredToolGroupNames(groups)
    .map((name) => `${name} (${(groups[name] ?? []).join(', ')})`)
    .join('; ');
}

/** Build the meta-tool from the same group registry used by the run. */
export function createToolSearchTool(
  groups: DeferredToolGroups = DEFAULT_DEFERRED_TOOL_GROUPS
): Tool {
  const registry = normalizeDeferredToolGroups(groups);
  const names = deferredToolGroupNames(registry);
  const usage = groupUsage(registry);
  const customLean = `Load deferred tool schemas. Groups: ${usage}. Not for tools already declared.`;
  const namedGroupsLean = `Load deferred tool schemas. Groups: ${names.join(', ')}. Not for tools already declared.`;
  const leanDescription =
    groups === DEFAULT_DEFERRED_TOOL_GROUPS
      ? 'Load deferred tool schemas; group=subagent for 3+ subtasks. Not for tools already declared.'
      : customLean.length <= 120
        ? customLean
        : namedGroupsLean.length <= 120
          ? namedGroupsLean
          : 'Load deferred tool schemas by configured group. Not for tools already declared.';
  return {
    name: TOOL_SEARCH_NAME,
    description:
      `Load deferred tool schemas. Groups: ${usage}. ` +
      'Loaded tools are callable on the next model call. Do not use this for tools already declared.',
    metadata: {
      leanDescription,
      sideEffectClass: 'readonly',
      planMode: 'allow',
      promptGuidelines: [
        'For 3+ independent subtasks, a background child, or an open-ended explore pass, load the subagent group; then use create_subagent for one or fan_out_subagents for two or more.',
      ],
    },
    inputSchema: {
      type: 'object',
      properties: {
        group: {
          type: 'string',
          enum: [...names],
          description: `Deferred group to load. ${usage}`,
        },
      },
      required: ['group'],
    },
    async execute(input, ctx) {
      if (!ctx.revealDeferredTools) {
        return 'Error: deferred tools are not available in this context.';
      }
      const requested = typeof input.group === 'string' ? input.group.trim() : '';
      const query = typeof input.query === 'string' ? input.query.trim() : '';
      const group = requested || groupFromQuery(query, registry) || '';
      if (!group) {
        return (
          `Error: pass group to load deferred tools. Groups: ${usage}.` +
          (query ? ` Nothing matched query "${query}".` : '')
        );
      }
      return ctx.revealDeferredTools(group);
    },
  };
}

export const toolSearchTool: Tool = createToolSearchTool();
