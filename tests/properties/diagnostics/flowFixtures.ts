/**
 * Builders for the flow-experiment calculator tests (synthetic data only).
 *
 * `makeFlowItem` turns a compact spec (creation instant, initial status, status
 * changes and Iteration membership operations) into the `FlowItemInput` the
 * calculators read, using the real `reconstructMembership` so the tests exercise
 * the same membership rules as production.
 */
import { reconstructMembership } from '@/lib/diagnostics/core/membership';
import type { FlowItemInput, StatusSets } from '@/lib/diagnostics/core/statusTimeline';
import type { FlowEvent, HistoryState, Stage, WorkItem } from '@/lib/diagnostics/core/types';
import type { WorkingCalendar } from '@/lib/diagnostics/core/workingDays';

export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;
export const ITERATION_ID = 'IT-1';

/** Status IDs: bk and rd are Backlog-like, ip/dp active, qa testing, bl blocked, dn/cl done, cx cancelled, zz unmapped. */
export const STATUS_IDS = ['bk', 'rd', 'ip', 'dp', 'qa', 'bl', 'dn', 'cl', 'cx', 'zz'] as const;

export const SETS: StatusSets = {
  not_started: ['bk', 'rd'],
  active: ['ip', 'dp'],
  testing: ['qa'],
  blocked: ['bl'],
  terminal: ['dn', 'cl'],
  cancelled: ['cx'],
};

/** Only `bk` means "not started"; `rd` (ready) and `dp` (dependency) are waiting statuses that count as started. */
export const BACKLOG: readonly string[] = ['bk'];

export const ALL_DAYS_UTC: WorkingCalendar = {
  tz: 'UTC',
  workingWeekdays: [1, 2, 3, 4, 5, 6, 7],
  holidays: [],
};

export const WEEKDAYS_UTC: WorkingCalendar = {
  tz: 'UTC',
  workingWeekdays: [1, 2, 3, 4, 5],
  holidays: [],
};

export interface FlowItemSpec {
  id: string;
  type?: string;
  createdAt: number;
  initialStatus: string;
  /** Status changes, any order; sorted ascending on build. */
  changes?: readonly { at: number; to: string }[];
  /** Whether the item is in the Iteration from creation (no `add` event needed). */
  memberFromCreation?: boolean;
  /** Membership operations, any order; sorted ascending on build. Must alternate add/remove. */
  ops?: readonly { at: number; kind: 'add' | 'remove' }[];
  historyState?: HistoryState;
  isClone?: boolean;
}

const stageOf = (status: string): Stage => {
  if (SETS.not_started.includes(status)) return 'not_started';
  if (SETS.active.includes(status)) return 'active';
  if (SETS.testing.includes(status)) return 'testing';
  if (SETS.blocked.includes(status)) return 'blocked';
  if (SETS.terminal.includes(status) || SETS.cancelled.includes(status)) return 'terminal';
  return 'unmapped';
};

/** Builds one item with its events and reconstructed membership. */
export function makeFlowItem(
  spec: FlowItemSpec,
  window: { iterationStart: number; asOf: number },
): FlowItemInput {
  const changes = [...(spec.changes ?? [])].sort((a, b) => a.at - b.at);
  const ops = [...(spec.ops ?? [])].sort((a, b) => a.at - b.at);
  const events: FlowEvent[] = [];
  let previous = spec.initialStatus;
  let position = 0;
  const base = { workItemId: spec.id, from: null, to: null, actor: null } as const;
  for (const c of changes) {
    position += 1;
    events.push({
      ...base,
      id: `ev-${spec.id}-${position}`,
      type: 'status_change',
      at: { utcMs: c.at, sourceOffset: '+00:00' },
      entryId: `${900 + position}`,
      position: 0,
      from: previous,
      to: c.to,
      fromStage: stageOf(previous),
      toStage: stageOf(c.to),
    });
    previous = c.to;
  }
  for (const o of ops) {
    position += 1;
    events.push({
      ...base,
      id: `ev-${spec.id}-${position}`,
      type: 'iteration_change',
      at: { utcMs: o.at, sourceOffset: '+00:00' },
      entryId: `${900 + position}`,
      position: 0,
      added: o.kind === 'add' ? [ITERATION_ID] : [],
      removed: o.kind === 'remove' ? [ITERATION_ID] : [],
    });
  }
  const lastOp = ops[ops.length - 1];
  const currentlyMember = lastOp ? lastOp.kind === 'add' : spec.memberFromCreation === true;
  const item: WorkItem = {
    sourceId: spec.id,
    key: `TST-${spec.id}`,
    type: spec.type ?? 'Story',
    title: 'Synthetic item',
    currentStatusId: previous,
    currentStage: stageOf(previous),
    createdAt: { utcMs: spec.createdAt, sourceOffset: '+00:00' },
    updatedAt: null,
    resolvedAt: null,
    currentIterationIds: currentlyMember ? [ITERATION_ID] : [],
    currentBlocked: false,
    projectId: 'P1',
    sourceLink: null,
    assignee: null,
    ...(spec.isClone === undefined ? {} : { isClone: spec.isClone }),
  };
  const historyState = spec.historyState ?? 'full';
  const membership = reconstructMembership({
    item,
    events,
    iterationId: ITERATION_ID,
    iterationStart: window.iterationStart,
    asOf: window.asOf,
    historyState,
    iterationHistorySupported: true,
  });
  return { item, events, historyState, membership };
}

/**
 * Membership operations including the implicit one: an item that is in the
 * Iteration from creation is added at its creation instant. Used by the
 * reference models, which must not call `reconstructMembership`.
 */
export function effectiveOps(spec: FlowItemSpec): { at: number; kind: 'add' | 'remove' }[] {
  const ops = [...(spec.ops ?? [])].sort((a, b) => a.at - b.at);
  return spec.memberFromCreation === true ? [{ at: spec.createdAt, kind: 'add' }, ...ops] : ops;
}

/** Reference membership at `t`: replay of the effective operations. */
export function memberAtReference(spec: FlowItemSpec, t: number): boolean {
  let member = false;
  for (const op of effectiveOps(spec)) {
    if (op.at > t) break;
    member = op.kind === 'add';
  }
  return member;
}
