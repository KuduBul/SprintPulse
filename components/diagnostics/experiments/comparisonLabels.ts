/**
 * Display labels and number formatting for the Comparison_View and Coverage_Panel
 * (flow-experiment-support R17, R18). Plain text only; the approved fixed phrases
 * live in `phrases.ts`. Every string here is scanned by the prohibited-term test.
 *
 * Wording is descriptive: it names what a Measure counts and never says whether
 * a value is good or bad.
 */
import type { ComparisonGroupId } from '@/lib/diagnostics/core/comparison';

export const MEASURE_LABELS: Readonly<Record<string, string>> = {
  commitment_completion_rate: 'Commitment completion rate',
  done_count: 'Done items',
  cancelled_count: 'Cancelled items',
  scope_added_share: 'Scope added after start (share)',
  scope_removed_share: 'Scope removed after start (share)',
  carry_over_rate: 'Carry-over rate',
  cycle_time: 'Cycle time',
  lead_time: 'Lead time',
  item_age: 'Age of unfinished items',
  wip_count: 'Work in progress',
  wip_series: 'Work in progress by day',
  demand_mix_items: 'Demand mix of items in the Sprint',
  demand_mix_done: 'Demand mix of done items',
  blocked_time_by_category: 'Blocked time by category',
  blocking_incidence_per_10: 'Blocking incidents per 10 items',
  ready_at_commitment_rate: 'Ready at commitment',
  qa_runway: 'Testing runway',
  late_to_testing_share: 'Items entering testing near Sprint end (share)',
  status_age: 'Time in current status',
  time_in_testing: 'Time in testing',
  blocking_signal: 'Blocking signal',
  classification_coverage: 'Classification coverage',
  blocker_category_coverage: 'Blocker category coverage',
  clone_warning: 'Clone warning',
  close_lag_hours: 'Close lag after planned end',
};

export const GROUP_HELP: Readonly<Record<ComparisonGroupId, string>> = {
  reliability: 'How much of the Sprint commitment reached Done, and how much the scope changed.',
  flow: 'How long items took and how much work was in progress.',
  demand: 'The mix of planned work, routine work, incidents and expedites.',
  dependencies: 'Blocked time, blocking incidents and readiness at commitment.',
  testing: 'When items reached testing and how long they stayed in a status.',
  data_quality: 'How completely the experiment instrumentation was recorded.',
};

export function measureLabel(id: string): string {
  return MEASURE_LABELS[id] ?? id.replace(/_/g, ' ');
}

/** `Working_Days` becomes `Working days`; leaves other units as written. */
export function unitText(unit: string | null): string {
  if (unit === null) return '';
  return unit.replace(/_/g, ' ');
}

/** Up to 2 decimals, no trailing zeros. */
export function formatNumber(value: number): string {
  if (Number.isInteger(value)) return String(value);
  return String(Number(value.toFixed(2)));
}

/** `+1.5`, `-2`, `0`: the sign is explicit so the direction is readable as text. */
export function formatSigned(value: number): string {
  const text = formatNumber(Math.abs(value));
  if (Number(text) === 0) return '0';
  return `${value > 0 ? '+' : '-'}${text}`;
}

export const PERIOD_LABEL = { baseline: 'Baseline', experiment: 'Experiment' } as const;

export const COVERAGE_LABELS: Readonly<Record<string, string>> = {
  blocker_category_coverage: 'Blocker category recorded',
  classification_coverage: 'Demand class recorded',
  ready_at_commitment_rate: 'Ready at commitment',
};
