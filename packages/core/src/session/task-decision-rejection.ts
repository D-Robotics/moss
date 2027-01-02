const guidance = {
  truncated: 'The response was truncated. Submit a shorter, complete turn_decision.',
  missing: 'The response omitted turn_decision. Submit exactly one declaration.',
  duplicate: 'The response had multiple turn_decision calls. Submit exactly one declaration.',
  invalid_field:
    'Correct the indicated declaration fields. Use changes: [] if the user did not amend the task. Cite the exact authorizing quote and its pending messageId when required.',
  invalid_plan:
    'Use a non-empty, concrete plan for execute. Omit the plan or use plan: [] for the other dispositions.',
  action_conflict:
    'The disposition and tool calls conflict. In this repair submit only the declaration.',
  precondition_unmet:
    'A condition required by the host is unmet. Base the new decision on the current task context and verified results.',
  unknown: 'Submit a complete declaration matching the schema and the current task.',
} as const;

export type TaskDecisionRejectionCode = keyof typeof guidance;

export class TaskDecisionRejection extends Error {
  // Detail is assigned only at validator sites. Never pass through exception text from hosts.
  constructor(
    readonly code: TaskDecisionRejectionCode,
    detail?: string,
    readonly field?: string
  ) {
    super([guidance[code], field && `Invalid field: ${field}.`, detail].filter(Boolean).join(' '));
  }
}

export function taskDecisionRepairPrompt(
  rejection: TaskDecisionRejection,
  replyOnly = false
): string {
  return [
    `[Runtime] turn_decision rejected (${rejection.code}). ${rejection.message}`,
    'No business action from the rejected response was executed. Continue the original request under the current declaration schema.',
    replyOnly
      ? 'Use answer, clarify, or cancel as the schema allows. Do not submit an executable plan.'
      : 'If tools are still needed, including read-only file reads, search or lookup, choose execute with a concrete plan. It does not grant permissions. Use answer for a complete direct reply, clarify for genuinely missing user information, or cancel to stop.',
    'Put requested answer formatting in the final reply. Return one concise corrected turn_decision now. Do not repeat the schema. Stop after this declaration.',
  ].join(' ');
}
