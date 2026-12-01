/**
 * Observation templates — `core/templates.ts` (R25.1, R25.2, R25.3).
 *
 * Renders Observation text by interpolating ONLY typed values into a template.
 * A template is a string with `{name}` placeholders; each placeholder resolves
 * to a {@link TemplateValue} — a number with a unit, a canonical Stage label, a
 * Threshold_Source label, or a Work_Item count. There is no path by which free
 * text from the source system (titles, keys, status names, Iteration names,
 * goals, comments) can reach the rendered text (R25.3): the renderer accepts
 * only the typed union, and any placeholder without a typed value is an error.
 *
 * Numeric formatting is DETERMINISTIC and FIXED (R25.2): integers render with
 * no decimals, non-integers with exactly one decimal place, half-away-from-zero
 * rounding, independent of locale. Units are drawn from a fixed closed set.
 *
 * Purity contract for everything under `lib/diagnostics/core` (R13.10, design
 * D1): no clock reads, no randomness, no I/O, no connector/database/framework
 * imports. `renderTemplate` is a pure function of its template and values.
 */

import type { Capability, Stage, ThresholdSource } from '@/lib/diagnostics/core/types';

/**
 * The closed set of units allowed to follow a numeric value in Observation text (R25.2).
 * `incidents`, `transitions` and `iterations` extend the R25.2 list so counts of those
 * things carry their own unit instead of a bare number or a wrong `work items` unit.
 */
export const TEMPLATE_UNITS = [
  'working days',
  'calendar days',
  'hours',
  'work items',
  'incidents',
  'transitions',
  'iterations',
  '%',
] as const;

/** A unit permitted after a rendered number (R25.2). */
export type TemplateUnit = (typeof TEMPLATE_UNITS)[number];

/** Human-facing, connector-neutral labels for each Threshold_Source (R25.1). */
export const THRESHOLD_SOURCE_LABELS = {
  fixed: 'fixed',
  team_percentile: 'team percentile',
  iteration_relative: 'relative to iteration length',
} as const satisfies Record<ThresholdSource, string>;

/** Canonical, connector-neutral display labels for each Flow Stage (R25.3). */
export const STAGE_LABELS = {
  not_started: 'not started',
  active: 'active',
  testing: 'testing',
  blocked: 'blocked',
  terminal: 'done',
  unmapped: 'unmapped',
} as const satisfies Record<Stage, string>;

/** Closed, connector-neutral labels for Quality_Issue codes (R25.3); never source text. */
export const QUALITY_ISSUE_LABELS = {
  UNMAPPED_STATUS: 'unmapped status',
  EXCLUDED_UNKNOWN: 'measures excluding unknown history',
  SUPPLEMENTARY_CAP_REACHED: 'supplementary discovery cap reached',
  SUPPLEMENTARY_PASS_FAILED: 'supplementary discovery incomplete',
  BOARD_CONFIG_UNAVAILABLE: 'board configuration unavailable',
  MALFORMED_RECORDS: 'unreadable records left out',
  EMPTY_ITERATION: 'empty iteration',
  PLANNED_END_USED_FOR_COMPLETION: 'planned end used for completion',
  BLOCKING_SIGNAL_ABSENT: 'blocking not recorded',
  BULK_CLONED_ITEMS: 'many cloned items',
  CLONE_DETECTION_NOT_RUN: 'clone detection not run',
  ITEM_TYPE_MISSING: 'item type missing',
  SERIES_TRUNCATED: 'series shortened',
  FIELD_NOT_RETRIEVED: 'fields not retrieved',
} as const satisfies Record<string, string>;

/** Label for a Quality_Issue code that has no entry in {@link QUALITY_ISSUE_LABELS}. */
export const GENERIC_QUALITY_LABEL = 'data quality finding' as const;

/** Closed labels for source Capabilities (R25.3). */
export const CAPABILITY_LABELS = {
  ITERATIONS: 'iterations',
  STAGE_HISTORY: 'stage history',
  ITERATION_HISTORY: 'iteration history',
  BLOCKING_HISTORY: 'blocking history',
  UPDATED_TIMESTAMP: 'updated timestamp',
  STABLE_ITEM_LINK: 'stable item link',
  USER_CONTEXT: 'user context',
  BLOCKER_CATEGORY: 'blocker category',
  ITEM_CLASSIFICATION: 'item classification fields',
  ITEM_LINKS: 'item links',
} as const satisfies Record<Capability, string>;

/** Closed labels for Measure IDs (R25.3), keyed by the stable ID from `MEASURE_IDS`. */
export const MEASURE_LABELS = {
  carry_over_rate: 'carry-over rate',
  ageing_wip_rate: 'ageing work rate',
  testing_wait_rate: 'testing wait rate',
  rework_incidence: 'rework incidence',
  never_started_share: 'never-started share',
  blocking_incidence_per_10: 'blocking incidence',
  completion_count: 'completion count',
  backward_transitions: 'backward transitions',
  status_age: 'status age',
  time_in_testing: 'time in testing',
  committed_count: 'committed items',
  done_count: 'done items',
  cancelled_count: 'cancelled items',
  commitment_completion_rate: 'commitment completion rate',
  scope_added_count: 'items added to scope',
  scope_removed_count: 'items removed from scope',
  scope_added_share: 'share of scope added',
  scope_removed_share: 'share of scope removed',
  wip_count: 'work in progress',
  wip_series: 'work in progress series',
  item_age: 'item age',
  cycle_time: 'cycle time',
  lead_time: 'lead time',
  demand_mix_items: 'demand mix of items',
  demand_mix_done: 'demand mix of done items',
  classification_coverage: 'classification coverage',
  blocked_time_by_category: 'blocked time by category',
  blocker_category_coverage: 'blocker category coverage',
  ready_at_commitment_rate: 'ready at commitment rate',
  qa_runway: 'testing runway',
  late_to_testing_share: 'late-to-testing share',
} as const satisfies Record<string, string>;

