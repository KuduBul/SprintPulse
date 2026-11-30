/**
 * Shared fast-check arbitraries for the diagnostics property tests.
 */
import fc from 'fast-check';
import type { Instant, IsoWeekday } from '@/lib/diagnostics/core/types';
import type { WorkingCalendar } from '@/lib/diagnostics/core/workingDays';
import type {
  SourceItem,
  SourceHistory,
  SourceHistoryEntry,
  SourceHistoryItem,
} from '@/lib/diagnostics/connectors/jira/mapJiraPayload';

/** Business timezones, including DST and fractional-offset zones (design, Testing strategy). */
export const TIMEZONES = [
  'UTC',
  'Europe/London',
  'America/New_York',
  'Australia/Lord_Howe',
  'Africa/Johannesburg',
  'Asia/Kolkata',
  'Pacific/Chatham',
] as const;

export const timezoneArb = fc.constantFrom(...TIMEZONES);

/**
 * Timezones that `workingDays`'s `isValidTimeZone` currently ACCEPTS in this
 * runtime. `isValidTimeZone` validates against `Intl.supportedValuesOf`, which
 * returns only canonical IANA names; on Node it omits aliases such as
 * `Asia/Kolkata` (canonical `Asia/Calcutta`) and `UTC`. `UTC` is special-cased
 * true, but `Asia/Kolkata` is wrongly rejected — a real bug tracked by a
 * dedicated `.fails` test in `workingDays.prop.test.ts`. The valid-calendar
 * arithmetic properties (bounds, additivity, DST full-day) use this subset so
 * they exercise the arithmetic over DST and fractional-offset zones
 * (Australia/Lord_Howe, Pacific/Chatham) without being blocked by that bug.
 */
export const ACCEPTED_TIMEZONES = TIMEZONES.filter((tz) => tz !== 'Asia/Kolkata');
export const acceptedTimezoneArb = fc.constantFrom(...ACCEPTED_TIMEZONES);

/** UTC epoch milliseconds between 2020-01-01 and 2030-01-01. */
export const instantArb = fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2030, 0, 1) });

export const weekdaysArb: fc.Arbitrary<IsoWeekday[]> = fc
  .subarray<IsoWeekday>([1, 2, 3, 4, 5, 6, 7], { minLength: 1 })
  .map((w) => [...w].sort((a, b) => a - b));

const dateKeyArb = fc
  .integer({ min: Date.UTC(2020, 0, 1) / 86_400_000, max: Date.UTC(2030, 0, 1) / 86_400_000 })
  .map((day) => new Date(day * 86_400_000).toISOString().slice(0, 10));

export const holidaysArb = fc.uniqueArray(dateKeyArb, { maxLength: 20 });

export const workingCalendarArb: fc.Arbitrary<WorkingCalendar> = fc.record({
  tz: timezoneArb,
  workingWeekdays: weekdaysArb,
  holidays: holidaysArb,
});

/** Working calendar restricted to timezones the implementation currently accepts. */
export const acceptedWorkingCalendarArb: fc.Arbitrary<WorkingCalendar> = fc.record({
  tz: acceptedTimezoneArb,
  workingWeekdays: weekdaysArb,
  holidays: holidaysArb,
});

// ---------------------------------------------------------------------------
// Normalizer source-record arbitraries (SourceItem / SourceHistory)
// ---------------------------------------------------------------------------

/** A ±HH:MM offset string, e.g. "+02:00", "-05:00", "+00:00". */
export const sourceOffsetArb: fc.Arbitrary<string> = fc
  .tuple(
    fc.constantFrom('+', '-'),
    fc.integer({ min: 0, max: 14 }),
    fc.constantFrom(0, 15, 30, 45),
  )
  .map(([sign, hh, mm]) => {
    const h = String(hh).padStart(2, '0');
    const m = String(mm).padStart(2, '0');
    return `${sign}${h}:${m}`;
  });

/** A structurally valid Instant (finite utcMs + non-empty offset). */
export const validInstantArb: fc.Arbitrary<Instant> = fc.record({
  utcMs: instantArb,
  sourceOffset: sourceOffsetArb,
});

