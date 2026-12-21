import 'server-only';
import { prisma } from '@/lib/db/client';
import { experimentService as defaultExperimentService } from '@/lib/services/experimentService';
import type { ExperimentService } from '@/lib/services/experimentService';
import { configurationService as defaultConfigurationService } from '@/lib/services/configurationService';
import type { ConfigurationService } from '@/lib/services/configurationService';
import {
  buildComparison,
  type ComparisonColumnInput,
  type ComparisonResult,
  type SnapshotSummary,
} from '@/lib/diagnostics/core/comparison';
import { buildCoverage, type CoverageResult, type CoverageTargets } from '@/lib/diagnostics/core/coverage';
import { canonicalDefinition, definitionHash } from '@/lib/diagnostics/core/definitionHash';
import { MEASURE_SET_VERSION_2 } from '@/lib/diagnostics/core/measures';
import type { IterationSummary, Measure, QualityState, TeamConfiguration } from '@/lib/diagnostics/core/types';
import { withDefaults } from '@/lib/validators/diagnostics';

/**
 * Comparison_Service (flow-experiment-support tasks 19.1, 20.1; R17, R18).
 *
 * Reads only PUBLISHED Evidence_Snapshots (their stored Measures, signals and
 * frozen configuration) and hands plain summaries to the pure
 * `core/comparison.ts`. It makes no source request and never reads Work_Item,
 * flow-event or assignee rows, so no item or person data can reach the view
 * (R17.8, R20.1). The experiment is resolved through the Experiment_Service,
 * so a foreign or missing ID is the same {@link NotFoundError} (R1.4).
 *
 * For each assigned Iteration it uses the latest published revision built with
 * a default As_Of_Time mode (R17.5): completion, planned end or now. Offsets
 * and explicit instants are deliberate departures and are not picked up.
 *
 * When the board has a retro point rule (R23) the latest `retro_point` Snapshot
 * is preferred per Iteration. A Snapshot measured at another moment is still
 * shown but never counts in a period summary.
 */

export interface ComparisonOptionsInput {
  includeInProgress?: boolean;
}

export interface ComparisonDTO extends ComparisonResult {
  experimentId: string;
  experimentName: string;
  experimentStatus: string;
  connectionScopeId: string;
  /** Definition_Hash of the current Team_Configuration, or null when it cannot be read. */
  currentDefinitionHash: string | null;
}

export interface CoverageDTO extends CoverageResult {
  experimentId: string;
  experimentName: string;
}

/** The inputs the comparison was built from, for the export (raw stored Measures). */
export interface ComparisonInputsDTO {
  experimentId: string;
  columns: ComparisonColumnInput[];
  comparison: ComparisonDTO;
}

export interface ComparisonService {
  /** Same data as {@link get} plus the per-Iteration inputs; used by the export. */
  inputs(userId: string, experimentId: string, options?: ComparisonOptionsInput): Promise<ComparisonInputsDTO>;
  get(userId: string, experimentId: string, options?: ComparisonOptionsInput): Promise<ComparisonDTO>;
  coverage(userId: string, experimentId: string): Promise<CoverageDTO>;
}

export interface ComparisonServiceDeps {
  experimentService?: Pick<ExperimentService, 'get'>;
  configurationService?: Pick<ConfigurationService, 'current'>;
}

/** As_Of_Time modes that count as the default (R17.5). */
export const DEFAULT_AS_OF_MODES = ['completion', 'planned_end', 'now', 'retro_point'] as const;

interface SnapshotRow {
  id: string;
  iterationId: string;
  iteration: unknown;
  revision: number | null;
  asOf: Date;
  asOfMode: string;
  measureSetVersion: number;
  definitionHash: string | null;
  blockingSignal: string | null;
  closeLagHours: number | null;
  qualityState: string;
  config: unknown;
  thresholds: unknown;
  measures: unknown;
  publishedAt: Date | null;
  qualityIssues: { code: string }[];
}

