/**
 * Connector-neutral types for the pure evidence core (R13.10, design D1).
 *
 * Rules for this module and everything under lib/diagnostics/core:
 * - no source-system vocabulary (field names, endpoints, product terms);
 * - no I/O, no clock reads, no randomness;
 * - no database client, framework or connector module imports.
 *
 * Connector modules (lib/diagnostics/connectors/port.ts) import the shared
 * capability and iteration types from here, so the dependency always points
 * into the core and never out of it.
 */

// ---------------------------------------------------------------------------
// Primitives
// ---------------------------------------------------------------------------

/** Flow Stage of a status. `unmapped` = status ID in no configured set. */
export type Stage = 'not_started' | 'active' | 'testing' | 'blocked' | 'terminal' | 'unmapped';

/** Stages that carry a configurable rank (every Stage except `unmapped`). */
export type RankedStage = Exclude<Stage, 'unmapped'>;

/** Why a value is unknown. Rendered as "Unknown — <reason>" and never as 0 or empty. */
export type UnknownReason =
  | 'PARTIAL_HISTORY'
  | 'ITERATION_HISTORY'
  | 'INSUFFICIENT_ITERATION_HISTORY'
  | 'UNMAPPED_STATUS'
  | 'UPDATED_AFTER_AS_OF'
  | 'WORKING_CALENDAR_INVALID'
  | 'CAPABILITY_UNSUPPORTED'
  | 'BELOW_MIN_COMPLETENESS'
  | 'NO_SAMPLE'
  | 'ZERO_DENOMINATOR'
  | 'BLOCKING_SIGNAL_ABSENT'
  | 'READINESS_NOT_CONFIGURED'
  | 'TESTING_STAGE_NOT_MAPPED'
  | 'FIELD_NOT_RETRIEVED'
  | 'BACKLOG_NOT_CONFIGURED';

/** Whether the source recorded blocking for the window, or recorded none at all. */
export type BlockingSignal = 'recorded' | 'absent';

/** Tri-state value: known with a value, or unknown with a reason. */
export type Tri<T> = { known: true; value: T } | { known: false; reason: UnknownReason };

export const known = <T>(value: T): Tri<T> => ({ known: true, value });
export const unknown = <T = never>(reason: UnknownReason): Tri<T> => ({ known: false, reason });

/** A source timestamp: UTC epoch milliseconds plus the original offset, e.g. "+02:00". */
export interface Instant {
  utcMs: number;
  sourceOffset: string;
}

/** Display-only person context. Never used by core logic (R26). */
export interface PersonContext {
  ref: string;
  displayName: string;
}

// ---------------------------------------------------------------------------
// Capabilities (shared with the Connector_Port)
// ---------------------------------------------------------------------------

export type Capability =
  | 'ITERATIONS'
  | 'STAGE_HISTORY'
  | 'ITERATION_HISTORY'
  | 'BLOCKING_HISTORY'
  | 'UPDATED_TIMESTAMP'
  | 'STABLE_ITEM_LINK'
  | 'USER_CONTEXT'
  | 'BLOCKER_CATEGORY'
  | 'ITEM_CLASSIFICATION'
  | 'ITEM_LINKS';

/** All capabilities in their fixed order (R5.3). New entries are appended only. */
export const ALL_CAPABILITIES: readonly Capability[] = [
  'ITERATIONS',
  'STAGE_HISTORY',
  'ITERATION_HISTORY',
  'BLOCKING_HISTORY',
  'UPDATED_TIMESTAMP',
  'STABLE_ITEM_LINK',
  'USER_CONTEXT',
  'BLOCKER_CATEGORY',
  'ITEM_CLASSIFICATION',
  'ITEM_LINKS',
];

export type SupportLevel = 'supported' | 'partial' | 'unsupported';

export interface CapabilityEntry {
  capability: Capability;
  level: SupportLevel;
  reason?: string;
}

export interface CapabilityReport {
  /** Exactly one entry per capability (R5.3). */
  entries: CapabilityEntry[];
  /** e.g. "1 request per work item for history" (R5.4). */
  requestCostNote?: string;
}

// ---------------------------------------------------------------------------
// Iterations, Work_Items and Flow_Events
// ---------------------------------------------------------------------------

export interface IterationSummary {
  id: string;
  name: string;
  state: 'future' | 'active' | 'closed';
  /** UTC ISO strings, omitted when absent. */
  startTime?: string;
  endTime?: string;
  completionTime?: string;
  goal?: string;
  scopeId: string;
}

export type FlowEventType = 'status_change' | 'iteration_change' | 'blocking_change' | 'field_update';

