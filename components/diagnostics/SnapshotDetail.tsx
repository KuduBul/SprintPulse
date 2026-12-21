'use client';

/**
 * Snapshot detail view for the Delivery Diagnostics Evidence_View (task 16.6).
 *
 * Reads one published Evidence_Snapshot from
 * `GET /api/diagnostics/snapshots/{snapshotId}` and renders it in the EXACT
 * order required by R29.4 / R29.5 and the design's "Snapshot detail" row:
 *
 *   1. Quality_State
 *   2. Completeness_Record  (reason-code counts + the DELETED_OR_MOVED note)
 *   3. Quality_Issues
 *   4. Continuity_Flags
 *   5. quality banner       (only when degraded / partial / invalid — R29.5)
 *   6. "Patterns that met a configured threshold"  (above-threshold Observations)
 *   7. Observations         (all Observations)
 *
 * It is a Client Component because the Observation and Measure summary lines are
 * expandable through real `<button aria-expanded>` controls (R29.9 keyboard
 * operability, R29.11 expanded content), and because — matching the 16.4
 * (`ScopeIterations`) and 16.5 (`JobProgress`) pages — the initial fetch runs in
 * the browser through `useApi`.
 *
 * NO PEOPLE anywhere (R29.7): the GET route never selects `assignee`/`actor`
 * columns, so the JSON this component receives is "WorkItem without assignee" /
 * "FlowEvent without actor" by construction. This component never reads,
 * requests or renders a person field — the expandable timeline shows only each
 * Flow_Event's type, timestamp and changed value (R29.7).
 *
 * Summary lines (R29.6, R25.4, R25.5): each Observation and Measure line shows
 * its name, Threshold value WITH unit and Threshold_Source, Confidence and
 * Quality_State. Confidence and Quality_State are visible TEXT labels
 * (`ConfidenceLabel` / `QualityStateLabel`), never colour alone (R29.6).
 * Above-threshold Observations carry the "Above threshold" label (R25.5).
 *
 * Expanded content (R29.7, R29.11, R29.13):
 *   - Observations: ascending Flow_Event timeline (R29.5), each with type,
 *     timestamp and changed value; a source link per supporting Work_Item, or
 *     explicit "no source link available" text when none (R29.13); the
 *     Rule_Version(s); the As_Of_Time in UTC AND in the business timezone
 *     (R29.11); and the closed-Iteration planned-end / completion / closed
 *     early-or-late line (R9.10).
 *   - Measures: Threshold source, Rule_Version where applicable, As_Of in UTC +
 *     business timezone, and numerator / denominator / sample size (R29.11),
 *     each `unknown` value shown as "Unknown — reason" (R29.8).
 *
 * _Requirements: 9.10, 14.8, 25.4, 25.5, 29.4, 29.5, 29.6, 29.7, 29.11, 29.13_
 */
import { useCallback, useEffect, useId, useState } from 'react';
import Link from 'next/link';
import { useApi } from '@/lib/hooks/useApi';
import { Annotations } from '@/components/diagnostics/Annotations';
import {
  ConfidenceLabel,
  QualityStateLabel,
  UnknownValue,
} from '@/components/diagnostics/labels';
import {
  BlockingNotRecordedNotice,
  MeasureExtraDetail,
  PopulationPanel,
  type PopulationInfoView,
} from '@/components/diagnostics/MeasureExtras';
import { PHRASES } from '@/components/diagnostics/experiments/phrases';
import { RebuildAction } from '@/components/diagnostics/experiments/RebuildAction';
import { EXPERIMENTS_NAV_ENABLED } from '@/lib/diagnostics/flag';
import { describePopulationRule } from '@/lib/diagnostics/core/population';
import { presentContinuityFlags } from '@/lib/diagnostics/core/continuity';
import type {
  CompletenessRecord,
  FlowEvent,
  Measure,
  Observation,
  QualityState,
  Quartiles,
  ResolvedThreshold,
  Threshold,
  Tri,
} from '@/lib/diagnostics/core/types';
import { errorText } from '@/components/diagnostics/errorText';
import { Breadcrumbs, boardCrumbs, DIAGNOSTICS_HOME, CONNECTIONS_CRUMB } from '@/components/diagnostics/Breadcrumbs';
import type { Crumb } from '@/components/diagnostics/Breadcrumbs';
import { useBoardContext } from '@/components/diagnostics/useBoardContext';

// ---------------------------------------------------------------------------
// Response shape — the GET route returns the raw Prisma row (people omitted).
// JSON columns are untyped (`Json`), so we narrow them to the core types here.
// This mirrors the route exactly; nothing here can introduce a person field.
// ---------------------------------------------------------------------------

/** One Quality_Issue row: typed columns + its `data` JSON. */
interface SnapshotQualityIssueRow {
  code: string;
  severity: 'error' | 'warning' | 'info';
  data: {
    affectedCapabilities?: string[];
    affectedMeasures?: string[];
    affectedItemCount?: number;
    remediation?: string;
  };
}

/** One Observation row: ordinal + the `Observation` JSON (no actor). */
interface SnapshotObservationRow {
  ordinal: number;
  data: Observation;
}

/** One Measure row: its key + the `Measure` JSON. */
interface SnapshotMeasureRow {
  measureKey: string;
  data: Measure;
}

/** One Flow_Event row: typed columns + the `FlowEvent` JSON (no actor). */
interface SnapshotFlowEventRow {
  eventId: string;
  workItemSourceId: string;
  seq: number;
  data: FlowEvent;
}

/** One Work_Item row: its source ID + the `WorkItem`-shaped JSON (no assignee). */
interface SnapshotWorkItemRow {
  sourceId: string;
  data: {
    key?: string;
    sourceLink?: string | null;
  };
  results?: unknown;
}

/** The IterationSummary stored on the Snapshot (planned end + completion). */
interface IterationJson {
  id: string;
  name?: string;
  state?: 'future' | 'active' | 'closed';
  startTime?: string;
  endTime?: string;
  completionTime?: string;
}

