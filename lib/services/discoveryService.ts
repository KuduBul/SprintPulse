import 'server-only';
import { prisma } from '@/lib/db/client';
import { NotFoundError } from '@/lib/api/diagnosticsGuard';
import {
  connectionService as defaultConnectionService,
  type ConnectionService,
  type ConnectionDTO,
} from '@/lib/services/connectionService';
import { createJiraAdapter } from '@/lib/diagnostics/connectors/jira/jiraAdapter';
import { pseudonymService } from '@/lib/services/pseudonymService';
import type {
  ConnectorContext,
  ConnectorPort,
  IterationSummary,
  Page,
  ResolvedFields,
  ScopeSummary,
  SourceBoardConfig,
} from '@/lib/diagnostics/connectors/port';
import type { RankedStage } from '@/lib/diagnostics/core/types';

/**
 * Discovery_Service — lists Scopes and Iterations and proposes a default status
 * mapping through the Connector_Port (task 13.6).
 *
 * Responsibilities covered here:
 *   - `listScopes` — only when the Connection's most recent health check is
 *     `healthy`; returns every Scope (all source pages) with ID and name,
 *     ordered by name ascending, and an EMPTY list (not an error) for zero
 *     Scopes (R7.1). A non-healthy Connection yields {@link ConnectionNotReadyError}
 *     carrying the status and remediation (R7.9).
 *   - `listIterations` — resolves the Connection_Scope (tenant-filtered),
 *     gates on health, then retrieves every Iteration page. If ANY page fails
 *     after the adapter's retries are exhausted, the WHOLE call fails with
 *     {@link DiscoveryFailedError}; no partial list is ever returned (R7.11).
 *     Iterations are ordered by start time descending with no-start-time
 *     Iterations last; absent fields are omitted, not defaulted (R7.4).
 *   - `proposeMapping` — computes a default mapping from the source status
 *     categories (to-do → not started, in-progress → active, done → terminal)
 *     and returns it. NOTHING is persisted; the Facilitator saves it through the
 *     Configuration_Service (R6.7).
 *
 * Conventions (match `connectionService.ts`):
 *   - Factory `createDiscoveryService(deps)` + singleton `discoveryService`,
 *     exported from `lib/services/index.ts`.
 *   - Tenant isolation: a cross-tenant/missing Connection or Connection_Scope is
 *     the same {@link NotFoundError} (R32.6). Health gating and discovery are
 *     read-only; this service writes nothing and logs no audit entry.
 *   - The connector is wired exactly as in `connectionService` (API-token
 *     discovery/health never touches assignees, so the pseudonymiser is present
 *     only to satisfy the adapter shape).
 *
 * Requirements: 7.1, 7.2, 7.3, 7.8, 7.9, 32.1, 32.3, 32.6. (7.4, 6.7 are the
 * shape/ordering rules applied here.)
 */

// ---------------------------------------------------------------------------
// Mapping proposal (computed, NOT persisted — R6.7)
// ---------------------------------------------------------------------------

/** The status sets a Team_Configuration assigns status IDs to. */
export type StatusSetName = 'not_started' | 'active' | 'testing' | 'blocked' | 'terminal' | 'cancelled';

/** One proposed status-ID → set assignment, with its source category for display. */
export interface ProposedStatus {
  statusId: string;
  name: string;
  category: 'todo' | 'in_progress' | 'done';
  /** Proposed set; the Facilitator may edit before saving (R6.7). */
  proposedSet: Extract<StatusSetName, 'not_started' | 'active' | 'terminal'>;
}

/**
 * A computed default mapping proposal. This is NEVER written: the route returns
 * it and the Evidence_View lets the Facilitator accept or edit each entry before
 * saving it as version 1 through the Configuration_Service (R6.7).
 */
export interface MappingProposal {
  connectionScopeId: string;
  scopeId: string;
  /** Proposed per-status set assignment, in source status order. */
  statuses: ProposedStatus[];
  /** Grouped status IDs per set, ready to drop into a Team_Configuration `sets`. */
  sets: Record<Extract<StatusSetName, 'not_started' | 'active' | 'terminal'>, string[]>;
  /** Default Stage_Rank proposal (not started < active = blocked < testing < terminal). */
  stageRanks: Record<RankedStage, number>;
  /** Resolved field IDs discovered alongside the proposal (null when not unique). */
  fields: ResolvedFields;
}

// ---------------------------------------------------------------------------
// Typed domain errors (routes in task 13.10 map these to HTTP)
// ---------------------------------------------------------------------------

