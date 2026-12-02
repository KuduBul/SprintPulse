/**
 * Pure model for the mapping editor's non-set settings (task 21.1): stage
 * ranks, backward overrides, business calendar and thresholds. Holds the
 * editable draft, client-side validation that mirrors `lib/validators/diagnostics.ts`,
 * the mapping from API error paths to controls, and the diff that builds the
 * saved config while leaving every untouched field exactly as loaded.
 */
import { isValidTimeZone } from '@/lib/diagnostics/core/workingDays';
import type {
  BackwardOverride,
  TeamConfiguration,
  ThresholdDefinition,
  ThresholdSource,
  ThresholdUnit,
} from '@/lib/diagnostics/core/types';

export const RANKED_STAGES = ['not_started', 'active', 'testing', 'blocked', 'terminal'] as const;
export type RankedStageName = (typeof RANKED_STAGES)[number];

export const STAGE_LABEL: Record<RankedStageName, string> = {
  not_started: 'Not started',
  active: 'Active',
  testing: 'Testing',
  blocked: 'Blocked',
  terminal: 'Terminal (done)',
};

export const DEFAULT_STAGE_RANKS: Record<RankedStageName, number> = {
  not_started: 0,
  active: 10,
  blocked: 10,
  testing: 20,
  terminal: 30,
};

export const DEFAULT_TIMEZONE = 'Africa/Johannesburg';
export const DEFAULT_WEEKDAYS: readonly number[] = [1, 2, 3, 4, 5];
export const WEEKDAYS = [
  { value: 1, label: 'Monday' },
  { value: 2, label: 'Tuesday' },
  { value: 3, label: 'Wednesday' },
  { value: 4, label: 'Thursday' },
  { value: 5, label: 'Friday' },
  { value: 6, label: 'Saturday' },
  { value: 7, label: 'Sunday' },
] as const;

export const THRESHOLD_RULES = [
  'AGEING_WIP',
  'TESTING_WAIT',
  'STALE_FLOW',
  'REPEATEDLY_BLOCKED',
  'SCOPE_OVERLOAD',
] as const;
export type ThresholdRule = (typeof THRESHOLD_RULES)[number];

export interface ThresholdMeta {
  label: string;
  unit: ThresholdUnit;
  unitLabel: string;
  min: number;
  max: number;
  integer: boolean;
  defaultFixed: number;
  /** Sources the validator accepts for this rule. */
  sources: readonly ThresholdSource[];
}

const ALL_SOURCES = ['fixed', 'team_percentile', 'iteration_relative'] as const;

/** Mirrors the threshold schemas in lib/validators/diagnostics.ts (R6.6, R23.8). */
export const THRESHOLD_META: Record<ThresholdRule, ThresholdMeta> = {
  AGEING_WIP: {
    label: 'Ageing work in progress',
    unit: 'working_days',
    unitLabel: 'working days',
    min: 1,
    max: 60,
    integer: true,
    defaultFixed: 5,
    sources: ALL_SOURCES,
  },
  TESTING_WAIT: {
    label: 'Waiting in testing',
    unit: 'working_days',
    unitLabel: 'working days',
    min: 1,
    max: 60,
    integer: true,
    defaultFixed: 3,
    sources: ALL_SOURCES,
  },
  STALE_FLOW: {
    label: 'Stale flow (no movement)',
    unit: 'working_days',
    unitLabel: 'working days',
    min: 1,
    max: 60,
    integer: true,
    defaultFixed: 5,
    sources: ['fixed'],
  },
  REPEATEDLY_BLOCKED: {
    label: 'Repeatedly blocked',
    unit: 'incidents',
    unitLabel: 'incidents',
    min: 1,
    max: 20,
    integer: true,
    defaultFixed: 1,
    sources: ['fixed'],
  },
  SCOPE_OVERLOAD: {
    label: 'Scope overload',
    unit: 'ratio',
    unitLabel: 'ratio',
    min: 0,
    max: 1,
    integer: false,
    defaultFixed: 0.5,
    sources: ['fixed'],
  },
};

export const SOURCE_LABEL: Record<ThresholdSource, string> = {
  fixed: 'Fixed value',
  team_percentile: 'Team percentile',
  iteration_relative: 'Iteration relative',
};