/** Small pool of status IDs so unmapped/mapped collisions are likely. */
export const statusIdArb = fc.constantFrom('1', '2', '3', '4', '5', '99', '100');

/** Non-empty source ID drawn from a small pool so duplicates are likely. */
export const sourceIdArb = fc.constantFrom('10001', '10002', '10003', '10004', '10005');

/** Iteration IDs for membership lists. */
export const iterationIdArb = fc.constantFrom('s1', 's2', 's3', 's4', 's5');

/** A well-formed SourceItem (synthetic, no PII). */
export const sourceItemArb: fc.Arbitrary<SourceItem> = fc.record({
  sourceId: sourceIdArb,
  key: fc.constantFrom('TST-1', 'TST-2', 'TST-3'),
  type: fc.constantFrom('Task', 'Bug', 'Story'),
  title: fc.string({ maxLength: 20 }),
  statusId: statusIdArb,
  createdAt: validInstantArb,
  updatedAt: fc.option(validInstantArb, { nil: null }),
  resolvedAt: fc.option(validInstantArb, { nil: null }),
  iterationIds: fc.uniqueArray(iterationIdArb, { maxLength: 3 }),
  blocked: fc.boolean(),
  projectId: fc.constantFrom('P1', 'P2'),
  assignee: fc.option(
    fc.record({ ref: fc.string({ minLength: 2, maxLength: 24 }).map((s) => `p_${s}`) }),
    { nil: undefined },
  ),
  rawPayload: fc.constant(null),
});

/** A relevant changelog item of a given kind (status / iteration / blocking / assignee). */
export const sourceHistoryItemArb: fc.Arbitrary<SourceHistoryItem> = fc.oneof(
  fc.record({
    field: fc.constant<'status'>('status'),
    from: fc.option(statusIdArb, { nil: null }),
    to: fc.option(statusIdArb, { nil: null }),
  }),
  fc
    .record({
      from: fc.option(fc.array(iterationIdArb, { maxLength: 3 }), { nil: null }),
      to: fc.option(fc.array(iterationIdArb, { maxLength: 3 }), { nil: null }),
    })
    .map(({ from, to }) => ({
      field: 'iteration' as const,
      from: from ? from.join(',') : null,
      to: to ? to.join(',') : null,
      fromIds: from ?? [],
      toIds: to ?? [],
    })),
  fc.record({
    field: fc.constant<'blocking'>('blocking'),
    from: fc.option(fc.constant('Impediment'), { nil: null }),
    to: fc.option(fc.constant('Impediment'), { nil: null }),
    blocked: fc.boolean(),
  }),
  fc.record({
    field: fc.constant<'assignee'>('assignee'),
    from: fc.option(fc.string({ minLength: 2, maxLength: 10 }).map((s) => `p_${s}`), { nil: null }),
    to: fc.option(fc.string({ minLength: 2, maxLength: 10 }).map((s) => `p_${s}`), { nil: null }),
  }),
);

/** A changelog entry with a stable entryId and ≥1 relevant item. */
export const sourceHistoryEntryArb: fc.Arbitrary<SourceHistoryEntry> = fc.record({
  entryId: fc.constantFrom('900', '901', '902', '903', '904', '905'),
  at: validInstantArb,
  author: fc.option(
    fc.record({ ref: fc.string({ minLength: 2, maxLength: 24 }).map((s) => `p_${s}`) }),
    { nil: undefined },
  ),
  items: fc.array(sourceHistoryItemArb, { minLength: 1, maxLength: 4 }),
});

/** A SourceHistory for one work item. */
export const sourceHistoryArb: fc.Arbitrary<SourceHistory> = fc.record({
  sourceId: sourceIdArb,
  entries: fc.array(sourceHistoryEntryArb, { maxLength: 5 }),
  rawPayload: fc.constant(null),
});

// ---------------------------------------------------------------------------
// Membership and as-of reconstruction arbitraries (tasks 5.2, 5.3, 5.5–5.8)
// ---------------------------------------------------------------------------