/** The full GET response, typed from the route's `select`. */
interface SnapshotResponse {
  id: string;
  connectionScopeId?: string;
  iterationId: string;
  iteration: IterationJson;
  revision: number | null;
  asOf: string;
  asOfMode: string;
  qualityState: QualityState;
  completeness: CompletenessRecord;
  continuityFlags: string[];
  continuityDetail: unknown;
  /** Annotation count at load, used to derive MANUAL (R28.8). */
  annotationCount?: number;
  config: {
    timezone?: string;
    /** Frozen Team_Configuration status display names, keyed by status ID. */
    statuses?: Record<string, { name?: string }>;
    deliveryItemTypes?: string[];
    excludedItemTypes?: string[];
    excludeClonedItems?: boolean;
  } & Record<string, unknown>;
  thresholds: ResolvedThreshold[];
  measures: unknown;
  /** Absent on responses from before flow-experiment-support; treated as Version 1. */
  measureSetVersion?: number;
  definitionHash?: string | null;
  blockingSignal?: 'recorded' | 'absent' | null;
  closeLagHours?: number | null;
  populationInfo?: PopulationInfoView | null;
  measureRows: SnapshotMeasureRow[];
  observations: SnapshotObservationRow[];
  qualityIssues: SnapshotQualityIssueRow[];
  workItems: SnapshotWorkItemRow[];
  flowEvents: SnapshotFlowEventRow[];
  /** Workflow metadata captured with the Snapshot: [{ id, name, category }]. */
  configurationSnapshot?: { statuses?: unknown } | null;
}

/** Resolves a status ID to its display name, or undefined when unknown. */
export type StatusNameLookup = (statusId: string) => string | undefined;

/**
 * Builds a status-name lookup from data stored with the Snapshot: the frozen
 * config's `statuses` map first, then the ConfigurationSnapshot list. Never
 * reads raw payloads (they may be purged by retention).
 */
export function buildStatusNameLookup(
  snapshot: Pick<SnapshotResponse, 'config' | 'configurationSnapshot'>,
): StatusNameLookup {
  const names = new Map<string, string>();
  const list = snapshot.configurationSnapshot?.statuses;
  if (Array.isArray(list)) {
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const { id, name } = entry as { id?: unknown; name?: unknown };
      if (id != null && typeof name === 'string' && name.trim()) names.set(String(id), name);
    }
  }
  for (const [id, value] of Object.entries(snapshot.config?.statuses ?? {})) {
    if (typeof value?.name === 'string' && value.name.trim()) names.set(id, value.name);
  }
  return (statusId) => names.get(statusId);
}

// ---------------------------------------------------------------------------
// Formatting helpers (display only; no source vocabulary, no people).
// ---------------------------------------------------------------------------

/** Human-readable text for each Continuity_Flag (colour is never the signal). */
const CONTINUITY_FLAG_TEXT: Record<string, string> = {
  CONFIG_CHANGED:
    'Configuration changed — this snapshot is not directly comparable with the previous one.',
  PARTIAL_EVIDENCE:
    'Partial evidence — this snapshot was published below full quality.',
  SCOPE_CHANGED:
    'Scope changed — the scope or its filter differs from the previous snapshot.',
  MANUAL: 'Manual — this snapshot carries at least one annotation.',
};

interface ContinuityInfo {
  noBaseline: boolean;
  columnsNotCompared: boolean;
  differences: { item: string; previous: string; current: string }[];
  drift: { ruleId: string; previous: string; current: string; reason: string | null }[];
}

const showValue = (v: unknown): string =>
  v === null || v === undefined ? 'none' : typeof v === 'object' ? JSON.stringify(v) : String(v);

/** Defensive read of the stored `continuityDetail` JSON (older rows hold only `noBaseline`). */
function readContinuityDetail(detail: unknown): ContinuityInfo {
  const d = (detail && typeof detail === 'object' ? detail : {}) as Record<string, unknown>;
  const list = (v: unknown): Record<string, unknown>[] =>
    Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === 'object') : [];
  return {
    noBaseline: d.noBaseline === true,
    columnsNotCompared: d.columnsNotCompared === true,
    differences: [...list(d.configDifferences), ...list(d.scopeDifferences)].map((x) => ({
      item: String(x.item ?? ''),
      previous: showValue(x.previous),
      current: showValue(x.current),
    })),
    drift: list(d.thresholdDrift).map((x) => ({
      ruleId: String(x.ruleId ?? ''),
      previous: showValue(x.previousValue),
      current: showValue(x.currentValue),
      reason: typeof x.currentFallbackReason === 'string' ? x.currentFallbackReason : null,
    })),
  };
}

function continuityFlagText(flag: string): string {
  return CONTINUITY_FLAG_TEXT[flag] ?? flag;
}

/** Human-readable Threshold_Source label used in summary lines (R25.5). */
const THRESHOLD_SOURCE_TEXT: Record<string, string> = {
  fixed: 'fixed',
  team_percentile: 'team percentile',
  iteration_relative: 'iteration-relative',
};

function thresholdSourceText(source: string): string {
  return THRESHOLD_SOURCE_TEXT[source] ?? source;
}

/** Human-readable unit label for a Threshold value. */
const THRESHOLD_UNIT_TEXT: Record<string, string> = {
  working_days: 'working days',
  incidents: 'incidents',
  ratio: 'ratio',
};

function thresholdUnitText(unit: string): string {
  return THRESHOLD_UNIT_TEXT[unit] ?? unit;
}

/** Fixed numeric formatting: trims to at most 2 decimals, no trailing zeros. */
function formatNumber(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  if (Number.isInteger(n)) return String(n);
  return String(Math.round(n * 100) / 100);
}

/** Render a Flow_Event timestamp (UTC ms) in UTC, readable text. */
function formatUtc(utcMs: number): string {
  if (!Number.isFinite(utcMs)) return '—';
  return new Intl.DateTimeFormat('en-GB', {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'UTC',
  }).format(new Date(utcMs));
}

/**
 * Render a UTC-ms instant in the business timezone (R29.11). An invalid or
 * missing timezone falls back to UTC and is labelled so, never silently.
 */
function formatInZone(utcMs: number, timezone: string | undefined): string {
  if (!Number.isFinite(utcMs)) return '—';
  try {
    return new Intl.DateTimeFormat('en-GB', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: timezone || 'UTC',
    }).format(new Date(utcMs));
  } catch {
    // Invalid IANA zone: fall back to UTC rather than throw.
    return new Intl.DateTimeFormat('en-GB', {
      dateStyle: 'medium',
      timeStyle: 'short',
      timeZone: 'UTC',
    }).format(new Date(utcMs));
  }
}

/** Parse an ISO string (route sends `asOf` as an ISO string) to UTC ms. */
function isoToMs(iso: string | null | undefined): number {
  if (!iso) return NaN;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? NaN : ms;
}

