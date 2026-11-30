/** Stable terminal status a run reports to trackers and the CLI layer. */
export type RunOutcomeStatus =
  | 'completed'
  | 'incomplete'
  | 'verify_failed'
  | 'blocked'
  | 'unverified';