import type {
  Capability,
  CapabilityReport,
  FlowEvent,
  PersonContext,
  Stage,
  SupportLevel,
  WorkItem,
} from '@/lib/diagnostics/core/types';
import { ALL_CAPABILITIES } from '@/lib/diagnostics/core/types';

/**
 * A short, bounded timeline of UTC-ms instants in ascending order, with no
 * duplicates. Used to place iteration_change / status_change events on a
 * non-decreasing timeline (R13.7) while still exercising boundary equality by
 * reusing these exact values for iterationStart / asOf.
 */
export function ascendingInstantsArb(
  opts: { minLength?: number; maxLength?: number } = {},
): fc.Arbitrary<number[]> {
  const { minLength = 0, maxLength = 8 } = opts;
  return fc
    .uniqueArray(fc.integer({ min: 1_000, max: 1_000_000 }), {
      minLength,
      maxLength,
    })
    .map((xs) => [...xs].sort((a, b) => a - b));
}

/** A display-only PersonContext reference (synthetic pseudonym). */
export const personContextArb: fc.Arbitrary<PersonContext> = fc
  .string({ minLength: 2, maxLength: 10 })
  .map((s) => ({ ref: `p_${s}`, displayName: `p_${s}` }));

const STAGE_SET_KEYS = [
  'not_started',
  'active',
  'testing',
  'blocked',
  'terminal',
  'cancelled',
] as const;

type StageSets = {
  not_started: string[];
  active: string[];
  testing: string[];
  blocked: string[];
  terminal: string[];
  cancelled: string[];
};

/**
 * A fixed status→Stage partition over a small status pool. Each status ID is
 * assigned to exactly one set; status '0' is intentionally left unmapped so
 * the `unmapped` Stage occurs.
 */
export const STATUS_POOL = ['0', '10', '20', '30', '40', '50', '60'] as const;

export const stageSetsArb: fc.Arbitrary<StageSets> = fc
  .record({
    // index 0 => unmapped; 1..6 => one of STAGE_SET_KEYS
    assignments: fc.array(fc.integer({ min: 0, max: 6 }), {
      minLength: STATUS_POOL.length,
      maxLength: STATUS_POOL.length,
    }),
  })
  .map(({ assignments }) => {
    const sets: StageSets = {
      not_started: [],
      active: [],
      testing: [],
      blocked: [],
      terminal: [],
      cancelled: [],
    };
    STATUS_POOL.forEach((id, i) => {
      // Keep '0' unmapped so the unmapped path is reachable.
      if (id === '0') return;
      const a = assignments[i] ?? 0;
      if (a >= 1 && a <= 6) sets[STAGE_SET_KEYS[a - 1]!]!.push(id);
    });
    return sets;
  });

/** Resolves a status ID to a Stage from stage sets (mirrors core `stageForStatus`). */
export function stageForStatusSets(statusId: string, sets: StageSets): Stage {
  if (sets.not_started.includes(statusId)) return 'not_started';
  if (sets.active.includes(statusId)) return 'active';
  if (sets.testing.includes(statusId)) return 'testing';
  if (sets.blocked.includes(statusId)) return 'blocked';
  if (sets.terminal.includes(statusId) || sets.cancelled.includes(statusId)) return 'terminal';
  return 'unmapped';
}

/** A CapabilityReport with ITERATION_HISTORY at the given support level, all others supported. */
export function capabilityReportWith(
  overrides: Partial<Record<Capability, SupportLevel>> = {},
): CapabilityReport {
  return {
    entries: ALL_CAPABILITIES.map((capability) => ({
      capability,
      level: overrides[capability] ?? 'supported',
    })),
  };
}

export const supportLevelArb = fc.constantFrom<SupportLevel>('supported', 'partial', 'unsupported');

