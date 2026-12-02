import 'server-only';
import { prisma } from '@/lib/db/client';
import type {
  BaselineSnapshotInput,
  ThresholdContext,
} from '@/lib/diagnostics/core/thresholdResolver';
import { selectBaselineIterations } from '@/lib/diagnostics/core/thresholdBaseline';
import {
  selectPreviousPublishedSnapshot,
  type PublishedSnapshotRef,
} from '@/lib/diagnostics/core/previousSnapshot';
import type { ContinuityBasis } from '@/lib/diagnostics/core/continuity';
import type { StageVisitEvent } from '@/lib/diagnostics/core/percentile';
import type {
  IterationSummary,
  QualityState,
  ResolvedThreshold,
  RuleId,
  TeamConfiguration,
} from '@/lib/diagnostics/core/types';

/**
 * Read-only database access for the Milestone 4 evidence inputs (tasks 23.6,
 * 23.9, 23.11). Everything here reads PUBLISHED Evidence_Snapshots already
 * stored; it makes no Connector_Port request (R23.2) and writes nothing. The
 * pure core receives the results as plain data.
 */

/** Board/status config as stored on `ConfigurationSnapshot` and the DISCOVER cursor. */
export interface BoardConfigLike {
  columns: { name: string; statusIds: string[] }[];
  statuses: { id: string; name: string; category: string }[];
  scopeFilter: { id: string | null; query: string | null };
}

function toMs(value: Date | null): number | null {
  return value ? value.getTime() : null;
}

/** Highest-revision published Snapshot per Iteration of one Connection_Scope. */
async function loadPublishedRefs(
  tenantKey: string,
  connectionScopeId: string,
): Promise<{ refs: PublishedSnapshotRef[]; iterations: Map<string, IterationSummary> }> {
  const rows = await prisma.evidenceSnapshot.findMany({
    where: { tenantKey, connectionScopeId, status: 'published' },
    orderBy: [{ iterationStart: 'asc' }, { revision: 'desc' }],
    select: { id: true, iterationId: true, iterationStart: true, revision: true, iteration: true },
  });
  const refs: PublishedSnapshotRef[] = [];
  const iterations = new Map<string, IterationSummary>();
  for (const row of rows) {
    refs.push({
      id: row.id,
      iterationId: row.iterationId,
      iterationStartMs: toMs(row.iterationStart),
      revision: row.revision ?? 0,
    });
    if (!iterations.has(row.iterationId)) {
      iterations.set(row.iterationId, row.iteration as unknown as IterationSummary);
    }
  }
  return { refs, iterations };
}

function latestRevisionByIteration(refs: readonly PublishedSnapshotRef[]): Map<string, PublishedSnapshotRef> {
  const latest = new Map<string, PublishedSnapshotRef>();
  for (const ref of refs) {
    const current = latest.get(ref.iterationId);
    if (!current || ref.revision > current.revision) latest.set(ref.iterationId, ref);
  }
  return latest;
}

function needsBaseline(config: TeamConfiguration): boolean {
  return Object.values(config.thresholds).some((d) => d?.source === 'team_percentile');
}

/**
 * Build the {@link ThresholdContext} for resolving thresholds. Published
 * Snapshots are read only when a `team_percentile` rule is configured.
 *
 * Candidate Iterations come from the DISCOVER cursor (`earlierIterations`);
 * a cursor from an older job without them falls back to the Iterations of the
 * published Snapshots of the Scope (an unpublished Iteration cannot be a
 * baseline anyway, so only the "last N" window can differ).
 */
export async function loadThresholdContext(args: {
  tenantKey: string;
  connectionScopeId: string;
  iteration: IterationSummary;
  cursorIterations: IterationSummary[] | undefined;
  config: TeamConfiguration;
}): Promise<ThresholdContext> {
  const { tenantKey, connectionScopeId, iteration, cursorIterations, config } = args;
  const base: ThresholdContext = {
    iteration,
    candidateIterations: cursorIterations ?? [],
    baselines: [],
  };
  if (!needsBaseline(config)) return base;

  const { refs, iterations } = await loadPublishedRefs(tenantKey, connectionScopeId);
  const candidates = cursorIterations ?? [...iterations.values()];
  const latest = latestRevisionByIteration(refs);

  // The widest N configured, so one read serves every Stage-age rule.
  const maxCount = Math.max(
    ...Object.values(config.thresholds).map((d) => (d?.source === 'team_percentile' ? (d.iterations ?? 6) : 0)),
  );
  const { used } = selectBaselineIterations(iteration, candidates, maxCount, new Set(latest.keys()));

  const baselines: BaselineSnapshotInput[] = [];
  for (const it of used) {
    const ref = latest.get(it.id);
    if (!ref) continue;
    const [events, fullItems] = await Promise.all([
      prisma.snapshotFlowEvent.findMany({
        where: { snapshotId: ref.id, tenantKey, data: { path: ['type'], equals: 'status_change' } },
        select: { data: true },
      }),
      prisma.snapshotWorkItem.findMany({
        where: { snapshotId: ref.id, tenantKey, results: { path: ['historyState'], equals: 'full' } },
        select: { sourceId: true },
      }),
    ]);
    baselines.push({
      iterationId: it.id,
      snapshotId: ref.id,
      events: events.map((e) => e.data as unknown as StageVisitEvent),
      fullHistoryItemIds: fullItems.map((i) => i.sourceId),
    });
  }
  return { ...base, candidateIterations: candidates, baselines };
}

