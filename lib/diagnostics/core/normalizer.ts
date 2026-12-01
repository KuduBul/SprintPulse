/**
 * Normalizer (R13.1–R13.9, R13.11–R13.13, R8.9) — `normalizer.ts`.
 *
 * Builds connector-neutral `WorkItem`s and `FlowEvent`s from the `SourceRecord`
 * shapes (`SourceItem` / `SourceHistory`) produced by the Jira payload mapper.
 * This is the second half of the split Normalizer: the mapper owns every Jira
 * field name, so this module sees only neutral vocabulary and stays in the pure
 * core (R13.10, design D1).
 *
 * Purity contract for everything under `lib/diagnostics/core`:
 *   - no clock reads (`Date.now`, `new Date()` for "now"), no randomness;
 *   - no I/O (`fetch`, Prisma), no framework or connector imports;
 *   - no source-system vocabulary.
 * `node:crypto`'s `createHash` is used only as a pure, deterministic hash of the
 * supplied inputs — no randomness is drawn from it.
 *
 * Determinism (R13.3, R13.7, R13.11): normalizing twice, or after permuting the
 * input issues and changelog entries, produces identical Work_Items and
 * Flow_Events — identical IDs and identical order.
 *
 * Example (synthetic data only):
 *   const out = normalize({
 *     items: [sourceItem],
 *     histories: [sourceHistory],
 *     config: teamConfiguration,
 *   });
 *   out.workItems;        // deduped by source ID, sorted by source ID
 *   out.flowEvents;       // hashed IDs, non-decreasing in time
 *   out.unmappedStatuses; // one QualityIssue per distinct unmapped status
 *   out.malformed;        // isolated records that failed to parse
 */
import { createHash } from 'node:crypto';

import type {
  Instant,
  PersonContext,
  Stage,
  TeamConfiguration,
  WorkItem,
  FlowEvent,
  FlowEventType,
  QualityIssue,
} from './types';
import type {
  SourceItem,
  SourceHistory,
  SourceHistoryEntry,
  SourceHistoryItem,
  SourcePerson,
} from '../connectors/jira/mapJiraPayload';

// ---------------------------------------------------------------------------
// Input and output shapes
// ---------------------------------------------------------------------------

/** Input to the Normalizer: stored neutral records plus the stage mapping. */
export interface NormalizeInput {
  /** Current snapshots, one per source item (duplicates deduped by source ID). */
  items: SourceItem[];
  /** Relevant changelog, one record per source item. */
  histories: SourceHistory[];
  /** Carries the status→Stage sets (`config.sets`) and status display names. */
  config: Pick<TeamConfiguration, 'sets' | 'statuses'>;
}

/** A source record that failed to parse and was skipped (R13.9). */
export interface MalformedRecord {
  /** 'item' when the whole Work_Item was dropped; 'history' for an entry. */
  kind: 'item' | 'history';
  /** Source ID of the affected record; null when it could not be read. */
  sourceId: string | null;
  /** Changelog entry ID when `kind === 'history'`. */
  entryId?: string;
  /** Machine-readable reason, e.g. 'MISSING_SOURCE_ID', 'UNPARSEABLE_TIMESTAMP'. */
  reason: string;
}

export interface NormalizeOutput {
  /** Deduped by source ID, sorted ascending by source ID (R13.1, R13.3, R8.9). */
  workItems: WorkItem[];
  /** Hashed IDs, ordered by (at, entryId, position) — non-decreasing in time (R13.7, R13.12). */
  flowEvents: FlowEvent[];
  /** One QualityIssue per distinct unmapped status ID (R13.8). */
  unmappedStatuses: QualityIssue[];
  /** Records skipped during parsing, never aborting the whole run (R13.9). */
  malformed: MalformedRecord[];
}

// ---------------------------------------------------------------------------
// Stage mapping (R13.8)
// ---------------------------------------------------------------------------

/**
 * Resolves a status ID to its Flow Stage from the configured sets. A status in
 * no set is `unmapped`; a cancelled status has Stage `terminal` (design: "Stage
 * of a status = the set it is in; cancelled statuses have Stage `terminal`").
 */
