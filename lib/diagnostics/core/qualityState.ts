/**
 * Quality_State precedence and Quality_Issue assembly (R15.6–R15.13, R8.10,
 * R2.15) — `qualityState.ts`.
 *
 * Decides the Snapshot, Work_Item-history and Measure Quality_States, and
 * assembles the Quality_Issues that drive them. The Snapshot precedence is a
 * total, deterministic function over the Completeness_Record, the capability
 * report, the Quality_Issues and the validation outcome:
 *
 *   invalid  >  partial  >  degraded  >  complete
 *
 * Purity contract for everything under `lib/diagnostics/core`:
 *   - no clock reads (`Date.now`, `new Date()` for "now"), no randomness;
 *   - no I/O (`fetch`, Prisma), no framework or connector imports;
 *   - no source-system vocabulary.
 *
 * Findings produced upstream are consumed here rather than re-derived:
 *   - `UNMAPPED_STATUS` from the Normalizer (`normalize().unmappedStatuses`);
 *   - `PLANNED_END_USED_FOR_COMPLETION` from the As_Of_Reconstructor
 *     (`selectAsOfTime().note`);
 *   - partial-history / updated-after-as-of / working-calendar findings raised
 *     by the calculators and Measures.
 * This module adds the Snapshot-scoped findings the upstream code cannot see:
 *   - `SUPPLEMENTARY_CAP_REACHED` (R8.10) and the supplementary-pass failure
 *     finding that both mark ITERATION_HISTORY partial for the Snapshot;
 *   - `BOARD_CONFIG_UNAVAILABLE` (R2.15);
 *   - `EMPTY_ITERATION` (R15.13).
 *
 * Example (synthetic data only):
 *   const state = computeSnapshotQualityState({
 *     completeness: record,          // itemsTotal 10, ratio 1
 *     minCompleteness: 0.9,
 *     usedCapabilities: capabilityReport,
 *     issues: [],
 *     validation: { iterationMetadataOk: true, configValid: true, ledgerIntegrityOk: true },
 *   });
 *   state; // 'complete'
 */
import type {
  Capability,
  CapabilityReport,
  CompletenessRecord,
  QualityIssue,
  QualityState,
  ReasonCode,
  SupportLevel,
} from './types';
import type { MembershipState } from './completeness';
import type { AsOfSelectionNote } from './asOfReconstructor';

// ---------------------------------------------------------------------------
// Precedence primitive (R15.11, R15.12)
// ---------------------------------------------------------------------------

/** Quality_State precedence, worst first (R15.12). */
export const QUALITY_PRECEDENCE: readonly QualityState[] = [
  'invalid',
  'partial',
  'degraded',
  'complete',
];

/** Rank of a Quality_State: 0 = `invalid` (worst) … 3 = `complete` (best). */
export function qualityRank(state: QualityState): number {
  return QUALITY_PRECEDENCE.indexOf(state);
}

/** The worse (higher-precedence) of two Quality_States (R15.11, R15.12). */
export function worstQuality(a: QualityState, b: QualityState): QualityState {
  return qualityRank(a) <= qualityRank(b) ? a : b;
}

/** The worst Quality_State across a list; `complete` for an empty list (R15.11). */
export function worstOf(states: readonly QualityState[]): QualityState {
  return states.reduce<QualityState>((acc, s) => worstQuality(acc, s), 'complete');
}

// ---------------------------------------------------------------------------
// Item-level Quality_State (R15.11)
// ---------------------------------------------------------------------------

/** History state of a Work_Item for its Quality_State; `full` = Full_History. */
type ItemHistoryState = 'full' | 'partial';

/** Inputs for one Work_Item history's Quality_State (R15.11). */
export interface ItemQualityInput {
  /** Reason_Code from the final retrieval attempt, or null. */
  reasonCode: ReasonCode | null;
  historyState: ItemHistoryState;
  membership: MembershipState;
}

