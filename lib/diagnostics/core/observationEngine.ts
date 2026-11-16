/**
 * Observation_Engine (R24.1–R24.15) — `core/observationEngine.ts`.
 *
 * Turns the per-Work_Item calculator results, the Snapshot Measures, the
 * resolved Thresholds, the capability report and the Quality_Issues into the
 * ordered list of {@link Observation}s the Facilitator sees. The single entry
 * point {@link evaluateObservations} implements every rule of R24.1 (plus the
 * optional SCOPE_OVERLOAD rule of R24.2), the applicability sets of R24.3, the
 * one-match-per-rule and merge rules of R24.4/R24.5, the aggregate NEVER_STARTED
 * Observation of R24.6, the DATA_QUALITY mirroring of R24.7, the capability
 * gating of R24.8/R24.9, the per-item unknown suppression of R24.10, the
 * low-completeness suppression of R24.11, the attributes and Confidence of
 * R24.12/R24.13, and the ordering of R24.14/R24.15 (delegated to
 * `ordering.ts`). It also returns the per-rule {@link RuleResult}s R24.8/R24.10/
 * R24.11 require to be recorded for the Snapshot.
 *
 * Gate order (design "Observation engine, ordering and normalized excess"):
 *   1. completeness below the configured minimum → ONLY DATA_QUALITY
 *      Observations; every other rule records `unknown` (R24.11);
 *   2. a rule whose Capability is unsupported → rule `unknown`, no Observation,
 *      every independent rule still evaluated (R24.8);
 *   3. a rule whose Capability is partial → evaluated on the available Measure
 *      values with Confidence `low` and the missing-source Quality_Issue
 *      referenced (R24.9);
 *   4. a per-item input the rule needs is `unknown` → that item's rule result
 *      is `unknown` and no Observation is produced, EXCEPT REWORK still matches
 *      when a backward transition was classified (R24.10).
 *
 * Confidence (R24.13): an Observation's Confidence is the lowest among the
 * Measures and Work_Item histories it depends on, in the order
 * `normal` > `low` > `unknown`.
 *
 * Purity contract for everything under `lib/diagnostics/core` (R13.10, design D1):
 *   - no clock reads (`Date.now`, `new Date()` for "now"), no randomness;
 *   - no I/O (`fetch`, Prisma), no framework or connector imports;
 *   - no source-system vocabulary.
 * Every instant is UTC epoch milliseconds, supplied by the caller.
 *
 * NOTE ON TASK 8.1 (`ruleSet.ts` / `templates.ts`): those modules are being
 * built in parallel. Until they land this file depends only on a minimal import
 * surface — {@link RuleTextRenderer} and {@link ObservationContext.ruleVersions}
 * — matching design.md's RuleSet / renderTemplate contract (typed values only,
 * fixed numeric formatting, Rule_Version per rule). When `./ruleSet` and
 * `./templates` exist, the caller (task 8.15 `evaluateEvidence`) wires a
 * renderer backed by `renderTemplate(...)` and passes `ruleSet.rules` as
 * `ruleVersions`; no change to this engine's logic is needed. A built-in
 * fallback renderer keeps the engine runnable and testable in isolation.
 *
 * Example (synthetic data only):
 *   const { observations, ruleResults } = evaluateObservations(context);
 *   observations[0].rules;           // [{ id: 'CURRENTLY_BLOCKED', version }]
 *   observations[0].ranking;         // { primaryCategory, normalizedExcess, ... }
 */
import type { BlockingResult } from './calculator/blocking';
import type { CarryOverResult } from './calculator/carryOver';
import type { NeverStartedResult } from './calculator/neverStarted';
import type { ReworkResult } from './calculator/rework';
import type { StaleFlowResult } from './calculator/staleFlow';
import { normalizedExcess, orderObservations, primaryCategory } from './ordering';
import type {
  Capability,
  CapabilityReport,
  Confidence,
  EvidenceInterval,
  Observation,
  QualityIssue,
  QualityState,
  ResolvedThreshold,
  RuleId,
  RuleResult,
  Stage,
  SupportLevel,
  Threshold,
  Tri,
} from './types';
import { known, unknown } from './types';

// ---------------------------------------------------------------------------
// Minimal ruleSet / templates import surface (task 8.1 contract; see file note)
// ---------------------------------------------------------------------------

/**
 * The capability each rule depends on (R24.1 dependency column, R24.8/R24.9).
 * A rule records `unknown` when ANY of its capabilities is unsupported, and
 * Confidence `low` when any is partial. SCOPE_OVERLOAD and DATA_QUALITY are
 * special-cased in the engine; their entries are listed for completeness.
 */
export const RULE_CAPABILITIES: Readonly<Record<RuleId, readonly Capability[]>> = {
  CURRENTLY_BLOCKED: ['BLOCKING_HISTORY'],
  REPEATEDLY_BLOCKED: ['BLOCKING_HISTORY'],
  REWORK: ['STAGE_HISTORY'],
  TESTING_WAIT: ['STAGE_HISTORY'],
  AGEING_WIP: ['STAGE_HISTORY'],
  STALE_FLOW: ['STAGE_HISTORY', 'UPDATED_TIMESTAMP'],
  CARRY_OVER: ['ITERATION_HISTORY'],
  NEVER_STARTED: ['STAGE_HISTORY'],
  SCOPE_OVERLOAD: ['STAGE_HISTORY'],
  DATA_QUALITY: [],
} as const;

/**
 * Typed rendering input for one Observation's text. The real `templates.ts`
 * interpolates only typed values with fixed numeric formatting (R25.1–R25.3);
 * this engine passes the facts and lets the renderer format them, so the
 * engine never builds source-system or free-form prose.
 */
export interface RuleRenderInput {
  rule: RuleId;
  /** Work_Item key for context; display only, never used in logic. */
  itemKey?: string;
  /** Measure value backing the match, when the rule has one. */
  measureValue?: number;
  /** Applied Threshold, when the rule has one. */
  threshold?: Threshold;
  /** Count for aggregate rules (NEVER_STARTED count, SCOPE_OVERLOAD items). */
  count?: number;
  /** Remediation text for DATA_QUALITY, taken verbatim from the Quality_Issue. */
  remediation?: string;
}

