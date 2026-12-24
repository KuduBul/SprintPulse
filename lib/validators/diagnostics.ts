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

/** Free-text match/type values: non-empty, at most 100 characters. */
const matchValue = z.string().min(1).max(100);
const typeNameList = z.array(matchValue).max(20);
const matchList = z.array(matchValue).max(20);
const ratio = z.number().min(0).max(1);

/** Retro point rule (flow-experiment-support R23.1). `time` is 24-hour HH:MM in the business timezone. */
export const retroPointSchema = z.strictObject({
  anchor: z.enum(['before_sprint_end', 'after_sprint_end']),
  workingDay: z.int().min(0).max(9),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, { error: 'Time must be HH:MM (24-hour)' }),
});
const blockerCategorySchema = z.strictObject({
  source: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('field'), fieldName: z.string().min(1).max(100) }),
    z.strictObject({ kind: z.literal('label_prefix'), prefix: z.string().min(1).max(50) }),
  ]),
  categories: z
    .array(
      z.strictObject({
        code: z.string().regex(/^[A-Z_]{2,30}$/, { error: 'Category code must be 2–30 characters of A–Z and underscore' }),
        label: z.string().min(1).max(60),
        match: z.array(matchValue).max(10),
      }),
    )
    .max(12),
});

const demandRuleSchema = z.strictObject({
  demandClass: z.enum(['PLANNED', 'BAU', 'INCIDENT', 'EXPEDITE']),
  match: z.strictObject({
    types: matchList.optional(),
    labels: matchList.optional(),
    components: matchList.optional(),
    priorities: matchList.optional(),
  }),
});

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
  // Flow Experiment Support additions (all optional).
  deliveryItemTypes: typeNameList.optional(),
  excludedItemTypes: typeNameList.optional(),
  excludeClonedItems: z.boolean().optional(),
  cloneWarning: z
    .strictObject({ minItems: z.int().min(1).optional(), minShare: ratio.optional() })
    .optional(),
  backlogStatusIds: z.array(sourceId).max(200).optional(),
  blockingRecordedSince: z.iso.date({ error: 'blockingRecordedSince must be a valid YYYY-MM-DD date' }).optional(),
  blockerCategory: blockerCategorySchema.optional(),
  demandClassification: z.array(demandRuleSchema).max(30).optional(),
  readiness: z
    .strictObject({ readyStatusIds: z.array(sourceId).max(200), notReadyStatusIds: z.array(sourceId).max(200) })
    .optional(),
  qaRunway: z.strictObject({ lateWindowHours: z.int().min(1).max(336).optional() }).optional(),
  coverageTargets: z
    .strictObject({ blockerCategory: ratio.optional(), classification: ratio.optional() })
    .optional(),
  retroPoint: retroPointSchema.optional(),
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

/** A `backlogStatusIds` entry may not also be terminal or cancelled. */
function backlogNotTerminal(cfg: TeamConfigurationShape, ctx: z.RefinementCtx): void {
  const lists = [
    ['terminal', new Set(cfg.sets?.terminal ?? [])],
    ['cancelled', new Set(cfg.sets?.cancelled ?? [])],
  ] as const;
  (cfg.backlogStatusIds ?? []).forEach((id, index) => {
    for (const [setName, members] of lists) {
      if (members.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['backlogStatusIds', index],
          message: `Status ID "${id}" in backlogStatusIds also appears in the ${setName} set`,
          params: { statusId: id, set: setName },
        });
      }
    }
  });
}

/** A status ID may not be in both readiness lists. */
function readinessListsDisjoint(cfg: TeamConfigurationShape, ctx: z.RefinementCtx): void {
  if (!cfg.readiness) return;
  const ready = new Set(cfg.readiness.readyStatusIds);
  const reported = new Set<string>();
  cfg.readiness.notReadyStatusIds.forEach((id, index) => {
    if (ready.has(id) && !reported.has(id)) {
      reported.add(id);
      ctx.addIssue({
        code: 'custom',
        path: ['readiness', 'notReadyStatusIds', index],
        message: `Status ID "${id}" appears in both readyStatusIds and notReadyStatusIds`,
        params: { statusId: id },
      });
    }
  });
}

