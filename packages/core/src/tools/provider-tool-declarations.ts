import { TURN_DECISION_TOOL } from '@rdk-moss/contracts/task-intent.js';
import type { Tool } from './tool-types.js';

/**
 * B66: a model whose window cannot even host the standard tool surface.
 *
 * Every tool declaration is paid on every request. On a 4k window (Ollama's
 * default for many local models) the full/lean surface alone is ~4.3k estimated
 * prompt tokens -- more than the whole window -- so the first turn dies on a
 * gateway context-length error. Tiny windows keep five core tools. Discovery
 * is off because expanded groups would exceed the same budget.
 */

/** Windows at or below which the minimal surface turns on by itself. */
export const TINY_WINDOW_AUTO_CONTEXT_TOKENS = 6_000;

/**
 * Tools that stay offered on a tiny window. Keep this list small: every entry is
 * paid per request, and the whole point is to leave room for the actual work.
 */
export const TINY_WINDOW_TOOL_NAMES: ReadonlySet<string> = new Set([
  'exec',
  'read_file',
  'write_file',
  'edit_file',
  'list_directory',
]);

function envFlag(value: string | undefined): boolean | undefined {
  if (value == null || value === '') return undefined;
  const normalized = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true;
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false;
  return undefined;
}

/**
 * Whether this run should offer only the tiny-window tool surface.
 * `MOSS_TINY_WINDOW_TOOLS=1|0` forces it on/off (probes, debugging).
 */
export function tinyWindowToolSurfaceEnabled(params: {
  effectiveContextTokens?: number;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const forced = envFlag((params.env ?? process.env).MOSS_TINY_WINDOW_TOOLS);
  if (forced !== undefined) return forced;
  const budget = params.effectiveContextTokens;
  return typeof budget === 'number' && budget > 0 && budget <= TINY_WINDOW_AUTO_CONTEXT_TOKENS;
}

export function toolAllowedOnTinyWindow(name: string): boolean {
  return TINY_WINDOW_TOOL_NAMES.has(name);
}

/**
 * B72: on a tiny window these five declarations are ~26% of the whole prompt,
 * and most of that is prose. Keep the constraint the model needs per tool and
 * drop the enumerations -- they mostly name tools this surface does not offer.
 */
const TINY_WINDOW_TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  exec: 'Run a shell command (cwd does not persist; use absolute paths, no cd).',
  read_file:
    'Read a file with line numbers; page with offset (1-based) and limit. Do not copy the line numbers into edits.',
  write_file: 'Create or overwrite a file with the full content.',
  edit_file:
    'Replace an exact string in an existing file. read_file it first; include no line-number prefixes.',
  list_directory: 'List one directory level.',
};

export function tinyWindowToolDescription(name: string, description: string | undefined): string {
  return TINY_WINDOW_TOOL_DESCRIPTIONS[name] ?? description ?? '';
}

/**
 * B73/B76: the wire schema is the other half of the declaration cost. On a tiny
 * window the exec/edit_file schemas spend most of their bytes advertising
 * optional modes (background runs, batched edits) that B71's small-context
 * guidance tells the model not to use. Keep the parameters a one-step-at-a-time
 * run needs; the tool still accepts the others when a caller passes them.
 */
const TINY_WINDOW_TOOL_PROPERTIES: Readonly<Record<string, readonly string[]>> = {
  exec: ['command', 'timeout_ms'],
  edit_file: ['path', 'old_string', 'new_string', 'replace_all'],
  list_directory: ['path', 'depth'],
};

export function compactToolSchema(
  name: string,
  schema: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  const keep = TINY_WINDOW_TOOL_PROPERTIES[name];
  if (!keep || !schema || typeof schema !== 'object') return schema;
  const properties = schema.properties;
  if (!properties || typeof properties !== 'object') return schema;
  const pruned: Record<string, unknown> = {};
  for (const key of keep) {
    const value = (properties as Record<string, unknown>)[key];
    if (value !== undefined) pruned[key] = value;
  }
  const required = Array.isArray(schema.required)
    ? schema.required.filter((key) => typeof key === 'string' && key in pruned)
    : undefined;
  return {
    ...schema,
    properties: pruned,
    ...(required && required.length > 0 ? { required } : { required: undefined }),
  };
}

/**
 * B76: the lean surface (<=64k windows) makes the same trade, so one helper
 * serves both tiers. Cursor's reduced-prompt tier and Claude's ToolSearch are
 * the observed precedents for spending fewer declaration bytes on constrained
 * surfaces; the per-window schema prune itself is Moss's extension.
 */
export const tinyWindowToolSchema = compactToolSchema;

export interface ProviderToolDeclaration {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

/**
 * Property descriptions that change what the model does. Defaults, aliases,
 * and "max N" blurbs are enforced by the tool; the wire keeps prohibitions
 * and preferences. `Tool.inputSchema` still validates the call.
 */
const BEHAVIOR_PROPERTY_DESCRIPTION = /\b(?:do not|don't|never|must|unless|instead|only|prefer)\b/i;

function compactSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map((item) => compactSchemaNode(item));
  if (!node || typeof node !== 'object') return node;
  const source = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(source)) {
    if (
      key === 'description' &&
      typeof value === 'string' &&
      !BEHAVIOR_PROPERTY_DESCRIPTION.test(value)
    ) {
      continue;
    }
    out[key] = compactSchemaNode(value);
  }
  return out;
}

export const LEAN_TOOL_AUTO_CONTEXT_TOKENS = 64_000;

/** Short descriptions are useful at any window size. Only small windows
 * should give up optional parameters (e.g. a second edit in one call). */
export function shouldPruneToolSchemas(params: {
  contextWindowTokens?: number;
  env?: NodeJS.ProcessEnv;
}): boolean {
  const forced = envFlag((params.env ?? process.env).MOSS_LEAN_TOOLS);
  const window = params.contextWindowTokens;
  return (
    forced ?? (typeof window === 'number' && window > 0 && window <= LEAN_TOOL_AUTO_CONTEXT_TOKENS)
  );
}

export function toolDescriptionForModel(
  tool: Pick<Tool, 'description'> & {
    metadata?: Pick<NonNullable<Tool['metadata']>, 'leanDescription'>;
  },
  lean: boolean
): string {
  if (lean && tool.metadata?.leanDescription) return tool.metadata.leanDescription;
  return tool.description;
}

export function buildProviderToolDeclarations(
  toolsForRun: Tool[],
  options: { contextWindowTokens?: number } = {}
): ProviderToolDeclaration[] {
  const compact = shouldPruneToolSchemas(options);
  const brief = envFlag(process.env.MOSS_LEAN_TOOLS) !== false;
  return [...toolsForRun].sort(compareToolName).map((tool) => {
    const schema = tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : {};
    // B76: a lean window also drops the one-step-only parameters from the wire
    // declaration (the tool still accepts them). The tiny tier already pruned
    // the Tool object, so this is idempotent there.
    const pruned = compact ? (compactToolSchema(tool.name, schema) ?? schema) : schema;
    return {
      name: tool.name,
      description: toolDescriptionForModel(tool, brief && tool.name !== TURN_DECISION_TOOL),
      // Decision field guidance defines whether the run continues or ends. It is
      // protocol, not optional tool prose, even in a small context window.
      parameters:
        tool.name === TURN_DECISION_TOOL
          ? schema
          : (compactSchemaNode(pruned) as Record<string, unknown>),
    };
  });
}

function compareToolName(a: Tool, b: Tool): number {
  if (a.name === b.name) return 0;
  return a.name < b.name ? -1 : 1;
}
