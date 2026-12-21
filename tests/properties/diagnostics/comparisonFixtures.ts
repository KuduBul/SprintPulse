/**
 * Builders for the comparison tests (synthetic data only): a compact spec of a
 * Snapshot becomes the `SnapshotSummary` the pure comparison reads.
 */
import type {
  ComparisonColumnInput,
  ExperimentPeriodName,
  SnapshotSummary,
} from '@/lib/diagnostics/core/comparison';
import type { Measure, UnknownReason } from '@/lib/diagnostics/core/types';

export function makeMeasure(
  id: string,
  value: number | { unknown: UnknownReason },
  extra: Partial<Measure> = {},
): Measure {
  const known = typeof value === 'number';
  return {
    id,
    kind: 'count',
    value: known ? { known: true, value } : { known: false, reason: value.unknown },
    numerator: { known: false, reason: 'CAPABILITY_UNSUPPORTED' },
    denominator: { known: false, reason: 'CAPABILITY_UNSUPPORTED' },
    samplePopulationSize: 5,
    sampleSize: known ? 5 : 0,
    excludedUnknown: known ? 0 : 5,
    unit: 'Work_Items',
    qualityState: 'complete',
    confidence: known ? 'normal' : 'unknown',
    ...extra,
  };
}

export interface SnapshotSpec {
  hash?: string | null;
  definition?: Record<string, unknown> | null;
  measures?: Measure[];
  inProgress?: boolean;
  blockingSignal?: 'recorded' | 'absent' | null;
  closeLagHours?: number | null;
  thresholdSignature?: string;
  asOf?: string;
  asOfMode?: string;
  timezone?: string;
  notAtRetroPoint?: boolean;
}

export function makeSnapshot(id: string, spec: SnapshotSpec = {}): SnapshotSummary {
  const hash = spec.hash === undefined ? 'hash-a' : spec.hash;
  return {
    snapshotId: `snapshot-${id}`,
    revision: 1,
    asOf: spec.asOf ?? '2030-01-15T10:00:00.000Z',
    measureSetVersion: 2,
    definitionHash: hash,
    definition: spec.definition === undefined ? { sets: ['a'], backlogStatusIds: [] } : spec.definition,
    thresholdSignature: spec.thresholdSignature ?? '[]',
    blockingSignal: spec.blockingSignal === undefined ? 'recorded' : spec.blockingSignal,
    closeLagHours: spec.closeLagHours === undefined ? 0 : spec.closeLagHours,
    cloneWarning: false,
    qualityState: 'complete',
    inProgress: spec.inProgress ?? false,
    measures: spec.measures ?? [],
    ...(spec.asOfMode !== undefined ? { asOfMode: spec.asOfMode } : {}),
    ...(spec.timezone !== undefined ? { timezone: spec.timezone } : {}),
    ...(spec.notAtRetroPoint ? { notAtRetroPoint: true } : {}),
  };
}

let dayCounter = 0;

export function makeColumn(
  id: string,
  period: ExperimentPeriodName,
  ordinal: number,
  snapshot: SnapshotSummary | null,
  startDay = ++dayCounter,
): ComparisonColumnInput {
  const day = String(1 + (startDay % 27)).padStart(2, '0');
  return {
    iterationId: id,
    iterationName: `Iteration ${id}`,
    period,
    ordinal,
    startTime: `2030-02-${day}T08:00:00.000Z`,
    endTime: `2030-02-${day}T16:00:00.000Z`,
    snapshot,
  };
}