/**
 * Quality_State of a single Work_Item history (R15.11), in precedence order:
 * - `invalid` when the item carries `DELETED_OR_MOVED`, `EXCLUDED_PERMISSION`
 *   or `EXCLUDED_ERROR`;
 * - else `partial` when the history is not Full_History;
 * - else `degraded` when membership is `unknown` or the item carries
 *   `MOVED_OUT_OF_SCOPE`;
 * - else `complete`.
 */
export function itemQualityState(input: ItemQualityInput): QualityState {
  const { reasonCode, historyState, membership } = input;

  if (
    reasonCode === 'DELETED_OR_MOVED' ||
    reasonCode === 'EXCLUDED_PERMISSION' ||
    reasonCode === 'EXCLUDED_ERROR'
  ) {
    return 'invalid';
  }
  if (historyState !== 'full') return 'partial';
  if (membership === 'unknown' || reasonCode === 'MOVED_OUT_OF_SCOPE') return 'degraded';
  return 'complete';
}

// ---------------------------------------------------------------------------
// Measure-level Quality_State (R15.11)
// ---------------------------------------------------------------------------

/**
 * Quality_State of a Measure (R15.11): the worst Work_Item-history Quality_State
 * among the Measure's sample population, raised to at least `degraded` when any
 * Capability the Measure uses is reported `partial` or `unsupported`.
 */
export function measureQualityState(
  populationHistories: readonly QualityState[],
  usedCapabilities: readonly SupportLevel[],
): QualityState {
  const base = worstOf(populationHistories);
  const degradedByCapability = usedCapabilities.some((level) => level !== 'supported');
  return degradedByCapability ? worstQuality(base, 'degraded') : base;
}

// ---------------------------------------------------------------------------
// Capability helpers (R15.8, R15.9)
// ---------------------------------------------------------------------------

/** Looks up the support level of a Capability in a report; defaults supported. */
function supportLevel(report: CapabilityReport, capability: Capability): SupportLevel {
  return report.entries.find((e) => e.capability === capability)?.level ?? 'supported';
}

/**
 * True when at least one Capability actually used by an enabled Observation
 * rule or Measure is reported `partial` or `unsupported` (R15.8, R15.9). Only
 * the used Capabilities are considered, not every reported one.
 */
export function usedCapabilityNotSupported(
  report: CapabilityReport,
  usedCapabilities: readonly Capability[],
): boolean {
  return usedCapabilities.some((cap) => supportLevel(report, cap) !== 'supported');
}

// ---------------------------------------------------------------------------
// Snapshot Quality_State — total precedence function (R15.6–R15.9, R15.12)
// ---------------------------------------------------------------------------

/** Validation outcomes that force `invalid` (R15.6). */
export interface SnapshotValidation {
  /** True when Iteration metadata was retrieved successfully. */
  iterationMetadataOk: boolean;
  /** True when the Team_Configuration version used passed validation. */
  configValid: boolean;
  /** True when every Page_Ledger integrity check passed. */
  ledgerIntegrityOk: boolean;
}

/** Inputs to the Snapshot Quality_State precedence function. */
export interface SnapshotQualityInput {
  completeness: CompletenessRecord;
  /** Minimum completeness from the Team_Configuration, 0..1 (default 0.90). */
  minCompleteness: number;
  /** Capability report for the Connection. */
  usedCapabilities: CapabilityReport;
  /** Capabilities actually used by enabled Observation rules and Measures. */
  usedCapabilityIds: readonly Capability[];
  /** Every Quality_Issue raised for the Snapshot (warning or error). */
  issues: readonly QualityIssue[];
  validation: SnapshotValidation;
}

/**
 * Computes the Snapshot Quality_State as a total, deterministic, mutually
 * exclusive precedence function (R15.6–R15.9, R15.12). Exactly one state is
 * returned for every input combination, and the same inputs always give the
 * same state:
 *
 * 1. `invalid` — Iteration metadata missing, configuration invalid, or ledger
 *    integrity failed (R15.6).
 * 2. `partial` — not invalid, `itemsTotal > 0`, and `completenessRatio` is
 *    strictly below `minCompleteness`, compared on the unrounded stored value
 *    (R15.7).
 * 3. `degraded` — not invalid or partial, and any of: ratio below 1; a used
 *    Capability is partial or unsupported; at least one Quality_Issue of
 *    severity warning or error exists (R15.8; `info` never degrades). The empty-Iteration case reaches
 *    `degraded` through its `EMPTY_ITERATION` warning issue (R15.13).
 * 4. `complete` — none of the above: ratio equals 1, every used Capability is
 *    supported, and no Quality_Issue exists (R15.9).
 */