export type OverrideDraft = BackwardOverride;

/** Editable values. Numbers are kept as text so partial typing stays visible. */
export interface SettingsDraft {
  stageRanks: Record<RankedStageName, string>;
  backwardOverrides: OverrideDraft[];
  timezone: string;
  holidays: string[];
  workingWeekdays: number[];
  thresholds: Record<ThresholdRule, string>;
}

type LooseConfig = Partial<TeamConfiguration> | null | undefined;

/** Draft from the saved config, else the proposal's ranks, else defaults. */
export function buildDraft(
  config: LooseConfig,
  proposalRanks: Partial<Record<RankedStageName, number>> | undefined,
): SettingsDraft {
  const ranks = { ...DEFAULT_STAGE_RANKS, ...(config ? config.stageRanks : proposalRanks) };
  const stageRanks = {} as Record<RankedStageName, string>;
  for (const s of RANKED_STAGES) stageRanks[s] = String(ranks[s]);
  const thresholds = {} as Record<ThresholdRule, string>;
  for (const r of THRESHOLD_RULES) {
    const fixed = config?.thresholds?.[r]?.fixed;
    thresholds[r] = String(typeof fixed === 'number' ? fixed : THRESHOLD_META[r].defaultFixed);
  }
  return {
    stageRanks,
    backwardOverrides: (config?.backwardOverrides ?? []).map((o) => ({ ...o })),
    timezone: config?.timezone ?? DEFAULT_TIMEZONE,
    holidays: [...(config?.holidays ?? [])],
    workingWeekdays: [...(config?.workingWeekdays ?? DEFAULT_WEEKDAYS)],
    thresholds,
  };
}

/** Strict YYYY-MM-DD that is also a real calendar date. */
export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

export function validateRank(text: string): string | null {
  if (!/^\d+$/.test(text.trim())) return 'Enter a whole number from 0 to 99.';
  const n = Number(text);
  return n >= 0 && n <= 99 ? null : 'Rank must be between 0 and 99.';
}

export function validateThreshold(rule: ThresholdRule, text: string): string | null {
  const m = THRESHOLD_META[rule];
  const t = text.trim();
  const range = `${m.min} to ${m.max}`;
  const between = `${m.min} and ${m.max}`;
  if (t === '' || Number.isNaN(Number(t))) return `Enter a number from ${range}.`;
  const n = Number(t);
  if (m.integer && !Number.isInteger(n)) return `Enter a whole number from ${range}.`;
  return n >= m.min && n <= m.max ? null : `Value must be between ${between} ${m.unitLabel}.`;
}

export function validateTimezone(tz: string): string | null {
  return isValidTimeZone(tz.trim()) ? null : 'Enter a valid IANA timezone, for example Africa/Johannesburg.';
}

/** Error text keyed by control key (see {@link fieldKeyForPath}). */
export type ErrorMap = Record<string, string>;

export function validateDraft(draft: SettingsDraft): ErrorMap {
  const errors: ErrorMap = {};
  for (const s of RANKED_STAGES) {
    const e = validateRank(draft.stageRanks[s]);
    if (e) errors[`stageRanks.${s}`] = e;
  }
  for (const r of THRESHOLD_RULES) {
    const e = validateThreshold(r, draft.thresholds[r]);
    if (e) errors[`thresholds.${r}`] = e;
  }
  const tz = validateTimezone(draft.timezone);
  if (tz) errors.timezone = tz;
  if (draft.workingWeekdays.length === 0) errors.workingWeekdays = 'Choose at least one working weekday.';
  return errors;
}

/** Map an API error path (optionally prefixed with `config`) to a control key. */
export function fieldKeyForPath(path: (string | number)[]): string | null {
  const p = path[0] === 'config' ? path.slice(1) : path;
  const [head, second] = p;
  if (head === 'thresholds' || head === 'stageRanks') {
    return second === undefined ? null : `${head}.${String(second)}`;
  }
  if (head === 'timezone' || head === 'holidays' || head === 'workingWeekdays' || head === 'backwardOverrides') {
    return head;
  }
  return null;
}

