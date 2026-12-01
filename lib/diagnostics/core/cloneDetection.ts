/**
 * Bulk-clone detection (flow-experiment-support R12) — `core/cloneDetection.ts`.
 *
 * `isClone` is set by the Normalizer from the neutral `cloned_from` link (kind
 * and direction only; the linked key is never carried). This module turns the
 * flags into Snapshot-level Quality_Issues:
 *
 *  - `BULK_CLONED_ITEMS` (warning) when the number of Iteration_Members flagged
 *    `isClone` is at least `cloneWarning.minItems` (default 10) and at least
 *    `cloneWarning.minShare` (default 0.2) of the Iteration_Members (R12.3);
 *  - `CLONE_DETECTION_NOT_RUN` when the links were not retrieved for the job
 *    (R12.4), with severity `info`, which never lowers the Snapshot
 *    Quality_State.
 *
 * Detection never changes a Measure. Only `excludeClonedItems` does, through
 * `selectPopulation` (R12.5).
 *
 * Purity contract for everything under `lib/diagnostics/core`:
 *   - no clock reads, no randomness;
 *   - no I/O, no framework or connector imports;
 *   - no source-system vocabulary.
 *
 * Example (synthetic data only):
 *   const res = detectClones(members, { cloneWarning: { minItems: 10, minShare: 0.2 } });
 *   res.issues;   // [] or the BULK_CLONED_ITEMS / CLONE_DETECTION_NOT_RUN issue
 */
import { buildQualityIssue } from './qualityState';
import type { QualityIssue, TeamConfiguration, WorkItem } from './types';

/** Defaults of the Team_Configuration `cloneWarning` (R12.3). */
export const DEFAULT_CLONE_WARNING = { minItems: 10, minShare: 0.2 } as const;

export interface CloneDetectionResult {
  /** False when the links were not retrieved, so no clone could be detected. */
  performed: boolean;
  cloneCount: number;
  memberCount: number;
  issues: QualityIssue[];
}

/**
 * Evaluates clone detection over the Iteration_Members (R12.2–R12.5).
 *
 * `linksRetrieved` may be passed when the job's requested field set is known; it
 * defaults to "some member carries an `isClone` flag", because the Normalizer
 * sets the flag only when links were requested.
 */
export function detectClones(
  members: readonly Pick<WorkItem, 'isClone'>[],
  config: Pick<TeamConfiguration, 'cloneWarning'>,
  options: { linksRetrieved?: boolean } = {},
): CloneDetectionResult {
  const memberCount = members.length;
  const linksRetrieved =
    options.linksRetrieved ?? (memberCount === 0 || members.some((m) => m.isClone !== undefined));

  if (!linksRetrieved) {
    return {
      performed: false,
      cloneCount: 0,
      memberCount,
      issues: [
        buildQualityIssue(
          {
            code: 'CLONE_DETECTION_NOT_RUN',
            severity: 'info',
            affectedCapabilities: ['ITEM_LINKS'],
            affectedMeasures: [],
            affectedItemCount: 0,
            remediation:
              'Item links were not retrieved for this Snapshot, so cloned items could not be detected. Re-pull the Iteration to check for them.',
          },
          memberCount,
        ),
      ],
    };
  }

  const cloneCount = members.filter((m) => m.isClone === true).length;
  const minItems = config.cloneWarning?.minItems ?? DEFAULT_CLONE_WARNING.minItems;
  const minShare = config.cloneWarning?.minShare ?? DEFAULT_CLONE_WARNING.minShare;
  const share = memberCount > 0 ? cloneCount / memberCount : 0;

  if (cloneCount > 0 && cloneCount >= minItems && share >= minShare) {
    return {
      performed: true,
      cloneCount,
      memberCount,
      issues: [
        buildQualityIssue(
          {
            code: 'BULK_CLONED_ITEMS',
            severity: 'warning',
            affectedCapabilities: ['ITEM_LINKS'],
            affectedMeasures: [],
            affectedItemCount: cloneCount,
            remediation: `${cloneCount} of ${memberCount} Iteration_Members look like clones. Counts may reflect copied items rather than new work. Consider setting excludeClonedItems in the team definitions.`,
          },
          memberCount,
        ),
      ],
    };
  }

  return { performed: true, cloneCount, memberCount, issues: [] };
}