/**
 * Renders factual Observation text from typed values (design `render`/
 * `renderTemplate` contract, R25.1–R25.3). The caller injects a renderer backed
 * by `templates.ts`; {@link defaultRuleTextRenderer} is a minimal, prohibited-
 * term-free fallback so the engine is runnable and testable in isolation.
 */
export type RuleTextRenderer = (input: RuleRenderInput) => string;

/**
 * Fixed-precision number formatting mirroring the templates contract (R25.3):
 * integers render without a fractional part, other values to one decimal place.
 * Used only by the fallback renderer; the real `templates.ts` owns formatting.
 */
function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/**
 * Minimal fallback renderer. Produces short, factual, blame-free sentences from
 * typed values only — no Work_Item titles, no person context, no source-system
 * vocabulary (R25). Replaced by the `templates.ts`-backed renderer in task 8.15.
 */
export const defaultRuleTextRenderer: RuleTextRenderer = (input) => {
  const t = input.threshold ? `${formatNumber(input.threshold.value)} ${input.threshold.unit}` : '';
  const v = input.measureValue !== undefined ? formatNumber(input.measureValue) : '';
  switch (input.rule) {
    case 'CURRENTLY_BLOCKED':
      return 'Work_Item is blocked at the evaluation time.';
    case 'REPEATEDLY_BLOCKED':
      return `Work_Item had ${v} blocking incidents, above the threshold of ${t}.`;
    case 'REWORK':
      return `Work_Item had ${v} backward transitions.`;
    case 'TESTING_WAIT':
      return `Work_Item has waited ${v} working days in testing, above ${t}.`;
    case 'AGEING_WIP':
      return `Work_Item has been active for ${v} working days, above ${t}.`;
    case 'STALE_FLOW':
      return `Work_Item has shown no flow for ${v} working days, above ${t}.`;
    case 'CARRY_OVER':
      return `Work_Item carried over from ${v} earlier iterations.`;
    case 'NEVER_STARTED':
      return `${formatNumber(input.count ?? 0)} Work_Items never started in this iteration.`;
    case 'SCOPE_OVERLOAD':
      return `Never-started share is ${v}, above ${t}.`;
    case 'DATA_QUALITY':
      return input.remediation ?? 'A data-quality issue affects this snapshot.';
    default:
      return '';
  }
};

// ---------------------------------------------------------------------------
// Per-item context consumed by the engine
// ---------------------------------------------------------------------------

/**
 * Everything the engine needs for one Iteration_Member, assembled by the
 * caller (task 8.15) from the As_Of_Reconstructor and the calculators. All
 * tri-state fields carry their own unknown reason; the engine never recomputes
 * them, so the Observations agree with the stored per-item results (R24.16).
 */
export interface ObservationItem {
  /** Work_Item source ID; the merge key and tie-break (R24.5, R24.14). */
  sourceId: string;
  /** Work_Item key for display-only rendering context (R25). */
  key: string;
  /** Source link for the Observation's `sourceLinks` (R24.12); null when none. */
  sourceLink: string | null;
  /** Whether the item has Full_History; a Confidence and suppression input (R24.13). */
  historyState: 'full' | 'partial';
  /** Item Quality_State, carried onto every Observation for the item (R24.12). */
  qualityState: QualityState;
  /** Flow Stage at the As_Of_Time, from the As_Of_Reconstructor (R24.3 gating). */
  asOfStage: Tri<Stage>;
  /** True iff the item is in the Iteration at the As_Of_Time (R24.3). */
  inIterationAtAsOf: boolean;
  /** True iff the item is in the terminal or cancelled set at the As_Of_Time (R24.3). */
  terminalOrCancelledAtAsOf: boolean;
  /** Blocking result (R18): drives CURRENTLY_BLOCKED and REPEATEDLY_BLOCKED. */
  blocking: BlockingResult;
  /** Rework result (R20): drives REWORK. */
  rework: ReworkResult;
  /** Stale-flow result (R19, R16): drives TESTING_WAIT, AGEING_WIP, STALE_FLOW. */
  staleFlow: StaleFlowResult;
  /** Carry-over result (R17): drives CARRY_OVER. */
  carryOver: CarryOverResult;
  /** Never-started result (R21): drives NEVER_STARTED. */
  neverStarted: NeverStartedResult;
}

/**
 * Snapshot-level context for the engine. The caller resolves the Thresholds,
 * runs the calculators, assembles the Quality_Issues and derives the capability
 * report before calling {@link evaluateObservations}.
 */
export interface ObservationContext {
  /** Every Iteration_Member's per-item context, in any order (R24.17 permutation-safe). */
  items: readonly ObservationItem[];
  /** As_Of_Time, UTC ms; attached to every Observation (R24.12). */
  asOf: number;
  /** Iteration start, UTC ms; the lower bound of blocking/rework evidence intervals. */
  iterationStart: number;
  /** Resolved Thresholds keyed by rule ID (R23.9); absent → the rule has none. */
  thresholds: readonly ResolvedThreshold[];
  /** Capability report, for the capability gates (R24.8, R24.9). */
  capabilities: CapabilityReport;
  /** Snapshot completeness ratio (unrounded) and the configured minimum (R24.11). */
  completenessRatio: number;
  minCompleteness: number;
  /** Every Quality_Issue for the Snapshot; mirrored to DATA_QUALITY Observations (R24.7). */
  qualityIssues: readonly QualityIssue[];
  /** Whether SCOPE_OVERLOAD is enabled in the Team_Configuration (R24.2). */
  scopeOverloadEnabled: boolean;
  /** Rule_Version per rule, from the frozen RuleSet (R24.5, R24.12). */
  ruleVersions: Partial<Record<RuleId, string>>;
  /** Text renderer; defaults to {@link defaultRuleTextRenderer} (task 8.1 contract). */
  renderText?: RuleTextRenderer;
}