/** Blocker category codes must be unique. */
function categoryCodesUnique(cfg: TeamConfigurationShape, ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  (cfg.blockerCategory?.categories ?? []).forEach((category, index) => {
    if (seen.has(category.code)) {
      ctx.addIssue({
        code: 'custom',
        path: ['blockerCategory', 'categories', index, 'code'],
        message: `Blocker category code "${category.code}" is repeated`,
        params: { code: category.code },
      });
    }
    seen.add(category.code);
  });
}

/** Every demand rule needs at least one non-empty match list, else it matches everything. */
function demandRulesHaveMatch(cfg: TeamConfigurationShape, ctx: z.RefinementCtx): void {
  (cfg.demandClassification ?? []).forEach((rule, index) => {
    const lists = [rule.match.types, rule.match.labels, rule.match.components, rule.match.priorities];
    if (!lists.some((list) => (list?.length ?? 0) > 0)) {
      ctx.addIssue({
        code: 'custom',
        path: ['demandClassification', index, 'match'],
        message: 'Each demand classification rule needs at least one non-empty match list',
      });
    }
  });
}

/**
 * Team_Configuration submission. Only `scopeId` is required; every other
 * field is filled by `withDefaults` (R6.3).
 */
export const teamConfigurationSchema = teamConfigurationObject
  .superRefine(noStatusInTwoSets)
  .superRefine(iterationRelativeHasFraction)
  .superRefine(backlogNotTerminal)
  .superRefine(readinessListsDisjoint)
  .superRefine(categoryCodesUnique)
  .superRefine(demandRulesHaveMatch);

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
    ...optionalExperimentFields(input),
  };
}

/**
 * Flow Experiment Support fields. Defaults are supplied for the four that
 * have one; the rest are copied only when the Facilitator provided them.
 */
