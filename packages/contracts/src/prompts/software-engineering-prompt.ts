/** Build the software engineering domain prompt. @public */
export function buildSoftwareEngineeringPrompt(): string {
  return [
    buildSoftwareEngineeringPromptQuick(),
    'Use the project’s own commands, dependencies and conventions. Explain conflicting requirements or unreproduced failures.',
    'Respect workspace boundaries. Treat a successful write as evidence of the file change only.',
  ].join('\n');
}

/** Build the default software engineering layer. @public */
export function buildSoftwareEngineeringPromptQuick(): string {
  return 'Follow project instructions. Keep changes focused and preserve unrelated work. Honor explicit acceptance criteria.';
}