/**
 * Discovery was requested for a Connection whose most recent health check is not
 * `healthy` (degraded, reauthorization_required, unreachable or revoked). Carries
 * the status and the most recent remediation message so the route can return a
 * 409 `CONNECTION_NOT_READY` (R7.9).
 */
export class ConnectionNotReadyError extends Error {
  readonly code = 'CONNECTION_NOT_READY' as const;
  readonly status: string;
  readonly remediation: string | null;
  constructor(status: string, remediation: string | null) {
    super('The connection is not ready for discovery');
    this.name = 'ConnectionNotReadyError';
    this.status = status;
    this.remediation = remediation;
  }
}

/**
 * A discovery page could not be retrieved after the Rate_Limiter's retries were
 * exhausted. The whole call fails; no partial list is returned (R7.11). The
 * route maps this to a retryable 502 `DISCOVERY_FAILED`.
 */
export class DiscoveryFailedError extends Error {
  readonly code = 'DISCOVERY_FAILED' as const;
  readonly retryable = true as const;
  constructor(message = 'Discovery failed and can be retried') {
    super(message);
    this.name = 'DiscoveryFailedError';
  }
}

// ---------------------------------------------------------------------------
// Service interface
// ---------------------------------------------------------------------------

export interface DiscoveryService {
  /** Every Scope the Connection can see, sorted by name ascending (healthy only). */
  listScopes(userId: string, connectionId: string): Promise<ScopeSummary[]>;
  /** Every Iteration for a Connection_Scope; no partial list on page failure. */
  listIterations(userId: string, connectionScopeId: string): Promise<IterationSummary[]>;
  /** Default status-category mapping proposal; NOT persisted (R6.7). */
  proposeMapping(userId: string, connectionScopeId: string): Promise<MappingProposal>;
}

export interface DiscoveryServiceDeps {
  connectionService?: ConnectionService;
  /** Factory for the connector port; injectable for tests. */
  createAdapter?: () => ConnectorPort;
}

/** Only a `healthy` Connection may be used for discovery (R7.1, R7.9). */
const HEALTHY = 'healthy' as const;

/** Default Stage_Rank proposal, matching `withDefaults` (R6.3). */
const DEFAULT_STAGE_RANKS: Record<RankedStage, number> = {
  not_started: 0,
  active: 10,
  blocked: 10,
  testing: 20,
  terminal: 30,
};

/** Source status category → proposed status set (R6.7, Property 11). */
const CATEGORY_TO_SET: Record<
  'todo' | 'in_progress' | 'done',
  Extract<StatusSetName, 'not_started' | 'active' | 'terminal'>