interface LoadedSnapshot {
  summary: SnapshotSummary;
  iteration: Partial<IterationSummary>;
  config: TeamConfiguration | null;
}

function stableText(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableText).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableText(v)}`).join(',')}}`;
}

/** Thresholds as equal text when equal: rule, value, unit and source only. */
function thresholdSignature(thresholds: unknown): string {
  if (!Array.isArray(thresholds)) return '[]';
  const picked = thresholds
    .map((t) => {
      const r = (t ?? {}) as Record<string, unknown>;
      return { ruleId: r.ruleId, value: r.value, unit: r.unit, source: r.source };
    })
    .sort((a, b) => String(a.ruleId).localeCompare(String(b.ruleId)));
  return stableText(picked);
}

function filled(config: unknown): TeamConfiguration | null {
  if (typeof config !== 'object' || config === null) return null;
  try {
    return withDefaults(config as Parameters<typeof withDefaults>[0]);
  } catch {
    return null;
  }
}

function toLoaded(row: SnapshotRow, hasRetroRule: boolean): LoadedSnapshot {
  const iteration = (typeof row.iteration === 'object' && row.iteration !== null ? row.iteration : {}) as Partial<IterationSummary>;
  const config = filled(row.config);
  const definition = config
    ? (canonicalDefinition(config, row.measureSetVersion) as Record<string, unknown>)
    : null;
  const measures = Array.isArray(row.measures) ? (row.measures as Measure[]) : [];
  const blocking =
    row.blockingSignal === 'recorded' || row.blockingSignal === 'absent' ? row.blockingSignal : null;
  return {
    iteration,
    config,
    summary: {
      snapshotId: row.id,
      revision: row.revision,
      asOf: row.asOf.toISOString(),
      measureSetVersion: row.measureSetVersion,
      definitionHash: row.definitionHash,
      definition,
      thresholdSignature: thresholdSignature(row.thresholds),
      blockingSignal: blocking,
      closeLagHours: row.closeLagHours,
      cloneWarning: row.qualityIssues.some((q) => q.code === 'BULK_CLONED_ITEMS'),
      qualityState: row.qualityState as QualityState,
      // A retro-point Snapshot is the intended measurement even while the Sprint is open.
      inProgress: row.asOfMode === 'retro_point' ? false : iteration.state === 'active' || row.asOfMode === 'now',
      measures,
      asOfMode: row.asOfMode,
      ...(config ? { timezone: config.timezone } : {}),
      ...(hasRetroRule && row.asOfMode !== 'retro_point' ? { notAtRetroPoint: true } : {}),
    },
  };
}

