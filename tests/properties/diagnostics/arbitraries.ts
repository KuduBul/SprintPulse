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
