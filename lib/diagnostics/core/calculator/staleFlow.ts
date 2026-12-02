/**
 * Status age and stale flow calculation (R16.1, R16.4, R16.5, R19) —
 * `calculator/staleFlow.ts`.
 *
 * One pure entry point, {@link computeStaleFlow}, which derives three
 * per-Work_Item, tri-state Working_Day counts for an Iteration_Member:
 *
 *  - **status age** — Working_Days from the most recent `status_change`
 *    Flow_Event at or before the As_Of_Time (or the creation time when there is
 *    none) to the As_Of_Time (R16.1, R16.5). The exact source status ID, not
 *    the Stage, defines the age; it is reported alongside for context (R16.1).
 *  - **days since last update** — for an `active`-Stage item only, Working_Days
 *    from the as-of updated time to the As_Of_Time (R19.1). The as-of updated
 *    time is the Work_Item updated time when that is at or before the
 *    As_Of_Time; otherwise V1 cannot reconstruct it (no any-field history, D9)
 *    so the value is `unknown('UPDATED_AFTER_AS_OF')` (R19.3).
 *  - **days since last flow event** — for an `active`-Stage item only,
 *    Working_Days from the most recent `status_change`, `iteration_change` or
 *    `blocking_change` Flow_Event at or before the As_Of_Time (or the creation
 *    time when there is none) to the As_Of_Time (R19.2, R19.5). `field_update`
 *    events and events after the As_Of_Time are excluded (R19.2).
 *
 * Gating and unknowns:
 *  - a history that is not Full_History makes every value `unknown`
 *    (`PARTIAL_HISTORY`), never 0 or a current-value substitute (R16.4, R19.4);
 *  - an item whose as-of Stage is not `active` yields no stale values and is
 *    excluded from the stale-flow Measure's sample size (R19.6): the two stale
 *    counts are `null`, which the Measure builder reads as "not in the sample";
 *  - `WORKING_CALENDAR_INVALID` from the Working_Day helper propagates as the
 *    unknown reason, so an invalid timezone or empty working week never falls
 *    back to a count (R16.6 via `workingDays`).
 *
 * Invariant (R19.7): when both stale counts are known, days since last update
 * is less than or equal to days since last flow event, and both are
 * non-negative fractional Working_Day counts. This holds by construction —
 * the "last flow event" instant is never later than the "last update" instant
 * for an item whose updated time is at or before the As_Of_Time, and both
 * intervals end at the As_Of_Time.
 *
 * Purity contract for everything under `lib/diagnostics/core` (R13.10, design D1):
 *   - no clock reads (`Date.now`, `new Date()` for "now"), no randomness;
 *   - no I/O (`fetch`, Prisma), no framework or connector imports;
 *   - no source-system vocabulary.
 * The As_Of_Time and every other instant are supplied as UTC epoch
 * milliseconds; the as-of Stage is supplied by the As_Of_Reconstructor.
 *
 * Example (synthetic data only):
 *   const res = computeStaleFlow({
 *     item,                 // updatedAt at or before asOf, currentStage active
 *     events,               // status / iteration / blocking / field Flow_Events
 *     asOf: 10_000,
 *     asOfStage: known('active'),
 *     historyState: 'full',
 *     calendar: workingCalendarFrom(config),
 *   });
 *   res.statusAgeWorkingDays;        // Tri<number>
 *   res.daysSinceLastUpdate;         // Tri<number> | null (null when not active)
 *   res.daysSinceLastFlowEvent;      // Tri<number> | null
 */
import type { AsOfReconstructionInput } from '../asOfReconstructor';
import type { WorkingCalendar } from '../workingDays';
import { workingDays } from '../workingDays';
import type { FlowEvent, HistoryState, Stage, Tri } from '../types';
import { known, unknown } from '../types';

/**
 * V1 does not fetch an any-field changelog, so an updated time later than the
 * As_Of_Time cannot be reconstructed from a `field_update` Flow_Event (D9,
 * R19.1 second sentence). This connector-independent constant marks the single
 * place a later switch to full field history would flip; while it is `false`
 * the `updated`-after-As_Of case is always `unknown('UPDATED_AFTER_AS_OF')`.
 */
export const ANY_FIELD_HISTORY = false as const;