function rankValues(draft: SettingsDraft): Record<RankedStageName, number> {
  const out = {} as Record<RankedStageName, number>;
  for (const s of RANKED_STAGES) out[s] = Number(draft.stageRanks[s]);
  return out;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * Apply the edited groups onto `base` (the loaded config, or the version 1
 * skeleton). A group is written only when it differs from `baseline`, so
 * everything the user did not touch is posted exactly as loaded.
 * `alwaysRanks` forces stageRanks in (the version 1 skeleton needs them).
 */
export function applyDraft(
  base: Record<string, unknown>,
  draft: SettingsDraft,
  baseline: SettingsDraft,
  alwaysRanks: boolean,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  if (alwaysRanks || !same(draft.stageRanks, baseline.stageRanks)) {
    out.stageRanks = { ...(base.stageRanks as object | undefined), ...rankValues(draft) };
  }
  if (!same(draft.backwardOverrides, baseline.backwardOverrides)) {
    out.backwardOverrides = draft.backwardOverrides.map((o) => ({ ...o }));
  }
  if (!same(draft.timezone, baseline.timezone)) out.timezone = draft.timezone.trim();
  if (!same(draft.holidays, baseline.holidays)) out.holidays = [...draft.holidays];
  if (!same(draft.workingWeekdays, baseline.workingWeekdays)) out.workingWeekdays = [...draft.workingWeekdays];

  const baseThresholds = (base.thresholds ?? {}) as Partial<Record<ThresholdRule, ThresholdDefinition>>;
  let thresholds: Record<string, unknown> | null = null;
  for (const r of THRESHOLD_RULES) {
    if (draft.thresholds[r] === baseline.thresholds[r]) continue;
    thresholds ??= { ...baseThresholds };
    const existing = baseThresholds[r];
    thresholds[r] = existing
      ? { ...existing, fixed: Number(draft.thresholds[r]) }
      : { source: 'fixed', fixed: Number(draft.thresholds[r]), unit: THRESHOLD_META[r].unit };
  }
  if (thresholds) out.thresholds = thresholds;
  return out;
}

/** The resolved threshold of the latest published Snapshot, as frozen with it (R23.9). */
export interface ResolvedThresholdView {
  ruleId: string;
  value: number;
  unit: string;
  source: ThresholdSource;
  configuredSource: ThresholdSource;
  fallbackReason?: string;
  sampleSize: number | null;
}

const FALLBACK_TEXT: Record<string, string> = {
  insufficient_samples: 'too few samples in the baseline',
  no_qualifying_iterations: 'no earlier published iterations to use',
  iteration_relative_unavailable: 'the iteration dates or fraction were not available',
  source_not_applicable: 'this source does not apply to the rule',
  source_not_yet_supported: 'the inputs were not available',
};

const COMPUTED_NOTE: Partial<Record<ThresholdSource, string>> = {
  team_percentile:
    'Computed from your earlier published snapshots each time a snapshot is built. The fixed value is used when there is too little history.',
  iteration_relative:
    'Computed from the length of the iteration each time a snapshot is built. The fixed value is used when the iteration dates are missing.',
};

/**
 * Source text for a rule: configured source, how it is computed, and (when a
 * published Snapshot exists) the source and value it actually resolved to.
 */
export function sourceSummary(
  definition: Partial<ThresholdDefinition> | undefined,
  resolved?: ResolvedThresholdView,
): {
  configured: ThresholdSource;
  note: string | null;
} {
  const configured = definition?.source ?? 'fixed';
  const parts: string[] = [];
  const computed = COMPUTED_NOTE[configured];
  if (computed) parts.push(computed);
  if (resolved && resolved.configuredSource === configured && configured !== 'fixed') {
    const reason = resolved.fallbackReason
      ? ` (fixed value applied: ${FALLBACK_TEXT[resolved.fallbackReason] ?? resolved.fallbackReason})`
      : '';
    parts.push(
      `Latest snapshot used ${SOURCE_LABEL[resolved.source].toLowerCase()}, ${resolved.value} ${resolved.unit.replace('_', ' ')}${reason}.`,
    );
  }
  return { configured, note: parts.length > 0 ? parts.join(' ') : null };
}