/** A minimal WorkItem for membership/as-of tests; most fields are inert placeholders. */
export function workItemArb(opts: {
  createdAtMs: number;
  currentIterationIds?: string[];
  currentStatusId?: string;
  currentBlocked?: boolean;
  assignee?: PersonContext | null;
}): fc.Arbitrary<WorkItem> {
  return fc.record({
    sourceId: fc.constant('W-1'),
    key: fc.constant('TST-1'),
    type: fc.constant('Task'),
    title: fc.constant('t'),
    currentStatusId: fc.constant(opts.currentStatusId ?? '10'),
    currentStage: fc.constant<Stage>('active'),
    createdAt: fc.constant({ utcMs: opts.createdAtMs, sourceOffset: '+00:00' }),
    updatedAt: fc.constant(null),
    resolvedAt: fc.constant(null),
    currentIterationIds: fc.constant(opts.currentIterationIds ?? []),
    currentBlocked: fc.constant(opts.currentBlocked ?? false),
    projectId: fc.constant('P1'),
    sourceLink: fc.constant(null),
    assignee: fc.constant(opts.assignee ?? null),
  });
}

/** Builds an iteration_change FlowEvent at `atMs` toggling membership of `iterationId`. */
export function iterationChangeEvent(
  atMs: number,
  position: number,
  kind: 'add' | 'remove',
  iterationId: string,
): FlowEvent {
  return {
    id: `evt-it-${position}`,
    workItemId: 'W-1',
    type: 'iteration_change',
    at: { utcMs: atMs, sourceOffset: '+00:00' },
    entryId: String(900 + position),
    position,
    from: null,
    to: null,
    added: kind === 'add' ? [iterationId] : [],
    removed: kind === 'remove' ? [iterationId] : [],
    actor: null,
  };
}

/** Builds a status_change FlowEvent. */
export function statusChangeEvent(
  atMs: number,
  position: number,
  from: string,
  to: string,
): FlowEvent {
  return {
    id: `evt-st-${position}`,
    workItemId: 'W-1',
    type: 'status_change',
    at: { utcMs: atMs, sourceOffset: '+00:00' },
    entryId: String(900 + position),
    position,
    from,
    to,
    actor: null,
  };
}

/** Builds a blocking_change FlowEvent. */
export function blockingChangeEvent(atMs: number, position: number, blocked: boolean): FlowEvent {
  return {
    id: `evt-bl-${position}`,
    workItemId: 'W-1',
    type: 'blocking_change',
    at: { utcMs: atMs, sourceOffset: '+00:00' },
    entryId: String(900 + position),
    position,
    from: null,
    to: null,
    blocked,
    actor: null,
  };
}

/** Builds a field_update (assignee) FlowEvent. */
export function assigneeChangeEvent(
  atMs: number,
  position: number,
  from: string | null,
  to: string | null,
): FlowEvent {
  return {
    id: `evt-as-${position}`,
    workItemId: 'W-1',
    type: 'field_update',
    at: { utcMs: atMs, sourceOffset: '+00:00' },
    entryId: String(900 + position),
    position,
    from,
    to,
    actor: null,
  };
}

// ---------------------------------------------------------------------------
// Whole-pipeline EvidenceInput scenarios (properties 76, 77, 78, 81, 83)
// ---------------------------------------------------------------------------

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveThresholds } from '@/lib/diagnostics/core/thresholdResolver';
import type { EvidenceInput, TeamConfiguration } from '@/lib/diagnostics/core/types';

const SCENARIO_DIR = join(__dirname, '..', '..', 'fixtures', 'diagnostics', 'working-days-dst-holiday');

/** Realistic seed: team configuration, Iteration and As_Of_Time of a recorded golden fixture. */
const SEED_CONFIG = JSON.parse(readFileSync(join(SCENARIO_DIR, 'config.json'), 'utf8')) as TeamConfiguration;
const SEED_INPUT = JSON.parse(readFileSync(join(SCENARIO_DIR, 'input.json'), 'utf8')) as Pick<
  EvidenceInput,
  'iteration' | 'capabilities' | 'asOf'
>;
const ITERATION_START_MS = Date.parse(SEED_INPUT.iteration.startTime ?? '');
const HOUR_MS = 3_600_000;
const SCENARIO_STATUSES = ['s-todo', 's-active', 's-test', 's-blocked', 's-done', 's-cancelled'] as const;

