/**
 * Evidence core entry point — `core/index.ts` (R24.16, R24.17, R26.6, R26.8, R27.10).
 *
 * {@link evaluateEvidence} is the single pure function that composes every core
 * module into one deterministic evidence pipeline. Publication and the
 * reproducibility check (R27.10) both call it with the same frozen
 * {@link EvidenceInput}, so a published Snapshot never needs recomputation and
 * re-evaluating its stored inputs — regardless of the current Team_Configuration
 * or rule versions — yields byte-identical Measures and Observations (R24.16).
 *
 * Composition order (design "pure entry point"):
 *   1. strip PersonContext from every Work_Item and Flow_Event so people can
 *      never influence evidence (R26.6, R26.8);
 *   2. reconstruct each item's as-of state (asOfReconstructor + membership);
 *   3. run the per-item calculators (carryOver, blocking, staleFlow, rework,
 *      neverStarted) over the stripped inputs;
 *   4. resolve the Thresholds — the frozen `input.thresholds` are used verbatim
 *      for reproducibility, falling back to `resolveThresholds(config)` only
 *      when the caller froze none (thresholdResolver);
 *   5. reconcile completeness and assess per-item / Measure / Snapshot
 *      Quality_State, collecting upstream findings into the Quality_Issues
 *      (completeness + qualityState);
 *   6. aggregate the Measures (computeMeasures);
 *   7. evaluate the Observation rules with a templates-backed renderer and
 *      order them (ruleSet + templates + observationEngine + ordering).
 *
 * Determinism & reproducibility (R24.16, R27.10): no clock is read and no
 * randomness is drawn. Every instant — the As_Of_Time, Iteration start — is
 * taken from the frozen input (`input.asOf`, `input.iteration.startTime`), and
 * `Date.parse` is used only to turn a supplied ISO string into UTC ms, never to
 * read "now". The same input therefore always produces the same output.
 *
 * Permutation invariance (R24.17): the input `items` and `events` may arrive in
 * any order. Per-item work is keyed by source ID, the member set is sorted by
 * source ID before iteration, each item's own events are selected and sorted by
 * `(utcMs, entryId, position, id)`, and the final Observation list is ordered by
 * `orderObservations`. Permuting the input never changes the output or its order.
 *
 * Purity contract for everything under `lib/diagnostics/core` (R13.10, design D1):
 *   - no clock reads (`Date.now`, `new Date()` for "now"), no randomness;
 *   - no I/O (`fetch`, Prisma), no framework or connector imports;
 *   - no source-system vocabulary.
 *
 * Example (synthetic data only):
 *   const output = evaluateEvidence(evidenceInput);
 *   output.measures;        // the R22 Measure set, in category order
 *   output.observations;    // ordered Observations (R24.14)
 *   output.qualityState;    // 'complete' | 'degraded' | 'partial' | 'invalid'
 */
import {
  type AsOfState,
  reconstructAsOf,
} from './asOfReconstructor';
import { computeBlockingIncidents, type BlockingResult } from './calculator/blocking';
import { computeCarryOver, type CarryOverResult } from './calculator/carryOver';
import { computeNeverStarted, type NeverStartedResult } from './calculator/neverStarted';
import { computeRework, type ReworkResult } from './calculator/rework';
import { computeStaleFlow, type StaleFlowResult } from './calculator/staleFlow';
import {
  reconcileCompleteness,
  type MembershipState,
  type ReferencedItem,
} from './completeness';
import { computeChurnMeasures, computeItemChurn, type ItemChurn } from './calculator/churn';
import {
  computeFlowTimeMeasures,
  computeItemFlowTimes,
  type ItemFlowTimes,
} from './calculator/flowTimes';
import {
  computeItemOutcome,
  computeOutcomeMeasures,
  type ItemOutcome,
} from './calculator/outcomes';
import { computeWip } from './calculator/wip';
import {
  BLOCKING_DERIVED_MEASURE_IDS,
  blockingSignalAbsentIssue,
  computeBlockingSignal,
  dropBlockingObservations,
  gateBlockingMeasures,
  gateBlockingRuleResults,
} from './calculator/blockingSignal';
import { detectClones } from './cloneDetection';
import { computeBlockerCategoryMeasures } from './calculator/blockerCategory';
import { computeClassificationMeasures, type DemandClassOrUnclassified } from './classification';
import {
  computeItemReadiness,
  computeReadinessMeasure,
} from './readiness';
import {
  DEFAULT_LATE_WINDOW_HOURS,
  computeTestingRunwayMeasures,
  firstTestingEntry,
} from './calculator/testingRunway';
import { itemTypeMissingIssue, selectPopulation } from './population';
import {
  computeMeasures,
  MEASURE_IDS_V2,
  MEASURE_SET_VERSION_2,
  unknownMeasure,
  type ConfidenceThresholds,
  type MeasureInputs,
} from './measures';
import {
  evaluateObservations,
  RULE_CAPABILITIES,
  type ObservationContext,
  type ObservationItem,
  type RuleRenderInput,
  type RuleTextRenderer,
} from './observationEngine';
import {
  collectQualityIssues,
  computeSnapshotQualityState,
  itemQualityState,
  measureQualityState,
} from './qualityState';
import { loadRuleSet, type LoadedRuleSet } from './ruleSet';
import { resolveThresholds } from './thresholdResolver';
import {
  CAPABILITY_LABELS,
  GENERIC_QUALITY_LABEL,
  MEASURE_LABELS,
  QUALITY_ISSUE_LABELS,
  renderTemplate,
  TemplateRenderError,
  type TemplateLabel,
  type TemplateValue,
} from './templates';
import {
  ALL_CAPABILITIES,
  known,
  unknown,
  type BlockingSignal,
  type Capability,
  type CapabilityReport,
  type EvidenceInput,
  type EvidenceOutput,
  type FlowEvent,
  type ItemResult,
  type Measure,
  type QualityIssue,
  type QualityState,
  type ResolvedThreshold,
  type RuleId,
  type SupportLevel,
  type Threshold,
  type Tri,
  type WorkItem,
} from './types';
import { workingCalendarFrom, workingDays, type WorkingCalendar } from './workingDays';

// ---------------------------------------------------------------------------
// People stripping (R26.6, R26.8)
// ---------------------------------------------------------------------------

/**
 * Removes every PersonContext from the input before any computation (R26.6,
 * R26.8). Work_Item `assignee` and Flow_Event `actor` are nulled so no Measure,
 * Threshold or Observation can depend on a person. People context is display
 * only and is persisted elsewhere; the evidence core never sees it.
 */