/** Readable text for each Flow_Event type (connector-neutral). */
const FLOW_EVENT_TYPE_TEXT: Record<string, string> = {
  status_change: 'Status change',
  iteration_change: 'Iteration membership change',
  blocking_change: 'Blocking flag change',
  field_update: 'Field update',
};

function flowEventTypeText(type: string): string {
  return FLOW_EVENT_TYPE_TEXT[type] ?? type;
}

/**
 * The "changed value" text for a Flow_Event, with NO person field (R29.7).
 * iteration_change shows added/removed ID lists; blocking shows blocked/clear;
 * status/field show from → to.
 */
export function flowEventChange(ev: FlowEvent, statusName?: StatusNameLookup): string {
  if (ev.type === 'iteration_change') {
    const added = ev.added && ev.added.length > 0 ? `+${ev.added.join(', ')}` : '';
    const removed =
      ev.removed && ev.removed.length > 0 ? `−${ev.removed.join(', ')}` : '';
    const parts = [added, removed].filter(Boolean);
    return parts.length > 0 ? parts.join('  ') : 'no change';
  }
  if (ev.type === 'blocking_change') {
    return ev.blocked ? 'blocked' : 'cleared';
  }
  // Status changes show the status name, falling back to the raw ID.
  const label = (id: string | null): string =>
    id === null ? '—' : ev.type === 'status_change' ? (statusName?.(id) ?? id) : id;
  return `${label(ev.from)} → ${label(ev.to)}`;
}

// ---------------------------------------------------------------------------
// Small presentational sub-components
// ---------------------------------------------------------------------------

/** Internal unit tokens (e.g. `Work_Items`, `Working_Days`) as plain words. */
export function formatUnit(unit: string): string {
  return unit.replace(/_/g, ' ').toLowerCase();
}

/** Render a tri-state number as text, or "Unknown — reason" (R29.8). */
function TriNumber({ value }: { value: Tri<number> }) {
  if (!value.known) return <UnknownValue reason={value.reason} />;
  return <>{formatNumber(value.value)}</>;
}

/** Render a tri-state Measure value (number or quartiles), or Unknown (R29.8). */
function MeasureValue({ value }: { value: Tri<number | Quartiles> }) {
  if (!value.known) return <UnknownValue reason={value.reason} />;
  const v = value.value;
  if (typeof v === 'number') return <>{formatNumber(v)}</>;
  return (
    <>
      median {formatNumber(v.median)} (Q1 {formatNumber(v.q1)}, Q3{' '}
      {formatNumber(v.q3)})
    </>
  );
}

/**
 * Threshold value + unit + source as text (R25.4, R25.5). Rules without a
 * Threshold render "No threshold". `'not_applicable'` comes from the core.
 */
function ThresholdText({ threshold }: { threshold: Threshold | 'not_applicable' }) {
  if (threshold === 'not_applicable') {
    return <span className="diag-threshold diag-muted">No threshold</span>;
  }
  return (
    <span className="diag-threshold">
      {formatNumber(threshold.value)} {thresholdUnitText(threshold.unit)}{' '}
      <span className="diag-threshold__source">
        (source: {thresholdSourceText(threshold.source)})
      </span>
    </span>
  );
}

// ---------------------------------------------------------------------------
// Expandable Observation row
// ---------------------------------------------------------------------------

interface ObservationRowProps {
  observation: Observation;
  /** 1-based position used for the stable, descriptive accessible name. */
  position: number;
  /** Supporting Work_Item source-link lookup by source ID (R29.13). */
  sourceLinkBySourceId: Map<string, string | null>;
  /** Work_Item key lookup by source ID (shown in the evidence list, R25.4). */
  keyBySourceId: Map<string, string | undefined>;
  /** Flow_Events for this Observation, ascending (R29.5). */
  timeline: FlowEvent[];
  /** Business timezone from the frozen config (R29.11). */
  timezone: string | undefined;
  /** As_Of instant for the whole Snapshot (UTC ms). */
  asOfMs: number;
  /** Whether this Observation met its Threshold (R25.5 "Above threshold"). */
  aboveThreshold: boolean;
  /** Closed-Iteration timing line, pre-rendered by the parent (R9.10). */
  closedTiming: React.ReactNode;
  /** Status ID → display name for status-change events. */
  statusName?: StatusNameLookup;
}