export function computeSnapshotQualityState(input: SnapshotQualityInput): QualityState {
  const { completeness, minCompleteness, usedCapabilities, usedCapabilityIds, issues, validation } =
    input;

  if (
    !validation.iterationMetadataOk ||
    !validation.configValid ||
    !validation.ledgerIntegrityOk
  ) {
    return 'invalid';
  }

  if (completeness.itemsTotal > 0 && completeness.completenessRatio < minCompleteness) {
    return 'partial';
  }

  const ratioBelowOne = completeness.completenessRatio < 1;
  const capabilityGap = usedCapabilityNotSupported(usedCapabilities, usedCapabilityIds);
  // `info` issues are informational and never lower the Quality_State.
  const hasIssue = issues.some((i) => i.severity !== 'info');

  if (ratioBelowOne || capabilityGap || hasIssue) return 'degraded';

  return 'complete';
}

// ---------------------------------------------------------------------------
// Quality_Issue builders (R15.10) — every field attached
// ---------------------------------------------------------------------------

/**
 * Normalises a partial Quality_Issue into a complete one (R15.10): a code, a
 * severity, affected Capabilities (possibly empty), affected Measures (possibly
 * empty), an affected Work_Item count clamped to `[0, itemsTotal]`, and
 * non-empty remediation text.
 */
export function buildQualityIssue(
  issue: {
    code: string;
    severity: QualityIssue['severity'];
    affectedCapabilities?: Capability[];
    affectedMeasures?: string[];
    affectedItemCount?: number;
    remediation: string;
  },
  itemsTotal: number,
): QualityIssue {
  const requested = Math.trunc(issue.affectedItemCount ?? 0);
  const affectedItemCount = Math.max(0, Math.min(requested, Math.max(0, itemsTotal)));
  return {
    code: issue.code,
    severity: issue.severity,
    affectedCapabilities: issue.affectedCapabilities ?? [],
    affectedMeasures: issue.affectedMeasures ?? [],
    affectedItemCount,
    remediation: issue.remediation,
  };
}

/**
 * `SUPPLEMENTARY_CAP_REACHED` (R8.10): the supplementary discovery pass hit the
 * candidate cap, so ITERATION_HISTORY is partial for the Snapshot and the
 * Quality_State cannot be `complete`. Severity `warning`, affected Capability
 * ITERATION_HISTORY.
 */
export function supplementaryCapReachedIssue(itemsTotal: number): QualityIssue {
  return buildQualityIssue(
    {
      code: 'SUPPLEMENTARY_CAP_REACHED',
      severity: 'warning',
      affectedCapabilities: ['ITERATION_HISTORY'],
      remediation:
        'The supplementary discovery pass reached its candidate cap; removed Iteration_Members may be missing. Narrow the Scope or raise the supplementary cap, then refresh.',
    },
    itemsTotal,
  );
}

/**
 * Supplementary-pass failure (R8.10): the pass failed or left a Page_Ledger
 * entry incomplete, so ITERATION_HISTORY is partial for the Snapshot and the
 * Quality_State cannot be `complete`. Severity `warning`.
 */
export function supplementaryPassFailedIssue(itemsTotal: number): QualityIssue {
  return buildQualityIssue(
    {
      code: 'SUPPLEMENTARY_PASS_FAILED',
      severity: 'warning',
      affectedCapabilities: ['ITERATION_HISTORY'],
      remediation:
        'The supplementary discovery pass did not complete; removed Iteration_Members may be missing. Re-run the extraction once the source is reachable.',
    },
    itemsTotal,
  );
}

/**
 * `BOARD_CONFIG_UNAVAILABLE` (R2.15): the board configuration request failed
 * because a required scope is missing, so board column data is unavailable. The
 * remediation names the missing scope(s). Severity `warning`.
 */
