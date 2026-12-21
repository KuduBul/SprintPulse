/**
 * Definitions group of the Team_Configuration (flow-experiment-support R2, R6,
 * R8–R11, R14.4) — pure helpers shared by the definitions route and screen.
 *
 * The Definitions screen edits only the fields Flow Experiment Support added.
 * Everything else in a saved version (status sets, ranks, thresholds, calendar)
 * is carried over untouched, so a save here can never change the mapping.
 *
 * PUT semantics: the submitted group REPLACES the stored group. A field left out
 * of the submission is removed from the new version, which is how a Facilitator
 * clears a definition.
 *
 * Pure: no I/O, no framework imports, so the client and server both use it.
 */
import type { TeamConfiguration } from '@/lib/diagnostics/core/types';

/** Keys of the Definitions group, in display order. */
export const DEFINITION_KEYS = [
  'deliveryItemTypes',
  'excludedItemTypes',
  'excludeClonedItems',
  'cloneWarning',
  'backlogStatusIds',
  'blockingRecordedSince',
  'blockerCategory',
  'demandClassification',
  'readiness',
  'qaRunway',
  'coverageTargets',
  'retroPoint',
] as const;

export type DefinitionKey = (typeof DEFINITION_KEYS)[number];

/** The Definitions group of a Team_Configuration; every field is optional. */
export type Definitions = Partial<Pick<TeamConfiguration, DefinitionKey>>;

/** Picks the Definitions group out of a full configuration. */
export function extractDefinitions(config: Partial<TeamConfiguration>): Definitions {
  const out: Record<string, unknown> = {};
  for (const key of DEFINITION_KEYS) {
    if (config[key] !== undefined) out[key] = config[key];
  }
  return out as Definitions;
}

/**
 * Returns `config` with its Definitions group replaced by `definitions`. Fields
 * outside the group are untouched; group fields missing from `definitions` are
 * removed.
 */
export function mergeDefinitions(
  config: TeamConfiguration,
  definitions: Partial<Record<DefinitionKey, unknown>>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...config };
  for (const key of DEFINITION_KEYS) delete merged[key];
  for (const key of DEFINITION_KEYS) {
    if (definitions[key] !== undefined) merged[key] = definitions[key];
  }
  return merged;
}

/** A status the Backlog_Status_Set and readiness checklists offer. */
export interface DefinitionStatus {
  id: string;
  name: string;
  /** Flow Stage the saved mapping gives the status, as a hint only. */
  stage: string;
}