/** Any label a template may interpolate from a closed enum map (R25.3). */
export type TemplateLabel =
  | (typeof QUALITY_ISSUE_LABELS)[keyof typeof QUALITY_ISSUE_LABELS]
  | typeof GENERIC_QUALITY_LABEL
  | (typeof CAPABILITY_LABELS)[keyof typeof CAPABILITY_LABELS]
  | (typeof MEASURE_LABELS)[keyof typeof MEASURE_LABELS];

/** Rendered for an empty `labels` list so a placeholder is never blank. */
const EMPTY_LABELS = 'none';

/**
 * The only values a template may interpolate (R25.3). A discriminated union so
 * the renderer can format each kind deterministically and reject anything that
 * is not a typed value at the type level.
 */
export type TemplateValue =
  | { kind: 'number'; value: number; unit: TemplateUnit }
  | { kind: 'count'; value: number }
  | { kind: 'stage'; stage: Stage }
  | { kind: 'thresholdSource'; source: ThresholdSource }
  | { kind: 'labels'; labels: readonly TemplateLabel[] };

/** A unit followed by a value becomes "<n> <unit>"; `%` renders with no space. */
function withUnit(formatted: string, unit: TemplateUnit): string {
  return unit === '%' ? `${formatted}%` : `${formatted} ${unit}`;
}

/**
 * Format a number deterministically with FIXED precision (R25.2): integers with
 * no decimals, everything else with exactly one decimal place, using
 * half-away-from-zero rounding and a plain `.` decimal separator regardless of
 * locale. Non-finite inputs are rejected so no "NaN"/"Infinity" ever renders.
 *
 * @example
 * formatNumber(4);    // '4'
 * formatNumber(4.04); // '4'   (rounds to 4.0, trailing zero dropped)
 * formatNumber(4.25); // '4.3'
 * formatNumber(-0.05) // '-0.1'
 */
export function formatNumber(n: number): string {
  if (!Number.isFinite(n)) {
    throw new TemplateRenderError(`Cannot format non-finite number: ${String(n)}`);
  }
  const sign = n < 0 ? -1 : 1;
  const abs = Math.abs(n);
  // Round to one decimal, half away from zero.
  const roundedTenths = Math.round(abs * 10 + Number.EPSILON);
  const whole = Math.trunc(roundedTenths / 10);
  const tenth = roundedTenths % 10;
  const signPrefix = sign < 0 && roundedTenths !== 0 ? '-' : '';
  return tenth === 0 ? `${signPrefix}${whole}` : `${signPrefix}${whole}.${tenth}`;
}

/** Render a single typed value to its canonical string form (R25.1–R25.3). */
export function formatValue(value: TemplateValue): string {
  switch (value.kind) {
    case 'number':
      return withUnit(formatNumber(value.value), value.unit);
    case 'count':
      return withUnit(formatNumber(value.value), 'work items');
    case 'stage':
      return STAGE_LABELS[value.stage];
    case 'thresholdSource':
      return THRESHOLD_SOURCE_LABELS[value.source];
    case 'labels':
      return value.labels.length === 0 ? EMPTY_LABELS : value.labels.join(', ');
    default: {
      // Exhaustiveness guard: a new TemplateValue kind must be handled here.
      const unexpected: never = value;
      throw new TemplateRenderError(
        `Unsupported template value kind: ${JSON.stringify(unexpected)}`,
      );
    }
  }
}

/** Raised when a template is malformed or references a value that was not provided. */
export class TemplateRenderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TemplateRenderError';
  }
}

/** Matches `{name}` placeholders; names are letters, digits and underscores. */
const PLACEHOLDER = /\{([A-Za-z0-9_]+)\}/g;

/**
 * Render `template` by replacing each `{name}` placeholder with the formatted
 * form of the typed value at `values[name]` (R25.1). Because `values` is typed
 * as {@link TemplateValue}s and every placeholder MUST resolve to one, no free
 * text can be interpolated (R25.3).
 *
 * Throws {@link TemplateRenderError} when a placeholder has no matching value,
 * keeping rendering total: a template can never silently emit a literal
 * `{name}` or an empty slot.
 *
 * @example
 * renderTemplate('Testing age {value} — threshold {threshold} ({source})', {
 *   value: { kind: 'number', value: 4, unit: 'working days' },
 *   threshold: { kind: 'number', value: 3, unit: 'working days' },
 *   source: { kind: 'thresholdSource', source: 'team_percentile' },
 * });
 * // 'Testing age 4 working days — threshold 3 working days (team percentile)'
 */
export function renderTemplate(
  template: string,
  values: Readonly<Record<string, TemplateValue>>,
): string {
  return template.replace(PLACEHOLDER, (_match, name: string) => {
    const value = values[name];
    if (value === undefined) {
      throw new TemplateRenderError(`Template references undefined value "{${name}}"`);
    }
    return formatValue(value);
  });
}