/** Flow_Event types that count as "flow movement" for R19.2 (excludes `field_update`). */
const FLOW_EVENT_TYPES: ReadonlySet<FlowEvent['type']> = new Set<FlowEvent['type']>([
  'status_change',
  'iteration_change',
  'blocking_change',
]);

/**
 * Input to {@link computeStaleFlow}. All instants are UTC epoch milliseconds.
 * Only this Work_Item's Flow_Events should be supplied, ordered non-decreasing
 * in time (R13.7). The as-of Stage comes from {@link reconstructAsOf}; pass its
 * `AsOfState.stage` straight through.
 */
export interface StaleFlowInput {
  /** The Work_Item being evaluated. Supplies creation and updated instants. */
  item: AsOfReconstructionInput['item'];
  /** The Work_Item's Flow_Events, ordered non-decreasing in time (R13.7). */
  events: FlowEvent[];
  /** As_Of_Time, UTC ms. The end instant of every age interval (R16.1, R19.1, R19.2). */
  asOf: number;
  /**
   * The Work_Item's Flow Stage at the As_Of_Time, from the As_Of_Reconstructor.
   * Stage gating (R19.6) uses this; an `unknown` Stage suppresses stale values.
   */
  asOfStage: Tri<Stage>;
  /** Whether the Work_Item has Full_History; anything but `'full'` → unknown (R16.4, R19.4). */
  historyState: HistoryState;
  /** Business-timezone Working_Day calendar (R16.3), from `workingCalendarFrom`. */
  calendar: WorkingCalendar;
}

/**
 * Stale-flow result for one Work_Item. The two stale counts are `null` when the
 * item is not in the active Stage at the As_Of_Time, which the Measure builder
 * reads as "excluded from the sample" (R19.6); otherwise they are tri-state.
 */
export interface StaleFlowResult {
  /** Exact source status ID whose age is reported, when known (R16.1). */
  statusId: Tri<string>;
  /** Status age in Working_Days (R16.1, R16.3, R16.5); `unknown` on partial history (R16.4). */
  statusAgeWorkingDays: Tri<number>;
  /** Days since last update in Working_Days; `null` when not active-Stage (R19.1, R19.3, R19.6). */
  daysSinceLastUpdate: Tri<number> | null;
  /** Days since last flow event in Working_Days; `null` when not active-Stage (R19.2, R19.4, R19.5, R19.6). */
  daysSinceLastFlowEvent: Tri<number> | null;
}

/** Timestamp of the most recent matching Flow_Event at or before `asOf`, or undefined. */
function lastEventAtOrBefore(
  events: FlowEvent[],
  asOf: number,
  matches: (e: FlowEvent) => boolean,
): number | undefined {
  // Events are ordered non-decreasing in time (R13.7); scan for the latest match.
  let latest: number | undefined;
  for (const e of events) {
    if (e.at.utcMs > asOf) continue;
    if (matches(e)) latest = e.at.utcMs;
  }
  return latest;
}

/**
 * Computes status age and stale-flow counts for one Iteration_Member
 * (R16.1, R16.4, R16.5, R19.1–R19.7).
 *
 * Steps:
 * - **Partial history (R16.4, R19.4):** every value is `unknown('PARTIAL_HISTORY')`;
 *   stale counts stay tri-state (not `null`) so the Measure still records them
 *   as `excludedUnknown` rather than silently dropping the item.
 * - **Status age (R16.1, R16.5):** start = most recent `status_change` at or
 *   before the As_Of_Time, else the creation time; end = As_Of_Time; counted in
 *   Working_Days. The exact status ID at that start is reported.
 * - **Stage gating (R19.6):** when the as-of Stage is not `active` (including an
 *   `unknown` Stage), both stale counts are `null` and the item leaves the
 *   stale-flow sample. Status age is still reported.
 * - **Days since last update (R19.1, R19.3):** `updatedAt <= asOf` →
 *   Working_Days from `updatedAt` to the As_Of_Time; otherwise, because V1 has
 *   no any-field history ({@link ANY_FIELD_HISTORY}), `unknown('UPDATED_AFTER_AS_OF')`.
 *   A missing updated time (UPDATED_TIMESTAMP unsupported) is likewise unknown.
 * - **Days since last flow event (R19.2, R19.5):** start = most recent
 *   `status_change` / `iteration_change` / `blocking_change` at or before the
 *   As_Of_Time, else the creation time; end = As_Of_Time; counted in Working_Days.
 */
