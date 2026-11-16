/**
 * Operational log helper for Delivery Diagnostics (R30.6, R3.7).
 *
 * The single way diagnostics code writes operational log rows. `data` is
 * restricted to an allow-list of identifier, count, duration, timestamp,
 * Quality_State, Quality_Issue code and Rule_Version fields. Values that fail
 * their kind's check are dropped (never written) and counted in
 * `droppedFields`, so a logging call on an error path never throws.
 *
 * Persistence goes through an injectable {@link OpLogSink}. The Prisma-backed
 * sink writing `DiagnosticsOpLog` depends on the model added in task 2.1 and
 * is wired up there; until then callers pass a sink explicitly.
 */

import { isSafeCount, isSafeEnum, isSafeId, isSafeVersion, toSafeTimestamp } from './auditMetadata';

export type OpLogLevel = 'info' | 'warn' | 'error';

const ID_KEYS = [
  'connectionId',
  'connectionScopeId',
  'extractionJobId',
  'evidenceSnapshotId',
  'iterationId',
  'scopeId',
  'pageId',
] as const;
const CODE_KEYS = ['errorCode', 'reasonCode', 'qualityState', 'qualityIssueCode', 'step', 'state', 'errorClass'] as const;
const COUNT_KEYS = ['count', 'attempt', 'pageIndex', 'itemCount', 'retryAfterSeconds', 'httpStatus'] as const;
const DURATION_KEYS = ['durationMs', 'waitMs'] as const;
const TIMESTAMP_KEYS = ['resumeAt', 'startedAt', 'occurredAt'] as const;
const VERSION_KEYS = ['ruleVersion', 'configurationVersion'] as const;

export type OpLogData = Partial<Record<(typeof ID_KEYS)[number], string>> &
  Partial<Record<(typeof CODE_KEYS)[number], string>> &
  Partial<Record<(typeof COUNT_KEYS)[number], number>> &
  Partial<Record<(typeof DURATION_KEYS)[number], number>> &
  Partial<Record<(typeof TIMESTAMP_KEYS)[number], Date | string>> &
  Partial<Record<(typeof VERSION_KEYS)[number], number | string>>;

/** Row shape matching the `DiagnosticsOpLog` model in design.md. */
export interface OpLogRow {
  tenantKey: string | null;
  level: OpLogLevel;
  event: string;
  data: Record<string, string | number> | null;
}

export interface OpLogSink {
  write(row: OpLogRow): Promise<void>;
}

export interface OpLogOptions {
  tenantKey?: string;
  level?: OpLogLevel;
}

export type OpLogFn = (event: string, data?: OpLogData, options?: OpLogOptions) => Promise<void>;

type Check = (v: unknown) => string | number | null;
const asIs =
  (pred: (v: unknown) => boolean): Check =>
  (v) =>
    pred(v) ? (v as string | number) : null;

const CHECKS = new Map<string, Check>([
  ...ID_KEYS.map((k) => [k, asIs(isSafeId)] as const),
  ...CODE_KEYS.map((k) => [k, asIs(isSafeEnum)] as const),
  ...COUNT_KEYS.map((k) => [k, asIs(isSafeCount)] as const),
  ...DURATION_KEYS.map((k) => [k, asIs(isSafeCount)] as const),
  ...TIMESTAMP_KEYS.map((k) => [k, toSafeTimestamp] as const),
  ...VERSION_KEYS.map((k) => [k, asIs(isSafeVersion)] as const),
]);

/** Filters `data` to allow-listed, well-shaped fields. Exported for testing. */
export function sanitizeOpLogData(data: Record<string, unknown> | undefined): OpLogRow['data'] {
  if (!data) return null;
  const out: Record<string, string | number> = {};
  let dropped = 0;
  for (const [key, value] of Object.entries(data)) {
    if (value === undefined) continue;
    const check = CHECKS.get(key);
    const safe = check ? check(value) : null;
    if (safe === null) dropped += 1;
    else out[key] = safe;
  }
  if (dropped > 0) out.droppedFields = dropped;
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Creates an `opLog(event, data)` function bound to a sink. Invalid event
 * codes become `INVALID_EVENT`; a non-safe tenantKey is stored as null.
 * Sink failures are swallowed (reported to console by event code only).
 */
export function createOpLog(sink: OpLogSink): OpLogFn {
  return async (event, data, options) => {
    const safeEvent = isSafeEnum(event) ? event : 'INVALID_EVENT';
    const row: OpLogRow = {
      tenantKey: options?.tenantKey && isSafeId(options.tenantKey) ? options.tenantKey : null,
      level: options?.level ?? 'info',
      event: safeEvent,
      data: sanitizeOpLogData(data as Record<string, unknown> | undefined),
    };
    try {
      await sink.write(row);
    } catch {
      console.error(`[diagnostics] op log write failed for event ${safeEvent}`);
    }
  };
}
