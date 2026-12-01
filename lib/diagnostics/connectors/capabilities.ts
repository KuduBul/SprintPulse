/**
 * Capability report helpers (R5.3, R5.4). Types come from core; this module only builds and
 * checks reports so every report has exactly one entry per capability, in the fixed order.
 */
import {
  ALL_CAPABILITIES,
  type Capability,
  type CapabilityEntry,
  type CapabilityReport,
  type SupportLevel,
} from '../core/types';

export type CapabilityLevels = Partial<
  Record<Capability, SupportLevel | { level: SupportLevel; reason?: string }>
>;

/**
 * Builds a report with one entry per capability in ALL_CAPABILITIES order.
 * Capabilities not listed default to `unsupported` with a reason.
 */
export function buildCapabilityReport(
  levels: CapabilityLevels,
  requestCostNote?: string,
): CapabilityReport {
  const entries: CapabilityEntry[] = ALL_CAPABILITIES.map((capability) => {
    const given = levels[capability];
    if (given === undefined) {
      return { capability, level: 'unsupported', reason: 'Not reported by connector' };
    }
    if (typeof given === 'string') return { capability, level: given };
    return given.reason === undefined
      ? { capability, level: given.level }
      : { capability, level: given.level, reason: given.reason };
  });
  return requestCostNote === undefined ? { entries } : { entries, requestCostNote };
}

/**
 * Scope -> Capability requirements for OAuth connections (R2.6). STABLE_ITEM_LINK needs only
 * the site URL, so it requires no scope. Scope names are the allow-listed Jira scope strings.
 */
export const CAPABILITY_REQUIRED_SCOPES: Readonly<Record<Capability, readonly string[]>> = {
  ITERATIONS: ['read:board-scope:jira-software', 'read:sprint:jira-software'],
  STAGE_HISTORY: ['read:jira-work'],
  ITERATION_HISTORY: ['read:jira-work'],
  BLOCKING_HISTORY: ['read:jira-work'],
  UPDATED_TIMESTAMP: ['read:jira-work'],
  STABLE_ITEM_LINK: [],
  USER_CONTEXT: ['read:jira-user'],
  BLOCKER_CATEGORY: ['read:jira-work'],
  ITEM_CLASSIFICATION: ['read:jira-work'],
  ITEM_LINKS: ['read:jira-work'],
};

/**
 * Derives the report from granted scopes (R2.6, R5.3). A capability missing any required scope
 * is `unsupported`, with every missing scope name in its reason. Pure; no I/O.
 */
export function deriveCapabilitiesFromScopes(
  grantedScopes: readonly string[],
  requestCostNote?: string,
): CapabilityReport {
  const granted = new Set(grantedScopes);
  const levels: CapabilityLevels = {};
  for (const capability of ALL_CAPABILITIES) {
    const missing = CAPABILITY_REQUIRED_SCOPES[capability].filter((s) => !granted.has(s));
    levels[capability] =
      missing.length > 0
        ? { level: 'unsupported', reason: `Missing scope: ${missing.join(', ')}` }
        : { level: 'supported' };
  }
  return buildCapabilityReport(levels, requestCostNote);
}

export const CONNECT_APP_REQUEST_COST_NOTE =
  'Per-issue changelog fallback: one source request per Work_Item for changelog retrieval';

/** Connect-app style credentials cannot use bulk changelog retrieval (R5.4). */
export function deriveConnectAppCapabilityReport(): CapabilityReport {
  const partial = {
    level: 'partial',
    reason: 'Bulk changelog unavailable; using per-issue changelog fallback',
  } as const;
  return buildCapabilityReport(
    {
      ITERATIONS: 'supported',
      STAGE_HISTORY: partial,
      ITERATION_HISTORY: partial,
      BLOCKING_HISTORY: partial,
      UPDATED_TIMESTAMP: 'supported',
      STABLE_ITEM_LINK: 'supported',
      USER_CONTEXT: 'supported',
      ITEM_CLASSIFICATION: 'supported',
      ITEM_LINKS: 'supported',
      // Scope-level report: field resolution refines this via the adapter's describe_capabilities.
      BLOCKER_CATEGORY: 'supported',
    },
    CONNECT_APP_REQUEST_COST_NOTE,
  );
}

/** True when the report has exactly one entry per capability, in the fixed order. */
export function isCompleteCapabilityReport(report: CapabilityReport): boolean {
  return (
    report.entries.length === ALL_CAPABILITIES.length &&
    report.entries.every((e, i) => e.capability === ALL_CAPABILITIES[i])
  );
}

/** Support level for one capability; `unsupported` when absent. */
export function capabilityLevel(report: CapabilityReport, capability: Capability): SupportLevel {
  return report.entries.find((e) => e.capability === capability)?.level ?? 'unsupported';
}
