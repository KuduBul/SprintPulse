/**
 * Shared text labels for the Delivery Diagnostics Connection screens.
 *
 * Like `labels.tsx`, these render machine values (connection status, health
 * status, capability support levels) as readable text. Colour only ever
 * supplements the always-present word, so meaning never depends on colour alone
 * (Requirements 29.1, 29.6, 5.8). They are plain presentational components with
 * no interactivity, so they stay server-renderable (no `'use client'`).
 *
 * The types come from the service DTOs and the connector core so the UI shares
 * one vocabulary with the engine and no shape drifts.
 */
import type { Capability, SupportLevel } from '@/lib/diagnostics/core/types';
import type { ConnectionDTO, HealthDTO } from '@/lib/services';

/** Connection lifecycle status as rendered to the Facilitator. */
type ConnectionStatus = ConnectionDTO['status'];

const CONNECTION_STATUS_TEXT: Record<ConnectionStatus, string> = {
  active: 'Active',
  reauthorization_required: 'Reauthorization required',
  revoked: 'Revoked',
};

export interface ConnectionStatusLabelProps {
  status: ConnectionStatus;
}

/**
 * Connection status shown as a visible text label, never by colour alone
 * (R29.1). Output: `Status: Active`.
 */
export function ConnectionStatusLabel({ status }: ConnectionStatusLabelProps) {
  return (
    <span className={`diag-label diag-conn-status diag-conn-status--${status}`}>
      <span className="diag-label__key">Status:</span>
      <span className="diag-label__value">{CONNECTION_STATUS_TEXT[status]}</span>
    </span>
  );
}

/** Health status as rendered. Mirrors the Connector_Port `HealthResult`. */
type HealthStatus = HealthDTO['status'];

const HEALTH_STATUS_TEXT: Record<HealthStatus, string> = {
  healthy: 'Healthy',
  degraded: 'Degraded',
  reauthorization_required: 'Reauthorization required',
  unreachable: 'Unreachable',
};

export interface HealthStatusLabelProps {
  status: HealthStatus;
}

/**
 * Health status shown as a visible text label, never by colour alone (R5.1,
 * R29.1). Output: `Health: Degraded`.
 */
export function HealthStatusLabel({ status }: HealthStatusLabelProps) {
  return (
    <span className={`diag-label diag-health-status diag-health-status--${status}`}>
      <span className="diag-label__key">Health:</span>
      <span className="diag-label__value">{HEALTH_STATUS_TEXT[status]}</span>
    </span>
  );
}

/** Human-readable name for each capability, free of source-system vocabulary. */
export const CAPABILITY_TEXT: Record<Capability, string> = {
  ITERATIONS: 'Iterations',
  STAGE_HISTORY: 'Stage history',
  ITERATION_HISTORY: 'Iteration history',
  BLOCKING_HISTORY: 'Blocking history',
  UPDATED_TIMESTAMP: 'Updated timestamp',
  STABLE_ITEM_LINK: 'Stable item link',
  USER_CONTEXT: 'User context',
  BLOCKER_CATEGORY: 'Blocker category',
  ITEM_CLASSIFICATION: 'Item classification fields',
  ITEM_LINKS: 'Item links',
};

/** Human-readable name for each support level (R5.8: text, not colour). */
export const SUPPORT_LEVEL_TEXT: Record<SupportLevel, string> = {
  supported: 'Supported',
  partial: 'Partial',
  unsupported: 'Unsupported',
};

export interface SupportLevelLabelProps {
  level: SupportLevel;
}

/**
 * A capability's support level as text (R5.8). Output: `Supported`. Colour is a
 * supplement only; the word is always present. Rendered inside the capability
 * table's support-level cell.
 */
export function SupportLevelLabel({ level }: SupportLevelLabelProps) {
  return (
    <span className={`diag-support diag-support--${level}`}>{SUPPORT_LEVEL_TEXT[level]}</span>
  );
}

export interface PrototypeBadgeProps {
  /** What is the prototype, spoken after the word. Defaults to the feature. */
  suffix?: string;
}

/**
 * The `prototype` marker (R4.3, R29.6). The word is visible text; the rest of
 * the phrase is visually hidden text, so assistive technologies read the
 * whole label. A bare `<span aria-label>` is not reliably exposed, so the
 * accessible name comes from content, not from an attribute.
 */
export function PrototypeBadge({ suffix = 'not a released feature' }: PrototypeBadgeProps) {
  return (
    <span className="diag-badge diag-badge--prototype">
      prototype
      <span className="diag-visually-hidden">{` — ${suffix}`}</span>
    </span>
  );
}