export interface WorkItem {
  sourceId: string;
  key: string;
  type: string;
  title: string;
  currentStatusId: string;
  currentStage: Stage;
  createdAt: Instant;
  updatedAt: Instant | null;
  resolvedAt: Instant | null;
  currentIterationIds: string[];
  currentBlocked: boolean;
  projectId: string;
  sourceLink: string | null;
  assignee: PersonContext | null;
  /** Derived by the normalizer from a clone link; absent when not detected. */
  isClone?: boolean;
  /**
   * Transient inputs for demand classification. Consumed by `evaluateEvidence`
   * and omitted before persistence, like `assignee`.
   */
  classificationInputs?: {
    labels: string[];
    components: string[];
    priority: string | null;
  };
}

export interface FlowEvent {
  /** sha256(sourceId|entryId|position) hex, first 32 chars. */
  id: string;
  workItemId: string;
  type: FlowEventType;
  at: Instant;
  entryId: string;
  position: number;
  from: string | null;
  to: string | null;
  /** status_change only. */
  fromStage?: Stage;
  toStage?: Stage;
  /** iteration_change only, sorted ascending. */
  added?: string[];
  removed?: string[];
  /** blocking_change only. */
  blocked?: boolean;
  /** field_update only, for neutral keys that need one (e.g. 'blocker_category'). */
  fieldKey?: string;
  actor: PersonContext | null;
}

/** History state of one Work_Item: `full` = every history page retrieved (Full_History). */
export type HistoryState = 'full' | 'partial';

/** Reason a Work_Item could not be fully retrieved or has left the Scope. */
export type ReasonCode =
  | 'DELETED_OR_MOVED'
  | 'MOVED_OUT_OF_SCOPE'
  | 'EXCLUDED_PERMISSION'
  | 'EXCLUDED_ERROR';

// ---------------------------------------------------------------------------
// Rules and thresholds
// ---------------------------------------------------------------------------

/** Observation rule IDs (R24.1, R24.2). */
export type RuleId =
  | 'CURRENTLY_BLOCKED'
  | 'REPEATEDLY_BLOCKED'
  | 'REWORK'
  | 'TESTING_WAIT'
  | 'AGEING_WIP'
  | 'STALE_FLOW'
  | 'CARRY_OVER'
  | 'NEVER_STARTED'
  | 'SCOPE_OVERLOAD'
  | 'DATA_QUALITY';

export type ThresholdSource = 'fixed' | 'team_percentile' | 'iteration_relative';
export type ThresholdUnit = 'working_days' | 'incidents' | 'ratio';

/** Per-rule threshold configuration in the Team_Configuration. */
export interface ThresholdDefinition {
  source: ThresholdSource;
  /** Always present; used as the fallback (R23.1, R23.7). */
  fixed: number;
  unit: ThresholdUnit;
  percentile?: number;
  iterations?: number;
  fraction?: number;
}

/** A limit applied by a rule: value, unit and Threshold_Source. */
export interface Threshold {
  value: number;
  unit: ThresholdUnit;
  source: ThresholdSource;
}

export type ThresholdFallbackReason =
  | 'insufficient_samples'
  | 'no_qualifying_iterations'
  /** Resolution was requested without the inputs it needs (legacy callers). */
  | 'source_not_yet_supported'
  /** `iteration_relative` without a fraction or without usable Iteration dates. */
  | 'iteration_relative_unavailable'
  /** An advanced source configured on a rule that is not a Stage-age rule. */
  | 'source_not_applicable';

/** Threshold as resolved and frozen with a Snapshot (R23.9). */
export interface ResolvedThreshold extends Threshold {
  ruleId: RuleId;
  /** Source that was configured; `source` is the one actually applied. */
  configuredSource: ThresholdSource;
  params: {
    percentile?: number;
    iterations?: number;
    fraction?: number;
    minSampleSize?: number;
  };
  sampleSize: number | null;
  iterationIds: string[];
  snapshotIds: string[];
  fallbackReason?: ThresholdFallbackReason;
}

/** Rule-set version descriptor frozen with a Snapshot. */
export interface RuleSet {
  /** e.g. "diagnostics-rules@1.0.0". */
  version: string;
  /** Rule_Version per rule ID. */
  rules: Partial<Record<RuleId, string>>;
  prohibitedTermsVersion: string;
}

// ---------------------------------------------------------------------------
// Team_Configuration
// ---------------------------------------------------------------------------

export type IsoWeekday = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export interface BackwardOverride {
  fromStatusId: string;
  toStatusId: string;
  include: boolean;
}