function scenarioStage(statusId: string): Stage {
  const { sets } = SEED_CONFIG;
  if (sets.not_started.includes(statusId)) return 'not_started';
  if (sets.active.includes(statusId)) return 'active';
  if (sets.testing.includes(statusId)) return 'testing';
  if (sets.blocked.includes(statusId)) return 'blocked';
  if (sets.terminal.includes(statusId)) return 'terminal';
  return 'unmapped';
}

/** Free-text tokens that must never reach Observation text (R25.3, R26.1). */
export interface ScenarioTokens {
  titles: string[];
  keys: string[];
  people: string[];
  iterationName: string;
}

export interface EvidenceScenario {
  input: EvidenceInput;
  tokens: ScenarioTokens;
}

const scenarioItemArb = fc.record({
  statusPath: fc.array(fc.constantFrom(...SCENARIO_STATUSES, 's-active', 's-test'), { minLength: 1, maxLength: 4 }),
  offsetsHours: fc.array(fc.integer({ min: 1, max: 280 }), { minLength: 4, maxLength: 4 }),
  blockOffsetsHours: fc.array(fc.integer({ min: 1, max: 280 }), { maxLength: 4 }),
  createdBeforeStart: fc.boolean(),
  inIteration: fc.constantFrom(true, true, true, true, false),
  // Mostly Full_History so completeness stays above the 0.9 minimum and pattern rules fire.
  full: fc.constantFrom(true, true, true, true, true, true, true, true, true, false),
  token: fc.nat({ max: 99_999 }),
});

const levelArb = fc.constantFrom<SupportLevel>('supported', 'supported', 'supported', 'supported', 'supported', 'supported', 'partial', 'unsupported');

/**
 * Multi-item EvidenceInput built by perturbing the `working-days-dst-holiday`
 * golden fixture (config, Iteration, As_Of_Time). Items carry a status path, blocking
 * toggles, assignees and actors, and distinctive free-text tokens.
 */
