/**
 * Connector_Port: the connector-neutral read-only contract every source adapter implements.
 * No source-specific (Jira) terms appear here (R13.10). Capability types live in core and are
 * re-exported so connectors depend on core, never the reverse.
 */
import type { CapabilityReport, IterationSummary } from '../core/types';

export type {
  Capability,
  SupportLevel,
  CapabilityEntry,
  CapabilityReport,
  IterationSummary,
} from '../core/types';
export { ALL_CAPABILITIES } from '../core/types';

// ---------------------------------------------------------------------------
// Health
// ---------------------------------------------------------------------------

export type HealthStatus = 'healthy' | 'degraded' | 'reauthorization_required' | 'unreachable';

export interface HealthResult {
  status: HealthStatus;
  remediation: string;
  /** UTC ISO string. */
  checkedAt: string;
}

// ---------------------------------------------------------------------------
// Authorization and credentials
// ---------------------------------------------------------------------------

/** Decrypted credentials held only in memory for the duration of a call. Never logged. */
export type DecryptedCredentials =
  | { mode: 'api_token'; siteUrl: string; email: string; apiToken: string }
  | { mode: 'oauth'; cloudId: string; accessToken: string; refreshToken: string; expiresAt: string };

export type AuthorizeInput =
  | { step: 'build_url'; state: string; redirectUri: string }
  | { step: 'exchange_code'; code: string; redirectUri: string };

export type AuthorizeResult =
  | { step: 'build_url'; url: string }
  | {
      step: 'exchange_code';
      credentials: DecryptedCredentials;
      /** Sites the grant can access; the caller selects one. */
      sites: { id: string; url: string; name: string }[];
      grantedScopes: string[];
    };

// ---------------------------------------------------------------------------
// Paging
// ---------------------------------------------------------------------------

/** Allow-listed rate-limit headers only; never auth headers (R12.9). */
export interface RateHeaders {
  remaining?: string;
  reset?: string;
  retryAfter?: string;
  reason?: string;
}

export interface PageRequest {
  sequenceKey: string;
  cursor: string | null;
}

export interface Page<T> {
  items: T[];
  /** null = last page. */
  nextCursor: string | null;
  httpStatus: number;
  /** Stored verbatim in RawPayload. */
  rawPayload: unknown;
  rateHeaders?: RateHeaders;
}

// ---------------------------------------------------------------------------
// Scopes, fields and configuration
// ---------------------------------------------------------------------------

export interface ScopeSummary {
  id: string;
  name: string;
}

export interface ResolvedFields {
  iterationFieldId: string | null;
  blockingFieldId: string | null;
  /** Resolved blocker category field (exact name, exactly one match); absent when not requested. */
  blockerCategoryFieldId?: string | null;
}

/** Optional input for `resolve_fields`. */
export interface ResolveFieldsOptions {
  /** Exact display name of the blocker category field; zero or many matches resolve to null. */
  blockerCategoryFieldName?: string;
}

/**
 * Which optional item data the adapter should request, derived from the job's
 * frozen configuration. All members optional; an absent object means "request
 * nothing beyond the base field set" (today's behaviour).
 */
export interface RequestOptions {
  labels?: boolean;
  components?: boolean;
  priority?: boolean;
  links?: boolean;
  blockerCategoryFieldId?: string | null;
  /** True when the configuration names a blocker category field (resolved or not). */
  blockerCategoryFieldConfigured?: boolean;
}

export interface SourceBoardConfig {
  columns: { name: string; statusIds: string[] }[];
  statuses: { id: string; name: string; category: 'todo' | 'in_progress' | 'done' }[];
  scopeFilter: { id: string | null; query: string | null };
}

export interface WorkItemQuery {
  kind: 'iteration_members' | 'supplementary' | 'by_ids';
  iterationId?: string;
  updatedSince?: string;
  ids?: string[];
}

export interface HistoryRequest {
  itemIds: string[];
  fieldIds: string[];
  mode: 'bulk' | 'per_item';
}

export interface ConnectorContext {
  connectionId: string;
  tenantKey: string;
  /** Never logged. */
  credentials: DecryptedCredentials;
  fields: ResolvedFields;
  /** Optional extra field requests (see {@link RequestOptions}). */
  requestOptions?: RequestOptions;
}

// ---------------------------------------------------------------------------
// Port
// ---------------------------------------------------------------------------

/**
 * Read-only operations. `TItem` / `THistory` are the neutral SourceItem / SourceHistory
 * record shapes produced by the adapter's payload mapper (they carry the raw payload).
 */
export interface ConnectorPort<TItem = unknown, THistory = unknown> {
  readonly connectorVersion: string;
  /** Builds the authorization URL or exchanges a code. */
  authorize(input: AuthorizeInput): Promise<AuthorizeResult>;
  health_check(ctx: ConnectorContext): Promise<HealthResult>;
  describe_capabilities(ctx: ConnectorContext): Promise<CapabilityReport>;
  list_scopes(ctx: ConnectorContext, req: PageRequest): Promise<Page<ScopeSummary>>;
  list_iterations(
    ctx: ConnectorContext,
    scopeId: string,
    req: PageRequest,
  ): Promise<Page<IterationSummary>>;
  get_iteration(ctx: ConnectorContext, iterationId: string): Promise<IterationSummary>;
  /** Addition to the glossary's nine operations (R7.5). */
  resolve_fields(ctx: ConnectorContext, options?: ResolveFieldsOptions): Promise<ResolvedFields>;
  /** Addition to the glossary's nine operations (R28.1). */
  get_scope_config(ctx: ConnectorContext, scopeId: string): Promise<SourceBoardConfig>;
  fetch_work_items(
    ctx: ConnectorContext,
    scopeId: string,
    q: WorkItemQuery,
    req: PageRequest,
  ): Promise<Page<TItem>>;
  fetch_flow_events(
    ctx: ConnectorContext,
    h: HistoryRequest,
    req: PageRequest,
  ): Promise<Page<THistory>>;
  get_source_link(ctx: ConnectorContext, itemKey: string): string | null;
}