function stripPeople(input: EvidenceInput): EvidenceInput {
  const items: WorkItem[] = input.items.map((item) => ({ ...item, assignee: null }));
  const events: FlowEvent[] = input.events.map((event) => ({ ...event, actor: null }));
  return { ...input, items, events };
}

// ---------------------------------------------------------------------------
// Deterministic helpers (R24.16, R24.17)
// ---------------------------------------------------------------------------

/** Code-point comparison for stable, locale-independent ordering (R24.16). */
function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Non-decreasing Flow_Event order by (utcMs, entryId, position, id) (R13.7, R24.17). */
function compareEvents(a: FlowEvent, b: FlowEvent): number {
  if (a.at.utcMs !== b.at.utcMs) return a.at.utcMs - b.at.utcMs;
  const byEntry = compareIds(a.entryId, b.entryId);
  if (byEntry !== 0) return byEntry;
  if (a.position !== b.position) return a.position - b.position;
  return compareIds(a.id, b.id);
}

/**
 * Parses an ISO instant to UTC ms, or `null` when absent or unparseable. Pure
 * and deterministic: `Date.parse` is applied to a supplied string, never read
 * from a clock (R24.16).
 */
function isoToMs(iso: string | undefined): number | null {
  if (iso === undefined) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
}

/** Support level of a Capability in the report; defaults supported when absent. */
function supportLevel(report: CapabilityReport, capability: Capability): SupportLevel {
  return report.entries.find((e) => e.capability === capability)?.level ?? 'supported';
}

// ---------------------------------------------------------------------------
// Templates-backed Observation renderer (R25.1–R25.3, task 8.1 contract)
// ---------------------------------------------------------------------------

const MS_PER_CALENDAR_DAY = 24 * 60 * 60 * 1000;

/** Fails loudly when the engine did not supply a typed value a rule's text needs. */
function requireInput<T>(rule: RuleId, name: string, value: T | undefined): T {
  if (value === undefined) {
    throw new TemplateRenderError(`Rule ${rule} cannot render: typed value "${name}" was not supplied`);
  }
  return value;
}

/** Threshold value + unit + Threshold_Source label as typed values (R25.1). */
function thresholdValues(rule: RuleId, threshold: Threshold | undefined): Record<string, TemplateValue> {
  const t = requireInput(rule, 'threshold', threshold);
  const applied: TemplateValue =
    t.unit === 'working_days'
      ? { kind: 'number', value: t.value, unit: 'working days' }
      : t.unit === 'incidents'
        ? { kind: 'number', value: t.value, unit: 'incidents' }
        : { kind: 'number', value: t.value * 100, unit: '%' }; // ratio 0..1 shown as a percentage
  return { threshold: applied, source: { kind: 'thresholdSource', source: t.source } };
}

/** Closed-label lookups: unknown codes/measures map to a generic label, never to the raw string. */
function qualityIssueLabel(code: string): TemplateLabel {
  return Object.hasOwn(QUALITY_ISSUE_LABELS, code)
    ? QUALITY_ISSUE_LABELS[code as keyof typeof QUALITY_ISSUE_LABELS]
    : GENERIC_QUALITY_LABEL;
}

/**
 * Maps one rule's engine facts to the typed values its template needs, with the
 * correct unit per rule (R25.1–R25.3). Throws {@link TemplateRenderError} when a
 * required fact is missing: there is no fallback text.
 */
function typedValuesFor(input: RuleRenderInput): Record<string, TemplateValue> {
  const { rule } = input;
  switch (rule) {
    case 'CURRENTLY_BLOCKED':
      return {
        value: {
          kind: 'number',
          value: requireInput(rule, 'durationMs', input.durationMs) / MS_PER_CALENDAR_DAY,
          unit: 'calendar days',
        },
      };
    case 'REPEATEDLY_BLOCKED':
      return {
        value: { kind: 'number', value: requireInput(rule, 'measureValue', input.measureValue), unit: 'incidents' },
        ...thresholdValues(rule, input.threshold),
      };
    case 'REWORK':
      return {
        value: { kind: 'number', value: requireInput(rule, 'measureValue', input.measureValue), unit: 'transitions' },
      };
    case 'TESTING_WAIT':
    case 'AGEING_WIP':
    case 'STALE_FLOW':
      return {
        value: { kind: 'number', value: requireInput(rule, 'measureValue', input.measureValue), unit: 'working days' },
        ...thresholdValues(rule, input.threshold),
      };
    case 'CARRY_OVER':
      return {
        value: { kind: 'number', value: requireInput(rule, 'measureValue', input.measureValue), unit: 'iterations' },
      };
    case 'NEVER_STARTED':
      return { value: { kind: 'count', value: requireInput(rule, 'count', input.count) } };
    case 'SCOPE_OVERLOAD':
      return {
        value: { kind: 'number', value: requireInput(rule, 'measureValue', input.measureValue) * 100, unit: '%' },
        ...thresholdValues(rule, input.threshold),
      };
    case 'DATA_QUALITY':
      return {
        finding: { kind: 'labels', labels: [qualityIssueLabel(requireInput(rule, 'issueCode', input.issueCode))] },
        value: { kind: 'count', value: requireInput(rule, 'affectedItemCount', input.affectedItemCount) },
        capabilities: {
          kind: 'labels',
          labels: requireInput(rule, 'affectedCapabilities', input.affectedCapabilities).map((c) => CAPABILITY_LABELS[c]),
        },
        measures: {
          kind: 'labels',
          labels: requireInput(rule, 'affectedMeasures', input.affectedMeasures).flatMap((id) =>
            Object.hasOwn(MEASURE_LABELS, id) ? [MEASURE_LABELS[id as keyof typeof MEASURE_LABELS]] : [],
          ),
        },
      };
    default: {
      const unexpected: never = rule;
      throw new TemplateRenderError(`No typed values defined for rule ${String(unexpected)}`);
    }
  }
}

/**
 * Builds a {@link RuleTextRenderer} backed by the loaded rule set's templates
 * and `renderTemplate` (R25.1–R25.3), so every Observation's text is rendered
 * from typed values only and is clean by construction (R25.9, R25.10). A rule
 * without a template, or a template placeholder without a typed value, throws a
 * {@link TemplateRenderError}: there is no fallback that could emit unit-less
 * numbers or source-derived text.
 */
