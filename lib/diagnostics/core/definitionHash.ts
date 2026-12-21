/**
 * Definition_Hash (flow-experiment-support R14) — `core/definitionHash.ts`.
 *
 * A SHA-256 over the canonical JSON of the Team_Configuration fields that change
 * what a definition-sensitive Measure means, plus the Measure_Set_Version:
 * `deliveryItemTypes`, `excludedItemTypes`, `excludeClonedItems`, the status ID
 * sets and Stage ranks, `backlogStatusIds`, `demandClassification`,
 * `blockerCategory`, `readiness`, `qaRunway`, `retroPoint` (only when set), the business timezone, the holiday
 * calendar and the working weekdays (R14.1).
 *
 * Two Snapshots are comparable for a definition-sensitive Measure only when
 * their hashes are equal (R14.2), so the hash must be:
 *  - independent of the order of unordered lists (status ID sets, type names,
 *    holidays, weekdays, category and match lists, R14.5); the ordered
 *    `demandClassification` list keeps its order because the first match wins;
 *  - the same for a legacy configuration (fields absent) and a new one that
 *    spells out the defaults, so absent fields are normalised to their defaults
 *    before hashing. Callers that hold a stored configuration should also pass
 *    it through `withDefaults`; this function is safe either way.
 *
 * Purity contract for everything under `lib/diagnostics/core`:
 *   - no clock reads, no randomness;
 *   - no I/O beyond a deterministic hash, no framework or connector imports;
 *   - no source-system vocabulary.
 *
 * Example (synthetic data only):
 *   definitionHash(config, 2);   // 64 hex characters
 */
import { createHash } from 'node:crypto';
import type { TeamConfiguration } from './types';

/** Default late window (hours) when `qaRunway` is not configured; mirrors `withDefaults`. */
const DEFAULT_LATE_WINDOW_HOURS = 72;

/** The configuration fields the hash reads. */
export type DefinitionConfig = Pick<
  TeamConfiguration,
  'sets' | 'stageRanks' | 'timezone' | 'holidays' | 'workingWeekdays'
> &
  Partial<
    Pick<
      TeamConfiguration,
      | 'deliveryItemTypes'
      | 'excludedItemTypes'
      | 'excludeClonedItems'
      | 'backlogStatusIds'
      | 'demandClassification'
      | 'blockerCategory'
      | 'readiness'
      | 'qaRunway'
      | 'retroPoint'
    >
  >;

const sortedCopy = <T extends string | number>(values: readonly T[] | undefined): T[] =>
  [...(values ?? [])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** Serialises with object keys sorted ascending, recursively; arrays keep their order. */
function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

/** The normalised, order-independent view of the configuration that is hashed. */
export function canonicalDefinition(
  config: DefinitionConfig,
  measureSetVersion: number,
): Record<string, unknown> {
  const { sets } = config;
  return {
    measureSetVersion,
    deliveryItemTypes: sortedCopy(config.deliveryItemTypes),
    excludedItemTypes: sortedCopy(config.excludedItemTypes),
    excludeClonedItems: config.excludeClonedItems ?? false,
    sets: {
      not_started: sortedCopy(sets.not_started),
      active: sortedCopy(sets.active),
      testing: sortedCopy(sets.testing),
      blocked: sortedCopy(sets.blocked),
      terminal: sortedCopy(sets.terminal),
      cancelled: sortedCopy(sets.cancelled),
    },
    stageRanks: config.stageRanks,
    backlogStatusIds: sortedCopy(config.backlogStatusIds),
    // Ordered: the first matching rule wins, so order is part of the definition.
    demandClassification: (config.demandClassification ?? []).map((rule) => ({
      demandClass: rule.demandClass,
      match: {
        types: sortedCopy(rule.match.types),
        labels: sortedCopy(rule.match.labels),
        components: sortedCopy(rule.match.components),
        priorities: sortedCopy(rule.match.priorities),
      },
    })),
    blockerCategory: config.blockerCategory
      ? {
          source: config.blockerCategory.source,
          categories: [...config.blockerCategory.categories]
            .map((c) => ({ code: c.code, label: c.label, match: sortedCopy(c.match) }))
            .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)),
        }
      : null,
    readiness: config.readiness
      ? {
          readyStatusIds: sortedCopy(config.readiness.readyStatusIds),
          notReadyStatusIds: sortedCopy(config.readiness.notReadyStatusIds),
        }
      : null,
    qaRunway: { lateWindowHours: config.qaRunway?.lateWindowHours ?? DEFAULT_LATE_WINDOW_HOURS },
    timezone: config.timezone,
    holidays: sortedCopy(config.holidays),
    workingWeekdays: sortedCopy(config.workingWeekdays),
    // Present only when set, so every configuration without a retro point keeps its existing hash.
    ...(config.retroPoint
      ? {
          retroPoint: {
            anchor: config.retroPoint.anchor,
            workingDay: config.retroPoint.workingDay,
            time: config.retroPoint.time,
          },
        }
      : {}),
  };
}

/** SHA-256 hex of the canonical definition JSON (R14.1). */
export function definitionHash(config: DefinitionConfig, measureSetVersion: number): string {
  return createHash('sha256')
    .update(canonicalJson(canonicalDefinition(config, measureSetVersion)), 'utf8')
    .digest('hex');
}