export type DemandClass = 'PLANNED' | 'BAU' | 'INCIDENT' | 'EXPEDITE';

export interface BlockerCategoryConfig {
  source: { kind: 'field'; fieldName: string } | { kind: 'label_prefix'; prefix: string };
  categories: { code: string; label: string; match: string[] }[];
}

export interface DemandClassificationRule {
  demandClass: DemandClass;
  match: { types?: string[]; labels?: string[]; components?: string[]; priorities?: string[] };
}

export interface TeamConfiguration {
  schema: 1;
  scopeId: string;
  iterationFieldId: string | null;
  blockingFieldId: string | null;
  /** Keyed by status ID; the name is display only (R6.2). */
  statuses: Record<string, { name: string }>;
  sets: {
    not_started: string[];
    active: string[];
    testing: string[];
    blocked: string[];
    terminal: string[];
    cancelled: string[];
  };
  stageRanks: Record<RankedStage, number>;
  backwardOverrides: BackwardOverride[];
  /** IANA timezone. */
  timezone: string;
  /** YYYY-MM-DD dates. */
  holidays: string[];
  workingWeekdays: IsoWeekday[];
  thresholds: Partial<Record<RuleId, ThresholdDefinition>>;
  blockingMergeToleranceMinutes: number;
  minSampleSize: number;
  minCompleteness: number;
  percentileMinSampleSize: number;
  asOfOffsetMinutes: number;
  scopeOverloadEnabled: boolean;
  // Flow Experiment Support additions. All optional so saved versions stay valid.
  deliveryItemTypes?: string[];
  excludedItemTypes?: string[];
  excludeClonedItems?: boolean;
  cloneWarning?: { minItems: number; minShare: number };
  /** Statuses meaning "not started"; none may be terminal or cancelled. */
  backlogStatusIds?: string[];
  /** ISO date (YYYY-MM-DD) in the business timezone. */
  blockingRecordedSince?: string;
  blockerCategory?: BlockerCategoryConfig;
  /** Ordered; the first matching rule wins. */
  demandClassification?: DemandClassificationRule[];
  readiness?: { readyStatusIds: string[]; notReadyStatusIds: string[] };
  qaRunway?: { lateWindowHours: number };
  coverageTargets?: { blockerCategory: number; classification: number };
  /**
   * When the retro for a Sprint is held, as a rule in the business timezone.
   * Absent means Sprints are measured at completion (closed) or now (active).
   */
  retroPoint?: RetroPointRule;
}
/** Which end of the Sprint a retro point is counted from. */
export type RetroAnchor = 'before_sprint_end' | 'after_sprint_end';
/** A board's retro point rule (flow-experiment-support R23). */
export interface RetroPointRule {
  anchor: RetroAnchor;
  /** 0..9 working days: back from the last working day, or forward from the first one after the end. */
  workingDay: number;
  /** Local wall-clock time `HH:MM` (24-hour) in the business timezone. */
  time: string;
}

// ---------------------------------------------------------------------------
// Quality, completeness and confidence
// ---------------------------------------------------------------------------

/** Precedence: `invalid` > `partial` > `degraded` > `complete` (R15.12). */
export type QualityState = 'complete' | 'degraded' | 'partial' | 'invalid';

/** Order: `normal` > `low` > `unknown` (R24.13). */
export type Confidence = 'normal' | 'low' | 'unknown';

export type QualitySeverity = 'error' | 'warning' | 'info';

/** Structured data-quality finding (R15.10). */
export interface QualityIssue {
  code: string;
  severity: QualitySeverity;
  affectedCapabilities: Capability[];
  /** Measure IDs; empty when none. */
  affectedMeasures: string[];
  /** Integer from 0 to itemsTotal. */
  affectedItemCount: number;
  /** Non-empty. */
  remediation: string;
}

/** Completeness_Record (R15.1–R15.4). */
export interface CompletenessRecord {
  itemsTotal: number;
  itemsWithFullHistory: number;
  itemsWithPartialHistory: number;
  itemsExcludedPermission: number;
  itemsExcludedError: number;
  itemsDeletedOrMoved: number;
  /** Unrounded; 0..1 inclusive. */
  completenessRatio: number;
  /** UTC epoch milliseconds. */
  asOf: number;
  frozen: boolean;
}

// ---------------------------------------------------------------------------
// Measures and Observations
// ---------------------------------------------------------------------------

export type MeasureKind = 'proportion' | 'incidence' | 'count' | 'distribution' | 'series';

/**
 * What a breakdown key names. Keys are free text for type names, so the kind
 * documents the allowed origin. No kind derives from a person (assignee,
 * reporter, creator or account), and none may be added.
 */