/** The engine's output: ordered Observations plus the per-rule results (R24.8–R24.11). */
export interface ObservationEvaluation {
  observations: Observation[];
  ruleResults: RuleResult[];
}

// ---------------------------------------------------------------------------
// Capability helpers (R24.8, R24.9)
// ---------------------------------------------------------------------------

/** Support level of a Capability in the report; defaults supported when absent. */
function supportLevel(report: CapabilityReport, capability: Capability): SupportLevel {
  return report.entries.find((e) => e.capability === capability)?.level ?? 'supported';
}

/** Worst support level across a rule's capabilities: unsupported < partial < supported. */
function ruleSupport(report: CapabilityReport, rule: RuleId): SupportLevel {
  const caps = RULE_CAPABILITIES[rule];
  let level: SupportLevel = 'supported';
  for (const cap of caps) {
    const l = supportLevel(report, cap);
    if (l === 'unsupported') return 'unsupported';
    if (l === 'partial') level = 'partial';
  }
  return level;
}

/** Quality_Issue codes naming a capability a rule depends on (R24.9 reference). */
function missingSourceIssueCodes(
  issues: readonly QualityIssue[],
  rule: RuleId,
): string[] {
  const caps = new Set(RULE_CAPABILITIES[rule]);
  return issues
    .filter((i) => i.affectedCapabilities.some((c) => caps.has(c)))
    .map((i) => i.code);
}

// ---------------------------------------------------------------------------
// Confidence helpers (R24.13)
// ---------------------------------------------------------------------------

/** Confidence precedence, best first: `normal` > `low` > `unknown` (R24.13). */
const CONFIDENCE_PRECEDENCE: readonly Confidence[] = ['normal', 'low', 'unknown'];

/** The lower (worse) of two Confidences (R24.13). */
function lowerConfidence(a: Confidence, b: Confidence): Confidence {
  return CONFIDENCE_PRECEDENCE.indexOf(a) >= CONFIDENCE_PRECEDENCE.indexOf(b) ? a : b;
}

/** The lowest Confidence across a list; `normal` for an empty list (R24.13). */
function lowestConfidence(values: readonly Confidence[]): Confidence {
  return values.reduce<Confidence>((acc, c) => lowerConfidence(acc, c), 'normal');
}

/** History state as a Confidence input: partial history floors Confidence at `low` (R24.13). */
function historyConfidence(historyState: 'full' | 'partial'): Confidence {
  return historyState === 'full' ? 'normal' : 'low';
}

/** Capability support as a Confidence input: partial → `low`, unsupported → `unknown`. */
function capabilityConfidence(level: SupportLevel): Confidence {
  if (level === 'unsupported') return 'unknown';
  if (level === 'partial') return 'low';
  return 'normal';
}

// ---------------------------------------------------------------------------
// Threshold lookup
// ---------------------------------------------------------------------------

/** Resolved Threshold for a rule as a plain {@link Threshold}, or `'not_applicable'`. */
function thresholdFor(
  thresholds: readonly ResolvedThreshold[],
  rule: RuleId,
): Threshold | 'not_applicable' {
  const resolved = thresholds.find((t) => t.ruleId === rule);
  if (!resolved) return 'not_applicable';
  return { value: resolved.value, unit: resolved.unit, source: resolved.source };
}

// ---------------------------------------------------------------------------
// A raw, pre-merge match emitted by one rule for one item
// ---------------------------------------------------------------------------

/**
 * One rule match before merging (R24.4). The engine collects these per item,
 * then groups by `(workItemSourceId, interval.start, interval.end)` and merges
 * same-interval matches into one Observation (R24.5).
 */
interface RawMatch {
  rule: RuleId;
  /** Rule_Version resolved at emit time (R24.5, R24.12). */
  version: string;
  workItemSourceId: string;
  flowEventIds: string[];
  interval: EvidenceInterval;
  /** The rule's backing Measure value (for the Observation and ranking). */
  measureValue: Tri<number> | null;
  threshold: Threshold | 'not_applicable';
  /** The rule's primary Measure value, used for excess when no positive Threshold. */
  primaryValue: number;
  confidence: Confidence;
  qualityState: QualityState;
  qualityIssueCodes: string[];
  sourceLinks: string[];
  text: string;
  itemKey: string;
  /** Aggregate NEVER_STARTED only: the member source IDs in ascending order (R24.6). */
  aggregateSourceIds?: string[];
}

// ---------------------------------------------------------------------------
// Rule result accumulation (R24.8, R24.10, R24.11)
// ---------------------------------------------------------------------------

/** Records a per-item (or Snapshot-level) rule result for the output (R24.8–R24.11). */
function pushResult(
  results: RuleResult[],
  ruleId: RuleId,
  workItemSourceId: string | null,
  result: Tri<boolean>,
): void {
  results.push({ ruleId, workItemSourceId, result });
}

// ---------------------------------------------------------------------------
// Applicability (R24.3)
// ---------------------------------------------------------------------------

/**
 * True when a per-item rule applies to this item (R24.3):
 * - "open-in-iteration" rules (CURRENTLY_BLOCKED, TESTING_WAIT, AGEING_WIP,
 *   STALE_FLOW, NEVER_STARTED) apply only to members in the Iteration at the
 *   As_Of_Time and in neither the terminal nor the cancelled set then;
 * - "all-members" rules (REPEATEDLY_BLOCKED, REWORK, CARRY_OVER) apply to every
 *   Iteration_Member.
 */
function appliesToItem(rule: RuleId, item: ObservationItem): boolean {
  const openOnly =
    rule === 'CURRENTLY_BLOCKED' ||
    rule === 'TESTING_WAIT' ||
    rule === 'AGEING_WIP' ||
    rule === 'STALE_FLOW' ||
    rule === 'NEVER_STARTED';
  if (openOnly) return item.inIterationAtAsOf && !item.terminalOrCancelledAtAsOf;
  return true;
}

// ---------------------------------------------------------------------------
// Entry point (R24.1–R24.15)
// ---------------------------------------------------------------------------