function makeRenderer(ruleSet: LoadedRuleSet): RuleTextRenderer {
  return (input: RuleRenderInput): string => {
    const template = ruleSet.rules.get(input.rule)?.definition.template;
    if (template === undefined) {
      throw new TemplateRenderError(`Rule set has no template for rule ${input.rule}`);
    }
    return renderTemplate(template, typedValuesFor(input));
  };
}

// ---------------------------------------------------------------------------
// Per-item reconstruction + calculation
// ---------------------------------------------------------------------------

/** Everything derived for one member, assembled once and reused by every stage. */
interface PerItem {
  item: WorkItem;
  events: FlowEvent[];
  historyState: 'full' | 'partial';
  asOf: AsOfState;
  blocking: BlockingResult;
  carryOver: CarryOverResult;
  staleFlow: StaleFlowResult;
  rework: ReworkResult;
  neverStarted: NeverStartedResult;
  /** Total Working_Days in the testing Stage within the membership window. */
  timeInTesting: Tri<number>;
  /** Item Quality_State (R15.11). */
  qualityState: QualityState;
  /** Membership classification for completeness (R8.7). */
  membership: MembershipState;
  /** Whether the item is in the Iteration at the As_Of_Time (R24.3). */
  inIterationAtAsOf: boolean;
  /** Whether the item is terminal or cancelled at the As_Of_Time (R24.3). */
  terminalOrCancelledAtAsOf: boolean;
}

/** True when a status ID is in the terminal or cancelled set (R24.3 gating). */
function isTerminalOrCancelled(statusId: string, config: EvidenceInput['config']): boolean {
  return config.sets.terminal.includes(statusId) || config.sets.cancelled.includes(statusId);
}

/**
 * Computes total Working_Days spent in the testing Stage within the item's
 * membership window `[max(iterationStart, membershipStart), asOf]` from its
 * `status_change` events (R22.5, R22.9). Returns `unknown('PARTIAL_HISTORY')`
 * for a non-Full_History item so the Measure counts it in `excludedUnknown`
 * rather than silently as 0 (R22.2). Pure: every instant is supplied.
 */
function computeTimeInTesting(
  item: WorkItem,
  events: FlowEvent[],
  iterationStart: number,
  asOf: number,
  config: EvidenceInput['config'],
  calendar: WorkingCalendar,
  historyState: 'full' | 'partial',
): Tri<number> {
  // Partial history makes the testing time unknown, with no current-value
  // substitution — mirrors the calculators' Full_History gate (R22.2, R9.8).
  if (historyState !== 'full') return unknown('PARTIAL_HISTORY');

  const testingSet = new Set(config.sets.testing);
  const statusChanges = events
    .filter((e) => e.type === 'status_change' && e.at.utcMs <= asOf)
    .sort(compareEvents);

  // Initial status at the window start = the `from` of the first status_change,
  // else the item's current status (it never changed).
  const initialStatus = statusChanges[0]?.from ?? item.currentStatusId;

  let currentStatus = initialStatus;
  let cursor = iterationStart;
  let total = 0;
  let anyUnknown = false;

  const accrue = (from: number, to: number, statusId: string | null): void => {
    if (statusId === null || !testingSet.has(statusId)) return;
    if (to <= from) return;
    const wd = workingDays(from, to, calendar);
    if (wd.known) total += wd.value;
    else anyUnknown = true;
  };

  for (const e of statusChanges) {
    const at = e.at.utcMs;
    if (at > cursor) accrue(cursor, at, currentStatus);
    if (e.to !== null) currentStatus = e.to;
    cursor = Math.max(cursor, at);
  }
  // Final open interval to the As_Of_Time.
  accrue(cursor, asOf, currentStatus);

  if (anyUnknown) return unknown('WORKING_CALENDAR_INVALID');
  return known(total);
}

/**
 * Reconstructs and calculates every per-item result for one member over the
 * already-stripped inputs. Each calculator receives only this item's events, in
 * non-decreasing time order, so the result is independent of the global input
 * order (R24.17).
 */
function buildPerItem(
  item: WorkItem,
  allEvents: FlowEvent[],
  input: EvidenceInput,
  iterationStart: number,
  calendar: WorkingCalendar,
): PerItem {
  const { asOf, config, capabilities, iteration, earlierIterations, history, reasonCodes } = input;
  const historyState = history[item.sourceId] ?? 'partial';

  // Only this item's events, ordered non-decreasing in time (R13.7, R24.17).
  const events = allEvents.filter((e) => e.workItemId === item.sourceId).sort(compareEvents);

  const asOfState = reconstructAsOf({
    item,
    events,
    asOf,
    iterationId: iteration.id,
    iterationStart,
    config,
    capabilities,
    historyState,
  });

  const blocking = computeBlockingIncidents({
    item,
    events,
    window: { start: iterationStart, end: asOf },
    historyState,
    blockingSupport: supportLevel(capabilities, 'BLOCKING_HISTORY'),
    blockedStatusIds: config.sets.blocked,
    toleranceMs: config.blockingMergeToleranceMinutes * 60_000,
  });

  const carryOver = computeCarryOver({
    item,
    events,
    earlierIterations,
    historyState,
    capabilities,
  });

  const staleFlow = computeStaleFlow({
    item,
    events,
    asOf,
    asOfStage: asOfState.stage,
    historyState,
    calendar,
  });

  const rework = computeRework({
    item: { currentStatusId: item.currentStatusId },
    events,
    config,
    window: { start: iterationStart, end: asOf },
    historyState,
  });

  const neverStarted = computeNeverStarted({
    item,
    events,
    config,
    capabilities,
    iterationId: iteration.id,
    iterationStart,
    asOf,
    historyState,
    membership: asOfState.membership,
  });

  const timeInTesting = computeTimeInTesting(
    item,
    events,
    iterationStart,
    asOf,
    config,
    calendar,
    historyState,
  );

  const membership: MembershipState = asOfState.membership.isMember.known
    ? 'member'
    : 'unknown';

  const qualityState = itemQualityState({
    reasonCode: reasonCodes[item.sourceId] ?? null,
    historyState,
    membership,
  });

  const inIterationAtAsOf =
    asOfState.membership.isMember.known && asOfState.membership.isMember.value === true;
  const terminalOrCancelledAtAsOf = asOfState.stage.known
    ? asOfState.stage.value === 'terminal'
    : isTerminalOrCancelled(item.currentStatusId, config);

  return {
    item,
    events,
    historyState,
    asOf: asOfState,
    blocking,
    carryOver,
    staleFlow,
    rework,
    neverStarted,
    timeInTesting,
    qualityState,
    membership,
    inIterationAtAsOf,
    terminalOrCancelledAtAsOf,
  };
}