export const evidenceScenarioArb: fc.Arbitrary<EvidenceScenario> = fc
  .record({
    items: fc.array(scenarioItemArb, { minLength: 1, maxLength: 6 }),
    asOfDays: fc.integer({ min: 1, max: 12 }),
    levels: fc.array(levelArb, { minLength: ALL_CAPABILITIES.length, maxLength: ALL_CAPABILITIES.length }),
    freezeThresholds: fc.boolean(),
  })
  .map(({ items: specs, asOfDays, levels, freezeThresholds }): EvidenceScenario => {
    const asOf = ITERATION_START_MS + asOfDays * 24 * HOUR_MS;
    const workItems: WorkItem[] = [];
    const events: FlowEvent[] = [];
    const history: EvidenceInput['history'] = {};
    const tokens: ScenarioTokens = { titles: [], keys: [], people: [], iterationName: 'Iterzqx Alpha' };

    specs.forEach((spec, i) => {
      const sourceId = `2000${i}`;
      const person: PersonContext = { ref: `p_zqxref${spec.token}x${i}`, displayName: `Zqxname${spec.token}x${i} Smith` };
      const createdMs = ITERATION_START_MS + (spec.createdBeforeStart ? -48 * HOUR_MS : HOUR_MS);
      const offsets = [...spec.offsetsHours].sort((a, b) => a - b).slice(0, spec.statusPath.length);
      let previous = 'not-set';
      let current = 's-todo';
      let position = 0;
      const push = (e: Omit<FlowEvent, 'id' | 'workItemId' | 'entryId' | 'position' | 'actor' | 'from' | 'to'> & Partial<Pick<FlowEvent, 'from' | 'to'>>): void => {
        position += 1;
        events.push({
          from: null,
          to: null,
          ...e,
          id: `ev-${sourceId}-${position}`,
          workItemId: sourceId,
          entryId: `${900 + position}`,
          position: 0,
          actor: person,
        });
      };
      void previous;
      if (spec.inIteration) {
        push({ type: 'iteration_change', at: { utcMs: createdMs, sourceOffset: '+00:00' }, added: ['IT-1'], removed: [] });
      }
      spec.statusPath.forEach((statusId, k) => {
        push({
          type: 'status_change',
          at: { utcMs: ITERATION_START_MS + (offsets[k] ?? 1) * HOUR_MS, sourceOffset: '+00:00' },
          from: current,
          to: statusId,
          fromStage: scenarioStage(current),
          toStage: scenarioStage(statusId),
        });
        previous = current;
        current = statusId;
      });
      let blocked = false;
      [...spec.blockOffsetsHours].sort((a, b) => a - b).forEach((h) => {
        blocked = !blocked;
        push({ type: 'blocking_change', at: { utcMs: ITERATION_START_MS + h * HOUR_MS, sourceOffset: '+00:00' }, blocked });
      });
      const title = `Titlezqx${spec.token}x${i}`;
      const key = `ZQX-${spec.token}${i}`;
      tokens.titles.push(title);
      tokens.keys.push(key);
      tokens.people.push(person.ref, person.displayName);
      workItems.push({
        sourceId,
        key,
        type: 'Task',
        title,
        currentStatusId: current,
        currentStage: scenarioStage(current),
        createdAt: { utcMs: createdMs, sourceOffset: '+00:00' },
        updatedAt: { utcMs: ITERATION_START_MS + (offsets[0] ?? 1) * HOUR_MS, sourceOffset: '+00:00' },
        resolvedAt: null,
        currentIterationIds: spec.inIteration ? ['IT-1'] : [],
        currentBlocked: blocked,
        projectId: 'SCOPE-1',
        sourceLink: `https://example.atlassian.net/browse/${key}`,
        assignee: person,
      });
      history[sourceId] = spec.full ? 'full' : 'partial';
    });

    return {
      tokens,
      input: {
        items: workItems,
        events,
        history,
        reasonCodes: {},
        iteration: { ...SEED_INPUT.iteration, name: tokens.iterationName },
        earlierIterations: [],
        asOf,
        config: SEED_CONFIG,
        capabilities: {
          ...SEED_INPUT.capabilities,
          entries: ALL_CAPABILITIES.map((capability, idx) => ({
            ...(SEED_INPUT.capabilities.entries.find((e) => e.capability === capability) ?? { capability }),
            level: levels[idx] ?? 'supported',
          })) as CapabilityReport['entries'],
        },
        thresholds: freezeThresholds ? resolveThresholds(SEED_CONFIG) : [],
        ruleSet: { version: 'diagnostics-rules@1.0.0', rules: {}, prohibitedTermsVersion: 'prohibited-terms@1.0.0' },
      },
    };
  });

/** Deterministic permutation of `values` driven by one sort key per element. */
export function permuteByKeys<T>(values: readonly T[], keys: readonly number[]): T[] {
  return values
    .map((value, index) => ({ value, key: keys[index] ?? 0, index }))
    .sort((a, b) => a.key - b.key || a.index - b.index)
    .map((entry) => entry.value);
}

// ---------------------------------------------------------------------------
// Completeness / Quality_State (group 7)
// ---------------------------------------------------------------------------

export const reasonCodeArb: fc.Arbitrary<import('@/lib/diagnostics/core/types').ReasonCode | null> =
  fc.constantFrom(
    null,
    'DELETED_OR_MOVED',
    'MOVED_OUT_OF_SCOPE',
    'EXCLUDED_PERMISSION',
    'EXCLUDED_ERROR',
  );

/** Referenced Work_Items with distinct source IDs `wi-<n>` (n < 40). */
export const uniqueReferencedItemsArb: fc.Arbitrary<
  import('@/lib/diagnostics/core/completeness').ReferencedItem[]
> = fc.uniqueArray(fc.integer({ min: 0, max: 39 }), { maxLength: 25 }).chain((ids) =>
  fc.tuple(
    ...ids.map((n) =>
      fc.record({
        sourceId: fc.constant(`wi-${n}`),
        historyState: fc.constantFrom<'full' | 'partial'>('full', 'partial'),
        membership: fc.constantFrom<'member' | 'unknown'>('member', 'unknown'),
        reasonCode: reasonCodeArb,
      }),
    ),
  ),
) as fc.Arbitrary<import('@/lib/diagnostics/core/completeness').ReferencedItem[]>;