function stageForStatus(statusId: string, sets: TeamConfiguration['sets']): Stage {
  if (sets.not_started.includes(statusId)) return 'not_started';
  if (sets.active.includes(statusId)) return 'active';
  if (sets.testing.includes(statusId)) return 'testing';
  if (sets.blocked.includes(statusId)) return 'blocked';
  if (sets.terminal.includes(statusId) || sets.cancelled.includes(statusId)) return 'terminal';
  return 'unmapped';
}

// ---------------------------------------------------------------------------
// Flow_Event ID (R13.11) — pure deterministic hash
// ---------------------------------------------------------------------------

const SEP = '\u0000';

/** `sha256(sourceId \0 entryId \0 position)` hex, first 32 chars (design). */
function flowEventId(sourceId: string, entryId: string, position: number): string {
  return createHash('sha256')
    .update(`${sourceId}${SEP}${entryId}${SEP}${position}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
}

// ---------------------------------------------------------------------------
// Iteration list deltas (R13.4, R13.13)
// ---------------------------------------------------------------------------

/** Parses a comma-separated Iteration ID list; trims and drops empty entries. */
function parseIterationIds(value: string | null | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * Compares digit strings length-then-lexicographically (numeric-aware without a
 * locale), and falls back to code-point order otherwise. Deterministic and
 * locale-independent, unlike `localeCompare` (design note on R13.4).
 */
function numericAwareCompare(a: string, b: string): number {
  const aDigits = /^\d+$/.test(a);
  const bDigits = /^\d+$/.test(b);
  if (aDigits && bDigits) {
    if (a.length !== b.length) return a.length - b.length;
    return a < b ? -1 : a > b ? 1 : 0;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

/** `added = sort(to \ from)`, `removed = sort(from \ to)`, sorted ascending. */
function iterationDelta(
  fromIds: string[],
  toIds: string[],
): { added: string[]; removed: string[] } {
  const fromSet = new Set(fromIds);
  const toSet = new Set(toIds);
  const added = [...toSet].filter((id) => !fromSet.has(id)).sort(numericAwareCompare);
  const removed = [...fromSet].filter((id) => !toSet.has(id)).sort(numericAwareCompare);
  return { added, removed };
}

// ---------------------------------------------------------------------------
// Person context (display only; never used by core logic, R26)
// ---------------------------------------------------------------------------

/**
 * Lifts a pseudonymous `SourcePerson` to a `PersonContext`. The core never uses
 * the `displayName`; it mirrors the opaque `ref` so no PII is introduced here.
 */
function toPersonContext(person: SourcePerson | undefined): PersonContext | null {
  if (!person) return null;
  return { ref: person.ref, displayName: person.ref };
}

// ---------------------------------------------------------------------------
// Instant validation (R13.6, R13.9)
// ---------------------------------------------------------------------------

/** True when an Instant is structurally sound (parseable UTC ms + offset). */
function isValidInstant(at: Instant | null | undefined): at is Instant {
  return (
    !!at &&
    typeof at.utcMs === 'number' &&
    Number.isFinite(at.utcMs) &&
    typeof at.sourceOffset === 'string' &&
    at.sourceOffset.length > 0 &&
    // Non-positive epochs are placeholders for a missing date, never real.
    at.utcMs > 0
  );
}

// ---------------------------------------------------------------------------
// Work_Item construction (R13.1, R13.3, R13.6, R8.9)
// ---------------------------------------------------------------------------

/** Validates and builds one Work_Item, or records why the record is malformed. */
function buildWorkItem(
  source: SourceItem,
  sets: TeamConfiguration['sets'],
  malformed: MalformedRecord[],
): WorkItem | null {
  const sourceId = typeof source.sourceId === 'string' ? source.sourceId : '';
  if (sourceId.length === 0) {
    malformed.push({ kind: 'item', sourceId: null, reason: 'MISSING_SOURCE_ID' });
    return null;
  }
  if (!isValidInstant(source.createdAt)) {
    malformed.push({ kind: 'item', sourceId, reason: 'UNPARSEABLE_TIMESTAMP' });
    return null;
  }

  return {
    sourceId,
    key: source.key,
    type: source.type,
    title: source.title,
    currentStatusId: source.statusId,
    currentStage: stageForStatus(source.statusId, sets),
    createdAt: source.createdAt,
    updatedAt: isValidInstant(source.updatedAt) ? source.updatedAt : null,
    resolvedAt: isValidInstant(source.resolvedAt) ? source.resolvedAt : null,
    currentIterationIds: Array.isArray(source.iterationIds) ? [...source.iterationIds] : [],
    currentBlocked: Boolean(source.blocked),
    projectId: source.projectId,
    sourceLink: null,
    assignee: toPersonContext(source.assignee),
    // Only set when the source supplied links / classification fields, so
    // "not requested" stays distinguishable from "requested, none found".
    ...(Array.isArray(source.links)
      ? { isClone: source.links.some((l) => l.kind === 'cloned_from') }
      : {}),
    ...(source.classificationInputs
      ? {
          classificationInputs: {
            labels: [...source.classificationInputs.labels],
            components: [...source.classificationInputs.components],
            priority: source.classificationInputs.priority,
          },
        }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// Flow_Event construction (R13.2, R13.4, R13.5, R13.11, R13.13)
// ---------------------------------------------------------------------------

const FIELD_TO_EVENT_TYPE: Record<SourceHistoryItem['field'], FlowEventType> = {
  status: 'status_change',
  iteration: 'iteration_change',
  blocking: 'blocking_change',
  assignee: 'field_update',
  blocker_category: 'field_update',
};

/** Builds the Flow_Events for a single changelog entry at stable positions. */
function buildEntryEvents(
  sourceId: string,
  entry: SourceHistoryEntry,
  sets: TeamConfiguration['sets'],
): FlowEvent[] {
  const actor = toPersonContext(entry.author);
  const events: FlowEvent[] = [];

  // Position is the item's index within the entry, giving a stable per-entry
  // tiebreaker and a deterministic hash input (R13.11).
  entry.items.forEach((item, position) => {
    const base = {
      id: flowEventId(sourceId, entry.entryId, position),
      workItemId: sourceId,
      type: FIELD_TO_EVENT_TYPE[item.field],
      at: entry.at,
      entryId: entry.entryId,
      position,
      from: item.from,
      to: item.to,
      actor,
    } satisfies Omit<FlowEvent, 'fromStage' | 'toStage' | 'added' | 'removed' | 'blocked'>;

    if (item.field === 'status') {
      events.push({
        ...base,
        fromStage: item.from ? stageForStatus(item.from, sets) : undefined,
        toStage: item.to ? stageForStatus(item.to, sets) : undefined,
      });
      return;
    }

    if (item.field === 'iteration') {
      const fromIds = item.fromIds ?? parseIterationIds(item.from);
      const toIds = item.toIds ?? parseIterationIds(item.to);
      const { added, removed } = iterationDelta(fromIds, toIds);
      events.push({ ...base, added, removed });
      return;
    }

    if (item.field === 'blocking') {
      events.push({ ...base, blocked: Boolean(item.blocked) });
      return;
    }

    if (item.field === 'blocker_category') {
      // field_update carrying the neutral key; from/to are display values.
      events.push({ ...base, fieldKey: 'blocker_category' });
      return;
    }

    // assignee → field_update; no stage/iteration/blocking payload.
    events.push({ ...base });
  });

  return events;
}

// ---------------------------------------------------------------------------
// Ordering (R13.7, R13.12)
// ---------------------------------------------------------------------------

/** Orders Flow_Events by (at asc, entryId numeric-aware, position, id). */
function compareFlowEvents(a: FlowEvent, b: FlowEvent): number {
  if (a.at.utcMs !== b.at.utcMs) return a.at.utcMs - b.at.utcMs;
  const byEntry = numericAwareCompare(a.entryId, b.entryId);
  if (byEntry !== 0) return byEntry;
  if (a.position !== b.position) return a.position - b.position;
  // Final stable tiebreaker so ordering is total even for equal keys.
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Unmapped-status findings (R13.8)
// ---------------------------------------------------------------------------

/**
 * Produces exactly one QualityIssue per distinct unmapped status ID, with the
 * count of Work_Items currently in that status. Findings are sorted by status
 * ID for deterministic output.
 */
function buildUnmappedFindings(
  workItems: WorkItem[],
  config: NormalizeInput['config'],
): QualityIssue[] {
  const counts = new Map<string, number>();
  for (const item of workItems) {
    if (item.currentStage !== 'unmapped') continue;
    counts.set(item.currentStatusId, (counts.get(item.currentStatusId) ?? 0) + 1);
  }

  return [...counts.entries()]
    .sort(([a], [b]) => numericAwareCompare(a, b))
    .map(([statusId, affectedItemCount]) => {
      const name = config.statuses[statusId]?.name;
      return {
        code: 'UNMAPPED_STATUS',
        severity: 'warning',
        affectedCapabilities: [],
        affectedMeasures: [],
        affectedItemCount,
        remediation: name
          ? `Map status "${name}" (${statusId}) to a Flow Stage in the team configuration.`
          : `Map status ${statusId} to a Flow Stage in the team configuration.`,
      } satisfies QualityIssue;
    });
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Normalizes stored neutral source records into Work_Items and Flow_Events.
 *
 * Behaviour:
 * - dedupe Work_Items by source ID, keeping the first occurrence in input order
 *   (the retrieval order; nothing is recorded for a duplicate) — R13.1, R8.9;
 * - emit Flow_Events with stable hashed IDs — R13.11;
 * - carry UTC instant plus source offset, round-trip preserving — R13.6;
 * - iteration list deltas as sorted added/removed arrays — R13.4, R13.13;
 * - blocking changes become blocking_change Flow_Events — R13.2;
 * - map Stage by status ID; unmapped statuses yield Stage `unmapped` and one
 *   finding each — R13.8;
 * - isolate malformed records: skip and record, never abort — R13.9;
 * - deterministic output order: Work_Items by source ID, Flow_Events by
 *   (at, entryId, position) so time is non-decreasing — R13.3, R13.7, R13.12.
 */
export function normalize(input: NormalizeInput): NormalizeOutput {
  const { items, histories, config } = input;
  const malformed: MalformedRecord[] = [];

  // 1. Build and dedupe Work_Items by source ID (keep first occurrence).
  const byId = new Map<string, WorkItem>();
  for (const source of items) {
    const workItem = buildWorkItem(source, config.sets, malformed);
    if (!workItem) continue;
    if (!byId.has(workItem.sourceId)) byId.set(workItem.sourceId, workItem);
    // A later duplicate of an already-kept source ID is dropped silently (R13.1).
  }
  const workItems = [...byId.values()].sort((a, b) =>
    numericAwareCompare(a.sourceId, b.sourceId),
  );

  // 2. Build Flow_Events from histories. Malformed entries are isolated and the
  //    history is treated as partial downstream via the recorded reason (R13.9).
  const flowEvents: FlowEvent[] = [];
  for (const history of histories) {
    const sourceId = typeof history.sourceId === 'string' ? history.sourceId : '';
    if (sourceId.length === 0) {
      malformed.push({ kind: 'history', sourceId: null, reason: 'MISSING_SOURCE_ID' });
      continue;
    }
    // Entries the mapper dropped for an unparseable timestamp (R13.9).
    for (const dropped of history.droppedEntries ?? []) {
      malformed.push({
        kind: 'history',
        sourceId,
        entryId: dropped.entryId,
        reason: dropped.reason,
      });
    }
    for (const entry of history.entries) {
      const entryId = typeof entry.entryId === 'string' ? entry.entryId : '';
      if (entryId.length === 0) {
        malformed.push({ kind: 'history', sourceId, reason: 'MISSING_ENTRY_ID' });
        continue;
      }
      if (!isValidInstant(entry.at)) {
        malformed.push({ kind: 'history', sourceId, entryId, reason: 'UNPARSEABLE_TIMESTAMP' });
        continue; // Exclude the entry and mark history partial (R13.9).
      }
      flowEvents.push(...buildEntryEvents(sourceId, entry, config.sets));
    }
  }
  flowEvents.sort(compareFlowEvents);

  // 3. One finding per distinct unmapped status (R13.8).
  const unmappedStatuses = buildUnmappedFindings(workItems, config);

  return { workItems, flowEvents, unmappedStatuses, malformed };
}
