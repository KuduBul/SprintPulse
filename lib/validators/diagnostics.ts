import { z } from 'zod';
import type {
  RuleId,
  TeamConfiguration,
  ThresholdDefinition,
  ThresholdUnit,
} from '@/lib/diagnostics/core/types';

/**
 * Zod v4 schemas for the Delivery Diagnostics (Evidence_Engine) API (R6.8, R29.10).
 * Every route validates its body, query and params with these schemas before
 * calling the service layer.
 */

// ---------------------------------------------------------------------------
// Shared primitives
// ---------------------------------------------------------------------------

/** Source identifiers (status, field, scope, iteration IDs). */
const sourceId = z.string().min(1).max(255);
const statusIds = z.array(sourceId);

/** Stage_Rank: integer 0–99 (R6.6). */
const rank = z.int().min(0).max(99);

/** ISO weekday, 1 = Monday … 7 = Sunday. */
const isoWeekday = z.literal([1, 2, 3, 4, 5, 6, 7]);

/** OAuth callback query values are capped at 2,048 characters. */
const callbackString = z.string().max(2048);

/**
 * True when `tz` is an IANA timezone the runtime knows.
 * Uses Intl.supportedValuesOf where available, with a DateTimeFormat fallback.
 */
export function isValidTimeZone(tz: string): boolean {
  if (tz === 'UTC') return true;
  try {
    if (typeof Intl.supportedValuesOf === 'function' && Intl.supportedValuesOf('timeZone').includes(tz)) {
      return true;
    }
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Thresholds (R6.6, R23.1, R23.8)
// ---------------------------------------------------------------------------

const FIXED_ONLY_MESSAGE = 'Threshold_Source must be "fixed" for this rule';

/**
 * Stage-age rules (active-age, testing-age) accept every Threshold_Source.
 * fixed: 1–60 Working_Days; percentile 50–99; iterations (N) 1–26; fraction 0.05–1.
 */
const stageAgeThresholdSchema = z.object({
  source: z.enum(['fixed', 'team_percentile', 'iteration_relative']).optional(),
  fixed: z.int().min(1).max(60).optional(),
  unit: z.literal('working_days').optional(),
  percentile: z.int().min(50).max(99).optional(),
  iterations: z.int().min(1).max(26).optional(),
  fraction: z.number().min(0.05).max(1).optional(),
});

/** Stale threshold: fixed only, 1–60 Working_Days. */
const staleThresholdSchema = z.object({
  source: z.literal('fixed', { error: FIXED_ONLY_MESSAGE }).optional(),
  fixed: z.int().min(1).max(60).optional(),
  unit: z.literal('working_days').optional(),
});

/** Repeated-blocking threshold: fixed only, 1–20 incidents. */
const repeatedBlockingThresholdSchema = z.object({
  source: z.literal('fixed', { error: FIXED_ONLY_MESSAGE }).optional(),
  fixed: z.int().min(1).max(20).optional(),
  unit: z.literal('incidents').optional(),
});

/** Scope-overload threshold: fixed only, ratio 0–1. */
const scopeOverloadThresholdSchema = z.object({
  source: z.literal('fixed', { error: FIXED_ONLY_MESSAGE }).optional(),
  fixed: z.number().min(0).max(1).optional(),
  unit: z.literal('ratio').optional(),
});

/** Per-rule thresholds. Unknown rule keys are rejected so typos surface as field errors. */
const thresholdsSchema = z.strictObject({
  AGEING_WIP: stageAgeThresholdSchema.optional(),
  TESTING_WAIT: stageAgeThresholdSchema.optional(),
  STALE_FLOW: staleThresholdSchema.optional(),
  REPEATEDLY_BLOCKED: repeatedBlockingThresholdSchema.optional(),
  SCOPE_OVERLOAD: scopeOverloadThresholdSchema.optional(),
});

// ---------------------------------------------------------------------------
// Team_Configuration (R6)
// ---------------------------------------------------------------------------

const STATUS_SET_NAMES = ['not_started', 'active', 'testing', 'blocked', 'terminal', 'cancelled'] as const;
type StatusSetName = (typeof STATUS_SET_NAMES)[number];

const teamConfigurationObject = z.object({
  schema: z.literal(1).optional(),
  scopeId: sourceId,
  iterationFieldId: sourceId.nullable().optional(),
  blockingFieldId: sourceId.nullable().optional(),
  /** Keyed by status ID; the name is display only (R6.2). */
  statuses: z.record(sourceId, z.object({ name: z.string().max(255) })).optional(),
  sets: z
    .object({
      not_started: statusIds.optional(),
      active: statusIds.optional(),
      testing: statusIds.optional(),
      blocked: statusIds.optional(),
      terminal: statusIds.optional(),
      cancelled: statusIds.optional(),
    })
    .optional(),
  stageRanks: z
    .object({
      not_started: rank.optional(),
      active: rank.optional(),
      testing: rank.optional(),
      blocked: rank.optional(),
      terminal: rank.optional(),
    })
    .optional(),
  backwardOverrides: z
    .array(z.object({ fromStatusId: sourceId, toStatusId: sourceId, include: z.boolean() }))
    .optional(),
  timezone: z.string().refine(isValidTimeZone, { error: 'Invalid IANA timezone' }).optional(),
  holidays: z.array(z.iso.date()).optional(),
  workingWeekdays: z.array(isoWeekday).min(1, { error: 'At least one working weekday is required' }).optional(),
  thresholds: thresholdsSchema.optional(),
  blockingMergeToleranceMinutes: z.int().min(0).max(1440).optional(),
  minSampleSize: z.int().min(1).max(100).optional(),
  minCompleteness: z.number().min(0).max(1).optional(),
  percentileMinSampleSize: z.int().min(5).max(500).optional(),
  asOfOffsetMinutes: z.int().min(0).max(4320).optional(),
  scopeOverloadEnabled: z.boolean().optional(),
});

type TeamConfigurationShape = z.output<typeof teamConfigurationObject>;

/**
 * R6.5: reject a status ID that appears in more than one set.
 * One issue per conflicting ID, naming the ID and every set it appears in.
 */
function noStatusInTwoSets(cfg: TeamConfigurationShape, ctx: z.RefinementCtx): void {
  const membership = new Map<string, StatusSetName[]>();
  for (const setName of STATUS_SET_NAMES) {
    for (const id of new Set(cfg.sets?.[setName] ?? [])) {
      const sets = membership.get(id) ?? [];
      sets.push(setName);
      membership.set(id, sets);
    }
  }
  for (const [id, sets] of membership) {
    if (sets.length > 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['sets'],
        message: `Status ID "${id}" appears in more than one set: ${sets.join(', ')}`,
        params: { statusId: id, sets },
      });
    }
  }
}

