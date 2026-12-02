/**
 * Continuity_Flags (R28.2–R28.6, R28.8, R28.9, R28.11, R28.12) — `core/continuity.ts`.
 *
 * Pure: compares what a Snapshot was built from with what its
 * Previous_Published_Snapshot was built from. No I/O, no clock.
 *
 * Stored flags are a duplicate-free subset of CONFIG_CHANGED, PARTIAL_EVIDENCE
 * and SCOPE_CHANGED, fixed at publication. MANUAL is NEVER stored: it is
 * derived on read by {@link presentContinuityFlags} from the Annotation count,
 * and that function is the single source of truth for presenting flags (API and
 * UI both call it).
 *
 *   - CONFIG_CHANGED: Team_Configuration version, status-to-Stage mapping,
 *     Stage_Rank, any Rule_Version, any Threshold DEFINITION, or the board
 *     columns / status categories differ.
 *   - PARTIAL_EVIDENCE: Quality_State is not `complete`.
 *   - SCOPE_CHANGED: Scope ID or Scope filter differs.
 *   - Differences only in resolved Threshold values or fallback state are
 *     recorded as `detail.thresholdDrift` and never add CONFIG_CHANGED (R28.12).
 *   - A `null` board column set on either side means columns are "not compared"
 *     (design: Jira_Adapter degraded access), recorded in the detail.
 *   - No previous Snapshot: `detail.noBaseline = true`, no CONFIG_CHANGED or
 *     SCOPE_CHANGED (R28.11).
 */
import type {
  QualityState,
  ResolvedThreshold,
  RuleId,
  TeamConfiguration,
  ThresholdDefinition,
  ThresholdFallbackReason,
} from './types';

export type StoredContinuityFlag = 'CONFIG_CHANGED' | 'PARTIAL_EVIDENCE' | 'SCOPE_CHANGED';
export type PresentedContinuityFlag = StoredContinuityFlag | 'MANUAL';

/** Fixed presentation order (stored flags first, MANUAL last). */
const FLAG_ORDER: readonly PresentedContinuityFlag[] = [
  'CONFIG_CHANGED',
  'PARTIAL_EVIDENCE',
  'SCOPE_CHANGED',
  'MANUAL',
];

export interface BoardColumnRef {
  name: string;
  statusIds: string[];
}

export interface StatusCategoryRef {
  id: string;
  name?: string;
  category: string;
}

/** What one Snapshot was built from, as far as continuity cares. */
export interface ContinuityBasis {
  /** Team_Configuration version in use. */
  configVersion: number;
  config: Pick<
    TeamConfiguration,
    'scopeId' | 'sets' | 'stageRanks' | 'thresholds' | 'percentileMinSampleSize'
  >;
  /** Rule_Version per rule ID. */
  ruleVersions: Partial<Record<RuleId, string>>;
  /** Board columns; `null` when unavailable (not compared). */
  columns: BoardColumnRef[] | null;
  /** Source status list with categories; `null` when unavailable. */
  statuses: StatusCategoryRef[] | null;
  /** Scope filter captured at extraction; `null` when unavailable. */
  scopeFilter: { id: string | null; query: string | null } | null;
  qualityState: QualityState;
  /** Resolved thresholds frozen with the Snapshot. */
  thresholds: ResolvedThreshold[];
}

export interface ContinuityDifference {
  /** Stable machine-readable item, e.g. `rule_version:AGEING_WIP`. */
  item: string;
  previous: unknown;
  current: unknown;
}

export interface ThresholdDrift {
  ruleId: RuleId;
  previousValue: number;
  currentValue: number;
  previousFallbackReason: ThresholdFallbackReason | null;
  currentFallbackReason: ThresholdFallbackReason | null;
}

export interface ContinuityDetail {
  noBaseline: boolean;
  /** The Previous_Published_Snapshot compared against, when one exists. */
  previousSnapshotId: string | null;
  configDifferences: ContinuityDifference[];
  scopeDifferences: ContinuityDifference[];
  thresholdDrift: ThresholdDrift[];
  /** True when either side had no column set, so columns were not compared. */
  columnsNotCompared: boolean;
}

export interface ContinuityResult {
  flags: StoredContinuityFlag[];
  detail: ContinuityDetail;
}

// ---------------------------------------------------------------------------
// Comparison helpers
// ---------------------------------------------------------------------------

