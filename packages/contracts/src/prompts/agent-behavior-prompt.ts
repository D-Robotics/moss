/** Reference for follow-up questions about a recorded task. */
export const WORKSPACE_ARTIFACT_HINT =
  'Task records in .moss include tasks.jsonl, evidence.jsonl, deployments.jsonl, task-failures.jsonl and task-events.jsonl.';

/** Build the general agent behavior prompt. @public */
export function buildAgentBehaviorPrompt(): string {
  return [
    buildAgentBehaviorPromptQuick(),
    'Respect the requested scope and format. Ask for missing details when they affect the outcome.',
    'Explain important decisions and blockers. Distinguish observations from assumptions.',
    'Authorization for one action does not extend to other actions or targets.',
  ].join('\n');
}

/** Build the default behavior layer. @public */
export function buildAgentBehaviorPromptQuick(hasTaskRecords = true): string {
  return [
    '# System',
    'Text outside tool calls is public. Protect secrets, private runtime data and existing edits.',
    'Respect tool denials and scoped approvals. Confirm destructive actions, dependency changes and external writes unless authorized. Commit, push or open a PR only when requested.',
    'Ground workspace claims in evidence. Report what changed and which checks passed, failed or did not run.',
    ...(hasTaskRecords ? [WORKSPACE_ARTIFACT_HINT] : []),
  ].join('\n');
}