// ---------------------------------------------------------------------------
// Measure-input derivation (R22.5, R22.7, R22.8)
// ---------------------------------------------------------------------------

/**
 * Projects the per-item results onto the {@link MeasureInputs} the Measure
 * aggregator reads, deriving the composition-layer numerators the calculators
 * do not own:
 *   - `ageingWip` / `testingWait`: Stage-gated status-age-over-Threshold flags;
 *   - `completion`: terminal-entry flag from the as-of Stage;
 *   - `timeInTesting`: per-item testing-Stage Working_Days.
 * Every item absent from a map is read by the aggregator as `unknown`, counted
 * in `excludedUnknown` rather than dropped (R22.2).
 */
function buildMeasureInputs(
  perItems: readonly PerItem[],
  thresholds: readonly ResolvedThreshold[],
  config: EvidenceInput['config'],
  blockingPartial: boolean,
): MeasureInputs {
  const population = perItems.map((p) => p.item.sourceId).sort(compareIds);

  const carryOver = new Map(perItems.map((p) => [p.item.sourceId, p.carryOver]));
  const rework = new Map(perItems.map((p) => [p.item.sourceId, p.rework]));
  const neverStarted = new Map(perItems.map((p) => [p.item.sourceId, p.neverStarted]));
  const blocking = new Map(perItems.map((p) => [p.item.sourceId, p.blocking]));
  const itemQuality = new Map<string, QualityState>(
    perItems.map((p) => [p.item.sourceId, p.qualityState]),
  );

  const thresholdValue = (rule: RuleId): number | null => {
    const resolved = thresholds.find((t) => t.ruleId === rule);
    return resolved ? resolved.value : null;
  };

  const ageingWip = new Map<string, Tri<boolean>>();
  const testingWait = new Map<string, Tri<boolean>>();
  const completion = new Map<string, Tri<boolean>>();
  const statusAge = new Map<string, StaleFlowResult>();
  const statusAgePopulation: string[] = [];
  const timeInTesting = new Map<string, Tri<number>>();
  const timeInTestingPopulation: string[] = [];

  const activeThreshold = thresholdValue('AGEING_WIP');
  const testingThreshold = thresholdValue('TESTING_WAIT');

  // Stable iteration over source-ID-sorted members (R24.17).
  const sorted = [...perItems].sort((a, b) => compareIds(a.item.sourceId, b.item.sourceId));
  for (const p of sorted) {
    const id = p.item.sourceId;
    const stage = p.asOf.stage;
    const age = p.staleFlow.statusAgeWorkingDays;

    // ageing_wip_rate: active-Stage members only (R22.7).
    if (stage.known && stage.value === 'active') {
      ageingWip.set(id, overThreshold(age, activeThreshold));
    }
    // testing_wait_rate: testing-Stage members only (R22.7).
    if (stage.known && stage.value === 'testing') {
      testingWait.set(id, overThreshold(age, testingThreshold));
    }

    // completion_count: entered a terminal Stage by the As_Of_Time (R22.8).
    completion.set(id, terminalFlag(p));

    // status_age distribution: non-terminal members not removed before As_Of (R22.9).
    const removed = p.asOf.membership.removedBeforeAsOf;
    const removedBeforeAsOf = removed.known && removed.value !== null;
    const nonTerminal = !(stage.known && stage.value === 'terminal');
    if (nonTerminal && !removedBeforeAsOf) {
      statusAgePopulation.push(id);
      statusAge.set(id, p.staleFlow);
    }

    // time_in_testing distribution: every member with a testing-time value (R22.5).
    timeInTestingPopulation.push(id);
    timeInTesting.set(id, p.timeInTesting);
  }

  return {
    population,
    minSampleSize: config.minSampleSize,
    minCompleteness: config.minCompleteness,
    itemQuality,
    carryOver,
    rework,
    neverStarted,
    blocking,
    blockingPartial,
    ageingWip,
    testingWait,
    completion,
    statusAge,
    statusAgePopulation: statusAgePopulation.sort(compareIds),
    timeInTesting,
    timeInTestingPopulation: timeInTestingPopulation.sort(compareIds),
  };
}

/** `known(age > threshold)` when both are known; the age's `unknown` otherwise (R22.2). */
function overThreshold(age: Tri<number>, threshold: number | null): Tri<boolean> {
  if (!age.known) return age;
  if (threshold === null) return known(false);
  return known(age.value > threshold);
}

/**
 * Completion flag for a member (R22.8): `known(true)` when its as-of Stage is
 * terminal, `known(false)` when a Full_History member is in a non-terminal
 * Stage, and `unknown` when the Stage could not be reconstructed.
 */
function terminalFlag(p: PerItem): Tri<boolean> {
  const stage = p.asOf.stage;
  if (!stage.known) return stage;
  return known(stage.value === 'terminal');
}

// ---------------------------------------------------------------------------
// Observation context assembly (R24.1–R24.15)
// ---------------------------------------------------------------------------

/** Maps the per-item results onto the engine's {@link ObservationItem} shape. */
function toObservationItem(p: PerItem): ObservationItem {
  return {
    sourceId: p.item.sourceId,
    key: p.item.key,
    sourceLink: p.item.sourceLink,
    historyState: p.historyState,
    qualityState: p.qualityState,
    asOfStage: p.asOf.stage,
    inIterationAtAsOf: p.inIterationAtAsOf,
    terminalOrCancelledAtAsOf: p.terminalOrCancelledAtAsOf,
    blocking: p.blocking,
    rework: p.rework,
    staleFlow: p.staleFlow,
    carryOver: p.carryOver,
    neverStarted: p.neverStarted,
  };
}

// ---------------------------------------------------------------------------
// Quality assessment (R15)
// ---------------------------------------------------------------------------

/**
 * Capabilities actually used by the enabled Observation rules and Measures
 * (R15.8, R15.9). Every rule's dependency except the optional SCOPE_OVERLOAD
 * (unless enabled) contributes, deduplicated in {@link ALL_CAPABILITIES} order.
 */