function ObservationRow({
  observation,
  position,
  sourceLinkBySourceId,
  keyBySourceId,
  timeline,
  timezone,
  asOfMs,
  aboveThreshold,
  closedTiming,
  statusName,
}: ObservationRowProps) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const buttonId = useId();

  // Supporting Work_Item source IDs: the single item or the aggregate list.
  const sourceIds =
    observation.workItemSourceIds && observation.workItemSourceIds.length > 0
      ? observation.workItemSourceIds
      : observation.workItemSourceId
        ? [observation.workItemSourceId]
        : [];

  const ruleVersions = observation.rules
    .map((r) => `${r.id} ${r.version}`)
    .join(', ');

  // Accessible name identifies THIS row (R29.6): "Observation N: <text>".
  const accessibleName = `Observation ${position}: ${observation.text}`;
  const asOfInstant = Number.isFinite(observation.asOf) ? observation.asOf : asOfMs;

  return (
    <li className="diag-obs">
      <h3 className="diag-obs__heading">
        <button
          type="button"
          id={buttonId}
          className="diag-obs__toggle"
          aria-expanded={open}
          aria-controls={panelId}
          aria-label={accessibleName}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="diag-obs__disclosure" aria-hidden="true">
            {open ? '▾' : '▸'}
          </span>
          <span className="diag-obs__text">{observation.text}</span>
        </button>
      </h3>

      {/* Summary line: threshold value/unit/source, confidence, quality (R29.6). */}
      <div className="diag-obs__summary">
        {aboveThreshold && (
          <span className="diag-badge diag-above-threshold">Above threshold</span>
        )}
        <span className="diag-obs__summary-item">
          <span className="diag-obs__summary-key">Threshold:</span>{' '}
          <ThresholdText threshold={observation.threshold} />
        </span>
        <ConfidenceLabel confidence={observation.confidence} />
        <QualityStateLabel qualityState={observation.qualityState} />
      </div>

      <div
        id={panelId}
        role="region"
        aria-labelledby={buttonId}
        className="diag-obs__panel"
        hidden={!open}
      >
        {/* As_Of in UTC AND the business timezone (R29.11). */}
        <dl className="diag-kv">
          <div className="diag-kv__row">
            <dt className="diag-kv__key">Rule version</dt>
            <dd className="diag-kv__val">
              {ruleVersions || <span className="diag-muted">—</span>}
            </dd>
          </div>
          <div className="diag-kv__row">
            <dt className="diag-kv__key">As-of time (UTC)</dt>
            <dd className="diag-kv__val">{formatUtc(asOfInstant)}</dd>
          </div>
          <div className="diag-kv__row">
            <dt className="diag-kv__key">
              As-of time ({timezone || 'UTC'})
            </dt>
            <dd className="diag-kv__val">{formatInZone(asOfInstant, timezone)}</dd>
          </div>
          {observation.measureValue && (
            <div className="diag-kv__row">
              <dt className="diag-kv__key">Measured value</dt>
              <dd className="diag-kv__val">
                <TriNumber value={observation.measureValue} />
              </dd>
            </div>
          )}
        </dl>

        {/* Closed-Iteration timing (R9.10). */}
        {closedTiming}

        {/* Ascending Flow_Event timeline (R29.5). No actor (R29.7). */}
        <h4 className="diag-obs__subheading">Timeline</h4>
        {timeline.length === 0 ? (
          <p className="diag-section__body">
            No supporting flow events are recorded for this observation.
          </p>
        ) : (
          <ol className="diag-timeline">
            {timeline.map((ev) => (
              <li key={ev.id} className="diag-timeline__item">
                <span className="diag-timeline__type">
                  {flowEventTypeText(ev.type)}
                </span>
                <span className="diag-timeline__time">
                  {formatUtc(ev.at.utcMs)} UTC
                </span>
                <span className="diag-timeline__change">
                  {flowEventChange(ev, statusName)}
                </span>
              </li>
            ))}
          </ol>
        )}

        {/* Supporting Work_Items with a source link, or explicit no-link text
            (R29.13). Keys/titles appear only here, separate from the
            Observation text (R25.4). No person field is shown (R29.7). */}
        <h4 className="diag-obs__subheading">Supporting work items</h4>
        {sourceIds.length === 0 ? (
          <p className="diag-section__body">
            This observation is not linked to a specific work item.
          </p>
        ) : (
          <ul className="diag-evidence">
            {sourceIds.map((sid) => {
              const link = sourceLinkBySourceId.get(sid) ?? null;
              const key = keyBySourceId.get(sid);
              const label = key || sid;
              return (
                <li key={sid} className="diag-evidence__item">
                  {link ? (
                    <a
                      className="diag-evidence__link"
                      href={link}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {label}
                      <span className="sr-only"> (opens Jira in a new tab)</span>
                    </a>
                  ) : (
                    <span className="diag-evidence__nolink">
                      <span className="diag-evidence__id">{label}</span>{' '}
                      <span className="diag-muted">
                        — no source link available
                      </span>
                    </span>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </li>
  );
}

// ---------------------------------------------------------------------------
// Expandable Measure row
// ---------------------------------------------------------------------------

interface MeasureRowProps {
  measureKey: string;
  measure: Measure;
  /** Resolved Threshold for the rule tied to this Measure, if any (R25.4). */
  threshold: Threshold | null;
  /** Rule_Version for the rule tied to this Measure, if any (R29.11). */
  ruleVersion: string | null;
  position: number;
  timezone: string | undefined;
  asOfMs: number;
  /** Measure_Set_Version 1 `completion_count` counts cancelled items too (R3.4). */
  includesCancelled?: boolean;
}

function MeasureRow({
  measureKey,
  measure,
  threshold,
  ruleVersion,
  position,
  timezone,
  asOfMs,
  includesCancelled = false,
}: MeasureRowProps) {
  const [open, setOpen] = useState(false);
  const panelId = useId();
  const buttonId = useId();

  const accessibleName = `Measure ${position}: ${measure.id}`;

  return (
    // Stable anchor for drill-down links from Discussion signals (R22.21).
    <li className="diag-obs" id={`measure-${measure.id}`}>
      <h3 className="diag-obs__heading">
        <button
          type="button"
          id={buttonId}
          className="diag-obs__toggle"
          aria-expanded={open}
          aria-controls={panelId}
          aria-label={accessibleName}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="diag-obs__disclosure" aria-hidden="true">
            {open ? '▾' : '▸'}
          </span>
          <span className="diag-obs__text">
            {measure.id}{' '}
            <span className="diag-muted">
              <code className="diag-code">{measureKey}</code>
            </span>
          </span>
        </button>
      </h3>

      {/* Summary line: value, threshold value/unit/source, confidence, quality. */}
      <div className="diag-obs__summary">
        <span className="diag-obs__summary-item">
          <span className="diag-obs__summary-key">Value:</span>{' '}
          <MeasureValue value={measure.value} />{' '}
          {measure.value.known && measure.unit && (
            <span className="diag-muted">{formatUnit(measure.unit)}</span>
          )}
          {includesCancelled && (
            <>
              {' '}
              <span className="diag-muted">({PHRASES.includesCancelledItems})</span>
            </>
          )}
        </span>
        <span className="diag-obs__summary-item">
          <span className="diag-obs__summary-key">Threshold:</span>{' '}
          <ThresholdText threshold={threshold ?? 'not_applicable'} />
        </span>
        <ConfidenceLabel confidence={measure.confidence} />
        <QualityStateLabel qualityState={measure.qualityState} />
      </div>

      <div
        id={panelId}
        role="region"
        aria-labelledby={buttonId}
        className="diag-obs__panel"
        hidden={!open}
      >
        <dl className="diag-kv">
          <div className="diag-kv__row">
            <dt className="diag-kv__key">Threshold source</dt>
            <dd className="diag-kv__val">
              {threshold ? thresholdSourceText(threshold.source) : (
                <span className="diag-muted">Not applicable</span>
              )}
            </dd>
          </div>
          <div className="diag-kv__row">
            <dt className="diag-kv__key">Rule version</dt>
            <dd className="diag-kv__val">
              {ruleVersion || <span className="diag-muted">Not applicable</span>}
            </dd>
          </div>
          <div className="diag-kv__row">
            <dt className="diag-kv__key">As-of time (UTC)</dt>
            <dd className="diag-kv__val">{formatUtc(asOfMs)}</dd>
          </div>
          <div className="diag-kv__row">
            <dt className="diag-kv__key">As-of time ({timezone || 'UTC'})</dt>
            <dd className="diag-kv__val">{formatInZone(asOfMs, timezone)}</dd>
          </div>
          <div className="diag-kv__row">
            <dt className="diag-kv__key">Numerator</dt>
            <dd className="diag-kv__val">
              <TriNumber value={measure.numerator} />
            </dd>
          </div>
          <div className="diag-kv__row">
            <dt className="diag-kv__key">Denominator</dt>
            <dd className="diag-kv__val">
              <TriNumber value={measure.denominator} />
            </dd>
          </div>
          <div className="diag-kv__row">
            <dt className="diag-kv__key">Sample size</dt>
            <dd className="diag-kv__val">{measure.sampleSize}</dd>
          </div>
          <div className="diag-kv__row">
            <dt className="diag-kv__key">Excluded (unknown)</dt>
            <dd className="diag-kv__val">{measure.excludedUnknown}</dd>
          </div>
        </dl>
        <MeasureExtraDetail measure={measure} timezone={timezone} />
      </div>
    </li>
  );
}

// ---------------------------------------------------------------------------
// Work item timeline (anchor target for Discussion signals, R22.21)
// ---------------------------------------------------------------------------

/** The URL fragment without `#`, decoded; empty when absent or malformed. */
function currentHashId(): string {
  if (typeof window === 'undefined') return '';
  try {
    return decodeURIComponent(window.location.hash.replace(/^#/, ''));
  } catch {
    return '';
  }
}

interface WorkItemTimelineProps {
  sourceId: string;
  label: string;
  link: string | null;
  events: FlowEvent[];
  statusName?: StatusNameLookup;
}

function WorkItemTimeline({ sourceId, label, link, events, statusName }: WorkItemTimelineProps) {
  const anchorId = `item-${sourceId}`;
  // Opens when the page was reached through this item's anchor.
  const [open, setOpen] = useState(() => currentHashId() === anchorId);
  const ordered = open ? [...events].sort((a, b) => a.at.utcMs - b.at.utcMs) : [];
  return (
    <li className="diag-evidence__item">
      <details
        id={anchorId}
        open={open}
        onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
      >
        <summary>
          {label} ({events.length} {events.length === 1 ? 'event' : 'events'})
        </summary>
        {link && (
          <p className="diag-section__body">
            <a className="diag-evidence__link" href={link} target="_blank" rel="noopener noreferrer">
              Open {label} in Jira
              <span className="sr-only"> (opens Jira in a new tab)</span>
            </a>
          </p>
        )}
        {open && ordered.length === 0 && (
          <p className="diag-section__body">No flow events are recorded for this work item.</p>
        )}
        {open && ordered.length > 0 && (
          <ol className="diag-timeline">
            {ordered.map((ev) => (
              <li key={ev.id} className="diag-timeline__item">
                <span className="diag-timeline__type">{flowEventTypeText(ev.type)}</span>
                <span className="diag-timeline__time">{formatUtc(ev.at.utcMs)} UTC</span>
                <span className="diag-timeline__change">{flowEventChange(ev, statusName)}</span>
              </li>
            ))}
          </ol>
        )}
      </details>
    </li>
  );
}

// ---------------------------------------------------------------------------
// Root component
// ---------------------------------------------------------------------------

export interface SnapshotDetailProps {
  snapshotId: string;
}

export function SnapshotDetail({ snapshotId }: SnapshotDetailProps) {
  const { get } = useApi();
  const [snapshot, setSnapshot] = useState<SnapshotResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // MANUAL is derived on read: present iff at least one Annotation exists (R28.8).
  const [annotationCount, setAnnotationCount] = useState(0);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await get<SnapshotResponse>(
      `/api/diagnostics/snapshots/${snapshotId}`,
    );
    if (res.error) {
      setError(errorText(res.error, 'Failed to load the snapshot.'));
    } else if (res.data) {
      setSnapshot(res.data);
    }
    setLoading(false);
  }, [get, snapshotId]);

  useEffect(() => {
    load();
  }, [load]);

  const scopeId = snapshot?.connectionScopeId ?? null;
  const board = useBoardContext(scopeId);

  // Scroll to an anchor (`#item-…` or `#measure-…`) once the content exists.
  useEffect(() => {
    if (!snapshot) return;
    const id = currentHashId();
    if (id === '') return;
    document.getElementById(id)?.scrollIntoView?.();
  }, [snapshot]);

  const trail: Crumb[] = scopeId
    ? [...boardCrumbs(scopeId, board), { label: snapshot?.iteration?.name || 'Snapshot' }]
    : [DIAGNOSTICS_HOME, CONNECTIONS_CRUMB, { label: 'Snapshot' }];

  if (loading) {
    return (
      <>
        <Breadcrumbs items={trail} />
        <section className="diag-section" aria-labelledby="diag-snap-heading">
          <h2 id="diag-snap-heading" className="diag-section__heading">
            Snapshot
          </h2>
          <p className="diag-section__body">Loading the snapshot…</p>
        </section>
      </>
    );
  }

  if (error || !snapshot) {
    return (
      <>
        <Breadcrumbs items={trail} />
        <section className="diag-section" aria-labelledby="diag-snap-heading">
          <h2 id="diag-snap-heading" className="diag-section__heading">
            Snapshot
          </h2>
          <p role="alert" className="diag-alert diag-alert--error">
            {error || 'This snapshot could not be found.'}
          </p>
          <div className="diag-next-steps">
            <button type="button" className="diag-btn" onClick={load}>
              Retry
            </button>
            <Link href="/admin/diagnostics/connections" className="diag-btn">
              Back to connections
            </Link>
          </div>
        </section>
      </>
    );
  }

  const timezone = snapshot.config?.timezone;
  const statusName = buildStatusNameLookup(snapshot);
  const asOfMs = isoToMs(snapshot.asOf);
  // Bulk-clone warning (R12.3), shown next to the Item_Population counts.
  const bulkClone = snapshot.qualityIssues.find((qi) => qi.code === 'BULK_CLONED_ITEMS') ?? null;
  const asOfNow = snapshot.asOfMode === 'active' || snapshot.asOfMode === 'as_of_now';

  // Lookups for Observation source links / keys (R29.13, R25.4). No people.
  const sourceLinkBySourceId = new Map<string, string | null>();
  const keyBySourceId = new Map<string, string | undefined>();
  for (const wi of snapshot.workItems) {
    sourceLinkBySourceId.set(wi.sourceId, wi.data?.sourceLink ?? null);
    keyBySourceId.set(wi.sourceId, wi.data?.key);
  }

  // Flow_Events grouped by Work_Item, already seq-ordered (ascending) by route.
  const eventsBySourceId = new Map<string, FlowEvent[]>();
  for (const fe of snapshot.flowEvents) {
    const list = eventsBySourceId.get(fe.workItemSourceId) ?? [];
    list.push(fe.data);
    eventsBySourceId.set(fe.workItemSourceId, list);
  }
  // Also index individual events by their deterministic ID so an Observation's
  // `flowEventIds` can be resolved to the exact supporting events.
  const eventById = new Map<string, FlowEvent>();
  for (const fe of snapshot.flowEvents) {
    eventById.set(fe.eventId, fe.data);
  }

  /** Build an Observation's ascending timeline (R29.5). */
  function timelineFor(obs: Observation): FlowEvent[] {
    let events: FlowEvent[] = [];
    if (obs.flowEventIds.length > 0) {
      events = obs.flowEventIds
        .map((id) => eventById.get(id))
        .filter((e): e is FlowEvent => Boolean(e));
    } else if (obs.workItemSourceId) {
      events = [...(eventsBySourceId.get(obs.workItemSourceId) ?? [])];
    }
    // Ensure ascending timestamp order regardless of source ordering (R29.5).
    return events.sort((a, b) => a.at.utcMs - b.at.utcMs);
  }

  // Rule_Version lookup per rule from the frozen thresholds (also carries rule).
  // ResolvedThreshold ties a ruleId to its value/unit/source; the Observation
  // itself carries the rule versions, so Measures use the threshold's rule.
  const thresholdByRuleId = new Map<string, ResolvedThreshold>();
  for (const t of snapshot.thresholds) {
    thresholdByRuleId.set(t.ruleId, t);
  }

  // Order Observations by their stored ordinal (the engine's ordering, R24.14).
  const observations = [...snapshot.observations].sort(
    (a, b) => a.ordinal - b.ordinal,
  );

  // "Above threshold" = the Observation has a real Threshold (not the
  // 'not_applicable' sentinel) and reports a known measured value, i.e. it
  // matched a configured threshold (R25.5). These are grouped into section 6.
  const aboveThreshold = (obs: Observation): boolean =>
    obs.threshold !== 'not_applicable';

  const patternObservations = observations.filter((o) => aboveThreshold(o.data));

  const iter = snapshot.iteration;
  const isClosed = iter?.state === 'closed';

  /** Signed completion-minus-planned difference in hours, 1 dp (R9.10). */
  function closedTiming(): React.ReactNode {
    if (!isClosed) return null;
    const plannedMs = isoToMs(iter.endTime);
    const completionMs = isoToMs(iter.completionTime);
    let diffNode: React.ReactNode = (
      <span className="diag-muted">not available</span>
    );
    if (Number.isFinite(plannedMs) && Number.isFinite(completionMs)) {
      const diffHours = (completionMs - plannedMs) / 3_600_000;
      const rounded = Math.round(diffHours * 10) / 10;
      const label = rounded < 0 ? 'closed early' : rounded > 0 ? 'closed late' : 'closed on time';
      diffNode = (
        <>
          {rounded.toFixed(1)} h — {label}
        </>
      );
    }
    return (
      <dl className="diag-kv diag-kv--timing">
        <div className="diag-kv__row">
          <dt className="diag-kv__key">Planned end</dt>
          <dd className="diag-kv__val">
            {Number.isFinite(plannedMs) ? (
              `${formatUtc(plannedMs)} UTC`
            ) : (
              <span className="diag-muted">—</span>
            )}
          </dd>
        </div>
        <div className="diag-kv__row">
          <dt className="diag-kv__key">Completion</dt>
          <dd className="diag-kv__val">
            {Number.isFinite(completionMs) ? (
              `${formatUtc(completionMs)} UTC`
            ) : (
              <span className="diag-muted">—</span>
            )}
          </dd>
        </div>
        <div className="diag-kv__row">
          <dt className="diag-kv__key">As-of time</dt>
          <dd className="diag-kv__val">
            {Number.isFinite(asOfMs) ? `${formatUtc(asOfMs)} UTC` : '—'}
          </dd>
        </div>
        <div className="diag-kv__row">
          <dt className="diag-kv__key">Completion vs planned</dt>
          <dd className="diag-kv__val">{diffNode}</dd>
        </div>
      </dl>
    );
  }

  const c = snapshot.completeness;
  // One derivation shared with the API (R28.8): the response already carries
  // MANUAL when annotations existed at load; the live count covers annotations
  // added since, without a reload.
  const continuityFlags = presentContinuityFlags(
    snapshot.continuityFlags,
    Math.max(annotationCount, snapshot.annotationCount ?? 0),
  );
  const continuityInfo = readContinuityDetail(snapshot.continuityDetail);
  const bannerVisible = snapshot.qualityState !== 'complete';

  return (
    <>
      <Breadcrumbs items={trail} />
      {/* ---- Snapshot header ------------------------------------------- */}
      <section className="diag-section" aria-labelledby="diag-snap-heading">
        <div className="diag-section__header-row">
          <h2 id="diag-snap-heading" className="diag-section__heading">
            Snapshot detail
          </h2>
          {snapshot.asOfMode === 'retro_point' && (
            <span className="diag-badge" aria-label="Measured at the retro point">
              Retro point
            </span>
          )}
          {asOfNow && (
            <span className="diag-badge diag-asofnow" aria-label="As of now">
              as_of_now
            </span>
          )}
        </div>
        <p className="diag-section__body">
          {iter?.name ? <>Iteration: {iter.name}. </> : null}
          {snapshot.revision != null ? <>Revision {snapshot.revision}. </> : null}
          As-of time: {Number.isFinite(asOfMs) ? formatUtc(asOfMs) : '—'} UTC (
          {formatInZone(asOfMs, timezone)} {timezone || 'UTC'}).
        </p>

        {/* Closed-Iteration timing at the snapshot level (R9.10). */}
        {closedTiming()}

        <p className="diag-section__body">
          <Link href={`/admin/diagnostics/snapshots/${snapshot.id}/prepare`} className="diag-btn">
            Open preparation view
          </Link>
          {snapshot.connectionScopeId && (
            <>
              {' '}
              <Link
                href={`/admin/diagnostics/scopes/${snapshot.connectionScopeId}`}
                className="diag-btn"
              >
                Back to board
              </Link>
            </>
          )}
        </p>

        {/* Rebuild under the current definitions (flow-experiment-support R14.4). */}
        {EXPERIMENTS_NAV_ENABLED && snapshot.connectionScopeId && (
          <RebuildAction
            snapshotId={snapshot.id}
            connectionScopeId={snapshot.connectionScopeId}
            iterationId={snapshot.iterationId}
          />
        )}
      </section>

      {/* ---- 1. Quality_State ------------------------------------------ */}
      <section className="diag-section" aria-labelledby="diag-quality-heading">
        <h2 id="diag-quality-heading" className="diag-section__heading">
          Quality state
        </h2>
        <p className="diag-section__body">
          <QualityStateLabel qualityState={snapshot.qualityState} />
        </p>
      </section>

      {/* ---- 2. Completeness_Record ------------------------------------ */}
      <section
        className="diag-section"
        aria-labelledby="diag-completeness-heading"
      >
        <h2 id="diag-completeness-heading" className="diag-section__heading">
          Completeness record
        </h2>
        <dl className="diag-kv">
          <div className="diag-kv__row">
            <dt className="diag-kv__key">Items total</dt>
            <dd className="diag-kv__val">{c.itemsTotal}</dd>
          </div>
          <div className="diag-kv__row">
            <dt className="diag-kv__key">Completeness ratio</dt>
            <dd className="diag-kv__val">
              {formatNumber(Math.round(c.completenessRatio * 10000) / 10000)}
            </dd>
          </div>
          <div className="diag-kv__row">
            <dt className="diag-kv__key">Full history</dt>
            <dd className="diag-kv__val">{c.itemsWithFullHistory}</dd>
          </div>
          <div className="diag-kv__row">
            <dt className="diag-kv__key">Partial history</dt>
            <dd className="diag-kv__val">{c.itemsWithPartialHistory}</dd>
          </div>
        </dl>

        {/* Reason-code counts (R14.8). */}
        <h3 className="diag-subheading">Missing or restricted items</h3>
        <dl className="diag-kv">
          <div className="diag-kv__row">
            <dt className="diag-kv__key">Deleted or moved</dt>
            <dd className="diag-kv__val">{c.itemsDeletedOrMoved}</dd>
          </div>
          <div className="diag-kv__row">
            <dt className="diag-kv__key">Excluded (permission)</dt>
            <dd className="diag-kv__val">{c.itemsExcludedPermission}</dd>
          </div>
          <div className="diag-kv__row">
            <dt className="diag-kv__key">Excluded (error)</dt>
            <dd className="diag-kv__val">{c.itemsExcludedError}</dd>
          </div>
        </dl>
        {/* DELETED_OR_MOVED note (R14.8): may include permission-hidden items,
            and no key/title/field is shown for any counted item (no people). */}
        <p className="diag-table__note">
          The <strong>deleted or moved</strong> count may include work items that
          are hidden by permissions. For every missing or restricted work item,
          only the count is shown — no key, title, type, status or other field
          value is disclosed.
        </p>
      </section>

      {/* ---- 3. Quality_Issues ----------------------------------------- */}
      <section className="diag-section" aria-labelledby="diag-issues-heading">
        <h2 id="diag-issues-heading" className="diag-section__heading">
          Quality issues
        </h2>
        {snapshot.qualityIssues.length === 0 ? (
          <p className="diag-section__body">No quality issues were recorded.</p>
        ) : (
          <ul className="diag-list diag-list--plain" aria-label="Quality issues">
            {snapshot.qualityIssues.map((qi) => (
              <li key={qi.code} className="diag-issue">
                <div className="diag-issue__head">
                  <code className="diag-code">{qi.code}</code>
                  <span
                    className={`diag-support diag-support--${
                      qi.severity === 'error' ? 'unsupported' : qi.severity === 'info' ? 'supported' : 'partial'
                    }`}
                  >
                    {qi.severity === 'error' ? 'Error' : qi.severity === 'info' ? 'Info' : 'Warning'}
                  </span>
                  <span className="diag-issue__count">
                    {qi.data?.affectedItemCount ?? 0} affected
                  </span>
                </div>
                {qi.data?.remediation && (
                  <p className="diag-issue__remediation">{qi.data.remediation}</p>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* ---- 4. Continuity_Flags --------------------------------------- */}
      <section
        className="diag-section"
        aria-labelledby="diag-continuity-heading"
      >
        <h2 id="diag-continuity-heading" className="diag-section__heading">
          Continuity flags
        </h2>
        {continuityFlags.length === 0 ? (
          <p className="diag-section__body">
            No continuity flags. This snapshot is comparable with the previous
            one where a baseline exists.
          </p>
        ) : (
          <ul
            className="diag-list diag-list--plain"
            aria-label="Continuity flags"
          >
            {continuityFlags.map((flag) => (
              <li key={flag} className="diag-continuity">
                <code className="diag-code">{flag}</code>{' '}
                <span>{continuityFlagText(flag)}</span>
              </li>
            ))}
          </ul>
        )}
        {continuityInfo.noBaseline && (
          <p className="diag-section__body">
            No comparison baseline: there is no earlier published snapshot for
            this scope, so configuration and scope were not compared.
          </p>
        )}
        {continuityInfo.columnsNotCompared && (
          <p className="diag-section__body">
            Board columns or status categories were not available for one of the
            two snapshots, so they were not compared.
          </p>
        )}
        {continuityInfo.differences.length > 0 && (
          <ul className="diag-list diag-list--plain" aria-label="Differences from the previous snapshot">
            {continuityInfo.differences.map((d) => (
              <li key={d.item} className="diag-continuity">
                <code className="diag-code">{d.item}</code>: {d.previous} → {d.current}
              </li>
            ))}
          </ul>
        )}
        {continuityInfo.drift.length > 0 && (
          <ul className="diag-list diag-list--plain" aria-label="Threshold drift">
            {continuityInfo.drift.map((d) => (
              <li key={d.ruleId} className="diag-continuity">
                Threshold drift for <code className="diag-code">{d.ruleId}</code>: {d.previous} → {d.current}
                {d.reason ? ` (fallback: ${d.reason})` : ''}. The threshold definition is unchanged.
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* ---- 5. Quality banner (degraded / partial / invalid, R29.5) --- */}
      {bannerVisible && (
        <section
          className="diag-section diag-quality-banner"
          aria-labelledby="diag-banner-heading"
        >
          <h2 id="diag-banner-heading" className="diag-section__heading">
            Read this before using the evidence
          </h2>
          <p className="diag-alert diag-alert--warning" role="alert">
            Snapshot quality is{' '}
            <QualityStateLabel qualityState={snapshot.qualityState} showKey={false} />
            . Review the quality issues below before drawing conclusions.
          </p>
          {snapshot.qualityIssues.length > 0 && (
            <ul
              className="diag-list diag-list--plain"
              aria-label="Quality issues summary"
            >
              {snapshot.qualityIssues.map((qi) => (
                <li key={`banner-${qi.code}`} className="diag-issue">
                  <div className="diag-issue__head">
                    <code className="diag-code">{qi.code}</code>
                    <span
                      className={`diag-support diag-support--${
                        qi.severity === 'error' ? 'unsupported' : qi.severity === 'info' ? 'supported' : 'partial'
                      }`}
                    >
                      {qi.severity === 'error' ? 'Error' : qi.severity === 'info' ? 'Info' : 'Warning'}
                    </span>
                    <span className="diag-issue__count">
                      {qi.data?.affectedItemCount ?? 0} affected
                    </span>
                  </div>
                  {qi.data?.remediation && (
                    <p className="diag-issue__remediation">
                      {qi.data.remediation}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      {/* ---- 6. Patterns that met a configured threshold (R25.5) ------- */}
      <section className="diag-section" aria-labelledby="diag-patterns-heading">
        <h2 id="diag-patterns-heading" className="diag-section__heading">
          Patterns that met a configured threshold
        </h2>
        {patternObservations.length === 0 ? (
          <p className="diag-section__body">
            No patterns met a configured threshold in this snapshot.
          </p>
        ) : (
          <ul className="diag-list diag-list--plain" aria-label="Patterns that met a configured threshold">
            {patternObservations.map((row, i) => (
              <ObservationRow
                key={`pattern-${row.ordinal}`}
                observation={row.data}
                position={i + 1}
                sourceLinkBySourceId={sourceLinkBySourceId}
                keyBySourceId={keyBySourceId}
                timeline={timelineFor(row.data)}
                timezone={timezone}
                asOfMs={asOfMs}
                aboveThreshold
                closedTiming={closedTiming()}
                statusName={statusName}
              />
            ))}
          </ul>
        )}
      </section>

      {/* ---- Measures (summary lines with threshold/confidence/quality) - */}
      <section className="diag-section" aria-labelledby="diag-measures-heading">
        <h2 id="diag-measures-heading" className="diag-section__heading">
          Measures
        </h2>
        {snapshot.populationInfo && (
          <PopulationPanel
            info={snapshot.populationInfo}
            ruleText={describePopulationRule(snapshot.config)}
            clonedItems={bulkClone ? bulkClone.data.affectedItemCount ?? 0 : null}
            cloneRemediation={bulkClone?.data.remediation ?? null}
          />
        )}
        {snapshot.blockingSignal === 'absent' && <BlockingNotRecordedNotice />}
        {snapshot.measureRows.length === 0 ? (
          <p className="diag-section__body">No measures were recorded.</p>
        ) : (
          <ul className="diag-list diag-list--plain" aria-label="Measures">
            {snapshot.measureRows.map((row, i) => {
              // A Measure's threshold / rule version: match by the Measure id
              // against a resolved Threshold whose ruleId equals it, when the
              // engine names them the same; otherwise show "not applicable".
              const resolved = thresholdByRuleId.get(row.data.id) ?? null;
              const threshold: Threshold | null = resolved
                ? {
                    value: resolved.value,
                    unit: resolved.unit,
                    source: resolved.source,
                  }
                : null;
              return (
                <MeasureRow
                  key={row.measureKey}
                  measureKey={row.measureKey}
                  measure={row.data}
                  threshold={threshold}
                  ruleVersion={null}
                  position={i + 1}
                  timezone={timezone}
                  asOfMs={asOfMs}
                />
              );
            })}
          </ul>
        )}
      </section>

      {/* ---- 7. Observations (all) ------------------------------------- */}
      <section className="diag-section" aria-labelledby="diag-observations-heading">
        <h2 id="diag-observations-heading" className="diag-section__heading">
          Observations
        </h2>
        {observations.length === 0 ? (
          <p className="diag-section__body">
            No observations were produced for this snapshot.
          </p>
        ) : (
          <ul className="diag-list diag-list--plain" aria-label="Observations">
            {observations.map((row, i) => (
              <ObservationRow
                key={`obs-${row.ordinal}`}
                observation={row.data}
                position={i + 1}
                sourceLinkBySourceId={sourceLinkBySourceId}
                keyBySourceId={keyBySourceId}
                timeline={timelineFor(row.data)}
                timezone={timezone}
                asOfMs={asOfMs}
                aboveThreshold={aboveThreshold(row.data)}
                closedTiming={closedTiming()}
                statusName={statusName}
              />
            ))}
          </ul>
        )}
      </section>

      {/* ---- Work item timelines (anchors `item-<sourceId>`, R22.21) ---- */}
      <section className="diag-section" aria-labelledby="diag-item-timelines-heading">
        <h2 id="diag-item-timelines-heading" className="diag-section__heading">
          Work item timelines
        </h2>
        {snapshot.workItems.length === 0 ? (
          <p className="diag-section__body">No work items are recorded in this snapshot.</p>
        ) : (
          <ul className="diag-evidence" aria-label="Work item timelines">
            {snapshot.workItems.map((wi) => (
              <WorkItemTimeline
                key={wi.sourceId}
                sourceId={wi.sourceId}
                label={wi.data?.key || wi.sourceId}
                link={wi.data?.sourceLink ?? null}
                events={eventsBySourceId.get(wi.sourceId) ?? []}
                statusName={statusName}
              />
            ))}
          </ul>
        )}
      </section>

      {/* ---- Annotations (append-only, R28.8) -------------------------- */}
      <Annotations snapshotId={snapshot.id} onCountChange={setAnnotationCount} />
    </>
  );
}