export function boardConfigUnavailableIssue(
  missingScopes: readonly string[],
  itemsTotal: number,
): QualityIssue {
  const scopes = missingScopes.length > 0 ? missingScopes.join(', ') : 'required board scope';
  return buildQualityIssue(
    {
      code: 'BOARD_CONFIG_UNAVAILABLE',
      severity: 'warning',
      remediation: `Board column data is unavailable because the connection is missing the ${scopes} scope. Reconnect with the scope granted; status categories are used in the meantime.`,
    },
    itemsTotal,
  );
}

/**
 * `EMPTY_ITERATION` (R15.13): `items_total` is 0 and Iteration metadata was
 * retrieved, so the ratio is pinned to 1 and the Snapshot is `degraded` through
 * this warning. Affected Work_Item count is 0.
 */
export function emptyIterationIssue(): QualityIssue {
  return buildQualityIssue(
    {
      code: 'EMPTY_ITERATION',
      severity: 'warning',
      affectedItemCount: 0,
      remediation: 'The Iteration contains no Work_Items; no Measures can be computed for it.',
    },
    0,
  );
}

/**
 * `PLANNED_END_USED_FOR_COMPLETION` (R9.9): consumes the As_Of_Reconstructor
 * note that the planned end time stood in for a missing completion time.
 * Informational; severity `warning`, no affected Capabilities or Measures.
 */
export function plannedEndNoteIssue(
  note: AsOfSelectionNote | undefined,
  itemsTotal: number,
): QualityIssue | null {
  if (note !== 'PLANNED_END_USED_FOR_COMPLETION') return null;
  return buildQualityIssue(
    {
      code: 'PLANNED_END_USED_FOR_COMPLETION',
      severity: 'warning',
      remediation:
        'The Iteration reported no completion time, so its planned end time was used as the As_Of_Time. Verify the close time if precise ageing matters.',
    },
    itemsTotal,
  );
}

// ---------------------------------------------------------------------------
// Issue aggregation (R15.8, R15.13, R8.10)
// ---------------------------------------------------------------------------

/** Snapshot-scoped signals that add Quality_Issues the upstream cannot see. */
export interface SnapshotIssueSignals {
  /** The supplementary discovery pass reached its candidate cap (R8.10). */
  supplementaryCapReached?: boolean;
  /** The supplementary discovery pass failed or left the ledger incomplete (R8.10). */
  supplementaryPassFailed?: boolean;
  /** Missing board scope(s); non-empty raises BOARD_CONFIG_UNAVAILABLE (R2.15). */
  boardConfigMissingScopes?: readonly string[];
  /** As_Of_Reconstructor note, consumed into a Quality_Issue (R9.9). */
  asOfNote?: AsOfSelectionNote;
}

/**
 * Collects every Quality_Issue for a Snapshot: the upstream findings (from the
 * Normalizer, calculators and Measures) plus the Snapshot-scoped findings this
 * module owns (R8.10, R2.15, R9.9, R15.13). Deterministic output order:
 * upstream findings first in their given order, then the Snapshot-scoped
 * findings in a fixed order. An empty Iteration contributes `EMPTY_ITERATION`.
 */
export function collectQualityIssues(
  upstream: readonly QualityIssue[],
  signals: SnapshotIssueSignals,
  completeness: CompletenessRecord,
): QualityIssue[] {
  const issues: QualityIssue[] = [...upstream];
  const { itemsTotal } = completeness;

  if (signals.supplementaryCapReached) issues.push(supplementaryCapReachedIssue(itemsTotal));
  if (signals.supplementaryPassFailed) issues.push(supplementaryPassFailedIssue(itemsTotal));
  if (signals.boardConfigMissingScopes && signals.boardConfigMissingScopes.length > 0) {
    issues.push(boardConfigUnavailableIssue(signals.boardConfigMissingScopes, itemsTotal));
  }

  const note = plannedEndNoteIssue(signals.asOfNote, itemsTotal);
  if (note) issues.push(note);

  if (itemsTotal === 0) issues.push(emptyIterationIssue());

  return issues;
}