function usedCapabilityIds(scopeOverloadEnabled: boolean): Capability[] {
  const used = new Set<Capability>();
  for (const rule of Object.keys(RULE_CAPABILITIES) as RuleId[]) {
    if (rule === 'SCOPE_OVERLOAD' && !scopeOverloadEnabled) continue;
    for (const cap of RULE_CAPABILITIES[rule]) used.add(cap);
  }
  return ALL_CAPABILITIES.filter((c) => used.has(c));
}

// ---------------------------------------------------------------------------
// Measure_Set_Version 2 stage (flow-experiment-support R2–R7, R12, R13)
// ---------------------------------------------------------------------------

/** Blocking calculation for every member while the Blocking_Signal is `absent` (R7.2, R7.7). */
const BLOCKING_UNKNOWN: BlockingResult = {
  incidents: unknown('BLOCKING_SIGNAL_ABSENT'),
  incidentCount: unknown('BLOCKING_SIGNAL_ABSENT'),
  totalDurationMs: unknown('BLOCKING_SIGNAL_ABSENT'),
  currentlyBlocked: unknown('BLOCKING_SIGNAL_ABSENT'),
  confidence: 'unknown',
  missingSource: null,
};

/** Per-item Version 2 results for one Item_Population member. */
interface FlowExperimentItem {
  sourceId: string;
  outcome: ItemOutcome;
  churn: ItemChurn;
  times: ItemFlowTimes;
  /** Set only when the instrumentation Measures run: first testing entry, UTC ms (R11.1). */
  testingEntry?: Tri<number | null>;
  /** Set only when demand classification is configured: derived class, never raw inputs (R9.2). */
  demandClass?: DemandClassOrUnclassified;
}

/**
 * Whether the Milestone C instrumentation Measures run. They are opt-in by
 * configuration: any of the four blocks being present turns them on. Saved
 * configurations always carry `qaRunway` (filled by `withDefaults`), so real
 * Snapshots always get them; a configuration with none of the blocks (the
 * pre-existing fixtures) keeps exactly its earlier Version 2 output.
 */
function instrumentationEnabled(config: EvidenceInput['config']): boolean {
  return (
    config.qaRunway !== undefined ||
    config.readiness !== undefined ||
    config.blockerCategory !== undefined ||
    config.demandClassification !== undefined
  );
}

interface FlowExperimentStage {
  measures: Measure[];
  issues: QualityIssue[];
  perItem: Map<string, FlowExperimentItem>;
  populationInfo: NonNullable<EvidenceOutput['populationInfo']>;
}

/**
 * Computes the Measures Version 2 adds over the Item_Population, plus the
 * Snapshot-level Quality_Issues they raise. Members outside the population stay
 * in every Version 1 Measure (R2.3); only these new Measures read the
 * population. Pure: every instant comes from the frozen input.
 */
function computeFlowExperimentStage(
  perItems: readonly PerItem[],
  input: EvidenceInput,
  iterationStart: number,
  calendar: WorkingCalendar,
  itemQuality: ReadonlyMap<string, QualityState> | undefined,
): FlowExperimentStage {
  const { config, asOf } = input;
  const selection = selectPopulation(perItems.map((p) => p.item), config);
  const inPopulation = new Set(selection.population.map((i) => i.sourceId));
  const population = perItems.filter((p) => inPopulation.has(p.item.sourceId));
  const thresholds: ConfidenceThresholds = {
    minSampleSize: config.minSampleSize,
    minCompleteness: config.minCompleteness,
  };
  const backlogStatusIds = config.backlogStatusIds ?? [];

  const perItem = new Map<string, FlowExperimentItem>();
  for (const p of population) {
    const base = {
      item: p.item,
      events: p.events,
      historyState: p.historyState,
      membership: p.asOf.membership,
    };
    const outcome = computeItemOutcome({
      ...base,
      sets: config.sets,
      iterationStart,
      asOf,
    });
    const churn = computeItemChurn(p.asOf.membership);
    const times = computeItemFlowTimes({
      ...base,
      sets: config.sets,
      backlogStatusIds,
      calendar,
      asOf,
      outcome,
    });
    perItem.set(p.item.sourceId, { sourceId: p.item.sourceId, outcome, churn, times });
  }

  const wip = computeWip({
    items: population.map((p) => ({
      item: p.item,
      events: p.events,
      historyState: p.historyState,
      membership: p.asOf.membership,
    })),
    sets: config.sets,
    backlogStatusIds,
    calendar,
    iterationStart,
    asOf,
    thresholds,
    ...(itemQuality ? { itemQuality } : {}),
  });

  const rows = population.flatMap((p) => {
    const flow = perItem.get(p.item.sourceId);
    return flow ? [{ ...flow, item: p.item, type: p.item.type, qualityState: p.qualityState }] : [];
  });

  const instrumentation = instrumentationEnabled(config);
  const instrumentMeasures: Measure[] = [];
  const issues: QualityIssue[] = [...wip.issues];
  const itemsTotal = perItems.length;
  if (instrumentation) {
    const iterationEnd = isoToMs(input.iteration.endTime);
    const classification = (config.demandClassification ?? []).length > 0;

    // Demand classification (R9): only when rules are configured.
    if (classification) {
      const result = computeClassificationMeasures(
        rows.map((r) => ({
          sourceId: r.sourceId,
          item: r.item,
          done: r.outcome.done,
          qualityState: r.qualityState,
        })),
        config.demandClassification,
        thresholds,
        itemsTotal,
      );
      instrumentMeasures.push(...result.measures);
      issues.push(...result.issues);
      for (const [id, demandClass] of result.classOf) {
        const flow = perItem.get(id);
        if (flow) flow.demandClass = demandClass;
      }
    }

    // Blocker category (R8): only when a source is configured.
    if (config.blockerCategory) {
      const unsupported =
        config.blockerCategory.source.kind === 'field' &&
        supportLevel(input.capabilities, 'BLOCKER_CATEGORY') === 'unsupported';
      if (unsupported) {
        instrumentMeasures.push(
          unknownMeasure({
            id: MEASURE_IDS_V2.blockedTimeByCategory,
            kind: 'count',
            unit: 'Working_Days',
            reason: 'CAPABILITY_UNSUPPORTED',
            samplePopulationSize: population.length,
          }),
          unknownMeasure({
            id: MEASURE_IDS_V2.blockerCategoryCoverage,
            kind: 'proportion',
            unit: 'ratio (0 to 1)',
            reason: 'CAPABILITY_UNSUPPORTED',
            samplePopulationSize: population.length,
          }),
        );
      } else {
        instrumentMeasures.push(
          ...computeBlockerCategoryMeasures(
            population.map((p) => ({
              events: p.events,
              item: p.item,
              incidents: p.blocking.incidents,
              qualityState: p.qualityState,
            })),
            config.blockerCategory,
            calendar,
            thresholds,
          ),
        );
      }
    }

    // Readiness at commitment (R10).
    instrumentMeasures.push(
      computeReadinessMeasure(
        population.map((p) => {
          const flow = perItem.get(p.item.sourceId);
          return {
            readiness: flow
              ? computeItemReadiness({
                  item: p.item,
                  events: p.events,
                  historyState: p.historyState,
                  sets: config.sets,
                  readiness: config.readiness ?? { readyStatusIds: [], notReadyStatusIds: [] },
                  iterationStart,
                  committed: flow.outcome.committed,
                })
              : null,
            qualityState: p.qualityState,
          };
        }),
        config.readiness,
        thresholds,
      ),
    );

    // Testing runway (R11).
    const entries = population.map((p) => {
      const entry = firstTestingEntry({
        item: p.item,
        events: p.events,
        historyState: p.historyState,
        membership: p.asOf.membership,
        sets: config.sets,
        iterationStart,
        asOf,
      });
      const flow = perItem.get(p.item.sourceId);
      if (flow) flow.testingEntry = entry;
      return { entry, qualityState: p.qualityState };
    });
    instrumentMeasures.push(
      ...computeTestingRunwayMeasures(entries, {
        testingMapped: config.sets.testing.length > 0,
        plannedEnd: iterationEnd,
        lateWindowHours: config.qaRunway?.lateWindowHours ?? DEFAULT_LATE_WINDOW_HOURS,
        calendar,
        thresholds,
      }),
    );
  }

  const measures: Measure[] = [
    ...computeOutcomeMeasures(
      rows.map((r) => ({
        sourceId: r.sourceId,
        type: r.type,
        outcome: r.outcome,
        qualityState: r.qualityState,
      })),
      thresholds,
    ),
    ...computeChurnMeasures(
      rows.map((r) => ({ sourceId: r.sourceId, churn: r.churn, qualityState: r.qualityState })),
      thresholds,
    ),
    wip.wipCount,
    wip.wipSeries,
    ...computeFlowTimeMeasures(
      rows.map((r) => ({ sourceId: r.sourceId, times: r.times, qualityState: r.qualityState })),
      { backlogConfigured: backlogStatusIds.length > 0, thresholds },
    ),
    ...instrumentMeasures,
  ];

  const missing = itemTypeMissingIssue(selection.itemTypeMissing, itemsTotal);
  if (missing) issues.push(missing);
  issues.push(...detectClones(perItems.map((p) => p.item), config).issues);

  return {
    measures,
    issues,
    perItem,
    populationInfo: {
      size: selection.size,
      excludedByType: selection.excludedByType,
      excludedAsClone: selection.excludedAsClone,
      itemTypeMissing: selection.itemTypeMissing,
    },
  };
}