> = {
  todo: 'not_started',
  in_progress: 'active',
  done: 'terminal',
};

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export function createDiscoveryService(deps: DiscoveryServiceDeps = {}): DiscoveryService {
  const connections = deps.connectionService ?? defaultConnectionService;
  const makeAdapter: () => ConnectorPort =
    deps.createAdapter ??
    (() =>
      createJiraAdapter({
        pseudonymize: (raw: string) => pseudonymService.ref('', raw),
      }) as unknown as ConnectorPort);

  /**
   * Resolve the Connection, assert it is `healthy`, and build a Connector
   * context. A non-healthy Connection throws {@link ConnectionNotReadyError}
   * with the stored status and remediation and makes NO source request (R7.9).
   * A missing/cross-tenant Connection is a {@link NotFoundError} (R32.6).
   */
  async function readyContext(
    userId: string,
    connectionId: string,
  ): Promise<{ ctx: ConnectorContext; connection: ConnectionDTO }> {
    // `get` throws NotFound on tenant mismatch / missing / revoked (R32.6).
    const connection = await connections.get(userId, connectionId);
    if (connection.healthStatus !== HEALTHY) {
      throw new ConnectionNotReadyError(
        connection.healthStatus ?? connection.status,
        connection.healthRemediation,
      );
    }
    // Tenant_Key == userId in this spec; getContext re-checks ownership.
    const ctx = await connections.getContext(userId, connectionId);
    return { ctx, connection };
  }

  /** A page whose HTTP status is not 2xx is a failed page (R7.11). */
  function pageFailed<T>(page: Page<T>): boolean {
    return !(page.httpStatus >= 200 && page.httpStatus < 300);
  }

  return {
    async listScopes(userId: string, connectionId: string): Promise<ScopeSummary[]> {
      const { ctx } = await readyContext(userId, connectionId);
      const adapter = makeAdapter();

      // R7.1/R7.3: retrieve every source page. A failed page fails the call
      // (consistent with iterations; no partial list).
      const scopes: ScopeSummary[] = [];
      let cursor: string | null = null;
      let sequence = 0;
      do {
        const page: Page<ScopeSummary> = await adapter.list_scopes(ctx, {
          sequenceKey: `scopes:${sequence}`,
          cursor,
        });
        if (pageFailed(page)) throw new DiscoveryFailedError();
        scopes.push(...page.items);
        cursor = page.nextCursor;
        sequence += 1;
      } while (cursor !== null);

      // R7.1: ordered by name ascending; empty list (not an error) for zero.
      return scopes.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    },

    async listIterations(userId: string, connectionScopeId: string): Promise<IterationSummary[]> {
      const scope = await findOwnedScope(userId, connectionScopeId);
      const { ctx } = await readyContext(userId, scope.connectionId);
      const adapter = makeAdapter();

      // R7.3/R7.11: retrieve every page until the source reports the last page.
      // If ANY page fails after retries, fail the whole call — never return a
      // truncated list. We accumulate into a local array and only return it once
      // every page has been retrieved successfully.
      const iterations: IterationSummary[] = [];
      let cursor: string | null = null;
      let sequence = 0;
      do {
        const page: Page<IterationSummary> = await adapter.list_iterations(ctx, scope.scopeId, {
          sequenceKey: `iterations:${sequence}`,
          cursor,
        });
        if (pageFailed(page)) throw new DiscoveryFailedError();
        iterations.push(...page.items);
        cursor = page.nextCursor;
        sequence += 1;
      } while (cursor !== null);

      // R7.4: order by start time descending; Iterations with no start time last.
      return iterations.sort(compareIterationsByStartDesc);
    },

    async proposeMapping(userId: string, connectionScopeId: string): Promise<MappingProposal> {
      const scope = await findOwnedScope(userId, connectionScopeId);
      const { ctx } = await readyContext(userId, scope.connectionId);
      const adapter = makeAdapter();

      // Resolve field IDs so the proposal can surface the Sprint/Flagged IDs
      // alongside the status mapping; failure here leaves them null (R7.5-adjacent).
      let fields: ResolvedFields = { iterationFieldId: null, blockingFieldId: null };
      try {
        fields = await adapter.resolve_fields(ctx);
        ctx.fields = fields;
      } catch {
        // A field-resolution failure is non-fatal for the proposal: the mapping
        // derives from status categories, which do not need the fields.
      }

      // R6.7: derive the default mapping from the source status categories only.
      // get_scope_config keeps the status list even when board columns are
      // unavailable (401/403), so category-based mapping always has its input.
      const boardConfig: SourceBoardConfig = await adapter.get_scope_config(ctx, scope.scopeId);

      const statuses: ProposedStatus[] = boardConfig.statuses.map((s) => ({
        statusId: s.id,
        name: s.name,
        category: s.category,
        proposedSet: CATEGORY_TO_SET[s.category],
      }));

      // Group by proposed set; every status ID lands in exactly one set
      // (Property 11). Nothing is written here — the Facilitator saves it.
      const sets: MappingProposal['sets'] = { not_started: [], active: [], terminal: [] };
      for (const status of statuses) {
        sets[status.proposedSet].push(status.statusId);
      }

      return {
        connectionScopeId,
        scopeId: scope.scopeId,
        statuses,
        sets,
        stageRanks: { ...DEFAULT_STAGE_RANKS },
        fields,
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Internal helpers (module-private)
// ---------------------------------------------------------------------------

/**
 * Tenant-scoped Connection_Scope lookup. A missing row OR a row belonging to
 * another tenant both throw the identical {@link NotFoundError} (R32.6).
 */
async function findOwnedScope(
  tenantKey: string,
  connectionScopeId: string,
): Promise<{ connectionId: string; scopeId: string }> {
  const row = await prisma.connectionScope.findFirst({
    where: { id: connectionScopeId, tenantKey, isDeleted: false },
    select: { connectionId: true, scopeId: true },
  });
  if (!row) throw new NotFoundError();
  return row;
}

/**
 * R7.4 ordering: start time descending, with Iterations that have no start time
 * listed last. Ties break on id for a stable, deterministic order.
 */
function compareIterationsByStartDesc(a: IterationSummary, b: IterationSummary): number {
  const aMs = a.startTime ? Date.parse(a.startTime) : Number.NaN;
  const bMs = b.startTime ? Date.parse(b.startTime) : Number.NaN;
  const aHas = !Number.isNaN(aMs);
  const bHas = !Number.isNaN(bMs);
  if (aHas && bHas) return bMs - aMs || a.id.localeCompare(b.id);
  if (aHas) return -1; // a has a start time, b does not → a first
  if (bHas) return 1; // b has a start time, a does not → b first
  return a.id.localeCompare(b.id);
}

/** Singleton instance for app-wide use. */
export const discoveryService = createDiscoveryService();