/** R23.8: an `iteration_relative` Stage-age threshold needs a fraction. */
function iterationRelativeHasFraction(cfg: TeamConfigurationShape, ctx: z.RefinementCtx): void {
  for (const ruleId of ['AGEING_WIP', 'TESTING_WAIT'] as const) {
    const t = cfg.thresholds?.[ruleId];
    if (t?.source === 'iteration_relative' && t.fraction === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['thresholds', ruleId, 'fraction'],
        message: 'fraction is required when Threshold_Source is "iteration_relative"',
      });
    }
  }
}

/**
 * Team_Configuration submission. Only `scopeId` is required; every other
 * field is filled by `withDefaults` (R6.3).
 */
export const teamConfigurationSchema = teamConfigurationObject
  .superRefine(noStatusInTwoSets)
  .superRefine(iterationRelativeHasFraction);

// ---------------------------------------------------------------------------
// Defaults (R6.3, R23.2, R23.7)
// ---------------------------------------------------------------------------

const DEFAULT_PERCENTILE = 85;
const DEFAULT_ITERATIONS = 6;

/** Default fixed values and units per threshold-based rule. */
const THRESHOLD_DEFAULTS: Record<
  'AGEING_WIP' | 'TESTING_WAIT' | 'STALE_FLOW' | 'REPEATEDLY_BLOCKED' | 'SCOPE_OVERLOAD',
  { fixed: number; unit: ThresholdUnit }