export function computeStaleFlow(input: StaleFlowInput): StaleFlowResult {
  const { item, events, asOf, asOfStage, historyState, calendar } = input;

  // R16.4 / R19.4: partial history makes every value unknown, never 0 or a
  // value derived from the last retrieved Flow_Event. Stale counts stay
  // tri-state so the Measure counts them as excludedUnknown, not out-of-sample.
  if (historyState !== 'full') {
    return {
      statusId: unknown('PARTIAL_HISTORY'),
      statusAgeWorkingDays: unknown('PARTIAL_HISTORY'),
      daysSinceLastUpdate: unknown('PARTIAL_HISTORY'),
      daysSinceLastFlowEvent: unknown('PARTIAL_HISTORY'),
    };
  }

  // An item created after the As_Of_Time did not exist yet (e.g. a closed
  // Iteration evaluated at its end, with later items returned by supplementary
  // discovery). It has no status age and leaves the stale-flow sample, exactly
  // like a non-active item; never a negative working-day range.
  if (item.createdAt.utcMs > asOf) {
    return {
      statusId: unknown('NO_SAMPLE'),
      statusAgeWorkingDays: unknown('NO_SAMPLE'),
      daysSinceLastUpdate: null,
      daysSinceLastFlowEvent: null,
    };
  }

  // Status age start: last status_change at or before asOf, else creation (R16.1, R16.5).
  const lastStatusChange = events.filter(
    (e) => e.type === 'status_change' && e.at.utcMs <= asOf,
  );
  const latestStatus = lastStatusChange.at(-1);
  const statusAgeStart = latestStatus?.at.utcMs ?? item.createdAt.utcMs;
  const statusAgeWorkingDays = workingDays(statusAgeStart, asOf, calendar);

  // Exact source status ID whose age is reported (R16.1): the target of the
  // latest status_change, or the item's status at creation when there is none.
  const statusId: Tri<string> = known(
    latestStatus?.to ?? (events.find((e) => e.type === 'status_change')?.from ?? item.currentStatusId),
  );

  // R19.6: stale values apply only to active-Stage items; others are excluded
  // from the stale-flow Measure (null signals out-of-sample to the builder).
  if (!(asOfStage.known && asOfStage.value === 'active')) {
    return {
      statusId,
      statusAgeWorkingDays,
      daysSinceLastUpdate: null,
      daysSinceLastFlowEvent: null,
    };
  }

  // Days since last update (R19.1, R19.3).
  let daysSinceLastUpdate: Tri<number>;
  const updatedMs = item.updatedAt?.utcMs;
  if (updatedMs === undefined) {
    // UPDATED_TIMESTAMP unsupported or no updated time retrieved (R19.3).
    daysSinceLastUpdate = unknown('UPDATED_AFTER_AS_OF');
  } else if (updatedMs <= asOf) {
    daysSinceLastUpdate = workingDays(updatedMs, asOf, calendar);
  } else if (ANY_FIELD_HISTORY) {
    // Future branch (D9): reconstruct the as-of updated time from the latest
    // Flow_Event of any type at or before asOf, else the creation time.
    const anyEvent = lastEventAtOrBefore(events, asOf, () => true);
    daysSinceLastUpdate = workingDays(anyEvent ?? item.createdAt.utcMs, asOf, calendar);
  } else {
    // V1: updated time is after asOf and there is no any-field history (R19.3).
    daysSinceLastUpdate = unknown('UPDATED_AFTER_AS_OF');
  }

  // Days since last flow event (R19.2, R19.5): newest status/iteration/blocking
  // change at or before asOf, else the creation time. field_update excluded.
  const lastFlow = lastEventAtOrBefore(events, asOf, (e) => FLOW_EVENT_TYPES.has(e.type));
  const daysSinceLastFlowEvent = workingDays(lastFlow ?? item.createdAt.utcMs, asOf, calendar);

  return { statusId, statusAgeWorkingDays, daysSinceLastUpdate, daysSinceLastFlowEvent };
}