/**
 * Evaluates every Observation rule and returns the ordered Observations and the
 * per-rule results (R24.1–R24.15).
 *
 * Processing order mirrors the design's gate order:
 * 1. **Low completeness (R24.11):** when `completenessRatio` is strictly below
 *    `minCompleteness`, only DATA_QUALITY Observations are produced and every
 *    other rule records a single Snapshot-level `unknown` result.
 * 2. **Per-item rules (R24.1, R24.3, R24.8–R24.10, R24.13):** for each item and
 *    each applicable rule, the capability gate decides unsupported → `unknown`
 *    (no Observation), partial → evaluate with Confidence `low` and reference
 *    the missing-source Quality_Issue; then the per-item unknown inputs decide
 *    `unknown` (no Observation), with REWORK's backward-transition exception.
 * 3. **Aggregate NEVER_STARTED (R24.6):** one Observation for the Iteration when
 *    at least one in-scope item has never started `true`, listing the count and
 *    the items in ascending source ID order.
 * 4. **SCOPE_OVERLOAD (R24.2):** when enabled, one Iteration-level Observation
 *    comparing never-started share to the Threshold; a zero denominator →
 *    `unknown`, no Observation.
 * 5. **DATA_QUALITY (R24.7):** one Observation per Quality_Issue, carrying its
 *    remediation text; these count toward no team-pattern total.
 * 6. **Merge (R24.5)** same-item, same-interval matches, then **order (R24.14)**
 *    through `ordering.ts`.
 */
export function evaluateObservations(context: ObservationContext): ObservationEvaluation {
  const {
    items,
    asOf,
    iterationStart,
    thresholds,
    capabilities,
    completenessRatio,
    minCompleteness,
    qualityIssues,
    scopeOverloadEnabled,
    ruleVersions,
  } = context;
  const render = context.renderText ?? defaultRuleTextRenderer;

  const ruleResults: RuleResult[] = [];
  const matches: RawMatch[] = [];

  // Version lookup for a rule; empty string when the RuleSet omits it.
  const versionOf = (rule: RuleId): string => ruleVersions[rule] ?? '';

  // --- Gate 1: low completeness suppresses every pattern rule (R24.11) -------
  const lowCompleteness = completenessRatio < minCompleteness;

  // The per-item pattern rules, in category order (used for suppression and iteration).
  const PER_ITEM_RULES: readonly RuleId[] = [
    'CURRENTLY_BLOCKED',
    'REPEATEDLY_BLOCKED',
    'REWORK',
    'TESTING_WAIT',
    'AGEING_WIP',
    'STALE_FLOW',
    'CARRY_OVER',
    'NEVER_STARTED',
  ];

  if (lowCompleteness) {
    // R24.11: record every non-DATA_QUALITY rule as a single Snapshot-level
    // `unknown`, generate no pattern Observation, and fall through to the
    // DATA_QUALITY mirroring below.
    for (const rule of PER_ITEM_RULES) {
      pushResult(ruleResults, rule, null, unknown('BELOW_MIN_COMPLETENESS'));
    }
    if (scopeOverloadEnabled) {
      pushResult(ruleResults, 'SCOPE_OVERLOAD', null, unknown('BELOW_MIN_COMPLETENESS'));
    }
  } else {
    // --- Gate 2: per-item rules (R24.1, R24.3, R24.8–R24.10, R24.13) ---------
    for (const item of items) {
      evaluatePerItemRules(item, {
        asOf,
        iterationStart,
        thresholds,
        capabilities,
        qualityIssues,
        versionOf,
        render,
        matches,
        ruleResults,
      });
    }

    // --- Gate 3: aggregate NEVER_STARTED Observation (R24.6) -----------------
    appendNeverStartedAggregate(items, {
      asOf,
      capabilities,
      versionOf,
      render,
      matches,
      ruleResults,
    });

    // --- Gate 4: SCOPE_OVERLOAD, when enabled (R24.2) ------------------------
    if (scopeOverloadEnabled) {
      appendScopeOverload(items, {
        asOf,
        iterationStart,
        thresholds,
        capabilities,
        versionOf,
        render,
        matches,
        ruleResults,
      });
    }
  }

  // --- Gate 5: DATA_QUALITY mirrors Quality_Issues (R24.7) -------------------
  const dataQualityObservations = buildDataQualityObservations(
    qualityIssues,
    asOf,
    versionOf('DATA_QUALITY'),
    render,
  );
  // DATA_QUALITY always records a Snapshot-level boolean result: known(true)
  // when at least one Quality_Issue exists, known(false) otherwise (R24.1).
  pushResult(ruleResults, 'DATA_QUALITY', null, known(qualityIssues.length > 0));

  // --- Gate 6: merge same-item/same-interval matches then order (R24.5, R24.14)
  const merged = mergeMatches(matches, { asOf });
  const all = [...merged, ...dataQualityObservations];

  return { observations: orderObservations(all), ruleResults };
}

// ---------------------------------------------------------------------------
// Per-item rule evaluation (R24.1, R24.3, R24.8–R24.10, R24.13)
// ---------------------------------------------------------------------------

interface PerItemDeps {
  asOf: number;
  iterationStart: number;
  thresholds: readonly ResolvedThreshold[];
  capabilities: CapabilityReport;
  qualityIssues: readonly QualityIssue[];
  versionOf: (rule: RuleId) => string;
  render: RuleTextRenderer;
  matches: RawMatch[];
  ruleResults: RuleResult[];
}

/**
 * Evaluates every per-item pattern rule for one Iteration_Member, pushing a
 * {@link RawMatch} for each match and a {@link RuleResult} for each applicable
 * rule. Applies the capability gate (R24.8/R24.9) before the per-item unknown
 * gate (R24.10) so an unsupported capability never produces a match.
 */