function optionalExperimentFields(input: TeamConfigurationInput): Partial<TeamConfiguration> {
  const out: Partial<TeamConfiguration> = {
    excludeClonedItems: input.excludeClonedItems ?? false,
    cloneWarning: {
      minItems: input.cloneWarning?.minItems ?? 10,
      minShare: input.cloneWarning?.minShare ?? 0.2,
    },
    qaRunway: { lateWindowHours: input.qaRunway?.lateWindowHours ?? 72 },
    coverageTargets: {
      blockerCategory: input.coverageTargets?.blockerCategory ?? 0.95,
      classification: input.coverageTargets?.classification ?? 0.95,
    },
  };
  if (input.deliveryItemTypes !== undefined) out.deliveryItemTypes = input.deliveryItemTypes;
  if (input.excludedItemTypes !== undefined) out.excludedItemTypes = input.excludedItemTypes;
  if (input.backlogStatusIds !== undefined) out.backlogStatusIds = input.backlogStatusIds;
  if (input.blockingRecordedSince !== undefined) out.blockingRecordedSince = input.blockingRecordedSince;
  if (input.blockerCategory !== undefined) out.blockerCategory = input.blockerCategory;
  if (input.demandClassification !== undefined) out.demandClassification = input.demandClassification;
  if (input.readiness !== undefined) out.readiness = input.readiness;
  // Never defaulted: absent means "measure at completion / now", and adding it
  // would change every existing Definition_Hash.
  if (input.retroPoint !== undefined) out.retroPoint = input.retroPoint;
  return out;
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

/**
 * PUT /api/diagnostics/connection-scopes/[id]/definitions (flow-experiment-support).
 * The body carries only the Definitions group. It replaces the stored group; the
 * server merges it into the current version and re-validates the whole
 * configuration, so cross-field rules (a backlog status that is also terminal)
 * still name the offending field.
 */
export const definitionsFieldsSchema = teamConfigurationObject
  .pick({
    deliveryItemTypes: true,
    excludedItemTypes: true,
    excludeClonedItems: true,
    cloneWarning: true,
    backlogStatusIds: true,
    blockingRecordedSince: true,
    blockerCategory: true,
    demandClassification: true,
    readiness: true,
    qaRunway: true,
    coverageTargets: true,
    retroPoint: true,
  })
  .strict();

export const saveDefinitionsSchema = z.object({
  baseVersion: z.int().min(1),
  definitions: definitionsFieldsSchema,
});

/** POST /api/diagnostics/connection-scopes/[id]/refresh. */
export const refreshSchema = z.object({
  iterationId: sourceId,
  asOf: z.iso.datetime({ offset: true }).optional(),
  repull: z.boolean().optional(),
  /** Measure at the board's retro point when it has one (R23). */
  asOfMode: z.literal('retro_point').optional(),
});

/** GET /api/diagnostics/snapshots/[snapshotId]/items/[sourceId] query. */
export const itemDetailQuerySchema = z.object({
  prepare: z.enum(['true', 'false']).optional().transform((v) => v === 'true'),
});

/** POST /api/diagnostics/snapshots/[snapshotId]/annotations. */
export const createAnnotationSchema = z.object({
  text: z.string().trim().min(1).max(2000),
});

// ---------------------------------------------------------------------------
// Flow experiments and backfill (flow-experiment-support, Milestone D)
// ---------------------------------------------------------------------------

/** `[id]` path param for experiments and backfills. */
export const resourceIdParamSchema = z.object({ id: z.uuid() });

/** Experiment_Period values (R15.2). */
export const experimentPeriodSchema = z.enum(['baseline', 'experiment']);

/** Flow_Experiment status values (R15.1). */
export const experimentStatusSchema = z.enum(['draft', 'running', 'completed', 'abandoned']);

const experimentName = z.string().trim().min(1).max(120);
const experimentDescription = z.string().trim().max(2000);
const plannedIterationCount = z.int().min(1).max(12);

/** POST /api/diagnostics/experiments (R15.1). */
export const createExperimentSchema = z.strictObject({
  connectionScopeId: z.uuid(),
  name: experimentName,
  description: experimentDescription.optional(),
  plannedIterationCount: plannedIterationCount.optional(),
});

/** PATCH /api/diagnostics/experiments/[id]. At least one field is required. */
export const updateExperimentSchema = z
  .strictObject({
    name: experimentName.optional(),
    description: experimentDescription.nullable().optional(),
    plannedIterationCount: plannedIterationCount.optional(),
    status: experimentStatusSchema.optional(),
  })
  .refine((v) => Object.values(v).some((x) => x !== undefined), {
    message: 'At least one field is required',
  });

/** PUT /api/diagnostics/experiments/[id]/iterations: replaces the assignments (R15.2). */
export const assignIterationsSchema = z.strictObject({
  assignments: z
    .array(z.strictObject({ iterationId: sourceId, period: experimentPeriodSchema }))
    .max(60),
});

/** POST /api/diagnostics/backfills and /backfills/estimate (R16.1). */
export const backfillRequestSchema = z.strictObject({
  connectionScopeId: z.uuid(),
  iterationIds: z.array(sourceId).min(1).max(12),
  /** Pull every Iteration fresh from the source, even when a Snapshot exists. */
  repull: z.boolean().optional(),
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
export type SaveDefinitionsInput = z.infer<typeof saveDefinitionsSchema>;
export type RefreshInput = z.infer<typeof refreshSchema>;
export type ItemDetailQuery = z.infer<typeof itemDetailQuerySchema>;
export type CreateAnnotationInput = z.infer<typeof createAnnotationSchema>;

// ---------------------------------------------------------------------------
// Comparison and export (flow-experiment-support, Milestone E)
// ---------------------------------------------------------------------------

/** GET /api/diagnostics/experiments/[id]/comparison query (R17.5). Only the exact text "true" turns it on. */
export const comparisonQuerySchema = z.object({
  includeInProgress: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
});

/** GET /api/diagnostics/experiments/[id]/export query (R19.1). */
export const exportQuerySchema = z.object({
  format: z.enum(['csv', 'json']),
});
