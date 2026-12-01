/**
 * Restricted audit metadata builder for Delivery Diagnostics (R32.8, R3.7).
 *
 * Audit metadata may hold only identifiers, enumerated values, version
 * numbers, counts and timestamps. Every key is drawn from a fixed allow-list
 * and every value is checked at runtime against the shape of its kind, so
 * free text (titles, annotation text, names) and secret-shaped values
 * (tokens, ciphertext, keys, OAuth state) are rejected. Errors name the
 * offending key only, never the value.
 *
 * The value validators are shared with the op log helper (`opLog.ts`).
 */

// ---------------------------------------------------------------------------
// Value validators (shared)
// ---------------------------------------------------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Jira source IDs (board, sprint, issue, status) are short decimal strings. */
const NUMERIC_ID_RE = /^[0-9]{1,19}$/;
/** Enum / code values: letters and underscores only, so no hex or base64 tokens. */
const ENUM_RE = /^[A-Za-z][A-Za-z_]{0,63}$/;
/** Versions: positive integers or dotted numeric (e.g. rule version "1.2.0"). */
const VERSION_STRING_RE = /^[0-9]{1,6}(\.[0-9]{1,6}){0,2}$/;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

export function isSafeId(v: unknown): v is string {
  return typeof v === 'string' && (UUID_RE.test(v) || NUMERIC_ID_RE.test(v));
}

export function isSafeEnum(v: unknown): v is string {
  return typeof v === 'string' && ENUM_RE.test(v);
}

export function isSafeVersion(v: unknown): v is number | string {
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0;
  return typeof v === 'string' && VERSION_STRING_RE.test(v);
}

export function isSafeCount(v: unknown): v is number {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

/** Accepts a valid Date or a canonical UTC ISO string; returns the ISO string or null. */
export function toSafeTimestamp(v: unknown): string | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  if (typeof v === 'string' && ISO_TIMESTAMP_RE.test(v) && !Number.isNaN(Date.parse(v))) {
    return v;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Allow-list
// ---------------------------------------------------------------------------

export const AUDIT_ID_KEYS = [
  'tenantKey',
  'connectionId',
  'connectionScopeId',
  'extractionJobId',
  'evidenceSnapshotId',
  'iterationId',
  'annotationId',
  'scopeId',
  'experimentId',
  'backfillRunId',
] as const;

export const AUDIT_ENUM_KEYS = [
  'status',
  'previousStatus',
  'result',
  'reasonCode',
  'errorCode',
  'mode',
] as const;

export const AUDIT_VERSION_KEYS = ['configurationVersion', 'baseVersion', 'ruleVersion'] as const;

export const AUDIT_COUNT_KEYS = ['attempt', 'itemCount', 'iterationCount'] as const;

export const AUDIT_TIMESTAMP_KEYS = ['asOf', 'runStartedAt', 'occurredAt'] as const;

type IdKey = (typeof AUDIT_ID_KEYS)[number];
type EnumKey = (typeof AUDIT_ENUM_KEYS)[number];
type VersionKey = (typeof AUDIT_VERSION_KEYS)[number];
type CountKey = (typeof AUDIT_COUNT_KEYS)[number];
type TimestampKey = (typeof AUDIT_TIMESTAMP_KEYS)[number];

export type AuditMetadataInput = Partial<Record<IdKey, string>> &
  Partial<Record<EnumKey, string>> &
  Partial<Record<VersionKey, number | string>> &
  Partial<Record<CountKey, number>> &
  Partial<Record<TimestampKey, Date | string>> & {
    /** Per-class counts keyed by enum code, e.g. retention `{ RAW_PAYLOADS: 12 }`. */
    counts?: Record<string, number>;
    /** Enum codes, e.g. retention `failedClasses`. */
    failedClasses?: readonly string[];
  };

declare const restrictedBrand: unique symbol;

/** Metadata that has passed the allow-list; the only shape diagnostics should pass to `auditLogger.log`. */
export type AuditMetadata = Readonly<Record<string, string | number | Record<string, number> | string[]>> & {
  readonly [restrictedBrand]: true;
};

export class AuditMetadataError extends Error {
  constructor(public readonly key: string) {
    super(`Audit metadata field "${key}" is not allowed or has an invalid value`);
    this.name = 'AuditMetadataError';
  }
}

const ID_SET = new Set<string>(AUDIT_ID_KEYS);
const ENUM_SET = new Set<string>(AUDIT_ENUM_KEYS);
const VERSION_SET = new Set<string>(AUDIT_VERSION_KEYS);
const COUNT_SET = new Set<string>(AUDIT_COUNT_KEYS);
const TIMESTAMP_SET = new Set<string>(AUDIT_TIMESTAMP_KEYS);

/**
 * Validates a candidate metadata object and returns a plain JSON-safe copy.
 * Throws {@link AuditMetadataError} on any unknown key or invalid value.
 * Undefined values are omitted.
 */
export function buildAuditMetadata(input: AuditMetadataInput): AuditMetadata {
  const out: Record<string, string | number | Record<string, number> | string[]> = {};

  for (const [key, value] of Object.entries(input as Record<string, unknown>)) {
    if (value === undefined) continue;

    if (ID_SET.has(key)) {
      if (!isSafeId(value)) throw new AuditMetadataError(key);
      out[key] = value;
    } else if (ENUM_SET.has(key)) {
      if (!isSafeEnum(value)) throw new AuditMetadataError(key);
      out[key] = value;
    } else if (VERSION_SET.has(key)) {
      if (!isSafeVersion(value)) throw new AuditMetadataError(key);
      out[key] = value;
    } else if (COUNT_SET.has(key)) {
      if (!isSafeCount(value)) throw new AuditMetadataError(key);
      out[key] = value;
    } else if (TIMESTAMP_SET.has(key)) {
      const ts = toSafeTimestamp(value);
      if (ts === null) throw new AuditMetadataError(key);
      out[key] = ts;
    } else if (key === 'counts') {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) {
        throw new AuditMetadataError(key);
      }
      const counts: Record<string, number> = {};
      for (const [k, n] of Object.entries(value as Record<string, unknown>)) {
        if (!isSafeEnum(k) || !isSafeCount(n)) throw new AuditMetadataError(key);
        counts[k] = n;
      }
      out[key] = counts;
    } else if (key === 'failedClasses') {
      if (!Array.isArray(value) || !value.every(isSafeEnum)) throw new AuditMetadataError(key);
      out[key] = [...value];
    } else {
      throw new AuditMetadataError(key);
    }
  }

  return out as AuditMetadata;
}