export type BreakdownKeyKind = 'type_name' | 'demand_class' | 'blocker_category' | 'stage';

/** A breakdown entry. `key` is always one of the {@link BreakdownKeyKind} origins. */
export interface BreakdownEntry {
  key: string;
  value: number;
}

export interface Quartiles {
  q1: number;
  median: number;
  q3: number;
}

export interface Measure {
  id: string;
  kind: MeasureKind;
  /** number for proportion/incidence/count; quartiles for distribution. */
  value: Tri<number | Quartiles>;
  numerator: Tri<number>;
  denominator: Tri<number>;
  samplePopulationSize: number;
  sampleSize: number;
  excludedUnknown: number;
  unit: string;
  qualityState: QualityState;
  confidence: Confidence;
  /** At most 30 entries. Keys never derive from a person. */
  breakdown?: BreakdownEntry[];
  /** At most 62 points, for `series` Measures. */
  series?: { at: Instant; value: number }[];
  percentiles?: { p85: number | null };
}

export interface EvidenceInterval {
  /** UTC epoch milliseconds. */
  start: number;
  end: number;
}

export interface Observation {
  /** Merged matches list every rule, sorted by category rank (R24.5). */
  rules: { id: RuleId; version: string }[];
  /** null for Iteration- or Snapshot-level Observations. */
  workItemSourceId: string | null;
  /** Aggregate Observations (e.g. NEVER_STARTED), ascending source ID order. */
  workItemSourceIds?: string[];
  flowEventIds: string[];
  interval: EvidenceInterval | null;
  measureValue: Tri<number> | null;
  /** 'not_applicable' for rules without a Threshold (R24.12). */
  threshold: Threshold | 'not_applicable';
  asOf: number;
  sourceLinks: string[];
  qualityState: QualityState;
  confidence: Confidence;
  /** Codes of referenced Quality_Issues (R24.7, R24.9). */
  qualityIssueCodes: string[];
  remediation?: string;
  text: string;
  /** Ranking factors (R24.14, R24.15); no combined score. */
  ranking: {
    primaryCategory: RuleId;
    normalizedExcess: number;
    confidence: Confidence;
    tieBreak: string;
  };
}

/** Rule result for the Snapshot or for one Work_Item. */
export interface RuleResult {
  ruleId: RuleId;
  workItemSourceId: string | null;
  result: Tri<boolean>;
}

// ---------------------------------------------------------------------------
// Evaluation entry point shapes
// ---------------------------------------------------------------------------

export interface EvidenceInput {
  items: WorkItem[];
  events: FlowEvent[];
  /** Keyed by Work_Item source ID. */
  history: Record<string, HistoryState>;
  /** Keyed by Work_Item source ID. */
  reasonCodes: Record<string, ReasonCode>;
  iteration: IterationSummary;
  earlierIterations: IterationSummary[];
  /** As_Of_Time, UTC epoch milliseconds. */
  asOf: number;
  config: TeamConfiguration;
  capabilities: CapabilityReport;
  thresholds: ResolvedThreshold[];
  ruleSet: RuleSet;
  /**
   * Measure_Set_Version to compute (flow-experiment-support R13). Absent means 1,
   * so every pre-existing caller and stored input keeps its Version 1 output.
   */
  measureSetVersion?: 1 | 2;
}

/** Per-Work_Item results stored with the Snapshot (no person context). */
export interface ItemResult {
  sourceId: string;
  historyState: HistoryState;
  reasonCode: ReasonCode | null;
  qualityState: QualityState;
  /** Tri-state calculations keyed by measure name, e.g. statusAge, carryOver. */
  values: Record<string, Tri<unknown>>;
}

export interface EvidenceOutput {
  measures: Measure[];
  observations: Observation[];
  ruleResults: RuleResult[];
  items: ItemResult[];
  qualityState: QualityState;
  qualityIssues: QualityIssue[];
  completeness: CompletenessRecord;
  /** Set only for Measure_Set_Version 2 (flow-experiment-support R13). */
  measureSetVersion?: 1 | 2;
  /** Version 2 only: whether blocking was recorded for the evidence window (R7). */
  blockingSignal?: BlockingSignal;
  /** Version 2 only: Item_Population counts (R2.3). */
  populationInfo?: {
    size: number;
    excludedByType: number;
    excludedAsClone: number;
    itemTypeMissing: number;
  };
  /** Version 2 only: signed hours from planned end to completion, closed Iterations only (R11.4). */
  closeLagHours?: number | null;
}
