/**
 * Shared text-label components for the Delivery Diagnostics Evidence_View.
 *
 * These render tri-state and quality values as readable text. Colour is only
 * ever a supplement: the value word (e.g. "low", "partial", "Unknown") is
 * always present as text so meaning never depends on colour alone
 * (Requirements 29.6, 29.8, 29.9).
 *
 * They are plain presentational components with no interactivity or browser
 * APIs, so they stay server-renderable (no `'use client'`). The types come
 * from the pure evidence core so the UI and the engine share one vocabulary.
 */
import type {
  Confidence,
  QualityState,
  Tri,
  UnknownReason,
} from '@/lib/diagnostics/core/types';

/**
 * Human-readable sentence fragment for each machine `UnknownReason`.
 * Rendered after "Unknown — ". Keep these free of source-system vocabulary.
 */
const UNKNOWN_REASON_TEXT: Record<UnknownReason, string> = {
  PARTIAL_HISTORY: 'history is incomplete',
  ITERATION_HISTORY: 'iteration history is unavailable',
  INSUFFICIENT_ITERATION_HISTORY: 'not enough iteration history',
  UNMAPPED_STATUS: 'the status is not mapped to a stage',
  UPDATED_AFTER_AS_OF: 'the item changed after the as-of time',
  WORKING_CALENDAR_INVALID: 'the working calendar is invalid',
  CAPABILITY_UNSUPPORTED: 'the connection does not support this',
  BELOW_MIN_COMPLETENESS: 'completeness is below the minimum',
  NO_SAMPLE: 'there is no sample',
  BLOCKING_SIGNAL_ABSENT: 'blocking not recorded',
  READINESS_NOT_CONFIGURED: 'readiness not configured',
  TESTING_STAGE_NOT_MAPPED: 'testing stage not mapped',
  FIELD_NOT_RETRIEVED: 'field not retrieved, re-pull required',
  BACKLOG_NOT_CONFIGURED: 'backlog statuses not configured',
  ZERO_DENOMINATOR: 'the denominator is zero',
};

/** Resolve a reason to readable text, accepting a known reason or free text. */
export function unknownReasonText(reason: UnknownReason | string): string {
  if (reason in UNKNOWN_REASON_TEXT) {
    return UNKNOWN_REASON_TEXT[reason as UnknownReason];
  }
  return reason;
}

export interface UnknownValueProps {
  /** The reason the value is unknown. A core `UnknownReason` or free text. */
  reason: UnknownReason | string;
}

/**
 * Renders an unknown tri-state value as the text "Unknown — <reason>".
 *
 * Never renders a blank or a zero in place of an unknown value (R29.8). Use
 * this everywhere an `unknown` numerator, denominator, sample size, Confidence
 * or Measure value would otherwise appear.
 *
 * Output: `Unknown — history is incomplete`
 */
export function UnknownValue({ reason }: UnknownValueProps) {
  return (
    <span className="diag-unknown">
      Unknown — <span className="diag-unknown__reason">{unknownReasonText(reason)}</span>
    </span>
  );
}

export interface TriValueProps<T> {
  /** A tri-state value from the core. */
  value: Tri<T>;
  /** Renders the known value as text. Defaults to `String(value)`. */
  render?: (value: T) => React.ReactNode;
}

/**
 * Renders a `Tri<T>`: the known value via `render`, or `UnknownValue` with the
 * tri-state's reason when unknown (R29.8).
 */
export function TriValue<T>({ value, render }: TriValueProps<T>) {
  if (!value.known) {
    return <UnknownValue reason={value.reason} />;
  }
  return <>{render ? render(value.value) : String(value.value)}</>;
}

/** Human-readable text for each Confidence level. */
const CONFIDENCE_TEXT: Record<Confidence, string> = {
  normal: 'Normal',
  low: 'Low',
  unknown: 'Unknown',
};

export interface ConfidenceLabelProps {
  confidence: Confidence;
  /** Show the "Confidence" key before the value. Defaults to true. */
  showKey?: boolean;
}

/**
 * Confidence shown as a visible text label, never by colour alone (R29.6).
 *
 * Output (showKey): `Confidence: Low`
 */
export function ConfidenceLabel({ confidence, showKey = true }: ConfidenceLabelProps) {
  return (
    <span className={`diag-label diag-label--confidence-${confidence}`}>
      {showKey && <span className="diag-label__key">Confidence:</span>}
      <span className="diag-label__value">{CONFIDENCE_TEXT[confidence]}</span>
    </span>
  );
}

/** Human-readable text for each Quality_State. */
const QUALITY_STATE_TEXT: Record<QualityState, string> = {
  complete: 'Complete',
  degraded: 'Degraded',
  partial: 'Partial',
  invalid: 'Invalid',
};

export interface QualityStateLabelProps {
  qualityState: QualityState;
  /** Show the "Quality" key before the value. Defaults to true. */
  showKey?: boolean;
}

/**
 * Quality_State shown as a visible text label, never by colour alone (R29.6).
 *
 * Output (showKey): `Quality: Partial`
 */
export function QualityStateLabel({ qualityState, showKey = true }: QualityStateLabelProps) {
  return (
    <span className={`diag-label diag-label--quality-${qualityState}`}>
      {showKey && <span className="diag-label__key">Quality:</span>}
      <span className="diag-label__value">{QUALITY_STATE_TEXT[qualityState]}</span>
    </span>
  );
}
