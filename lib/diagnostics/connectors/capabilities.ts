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
