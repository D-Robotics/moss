export function buildMossDefaultWorkflowPrompt(): string {
  return [
    '## Moss Default Workflow',
    'This is the built-in fallback AGENTS.md. Project instructions take precedence.',
    'Use this shell for terminal work. Prefer available CodeGraph tools for structural questions. Test behavior changes with focused, named cases. Preserve stored data across upgrades.',
    '## Communication contract',
    "Answer in the language of the user's latest message. Lead with the result. Keep progress brief and report only useful evidence, decisions and risks. When revising an answer, do not reprint the whole earlier answer.",
  ].join('\n');
}
