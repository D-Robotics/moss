/**
 * Why a tool call was denied.
 *
 * A denial is not one event: the user declining, the interaction mode blocking,
 * a configured policy/protected-path rule, and "nobody can be asked in this run"
 * all read the same to the model unless the decision point says which one it
 * was — and each implies a different correct next action. The class travels with
 * the approval decision (`ToolApprovalDecision.denialClass`) and is rendered by
 * `deniedToolResultText`, so the guidance in the tool result cannot contradict
 * the reason the host produced.
 */
const denialClasses = ['user', 'mode', 'policy', 'headless'] as const;
export type DenialClass = (typeof denialClasses)[number];

const denialKinds = [
  'workspace-block',
  'hard-block',
  'deny-rule',
  'mode-block',
  'protected-headless',
  'hook-headless',
  'approval-headless',
] as const;
export type DenialKind = (typeof denialKinds)[number];

export interface ToolDenial {
  denialClass: DenialClass;
  kind?: DenialKind;
}

/** Project only known enum values, including for untyped SDK hooks. */
export function toolDenial(denialClass?: DenialClass, kind?: DenialKind): ToolDenial | undefined {
  if (!denialClass || !denialClasses.includes(denialClass)) return;
  return kind && denialKinds.includes(kind) ? { denialClass, kind } : { denialClass };
}
