/**
 * Owner-approved fixed phrases for the experiment screens and the Evidence_View
 * (flow-experiment-support design, "Appendix: Fixed phrases").
 *
 * Every user-facing fixed string comes from this one module so the
 * prohibited-term test scans a single list. Changing a phrase is a design
 * change and increments the prohibited-term list version. The wording below is
 * exact: do not paraphrase it at the call site.
 */
export const PHRASES = {
  /** Comparison and export footer. */
  teamFlowNotIndividual: 'This comparison describes team flow, not individual performance',
  /** Period summary with fewer than 3 known Sprints. */
  fewSprints: 'Few Sprints: differences may reflect normal variation',
  /** Absent Blocking_Signal. */
  blockingNotRecorded: 'Blocking not recorded for this Sprint',
  /** Definition changed between Snapshots. */
  notComparable: 'Not comparable: definitions changed',
  /** Iteration without a Snapshot. */
  noSnapshotYet: 'No snapshot yet',
  /** Snapshot taken at another moment than the board's retro point. */
  notAtRetroPoint: 'Not measured at the retro point',
  /** Active Iteration. */
  inProgress: 'In progress',
  /** Version 1 `completion_count`. */
  includesCancelledItems: 'includes cancelled items',
  /** Rebuild action. */
  rebuildWithCurrentDefinitions: 'Rebuild with current definitions',
  /** Coverage against an informational target. */
  atOrAboveTarget: 'at or above target',
  belowTarget: 'below target',
  /** Difference direction. */
  higher: 'higher',
  lower: 'lower',
  same: 'same',
  /** Readiness description. */
  readinessDescription:
    'Share of committed items that were ready at Sprint start by the configured statuses',
  /** Backlog set help. */
  backlogSetHelp:
    'Tick every status that means work has not started. The clock for age and cycle time starts when an item leaves these statuses.',
  /** `blockingRecordedSince` offer. */
  blockingRecordedSinceOffer:
    "Iterations starting on or after this date will show blocking as recorded, including real zeros. Earlier Iterations keep showing 'Blocking not recorded'. You can change this date later in Definitions.",
  /** Unknown values: rendered by the existing UnknownValue component as "Unknown — <reason>". */
  unknownPrefix: 'Unknown — ',
} as const;

export type PhraseKey = keyof typeof PHRASES;