/** Signed hours from the planned end to the completion time; `null` unless closed with both (R11.4). */
function closeLagHoursOf(iteration: EvidenceInput['iteration']): number | null {
  if (iteration.state !== 'closed') return null;
  const end = isoToMs(iteration.endTime);
  const completion = isoToMs(iteration.completionTime);
  if (end === null || completion === null) return null;
  return Math.round(((completion - end) / 3_600_000) * 100) / 100;
}

// ---------------------------------------------------------------------------
// Entry point (R24.16, R24.17, R26.6, R26.8, R27.10)
// ---------------------------------------------------------------------------

/**
 * Evaluates the full evidence pipeline for one Snapshot request and returns the
 * Measures, Observations, per-item results, Completeness_Record and
 * Quality_State (R24.16, R24.17, R26.6, R26.8, R27.10).
 *
 * The function is pure and total: it reads no clock and draws no randomness, so
 * calling it twice with the same frozen {@link EvidenceInput} — or re-evaluating
 * a stored Snapshot's inputs under any later configuration — produces identical
 * output in identical order (R24.16, R27.10). Input `items` and `events` may be
 * in any order; the result is unchanged by permuting them (R24.17). People are
 * stripped first, so no part of the output can depend on a PersonContext
 * (R26.6, R26.8).
 */