export function createComparisonService(deps: ComparisonServiceDeps = {}): ComparisonService {
  const experiments = deps.experimentService ?? defaultExperimentService;
  const configuration = deps.configurationService ?? defaultConfigurationService;

  /** Latest published default-mode revision per Iteration, tenant-filtered. */
  async function latestSnapshots(
    userId: string,
    connectionScopeId: string,
    iterationIds: string[],
    hasRetroRule: boolean,
  ): Promise<Map<string, LoadedSnapshot>> {
    const result = new Map<string, LoadedSnapshot>();
    if (iterationIds.length === 0) return result;
    const rows = (await prisma.evidenceSnapshot.findMany({
      where: {
        tenantKey: userId,
        connectionScopeId,
        iterationId: { in: iterationIds },
        status: 'published',
        asOfMode: { in: [...DEFAULT_AS_OF_MODES] },
      },
      select: {
        id: true,
        iterationId: true,
        iteration: true,
        revision: true,
        asOf: true,
        asOfMode: true,
        measureSetVersion: true,
        definitionHash: true,
        blockingSignal: true,
        closeLagHours: true,
        qualityState: true,
        config: true,
        thresholds: true,
        measures: true,
        publishedAt: true,
        qualityIssues: { select: { code: true } },
      },
      orderBy: [{ publishedAt: 'desc' }, { createdAt: 'desc' }],
    })) as SnapshotRow[];
    // Rows arrive newest first, so the first row seen for an Iteration is the latest.
    for (const row of rows) {
      if (!result.has(row.iterationId)) result.set(row.iterationId, toLoaded(row, hasRetroRule));
    }
    if (hasRetroRule) {
      // Prefer the latest retro-point revision over any newer default-mode one.
      const seen = new Set<string>();
      for (const row of rows) {
        if (row.asOfMode !== 'retro_point' || seen.has(row.iterationId)) continue;
        seen.add(row.iterationId);
        result.set(row.iterationId, toLoaded(row, hasRetroRule));
      }
    }
    return result;
  }

  async function currentState(
    userId: string,
    connectionScopeId: string,
  ): Promise<{ hash: string | null; hasRetroRule: boolean }> {
    try {
      const current = await configuration.current(userId, connectionScopeId);
      const config = filled(current.config);
      return {
        hash: config ? definitionHash(config, MEASURE_SET_VERSION_2) : null,
        hasRetroRule: config?.retroPoint !== undefined,
      };
    } catch {
      return { hash: null, hasRetroRule: false };
    }
  }

  async function load(userId: string, experimentId: string, options: ComparisonOptionsInput) {
    const experiment = await experiments.get(userId, experimentId);
    const { hash: currentDefinitionHash, hasRetroRule } = await currentState(userId, experiment.connectionScopeId);
    const snapshots = await latestSnapshots(
      userId,
      experiment.connectionScopeId,
      experiment.iterations.map((i) => i.iterationId),
      hasRetroRule,
    );
    const columns: ComparisonColumnInput[] = experiment.iterations.map((assignment) => {
      const loaded = snapshots.get(assignment.iterationId);
      const it = loaded?.iteration ?? {};
      return {
        iterationId: assignment.iterationId,
        // The name comes from the Snapshot: listing Iterations would call the source.
        iterationName: typeof it.name === 'string' && it.name !== '' ? it.name : `Iteration ${assignment.iterationId}`,
        period: assignment.period,
        ordinal: assignment.ordinal,
        startTime: typeof it.startTime === 'string' ? it.startTime : null,
        endTime: typeof it.endTime === 'string' ? it.endTime : null,
        snapshot: loaded?.summary ?? null,
      };
    });
    const comparison = buildComparison(columns, {
      includeInProgress: options.includeInProgress ?? false,
      currentDefinitionHash,
    });
    return { experiment, snapshots, columns, comparison, currentDefinitionHash };
  }

  return {
    async get(userId, experimentId, options = {}) {
      const { experiment, comparison, currentDefinitionHash } = await load(userId, experimentId, options);
      return {
        ...comparison,
        experimentId: experiment.id,
        experimentName: experiment.name,
        experimentStatus: experiment.status,
        connectionScopeId: experiment.connectionScopeId,
        currentDefinitionHash,
      };
    },

    async inputs(userId, experimentId, options = {}) {
      const { experiment, columns, comparison, currentDefinitionHash } = await load(userId, experimentId, options);
      return {
        experimentId: experiment.id,
        columns,
        comparison: {
          ...comparison,
          experimentId: experiment.id,
          experimentName: experiment.name,
          experimentStatus: experiment.status,
          connectionScopeId: experiment.connectionScopeId,
          currentDefinitionHash,
        },
      };
    },

    async coverage(userId, experimentId) {
      const { experiment, snapshots, comparison } = await load(userId, experimentId, {});
      const targets: Record<string, CoverageTargets> = {};
      const signals: Record<string, 'recorded' | 'absent' | null> = {};
      for (const [iterationId, loaded] of snapshots) {
        targets[iterationId] = loaded.config?.coverageTargets ?? {};
        signals[iterationId] = loaded.summary.blockingSignal;
      }
      return { ...buildCoverage(comparison, targets, signals), experimentId: experiment.id, experimentName: experiment.name };
    },
  };
}

export const comparisonService = createComparisonService();