function evaluatePerItemRules(item: ObservationItem, deps: PerItemDeps): void {
  const { asOf, iterationStart, thresholds, capabilities, qualityIssues } = deps;

  // Evidence window lower bound for interval starts that have no supporting event.
  const windowStart = iterationStart;

  // Helper: a rule's capability support and the Confidence floor it implies.
  const supportAndFloor = (
    rule: RuleId,
  ): { support: SupportLevel; capConfidence: Confidence; issueCodes: string[] } => {
    const support = ruleSupport(capabilities, rule);
    return {
      support,
      capConfidence: capabilityConfidence(support),
      issueCodes: support === 'partial' ? missingSourceIssueCodes(qualityIssues, rule) : [],
    };
  };

  // Helper: emit a RawMatch with the shared per-item attributes (R24.12, R24.13).
  const emit = (
    rule: RuleId,
    opts: {
      flowEventIds: string[];
      interval: EvidenceInterval;
      measureValue: Tri<number> | null;
      threshold: Threshold | 'not_applicable';
      primaryValue: number;
      confidences: Confidence[];
      issueCodes: string[];
      text: string;
    },
  ): void => {
    deps.matches.push({
      rule,
      version: deps.versionOf(rule),
      workItemSourceId: item.sourceId,
      flowEventIds: opts.flowEventIds,
      interval: opts.interval,
      measureValue: opts.measureValue,
      threshold: opts.threshold,
      primaryValue: opts.primaryValue,
      confidence: lowestConfidence(opts.confidences),
      qualityState: item.qualityState,
      qualityIssueCodes: opts.issueCodes,
      sourceLinks: item.sourceLink ? [item.sourceLink] : [],
      text: opts.text,
      itemKey: item.key,
    });
  };

  // Each rule: check applicability (R24.3), capability gate (R24.8/R24.9), then
  // the per-item input gate (R24.10), then emit a match on a positive trigger.
  for (const rule of [
    'CURRENTLY_BLOCKED',
    'REPEATEDLY_BLOCKED',
    'REWORK',
    'TESTING_WAIT',
    'AGEING_WIP',
    'STALE_FLOW',
    'CARRY_OVER',
  ] as const) {
    if (!appliesToItem(rule, item)) continue;

    const { support, capConfidence, issueCodes } = supportAndFloor(rule);

    // R24.8: unsupported capability → rule `unknown`, no Observation.
    if (support === 'unsupported') {
      pushResult(deps.ruleResults, rule, item.sourceId, unknown('CAPABILITY_UNSUPPORTED'));
      continue;
    }

    const baseConfidences: Confidence[] = [historyConfidence(item.historyState), capConfidence];

    switch (rule) {
      case 'CURRENTLY_BLOCKED': {
        const blocked = item.blocking.currentlyBlocked;
        if (!blocked.known) {
          pushResult(deps.ruleResults, rule, item.sourceId, blocked);
          break;
        }
        pushResult(deps.ruleResults, rule, item.sourceId, known(blocked.value));
        if (!blocked.value) break;
        // Ongoing incident: interval from earliest ongoing incident start to As_Of_Time.
        const incidents = item.blocking.incidents.known ? item.blocking.incidents.value : [];
        const ongoing = incidents.filter((i) => i.ongoing);
        const start = ongoing.length > 0 ? Math.min(...ongoing.map((i) => i.start)) : windowStart;
        const durationMs = asOf - start;
        emit(rule, {
          flowEventIds: [],
          interval: { start, end: asOf },
          measureValue: null,
          threshold: 'not_applicable',
          // Primary value for excess: ongoing incident duration (R24.14 step 2).
          primaryValue: durationMs,
          confidences: [...baseConfidences, item.blocking.confidence],
          issueCodes,
          text: deps.render({ rule, itemKey: item.key }),
        });
        break;
      }

      case 'REPEATEDLY_BLOCKED': {
        const count = item.blocking.incidentCount;
        if (!count.known) {
          pushResult(deps.ruleResults, rule, item.sourceId, count);
          break;
        }
        const threshold = thresholdFor(thresholds, rule);
        const value = count.value;
        const matched = threshold !== 'not_applicable' && value > threshold.value;
        pushResult(deps.ruleResults, rule, item.sourceId, known(matched));
        if (!matched) break;
        const incidents = item.blocking.incidents.known ? item.blocking.incidents.value : [];
        const start = incidents.length > 0 ? Math.min(...incidents.map((i) => i.start)) : windowStart;
        const end = incidents.length > 0 ? Math.max(...incidents.map((i) => i.end)) : asOf;
        emit(rule, {
          flowEventIds: [],
          interval: { start, end },
          measureValue: known(value),
          threshold,
          primaryValue: value,
          confidences: [...baseConfidences, item.blocking.confidence],
          issueCodes,
          // `threshold` is narrowed to `Threshold` after the match guard above.
          text: deps.render({ rule, itemKey: item.key, measureValue: value, threshold }),
        });
        break;
      }

      case 'REWORK': {
        const rework = item.rework;
        // R24.10 exception: REWORK still matches when at least one backward
        // transition was classified, even if the exact count is `unknown`.
        const matched = rework.lowerBound > 0;
        let resultValue: Tri<boolean>;
        if (rework.count.known) resultValue = known(rework.count.value > 0);
        else if (matched) resultValue = known(true); // backward transition seen despite unknown count
        else resultValue = unknown(rework.count.reason);
        pushResult(deps.ruleResults, rule, item.sourceId, resultValue);
        if (!matched) break;
        const value = rework.count.known ? rework.count.value : rework.lowerBound;
        const eventIds = rework.transitions.map((t) => t.flowEventId);
        emit(rule, {
          flowEventIds: eventIds,
          // Evidence interval from Iteration start to As_Of_Time (ongoing scan window).
          interval: { start: windowStart, end: asOf },
          measureValue: known(value),
          threshold: thresholdFor(thresholds, rule),
          // Primary value for excess: backward-transition count (R24.14 step 2).
          primaryValue: value,
          // An unknown exact count lowers Confidence to `low` (R24.13).
          confidences: [...baseConfidences, rework.count.known ? 'normal' : 'low'],
          issueCodes,
          text: deps.render({ rule, itemKey: item.key, measureValue: value }),
        });
        break;
      }

      case 'TESTING_WAIT':
      case 'AGEING_WIP': {
        const wantStage: Stage = rule === 'TESTING_WAIT' ? 'testing' : 'active';
        const age = item.staleFlow.statusAgeWorkingDays;
        const stage = item.asOfStage;
        if (!stage.known) {
          pushResult(deps.ruleResults, rule, item.sourceId, unknown(stage.reason));
          break;
        }
        if (!age.known) {
          // Unknown status age → rule result `unknown`, no match (R24.10).
          pushResult(deps.ruleResults, rule, item.sourceId, unknown(age.reason));
          break;
        }
        if (stage.value !== wantStage) {
          // Not in the rule's Stage: not a match, result known-false.
          pushResult(deps.ruleResults, rule, item.sourceId, known(false));
          break;
        }
        const threshold = thresholdFor(thresholds, rule);
        const matched = threshold !== 'not_applicable' && age.value > threshold.value;
        pushResult(deps.ruleResults, rule, item.sourceId, known(matched));
        if (!matched) break;
        emit(rule, {
          flowEventIds: [],
          interval: { start: windowStart, end: asOf },
          measureValue: known(age.value),
          threshold,
          primaryValue: age.value,
          confidences: baseConfidences,
          issueCodes,
          text: deps.render({ rule, itemKey: item.key, measureValue: age.value, threshold }),
        });
        break;
      }

      case 'STALE_FLOW': {
        const stage = item.asOfStage;
        const update = item.staleFlow.daysSinceLastUpdate;
        const flow = item.staleFlow.daysSinceLastFlowEvent;
        if (!stage.known) {
          pushResult(deps.ruleResults, rule, item.sourceId, unknown(stage.reason));
          break;
        }
        if (stage.value !== 'active' || update === null || flow === null) {
          // Not active, or not in the stale-flow sample → known-false.
          pushResult(deps.ruleResults, rule, item.sourceId, known(false));
          break;
        }
        if (!update.known) {
          pushResult(deps.ruleResults, rule, item.sourceId, unknown(update.reason));
          break;
        }
        if (!flow.known) {
          pushResult(deps.ruleResults, rule, item.sourceId, unknown(flow.reason));
          break;
        }
        // Two Thresholds: stale-update and stale-flow both share the STALE_FLOW
        // resolved record here (V1 uses one record); the flow Threshold drives
        // the overshoot shown. Both must be exceeded (R24.1 STALE_FLOW).
        const threshold = thresholdFor(thresholds, rule);
        const limit = threshold === 'not_applicable' ? 0 : threshold.value;
        const matched = threshold !== 'not_applicable' && update.value > limit && flow.value > limit;
        pushResult(deps.ruleResults, rule, item.sourceId, known(matched));
        if (!matched) break;
        emit(rule, {
          flowEventIds: [],
          interval: { start: windowStart, end: asOf },
          measureValue: known(flow.value),
          threshold,
          primaryValue: flow.value,
          confidences: baseConfidences,
          issueCodes,
          text: deps.render({ rule, itemKey: item.key, measureValue: flow.value, threshold }),
        });
        break;
      }

      case 'CARRY_OVER': {
        const carry = item.carryOver.value;
        if (!carry.known) {
          pushResult(deps.ruleResults, rule, item.sourceId, carry);
          break;
        }
        pushResult(deps.ruleResults, rule, item.sourceId, known(carry.value));
        if (!carry.value) break;
        const count = item.carryOver.count ?? 1;
        // Carry-over count `partial` quality lowers Confidence to `low` (R24.13).
        const countConfidence: Confidence = item.carryOver.countQuality === 'partial' ? 'low' : 'normal';
        emit(rule, {
          flowEventIds: [],
          interval: { start: windowStart, end: asOf },
          measureValue: known(count),
          threshold: thresholdFor(thresholds, rule),
          // Primary value for excess: earlier-Iteration count (R24.14 step 2).
          primaryValue: count,
          confidences: [...baseConfidences, countConfidence],
          issueCodes,
          text: deps.render({ rule, itemKey: item.key, measureValue: count }),
        });
        break;
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Aggregate NEVER_STARTED Observation (R24.6)
// ---------------------------------------------------------------------------

interface AggregateDeps {
  asOf: number;
  capabilities: CapabilityReport;
  versionOf: (rule: RuleId) => string;
  render: RuleTextRenderer;
  matches: RawMatch[];
  ruleResults: RuleResult[];
}

/**
 * Appends the single aggregate NEVER_STARTED Observation for the Iteration
 * (R24.6) when at least one in-scope item has never started `true`, listing the
 * count and the items in ascending source ID order. Also records the per-item
 * NEVER_STARTED rule results (R24.8, R24.10): unsupported capability →
 * `unknown`; unknown value → `unknown`, no contribution to the aggregate.
 */
function appendNeverStartedAggregate(
  items: readonly ObservationItem[],
  deps: AggregateDeps,
): void {
  const support = ruleSupport(deps.capabilities, 'NEVER_STARTED');

  const startedIds: string[] = [];
  const confidences: Confidence[] = [];
  let qualityState: QualityState = 'complete';

  for (const item of items) {
    if (!appliesToItem('NEVER_STARTED', item)) continue;

    if (support === 'unsupported') {
      // R24.8: unsupported capability → rule `unknown` per item, no Observation.
      pushResult(deps.ruleResults, 'NEVER_STARTED', item.sourceId, unknown('CAPABILITY_UNSUPPORTED'));
      continue;
    }

    const ns = item.neverStarted.neverStarted;
    if (!ns.known) {
      // R24.10: unknown value → `unknown`, item excluded from the aggregate.
      pushResult(deps.ruleResults, 'NEVER_STARTED', item.sourceId, ns);
      continue;
    }
    pushResult(deps.ruleResults, 'NEVER_STARTED', item.sourceId, known(ns.value));
    if (ns.value) {
      startedIds.push(item.sourceId);
      confidences.push(historyConfidence(item.historyState), capabilityConfidence(support));
      qualityState = worstQuality(qualityState, item.qualityState);
    }
  }

  if (startedIds.length === 0) return;

  // Ascending source ID order (R24.6), by code point via default string sort of
  // identical length is not guaranteed; use explicit code-point comparison.
  const sortedIds = [...startedIds].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const sourceLinks = items
    .filter((i) => sortedIds.includes(i.sourceId) && i.sourceLink)
    .map((i) => i.sourceLink as string);

  deps.matches.push({
    rule: 'NEVER_STARTED',
    version: deps.versionOf('NEVER_STARTED'),
    // Aggregate Observation: no single Work_Item (R24.6).
    workItemSourceId: AGGREGATE_KEY,
    flowEventIds: [],
    interval: { start: deps.asOf, end: deps.asOf },
    measureValue: known(sortedIds.length),
    threshold: 'not_applicable',
    // Primary value for excess: never-started count (R24.14 step 2).
    primaryValue: sortedIds.length,
    confidence: lowestConfidence(confidences),
    qualityState,
    qualityIssueCodes: [],
    sourceLinks,
    text: deps.render({ rule: 'NEVER_STARTED', count: sortedIds.length }),
    itemKey: '',
    // Carried through to the Observation for the aggregate id list and tie-break.
    aggregateSourceIds: sortedIds,
  });
}

// ---------------------------------------------------------------------------
// SCOPE_OVERLOAD Observation (R24.2)
// ---------------------------------------------------------------------------

interface ScopeOverloadDeps {
  asOf: number;
  iterationStart: number;
  thresholds: readonly ResolvedThreshold[];
  capabilities: CapabilityReport;
  versionOf: (rule: RuleId) => string;
  render: RuleTextRenderer;
  matches: RawMatch[];
  ruleResults: RuleResult[];
}

/**
 * Appends the Iteration-level SCOPE_OVERLOAD Observation when enabled (R24.2):
 * never-started count divided by unfinished count, matched when the ratio
 * exceeds the Threshold. Unfinished = members in the Iteration at the As_Of_Time
 * and in neither the terminal nor the cancelled set. A zero denominator →
 * `unknown`, no Observation. An unsupported STAGE_HISTORY capability →
 * `unknown`, no Observation (R24.8).
 */
function appendScopeOverload(items: readonly ObservationItem[], deps: ScopeOverloadDeps): void {
  const support = ruleSupport(deps.capabilities, 'SCOPE_OVERLOAD');
  if (support === 'unsupported') {
    pushResult(deps.ruleResults, 'SCOPE_OVERLOAD', null, unknown('CAPABILITY_UNSUPPORTED'));
    return;
  }

  // Unfinished Work_Items (R24.2): in-Iteration-at-As_Of and not terminal/cancelled.
  const unfinished = items.filter(
    (i) => i.inIterationAtAsOf && !i.terminalOrCancelledAtAsOf,
  );
  const denominator = unfinished.length;

  // Zero denominator → unknown, no Observation (R24.2).
  if (denominator === 0) {
    pushResult(deps.ruleResults, 'SCOPE_OVERLOAD', null, unknown('ZERO_DENOMINATOR'));
    return;
  }

  // Never-started count among the unfinished items; an unknown never-started
  // value propagates to an `unknown` result (R24.10 analogue for the aggregate).
  const confidences: Confidence[] = [capabilityConfidence(support)];
  let neverStartedCount = 0;
  for (const item of unfinished) {
    const ns = item.neverStarted.neverStarted;
    if (!ns.known) {
      pushResult(deps.ruleResults, 'SCOPE_OVERLOAD', null, ns);
      return;
    }
    if (ns.value) neverStartedCount += 1;
    confidences.push(historyConfidence(item.historyState));
  }

  const ratio = neverStartedCount / denominator;
  const threshold = thresholdFor(deps.thresholds, 'SCOPE_OVERLOAD');
  const matched = threshold !== 'not_applicable' && ratio > threshold.value;
  pushResult(deps.ruleResults, 'SCOPE_OVERLOAD', null, known(matched));
  if (!matched) return;

  deps.matches.push({
    rule: 'SCOPE_OVERLOAD',
    version: deps.versionOf('SCOPE_OVERLOAD'),
    workItemSourceId: ITERATION_KEY,
    flowEventIds: [],
    interval: { start: deps.iterationStart, end: deps.asOf },
    measureValue: known(ratio),
    threshold,
    primaryValue: ratio,
    confidence: lowestConfidence(confidences),
    qualityState: 'complete',
    qualityIssueCodes: [],
    sourceLinks: [],
    text: deps.render({
      rule: 'SCOPE_OVERLOAD',
      measureValue: ratio,
      // `threshold` is narrowed to `Threshold` after the match guard above.
      threshold,
    }),
    itemKey: '',
  });
}

// ---------------------------------------------------------------------------
// DATA_QUALITY Observations (R24.7)
// ---------------------------------------------------------------------------

/**
 * Builds one DATA_QUALITY Observation per Quality_Issue (R24.7), each carrying
 * the issue's remediation text as a configuration action for the Facilitator.
 * These carry no interval, no Measure and no Threshold, reference their own
 * Quality_Issue code, and — because they are built directly here — never merge
 * with pattern Observations. Their tie-break is the rule ID followed by the
 * Quality_Issue code (design), so the order among them is deterministic.
 */
function buildDataQualityObservations(
  issues: readonly QualityIssue[],
  asOf: number,
  version: string,
  render: RuleTextRenderer,
): Observation[] {
  return issues.map((issue) => {
    const tieBreak = `DATA_QUALITY\u0000${issue.code}`;
    return {
      rules: [{ id: 'DATA_QUALITY', version }],
      workItemSourceId: null,
      flowEventIds: [],
      interval: null,
      measureValue: null,
      threshold: 'not_applicable',
      asOf,
      sourceLinks: [],
      // The issue's own Quality_State is not modelled here; a DATA_QUALITY
      // Observation reports `degraded` as the baseline Snapshot effect.
      qualityState: issue.severity === 'error' ? 'invalid' : 'degraded',
      confidence: 'normal',
      qualityIssueCodes: [issue.code],
      remediation: issue.remediation,
      text: render({ rule: 'DATA_QUALITY', remediation: issue.remediation }),
      ranking: {
        primaryCategory: 'DATA_QUALITY',
        normalizedExcess: 0,
        confidence: 'normal',
        tieBreak,
      },
    } satisfies Observation;
  });
}

// ---------------------------------------------------------------------------
// Merge (R24.5) and Observation assembly (R24.12, R24.14)
// ---------------------------------------------------------------------------

/** Sentinel source IDs for non-item Observations (never a real Work_Item ID). */
const AGGREGATE_KEY = '\u0000aggregate';
const ITERATION_KEY = '\u0000iteration';

/** Quality_State precedence, worst first (R15.12), reused for merged items. */
const QUALITY_ORDER: readonly QualityState[] = ['invalid', 'partial', 'degraded', 'complete'];

/** The worse (higher-precedence) of two Quality_States (R15.12). */
function worstQuality(a: QualityState, b: QualityState): QualityState {
  return QUALITY_ORDER.indexOf(a) <= QUALITY_ORDER.indexOf(b) ? a : b;
}

/**
 * Merges same-item, same-interval {@link RawMatch}es into one Observation each
 * (R24.4, R24.5), then builds the full Observation with its ranking factors
 * (R24.12, R24.14). Two matches merge when their `workItemSourceId` and their
 * interval start and end are equal at millisecond precision (R24.5). The merged
 * Observation lists every matching rule ID and Rule_Version sorted by category
 * rank, and takes the lowest Confidence and worst Quality_State across the
 * merged matches (R24.13).
 */
function mergeMatches(matches: readonly RawMatch[], ctx: { asOf: number }): Observation[] {
  // Group by (workItemSourceId, interval.start, interval.end).
  const groups = new Map<string, RawMatch[]>();
  for (const m of matches) {
    const key = `${m.workItemSourceId}\u0000${m.interval.start}\u0000${m.interval.end}`;
    const bucket = groups.get(key);
    if (bucket) bucket.push(m);
    else groups.set(key, [m]);
  }

  const observations: Observation[] = [];
  for (const bucket of groups.values()) {
    observations.push(buildMergedObservation(bucket, ctx.asOf));
  }
  return observations;
}

/** Category rank of a rule, for sorting a merged Observation's rule list (R24.5). */
function ruleRankForSort(rule: RuleId): number {
  const order: readonly RuleId[] = [
    'CURRENTLY_BLOCKED',
    'REPEATEDLY_BLOCKED',
    'REWORK',
    'TESTING_WAIT',
    'AGEING_WIP',
    'STALE_FLOW',
    'CARRY_OVER',
    'NEVER_STARTED',
    'SCOPE_OVERLOAD',
    'DATA_QUALITY',
  ];
  const i = order.indexOf(rule);
  return i === -1 ? order.length : i;
}

/** Builds one Observation from a group of merged matches (R24.5, R24.12, R24.14). */
function buildMergedObservation(bucket: RawMatch[], asOf: number): Observation {
  // Rule list sorted by category rank (R24.5), with Rule_Versions.
  const rulesSorted = [...bucket].sort((a, b) => ruleRankForSort(a.rule) - ruleRankForSort(b.rule));
  const rules = rulesSorted.map((m) => ({ id: m.rule, version: m.version }));

  // The primary (highest-ranked) match drives the ranking factors (R24.14).
  const primaryMatch = rulesSorted[0] as RawMatch;
  const primary = primaryCategory(rules);

  // Merge attributes across the bucket (R24.12, R24.13).
  const flowEventIds = dedupeSorted(bucket.flatMap((m) => m.flowEventIds));
  const sourceLinks = dedupeSorted(bucket.flatMap((m) => m.sourceLinks));
  const qualityIssueCodes = dedupeSorted(bucket.flatMap((m) => m.qualityIssueCodes));
  const confidence = lowestConfidence(bucket.map((m) => m.confidence));
  const qualityState = bucket
    .map((m) => m.qualityState)
    .reduce((acc, q) => worstQuality(acc, q), 'complete' as QualityState);

  const interval = primaryMatch.interval;

  // The ranking uses the primary rule's Measure value, Threshold and primary
  // value (R24.14 step 2). The tie-break is the item source ID, or for the
  // aggregate / Iteration Observation the rule ID followed by any Quality_Issue
  // code (design).
  const excess = normalizedExcess(primaryMatch.measureValue, primaryMatch.threshold, primaryMatch.primaryValue);
  const tieBreak = tieBreakFor(primaryMatch, qualityIssueCodes);

  // Aggregate / Iteration Observations carry no single workItemSourceId.
  const isAggregate = primaryMatch.workItemSourceId === AGGREGATE_KEY;
  const isIteration = primaryMatch.workItemSourceId === ITERATION_KEY;
  const workItemSourceId = isAggregate || isIteration ? null : primaryMatch.workItemSourceId;

  const observation: Observation = {
    rules,
    workItemSourceId,
    flowEventIds,
    interval,
    measureValue: primaryMatch.measureValue,
    threshold: primaryMatch.threshold,
    asOf,
    sourceLinks,
    qualityState,
    confidence,
    qualityIssueCodes,
    text: primaryMatch.text,
    ranking: {
      primaryCategory: primary,
      normalizedExcess: excess,
      confidence,
      tieBreak,
    },
  };

  // Aggregate NEVER_STARTED lists its items in ascending source ID order (R24.6).
  if (primaryMatch.aggregateSourceIds) {
    observation.workItemSourceIds = primaryMatch.aggregateSourceIds;
  }

  return observation;
}

/** Tie-break key for ordering (R24.14 step 4 / design). */
function tieBreakFor(match: RawMatch, qualityIssueCodes: readonly string[]): string {
  if (match.workItemSourceId === AGGREGATE_KEY || match.workItemSourceId === ITERATION_KEY) {
    // Aggregate / Iteration / Snapshot: rule ID followed by Quality_Issue code.
    return `${match.rule}\u0000${qualityIssueCodes.join(',')}`;
  }
  // Item-level: the Work_Item source ID.
  return match.workItemSourceId;
}

/** Sorts a string list ascending by code point and removes duplicates. */
function dedupeSorted(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