/** Deterministic JSON with sorted object keys, for structural equality. */
function stable(value: unknown): string {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(',')}}`;
}

const same = (a: unknown, b: unknown): boolean => stable(a) === stable(b);

const sortedCopy = (values: readonly string[]): string[] => [...values].sort();

/** Threshold definition fields that matter for comparison (R28.3). */
function thresholdDefinitionKey(
  def: ThresholdDefinition | undefined,
  percentileMinSampleSize: number,
): Record<string, unknown> | null {
  if (def === undefined) return null;
  return {
    source: def.source,
    fixed: def.fixed,
    unit: def.unit,
    percentile: def.percentile ?? null,
    iterations: def.iterations ?? null,
    fraction: def.fraction ?? null,
    // Minimum sample size only shapes `team_percentile` resolution.
    minSampleSize: def.source === 'team_percentile' ? percentileMinSampleSize : null,
  };
}

const RULE_ORDER = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function configDifferences(current: ContinuityBasis, previous: ContinuityBasis): ContinuityDifference[] {
  const out: ContinuityDifference[] = [];

  if (current.configVersion !== previous.configVersion) {
    out.push({
      item: 'team_configuration_version',
      previous: previous.configVersion,
      current: current.configVersion,
    });
  }

  const setNames = new Set([...Object.keys(current.config.sets), ...Object.keys(previous.config.sets)]);
  for (const name of [...setNames].sort(RULE_ORDER)) {
    const a = sortedCopy((previous.config.sets as Record<string, string[]>)[name] ?? []);
    const b = sortedCopy((current.config.sets as Record<string, string[]>)[name] ?? []);
    if (!same(a, b)) out.push({ item: `status_mapping:${name}`, previous: a, current: b });
  }

  const rankNames = new Set([
    ...Object.keys(current.config.stageRanks),
    ...Object.keys(previous.config.stageRanks),
  ]);
  for (const name of [...rankNames].sort(RULE_ORDER)) {
    const a = (previous.config.stageRanks as Record<string, number>)[name] ?? null;
    const b = (current.config.stageRanks as Record<string, number>)[name] ?? null;
    if (a !== b) out.push({ item: `stage_rank:${name}`, previous: a, current: b });
  }

  const ruleIds = new Set([...Object.keys(current.ruleVersions), ...Object.keys(previous.ruleVersions)]);
  for (const id of [...ruleIds].sort(RULE_ORDER)) {
    const a = (previous.ruleVersions as Record<string, string>)[id] ?? null;
    const b = (current.ruleVersions as Record<string, string>)[id] ?? null;
    if (a !== b) out.push({ item: `rule_version:${id}`, previous: a, current: b });
  }

  const thresholdRules = new Set([
    ...Object.keys(current.config.thresholds),
    ...Object.keys(previous.config.thresholds),
  ]);
  for (const id of [...thresholdRules].sort(RULE_ORDER)) {
    const a = thresholdDefinitionKey(
      previous.config.thresholds[id as RuleId],
      previous.config.percentileMinSampleSize,
    );
    const b = thresholdDefinitionKey(
      current.config.thresholds[id as RuleId],
      current.config.percentileMinSampleSize,
    );
    if (!same(a, b)) out.push({ item: `threshold_definition:${id}`, previous: a, current: b });
  }

  return out;
}

/** Column and status-category differences (R28.4); `null` sets are not compared. */
function boardDifferences(
  current: ContinuityBasis,
  previous: ContinuityBasis,
): { differences: ContinuityDifference[]; notCompared: boolean } {
  const differences: ContinuityDifference[] = [];
  let notCompared = false;

  if (current.columns === null || previous.columns === null) {
    notCompared = true;
  } else {
    const prevByName = new Map(previous.columns.map((c) => [c.name, sortedCopy(c.statusIds)]));
    const currByName = new Map(current.columns.map((c) => [c.name, sortedCopy(c.statusIds)]));
    const names = new Set([...prevByName.keys(), ...currByName.keys()]);
    for (const name of [...names].sort(RULE_ORDER)) {
      const a = prevByName.get(name) ?? null;
      const b = currByName.get(name) ?? null;
      if (!same(a, b)) differences.push({ item: `column:${name}`, previous: a, current: b });
    }
  }

  if (current.statuses === null || previous.statuses === null) {
    notCompared = true;
  } else {
    const prevById = new Map(previous.statuses.map((s) => [s.id, s.category]));
    const currById = new Map(current.statuses.map((s) => [s.id, s.category]));
    const ids = new Set([...prevById.keys(), ...currById.keys()]);
    for (const id of [...ids].sort(RULE_ORDER)) {
      const a = prevById.get(id) ?? null;
      const b = currById.get(id) ?? null;
      if (a !== b) differences.push({ item: `status_category:${id}`, previous: a, current: b });
    }
  }

  return { differences, notCompared };
}

function scopeDifferences(current: ContinuityBasis, previous: ContinuityBasis): ContinuityDifference[] {
  const out: ContinuityDifference[] = [];
  if (current.config.scopeId !== previous.config.scopeId) {
    out.push({ item: 'scope_id', previous: previous.config.scopeId, current: current.config.scopeId });
  }
  // The filter is compared only when both sides captured one.
  if (current.scopeFilter !== null && previous.scopeFilter !== null) {
    if (!same(current.scopeFilter, previous.scopeFilter)) {
      out.push({ item: 'scope_filter', previous: previous.scopeFilter, current: current.scopeFilter });
    }
  }
  return out;
}

/** Resolved-value or fallback-state changes with an identical definition (R28.12). */
function thresholdDrift(current: ContinuityBasis, previous: ContinuityBasis): ThresholdDrift[] {
  const prevByRule = new Map(previous.thresholds.map((t) => [t.ruleId, t]));
  const drift: ThresholdDrift[] = [];
  const ordered = [...current.thresholds].sort((a, b) => RULE_ORDER(a.ruleId, b.ruleId));
  for (const cur of ordered) {
    const prev = prevByRule.get(cur.ruleId);
    if (!prev) continue;
    const definitionsMatch = same(
      thresholdDefinitionKey(current.config.thresholds[cur.ruleId], current.config.percentileMinSampleSize),
      thresholdDefinitionKey(previous.config.thresholds[cur.ruleId], previous.config.percentileMinSampleSize),
    );
    if (!definitionsMatch) continue;
    const prevReason = prev.fallbackReason ?? null;
    const curReason = cur.fallbackReason ?? null;
    if (prev.value !== cur.value || prevReason !== curReason) {
      drift.push({
        ruleId: cur.ruleId,
        previousValue: prev.value,
        currentValue: cur.value,
        previousFallbackReason: prevReason,
        currentFallbackReason: curReason,
      });
    }
  }
  return drift;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Compute the stored Continuity_Flags and detail for a Snapshot against its
 * Previous_Published_Snapshot (`null` when none exists).
 */
export function computeContinuity(
  current: ContinuityBasis,
  previous: ContinuityBasis | null,
  previousSnapshotId: string | null = null,
): ContinuityResult {
  const partial = current.qualityState !== 'complete';

  if (previous === null) {
    return {
      flags: partial ? ['PARTIAL_EVIDENCE'] : [],
      detail: {
        noBaseline: true,
        previousSnapshotId: null,
        configDifferences: [],
        scopeDifferences: [],
        thresholdDrift: [],
        columnsNotCompared: false,
      },
    };
  }

  const config = configDifferences(current, previous);
  const board = boardDifferences(current, previous);
  const scope = scopeDifferences(current, previous);

  const flags: StoredContinuityFlag[] = [];
  if (config.length + board.differences.length > 0) flags.push('CONFIG_CHANGED');
  if (partial) flags.push('PARTIAL_EVIDENCE');
  if (scope.length > 0) flags.push('SCOPE_CHANGED');

  return {
    flags,
    detail: {
      noBaseline: false,
      previousSnapshotId,
      configDifferences: [...config, ...board.differences],
      scopeDifferences: scope,
      thresholdDrift: thresholdDrift(current, previous),
      columnsNotCompared: board.notCompared,
    },
  };
}

/**
 * The flags presented to a reader: the stored set plus MANUAL iff at least one
 * Annotation is linked (R28.8). A stored `MANUAL` is ignored (never stored), the
 * result is duplicate-free and in a fixed order. Adding Annotations never
 * changes the stored flags.
 */
export function presentContinuityFlags(
  stored: readonly string[],
  annotationCount: number,
): PresentedContinuityFlag[] {
  const present = new Set<string>(stored.filter((f) => f !== 'MANUAL'));
  if (annotationCount > 0) present.add('MANUAL');
  const known = FLAG_ORDER.filter((f) => present.has(f));
  const unknownFlags = [...present].filter((f) => !(FLAG_ORDER as readonly string[]).includes(f)).sort();
  // Unknown stored values (written by a later version) are kept, after the known ones.
  return [...known, ...(unknownFlags as PresentedContinuityFlag[])];
}