> = {
  AGEING_WIP: { fixed: 5, unit: 'working_days' },
  TESTING_WAIT: { fixed: 3, unit: 'working_days' },
  STALE_FLOW: { fixed: 5, unit: 'working_days' },
  REPEATEDLY_BLOCKED: { fixed: 1, unit: 'incidents' }, // "more than 1 incident"
  SCOPE_OVERLOAD: { fixed: 0.5, unit: 'ratio' },
};

/** Default Stage_Rank values: not started < active = blocked < testing < terminal. */
const DEFAULT_STAGE_RANKS: TeamConfiguration['stageRanks'] = {
  not_started: 0,
  active: 10,
  blocked: 10,
  testing: 20,
  terminal: 30,
};

function thresholdWithDefaults(
  ruleId: keyof typeof THRESHOLD_DEFAULTS,
  input: Partial<ThresholdDefinition> | undefined,
): ThresholdDefinition {
  const base = THRESHOLD_DEFAULTS[ruleId];
  const source = input?.source ?? 'fixed';
  const def: ThresholdDefinition = { source, fixed: input?.fixed ?? base.fixed, unit: base.unit };
  if (source === 'team_percentile') {
    def.percentile = input?.percentile ?? DEFAULT_PERCENTILE;
    def.iterations = input?.iterations ?? DEFAULT_ITERATIONS;
  }
  if (source === 'iteration_relative' && input?.fraction !== undefined) {
    def.fraction = input.fraction;
  }
  return def;
}

/**
 * Fill every field the Facilitator has not supplied with its R6.3 default
 * and return a complete Team_Configuration.
 */
export function withDefaults(input: TeamConfigurationInput): TeamConfiguration {
  const sets = input.sets ?? {};
  const thresholds: TeamConfiguration['thresholds'] = {};
  for (const ruleId of Object.keys(THRESHOLD_DEFAULTS) as (keyof typeof THRESHOLD_DEFAULTS)[]) {
    thresholds[ruleId satisfies RuleId] = thresholdWithDefaults(ruleId, input.thresholds?.[ruleId]);
  }

  return {
    schema: 1,
    scopeId: input.scopeId,
    iterationFieldId: input.iterationFieldId ?? null,
    blockingFieldId: input.blockingFieldId ?? null,
    statuses: input.statuses ?? {},
    sets: {
      not_started: sets.not_started ?? [],
      active: sets.active ?? [],
      testing: sets.testing ?? [],
      blocked: sets.blocked ?? [],
      terminal: sets.terminal ?? [],
      cancelled: sets.cancelled ?? [],
    },
    stageRanks: { ...DEFAULT_STAGE_RANKS, ...stripUndefined(input.stageRanks ?? {}) },
    backwardOverrides: input.backwardOverrides ?? [],
    timezone: input.timezone ?? 'Africa/Johannesburg',
    holidays: input.holidays ?? [],
    workingWeekdays: input.workingWeekdays ?? [1, 2, 3, 4, 5],
    thresholds,
    blockingMergeToleranceMinutes: input.blockingMergeToleranceMinutes ?? 60,
    minSampleSize: input.minSampleSize ?? 5,
    minCompleteness: input.minCompleteness ?? 0.9,
    percentileMinSampleSize: input.percentileMinSampleSize ?? 20,
    asOfOffsetMinutes: input.asOfOffsetMinutes ?? 0,
    scopeOverloadEnabled: input.scopeOverloadEnabled ?? false,
  };
}

function stripUndefined<T extends object>(obj: T): { [K in keyof T]: Exclude<T[K], undefined> } {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]: Exclude<T[K], undefined>;
  };
}

// ---------------------------------------------------------------------------
// Route params
// ---------------------------------------------------------------------------

/** `[connectionId]` path param. */
export const connectionIdParamSchema = z.object({ connectionId: z.uuid() });

/** `/connection-scopes/[id]` path param. */
export const connectionScopeIdParamSchema = z.object({ id: z.uuid() });

/** `[jobId]` path param. */
export const jobIdParamSchema = z.object({ jobId: z.uuid() });