export function evaluateEvidence(input: EvidenceInput): EvidenceOutput {
  // 1. Strip PersonContext before any computation (R26.6, R26.8).
  const strippedAll = stripPeople(input);
  const { config, capabilities, iteration, asOf } = strippedAll;

  // Iteration start, UTC ms, from the frozen input (never a clock) (R24.16).
  const iterationStart = isoToMs(iteration.startTime) ?? asOf;
  const calendar = workingCalendarFrom(config);

  // Members sorted by source ID so iteration order is input-permutation-safe (R24.17).
  const candidates = [...strippedAll.items].sort((a, b) => compareIds(a.sourceId, b.sourceId));

  // 2–3. Reconstruct and calculate each candidate over the stripped inputs.
  const measureSetVersion = strippedAll.measureSetVersion ?? 1;
  const isVersion2 = measureSetVersion >= MEASURE_SET_VERSION_2;
  const reconstructed = candidates.map((item) =>
    buildPerItem(item, strippedAll.events, strippedAll, iterationStart, calendar),
  );
  // R8.11: a candidate whose membership intervals all end at or before Iteration
  // start, or all start after the As_Of_Time, is not an Iteration_Member and is
  // excluded from `items_total` and every Measure. Candidates arrive from the
  // members query and the supplementary discovery pass, which can return such
  // items. Unknown membership stays in (R8.7); only a known `false` is dropped.
  const builtPerItems = reconstructed.filter(
    (p) => !(p.asOf.membership.isMember.known && p.asOf.membership.isMember.value === false),
  );
  const memberIds = new Set(builtPerItems.map((p) => p.item.sourceId));
  const stripped: typeof strippedAll = {
    ...strippedAll,
    items: strippedAll.items.filter((i) => memberIds.has(i.sourceId)),
    events: strippedAll.events.filter((e) => memberIds.has(e.workItemId)),
  };

  // Version 2: decide the Blocking_Signal before any blocking value is consulted.
  // While it is `absent` every member's blocking calculation is `unknown`, so no
  // numeric blocking value can reach a Measure, per-item result or rule (R7.2, R7.7).
  const blockingSignal: BlockingSignal | null = isVersion2
    ? computeBlockingSignal({
        events: stripped.events,
        blockedStatusIds: config.sets.blocked,
        iterationStart,
        asOf,
        timezone: config.timezone,
        ...(config.blockingRecordedSince !== undefined
          ? { blockingRecordedSince: config.blockingRecordedSince }
          : {}),
      })
    : null;
  const perItems =
    blockingSignal === 'absent'
      ? builtPerItems.map((p) => ({ ...p, blocking: BLOCKING_UNKNOWN }))
      : builtPerItems;

  // 4. Resolve Thresholds: the frozen input freeze wins for reproducibility;
  //    fall back to resolving from the configuration only when none were frozen
  //    (R23.9, R23.10, R27.10).
  const thresholds: ResolvedThreshold[] =
    stripped.thresholds.length > 0
      ? stripped.thresholds
      : resolveThresholds(config, {
          iteration: input.iteration,
          candidateIterations: input.earlierIterations,
          baselines: [],
        });

  // BLOCKING_HISTORY partial lowers the blocking Measure's Confidence (R18.8).
  const blockingPartial = supportLevel(capabilities, 'BLOCKING_HISTORY') === 'partial';

  // 5a. Completeness_Record from the referenced members (R15.1–R15.5).
  const referenced: ReferencedItem[] = perItems.map((p) => ({
    sourceId: p.item.sourceId,
    historyState: p.historyState,
    membership: p.membership,
    reasonCode: stripped.reasonCodes[p.item.sourceId] ?? null,
  }));
  const completeness = reconcileCompleteness({ asOf, items: referenced });

  // 6. Aggregate the Measures (R22).
  const measureInputs = buildMeasureInputs(perItems, thresholds, config, blockingPartial);
  let measures = computeMeasures(
    measureInputs,
    isVersion2 ? MEASURE_SET_VERSION_2 : undefined,
  );
  let stage: FlowExperimentStage | null = null;
  if (isVersion2) {
    stage = computeFlowExperimentStage(
      perItems,
      stripped,
      iterationStart,
      calendar,
      measureInputs.itemQuality,
    );
    measures = gateBlockingMeasures([...measures, ...stage.measures], blockingSignal ?? 'recorded');
  }

  // 5b. Quality_Issues: upstream findings (normalizer unmapped statuses,
  //     calculator / Measure excluded-unknown, as-of planned-end note) plus the
  //     Snapshot-scoped findings (R15.8, R15.13). Deterministic order.
  const upstream = collectUpstreamIssues(stripped, perItems, measures, completeness.itemsTotal);
  if (stage) upstream.push(...stage.issues);
  if (blockingSignal === 'absent') {
    const present = new Set(measures.map((m) => m.id));
    upstream.push(
      blockingSignalAbsentIssue(
        completeness.itemsTotal,
        BLOCKING_DERIVED_MEASURE_IDS.filter((id) => present.has(id)),
      ),
    );
  }
  const qualityIssues = collectQualityIssues(upstream, {}, completeness);

  // 5c. Snapshot Quality_State precedence (R15.6–R15.12).
  const qualityState = computeSnapshotQualityState({
    completeness,
    minCompleteness: config.minCompleteness,
    usedCapabilities: capabilities,
    usedCapabilityIds: usedCapabilityIds(config.scopeOverloadEnabled),
    issues: qualityIssues,
    validation: { iterationMetadataOk: true, configValid: true, ledgerIntegrityOk: true },
  });

  // Attach the Measure-level Quality_State now that every Measure exists (R15.11).
  withMeasureQuality(measures, perItems, capabilities);

  // 7. Observations: a templates-backed renderer keeps text clean (R25.9, R25.10).
  const ruleSet = loadRuleSet();
  const context: ObservationContext = {
    items: perItems.map(toObservationItem),
    asOf,
    iterationStart,
    thresholds,
    capabilities,
    completenessRatio: completeness.completenessRatio,
    minCompleteness: config.minCompleteness,
    qualityIssues,
    scopeOverloadEnabled: config.scopeOverloadEnabled,
    ruleVersions: ruleSet.descriptor.rules,
    renderText: makeRenderer(ruleSet),
  };
  const evaluated = evaluateObservations(context);
  // Second line of defence for the Blocking_Signal: the unknown blocking
  // calculation already stops these rules matching, so this removes nothing
  // unless a future rule path bypasses it (R7.2).
  const signal: BlockingSignal = blockingSignal ?? 'recorded';
  const observations = dropBlockingObservations(evaluated.observations, signal);
  const ruleResults = gateBlockingRuleResults(evaluated.ruleResults, signal);

  // Per-item results stored with the Snapshot — no person context (R26).
  const items: ItemResult[] = perItems.map((p) => toItemResult(p, stripped, stage?.perItem));

  return {
    measures,
    observations,
    ruleResults,
    items,
    qualityState,
    qualityIssues,
    completeness,
    ...(stage && blockingSignal
      ? {
          measureSetVersion: MEASURE_SET_VERSION_2,
          blockingSignal,
          populationInfo: stage.populationInfo,
          closeLagHours: closeLagHoursOf(iteration),
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Upstream Quality_Issue collection (R13.8, R9.9, R22.2)
// ---------------------------------------------------------------------------

/** Whole-Measure unknown reasons that have their own Quality_Issue or explanation. */
const STRUCTURAL_UNKNOWN_REASONS: ReadonlySet<string> = new Set([
  'BLOCKING_SIGNAL_ABSENT',
  'BACKLOG_NOT_CONFIGURED',
  'READINESS_NOT_CONFIGURED',
  'TESTING_STAGE_NOT_MAPPED',
  'FIELD_NOT_RETRIEVED',
]);

function isStructurallyUnknown(m: Measure): boolean {
  return !m.value.known && STRUCTURAL_UNKNOWN_REASONS.has(m.value.reason);
}

/**
 * Collects the findings produced upstream and fed into the Quality_Issue set:
 * the Normalizer's unmapped-status findings, the As_Of_Reconstructor's
 * planned-end note, and a summary of the calculator / Measure excluded-unknown
 * counts. All are supplied by the caller through {@link EvidenceInput} or
 * derived here deterministically, so the order is stable.
 */
function collectUpstreamIssues(
  input: EvidenceInput,
  perItems: readonly PerItem[],
  measures: readonly Measure[],
  itemsTotal: number,
): QualityIssue[] {
  const issues: QualityIssue[] = [];

  // Normalizer unmapped statuses (R13.8): one finding per distinct unmapped
  // status currently carried by a member.
  const unmappedCounts = new Map<string, number>();
  for (const p of perItems) {
    if (p.item.currentStage !== 'unmapped') continue;
    const statusId = p.item.currentStatusId;
    unmappedCounts.set(statusId, (unmappedCounts.get(statusId) ?? 0) + 1);
  }
  for (const [statusId, count] of [...unmappedCounts.entries()].sort(([a], [b]) => compareIds(a, b))) {
    const name = input.config.statuses[statusId]?.name;
    issues.push({
      code: 'UNMAPPED_STATUS',
      severity: 'warning',
      affectedCapabilities: [],
      affectedMeasures: [],
      affectedItemCount: Math.min(count, Math.max(0, itemsTotal)),
      remediation: name
        ? `Map status "${name}" (${statusId}) to a Flow Stage in the team configuration.`
        : `Map status ${statusId} to a Flow Stage in the team configuration.`,
    });
  }

  // Measure excluded-unknown summary (R22.2): one finding when any Measure
  // excluded an unknown per-item value, naming the affected Measures.
  // A Measure that is unknown as a whole for a structural reason (not configured,
  // not recorded, not retrieved) has its own explanation and is not summarised here.
  const countedMeasures = measures.filter((m) => !isStructurallyUnknown(m));
  const affectedMeasures = countedMeasures.filter((m) => m.excludedUnknown > 0).map((m) => m.id);
  if (affectedMeasures.length > 0) {
    const maxExcluded = Math.max(...countedMeasures.map((m) => m.excludedUnknown));
    issues.push({
      code: 'EXCLUDED_UNKNOWN',
      severity: 'warning',
      affectedCapabilities: [],
      affectedMeasures,
      affectedItemCount: Math.min(maxExcluded, Math.max(0, itemsTotal)),
      remediation:
        'Some Work_Items have insufficient history to contribute to one or more Measures and were excluded; retrieve Full_History to include them.',
    });
  }

  return issues;
}

// ---------------------------------------------------------------------------
// Measure Quality_State (R15.11)
// ---------------------------------------------------------------------------

/**
 * Raises each Measure's Quality_State to the worst Work_Item-history
 * Quality_State across its population and at least `degraded` when any used
 * Capability is not supported (R15.11). The Measure is updated in place; its
 * other fields are untouched.
 */
function withMeasureQuality(
  measures: Measure[],
  perItems: readonly PerItem[],
  capabilities: CapabilityReport,
): void {
  const populationHistories = perItems.map((p) => p.qualityState);
  for (const measure of measures) {
    const used = RULE_CAPABILITIES_FOR_MEASURE[measure.id] ?? [];
    const levels = used.map((c) => supportLevel(capabilities, c));
    measure.qualityState = measureQualityState(populationHistories, levels);
  }
}

/** Capabilities each Measure depends on, for its Quality_State (R15.11). */
const RULE_CAPABILITIES_FOR_MEASURE: Readonly<Record<string, readonly Capability[]>> = {
  carry_over_rate: ['ITERATION_HISTORY'],
  ageing_wip_rate: ['STAGE_HISTORY'],
  testing_wait_rate: ['STAGE_HISTORY'],
  rework_incidence: ['STAGE_HISTORY'],
  never_started_share: ['STAGE_HISTORY'],
  blocking_incidence_per_10: ['BLOCKING_HISTORY'],
  completion_count: ['STAGE_HISTORY'],
  backward_transitions: ['STAGE_HISTORY'],
  status_age: ['STAGE_HISTORY', 'UPDATED_TIMESTAMP'],
  time_in_testing: ['STAGE_HISTORY'],
  demand_mix_items: ['ITEM_CLASSIFICATION'],
  demand_mix_done: ['ITEM_CLASSIFICATION'],
  classification_coverage: ['ITEM_CLASSIFICATION'],
  blocked_time_by_category: ['BLOCKING_HISTORY'],
  blocker_category_coverage: ['BLOCKING_HISTORY'],
} as const;

// ---------------------------------------------------------------------------
// Per-item result projection (R14.5, R26)
// ---------------------------------------------------------------------------

/**
 * Projects one member's results onto the stored {@link ItemResult} (no person
 * context, R26). The tri-state calculations are keyed by Measure name so the
 * Snapshot stores exactly the values the Observations were derived from (R24.16).
 */
function toItemResult(
  p: PerItem,
  input: EvidenceInput,
  flow?: ReadonlyMap<string, FlowExperimentItem>,
): ItemResult {
  const values: Record<string, Tri<unknown>> = {
    status: p.asOf.status,
    stage: p.asOf.stage,
    blocked: p.asOf.blocked,
    isMember: p.asOf.membership.isMember,
    statusAge: p.staleFlow.statusAgeWorkingDays,
    carryOver: p.carryOver.value,
    blockingIncidentCount: p.blocking.incidentCount,
    reworkCount: p.rework.count,
    neverStarted: p.neverStarted.neverStarted,
    timeInTesting: p.timeInTesting,
  };
  // Version 2: per-item flags and instants behind the new Measures (R4.4). Only
  // Item_Population members carry them; no person-derived value is included.
  const f = flow?.get(p.item.sourceId);
  if (flow) values.inPopulation = known(f !== undefined);
  if (f) {
    values.committed = f.outcome.committed;
    values.done = f.outcome.done;
    values.cancelled = f.outcome.cancelled;
    values.doneAt = known(f.outcome.doneAt);
    values.addedAfterStart = f.churn.addedAfterStart;
    values.addedAt = known(f.churn.addedAt);
    values.removedBeforeAsOf = f.churn.removedBeforeAsOf;
    values.removedAt = known(f.churn.removedAt);
    values.startedAt = f.times.startedAt;
    if (f.demandClass !== undefined) values.demandClass = known(f.demandClass);
    if (f.testingEntry) values.testingEntryAt = f.testingEntry;
    if (f.times.age) values.itemAge = f.times.age;
    if (f.times.cycleTime) values.cycleTime = f.times.cycleTime;
    if (f.times.leadTime) values.leadTime = f.times.leadTime;
  }
  return {
    sourceId: p.item.sourceId,
    historyState: p.historyState,
    reasonCode: input.reasonCodes[p.item.sourceId] ?? null,
    qualityState: p.qualityState,
    values,
  };
}

// Re-export the entry-point input/output types for callers (publication, R27.10).
export type { EvidenceInput, EvidenceOutput } from './types';