/**
 * Thresholds frozen with the most recent published Snapshot of a Scope (latest
 * Iteration start, highest revision), for the mapping editor. Read-only; `null`
 * for a foreign or missing Scope (same as "no Snapshot yet" to the caller).
 */
export async function loadLatestResolvedThresholds(
  tenantKey: string,
  connectionScopeId: string,
): Promise<{ snapshotId: string; thresholds: ResolvedThreshold[] } | null> {
  const scope = await prisma.connectionScope.findFirst({
    where: { id: connectionScopeId, tenantKey, isDeleted: false },
    select: { id: true },
  });
  if (!scope) return null;
  const row = await prisma.evidenceSnapshot.findFirst({
    where: { connectionScopeId: scope.id, tenantKey, status: 'published' },
    orderBy: [{ iterationStart: { sort: 'desc', nulls: 'last' } }, { revision: 'desc' }],
    select: { id: true, thresholds: true },
  });
  if (!row) return null;
  return { snapshotId: row.id, thresholds: (row.thresholds as unknown as ResolvedThreshold[]) ?? [] };
}

/** Columns/statuses are "not compared" when the source gave no board data. */
export function basisFromBoard(board: BoardConfigLike | null): {
  columns: ContinuityBasis['columns'];
  statuses: ContinuityBasis['statuses'];
  scopeFilter: ContinuityBasis['scopeFilter'];
} {
  if (!board) return { columns: null, statuses: null, scopeFilter: null };
  const columnsMissing = board.columns.length === 0 && board.scopeFilter.id === null;
  return {
    columns: columnsMissing ? null : board.columns,
    statuses: board.statuses.length > 0 ? board.statuses : null,
    scopeFilter: columnsMissing ? null : board.scopeFilter,
  };
}

/**
 * Previous_Published_Snapshot basis for continuity (R27.13, R28.10): the
 * highest published revision of the Iteration with the latest start strictly
 * before this Iteration's start, in the same Connection_Scope. `null` when none.
 */
export async function loadPreviousBasis(args: {
  tenantKey: string;
  connectionScopeId: string;
  iteration: IterationSummary;
}): Promise<{ snapshotId: string; basis: ContinuityBasis } | null> {
  const { tenantKey, connectionScopeId, iteration } = args;
  const startMs = iteration.startTime ? Date.parse(iteration.startTime) : Number.NaN;
  const { refs } = await loadPublishedRefs(tenantKey, connectionScopeId);
  const previous = selectPreviousPublishedSnapshot(
    { iterationId: iteration.id, iterationStartMs: Number.isNaN(startMs) ? null : startMs },
    [...latestRevisionByIteration(refs).values()],
  );
  if (!previous) return null;

  const row = await prisma.evidenceSnapshot.findFirst({
    where: { id: previous.id, tenantKey, status: 'published' },
    select: {
      configVersion: true,
      config: true,
      ruleSet: true,
      thresholds: true,
      qualityState: true,
      configurationSnapshot: { select: { board: true, statuses: true } },
    },
  });
  if (!row) return null;

  const config = row.config as unknown as TeamConfiguration;
  const boardJson = (row.configurationSnapshot?.board ?? null) as {
    columns?: BoardConfigLike['columns'];
    scopeFilter?: BoardConfigLike['scopeFilter'];
  } | null;
  const board: BoardConfigLike | null = row.configurationSnapshot
    ? {
        columns: boardJson?.columns ?? [],
        statuses: (row.configurationSnapshot.statuses as unknown as BoardConfigLike['statuses']) ?? [],
        scopeFilter: boardJson?.scopeFilter ?? { id: null, query: null },
      }
    : null;
  const rules = ((row.ruleSet as unknown as { rules?: Partial<Record<RuleId, string>> }).rules ?? {});

  return {
    snapshotId: previous.id,
    basis: {
      configVersion: row.configVersion,
      config: {
        scopeId: config.scopeId,
        sets: config.sets,
        stageRanks: config.stageRanks,
        thresholds: config.thresholds,
        percentileMinSampleSize: config.percentileMinSampleSize ?? 20,
      },
      ruleVersions: rules,
      ...basisFromBoard(board),
      qualityState: row.qualityState as QualityState,
      thresholds: (row.thresholds as unknown as ResolvedThreshold[]) ?? [],
    },
  };
}
