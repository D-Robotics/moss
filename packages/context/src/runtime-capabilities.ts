export interface RuntimeCapabilityTool {
  name: string;
}

export interface RuntimeCapabilitiesPromptOptions {
  /** Any registered tool satisfies this structurally via its `name` field. */
  tools: readonly RuntimeCapabilityTool[];
  /**
   * Unused after de-duplication — kept on the options type for source
   * compatibility. The tool list is no longer rendered into the prompt
   * (tool names already appear in the tool definitions sent to the model).
   * @deprecated Tool names are already sent to the model in tool definitions.
   */
  maxToolNames?: number;
}

export function isCodeGraphToolName(toolName: string): boolean {
  const name = toolName.toLowerCase();
  return (
    name.startsWith('codegraph_') ||
    name.startsWith('codegraph__') ||
    name.includes('__codegraph_') ||
    name.includes('__codegraph__')
  );
}

// Providers already receive each offered name and its schema. Mention
// CodeGraph availability without copying the entire registry into the prefix.
export function buildRuntimeCapabilitiesPrompt(options: RuntimeCapabilitiesPromptOptions): string {
  return [
    '## Runtime Capabilities',
    'Use only declared tools. If unavailable, report the limitation and use an available alternative.',
    options.tools.some((tool) => isCodeGraphToolName(tool.name))
      ? 'Prefer the listed CodeGraph tools for structural questions.'
      : 'CodeGraph: unavailable. Use file and search tools. Do not claim CodeGraph evidence.',
  ].join('\n');
}