/** `[snapshotId]` path param. */
export const snapshotIdParamSchema = z.object({ snapshotId: z.uuid() });

/** `/snapshots/[snapshotId]/items/[sourceId]` path params. */
export const snapshotItemParamsSchema = z.object({
  snapshotId: z.uuid(),
  sourceId,
});

// ---------------------------------------------------------------------------
// Route bodies and queries
// ---------------------------------------------------------------------------

/** POST /api/diagnostics/connections. OAuth connections are created by the callback. */
export const createConnectionSchema = z.object({
  authType: z.literal('api_token'),
});

/** DELETE /api/diagnostics/connections/[connectionId] query. */
export const revokeConnectionQuerySchema = z.object({
  remove: z.enum(['true', 'false']).optional().transform((v) => v === 'true'),
});

/** GET /api/diagnostics/oauth/callback query. */
export const oauthCallbackQuerySchema = z.object({
  state: callbackString.optional(),
  code: callbackString.optional(),
  error: callbackString.optional(),
});

/** POST /api/diagnostics/oauth/select-site. */
export const selectSiteSchema = z.object({
  pendingId: z.uuid(),
  siteId: callbackString.min(1),
});

/** GET /api/diagnostics/connection-scopes query. */
export const listConnectionScopesQuerySchema = z.object({
  connectionId: z.uuid().optional(),
});

/** POST /api/diagnostics/connection-scopes. */
export const linkConnectionScopeSchema = z.object({
  connectionId: z.uuid(),
  scopeId: sourceId,
  teamId: z.uuid(),
});

/** GET /api/diagnostics/connection-scopes/[id]/configuration query. */
export const configurationQuerySchema = z.object({
  version: z.coerce.number().pipe(z.int().min(1)).optional(),
});

/** POST /api/diagnostics/connection-scopes/[id]/configuration (R6.4, R6.11). */
export const saveConfigurationSchema = z.object({
  baseVersion: z.int().min(0),
  config: teamConfigurationSchema,
});

/** POST /api/diagnostics/connection-scopes/[id]/refresh. */
export const refreshSchema = z.object({
  iterationId: sourceId,
  asOf: z.iso.datetime({ offset: true }).optional(),
  repull: z.boolean().optional(),
});

/** GET /api/diagnostics/snapshots/[snapshotId]/items/[sourceId] query. */
export const itemDetailQuerySchema = z.object({
  prepare: z.enum(['true', 'false']).optional().transform((v) => v === 'true'),
});

/** POST /api/diagnostics/snapshots/[snapshotId]/annotations. */
export const createAnnotationSchema = z.object({
  text: z.string().trim().min(1).max(2000),
});

// Inferred TypeScript types
export type TeamConfigurationInput = z.output<typeof teamConfigurationSchema>;
export type ConnectionIdParam = z.infer<typeof connectionIdParamSchema>;
export type ConnectionScopeIdParam = z.infer<typeof connectionScopeIdParamSchema>;
export type JobIdParam = z.infer<typeof jobIdParamSchema>;
export type SnapshotIdParam = z.infer<typeof snapshotIdParamSchema>;
export type SnapshotItemParams = z.infer<typeof snapshotItemParamsSchema>;
export type CreateConnectionInput = z.infer<typeof createConnectionSchema>;
export type RevokeConnectionQuery = z.infer<typeof revokeConnectionQuerySchema>;
export type OAuthCallbackQuery = z.infer<typeof oauthCallbackQuerySchema>;
export type SelectSiteInput = z.infer<typeof selectSiteSchema>;
export type ListConnectionScopesQuery = z.infer<typeof listConnectionScopesQuerySchema>;
export type LinkConnectionScopeInput = z.infer<typeof linkConnectionScopeSchema>;
export type ConfigurationQuery = z.infer<typeof configurationQuerySchema>;
export type SaveConfigurationInput = z.infer<typeof saveConfigurationSchema>;
export type RefreshInput = z.infer<typeof refreshSchema>;
export type ItemDetailQuery = z.infer<typeof itemDetailQuerySchema>;
export type CreateAnnotationInput = z.infer<typeof createAnnotationSchema>;
