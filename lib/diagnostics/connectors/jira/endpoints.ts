/**
 * Jira read-only endpoint ALLOW-LIST (R4.8, R10.5).
 *
 * The Jira http client may only issue requests that match one of the entries
 * below. `resolveEndpoint` maps a logical endpoint name to its method + path
 * pattern; `assertAllowed` validates a concrete method + path against the list
 * and THROWS before anything is sent for a non-allow-listed request.
 *
 * Path patterns are the Jira Cloud REST v3 (`/rest/api/3/...`) and Agile 1.0
 * (`/rest/agile/1.0/...`) paths named in design.md "Jira_Adapter endpoint
 * usage". `{...}` segments are single-path-segment placeholders. Every entry is
 * a read: only GET, plus the POST search/changelog endpoints that are reads
 * expressed as POST by the Jira API. No write verbs appear.
 */

export type HttpMethod = 'GET' | 'POST';

export interface EndpointDefinition {
  readonly method: HttpMethod;
  /** Path pattern with `{placeholder}` single-segment wildcards. */
  readonly pathPattern: string;
}

/** Logical endpoint names used by the request counter (R12.13) and adapter. */
export type EndpointName =
  | 'myself'
  | 'board_list'
  | 'sprint_list'
  | 'sprint_get'
  | 'field_list'
  | 'board_config'
  | 'status_list'
  | 'search_jql'
  | 'changelog_bulk'
  | 'changelog_item'
  | 'issue_get';

/**
 * The allow-list. Order is fixed; names match the request-counter endpoint
 * names in design.md ("Per-job request counters").
 */
export const ENDPOINTS = {
  // health_check — 10 s timeout applied in the http client
  myself: { method: 'GET', pathPattern: '/rest/api/3/myself' },
  // list_scopes
  board_list: { method: 'GET', pathPattern: '/rest/agile/1.0/board' },
  // list_iterations
  sprint_list: { method: 'GET', pathPattern: '/rest/agile/1.0/board/{boardId}/sprint' },
  // get_iteration
  sprint_get: { method: 'GET', pathPattern: '/rest/agile/1.0/sprint/{sprintId}' },
  // resolve_fields
  field_list: { method: 'GET', pathPattern: '/rest/api/3/field' },
  // get_scope_config (board configuration — read-only despite the scope name)
  board_config: { method: 'GET', pathPattern: '/rest/agile/1.0/board/{boardId}/configuration' },
  // get_scope_config (status categories)
  status_list: { method: 'GET', pathPattern: '/rest/api/3/status' },
  // fetch_work_items (members / supplementary / by_ids) — read expressed as POST
  search_jql: { method: 'POST', pathPattern: '/rest/api/3/search/jql' },
  // fetch_flow_events (bulk) — read expressed as POST
  changelog_bulk: { method: 'POST', pathPattern: '/rest/api/3/changelog/bulkfetch' },
  // fetch_flow_events (fallback) — per-issue changelog
  changelog_item: { method: 'GET', pathPattern: '/rest/api/3/issue/{key}/changelog' },
  // single-issue probe (by_ids recheck, observe 404/403 per item)
  issue_get: { method: 'GET', pathPattern: '/rest/api/3/issue/{id}' },
} as const satisfies Record<EndpointName, EndpointDefinition>;

/** Resolve a logical endpoint name to its method + path pattern. Throws if unknown. */
export function resolveEndpoint(name: EndpointName): EndpointDefinition {
  const def = ENDPOINTS[name];
  if (!def) throw new Error(`Unknown Jira endpoint: ${String(name)}`);
  return def;
}

/**
 * Compile a path pattern to a RegExp. Each `{placeholder}` matches exactly one
 * path segment (no `/`), so e.g. `/rest/api/3/issue/{key}/changelog` cannot be
 * widened to arbitrary sub-paths.
 */
function patternToRegExp(pathPattern: string): RegExp {
  const escaped = pathPattern
    .split('/')
    .map((segment) =>
      /^\{[^/]+\}$/.test(segment)
        ? '[^/]+'
        : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
    )
    .join('/');
  return new RegExp(`^${escaped}$`);
}

const COMPILED: ReadonlyArray<{ name: EndpointName; method: HttpMethod; re: RegExp }> = (
  Object.entries(ENDPOINTS) as [EndpointName, EndpointDefinition][]
).map(([name, def]) => ({ name, method: def.method, re: patternToRegExp(def.pathPattern) }));

/**
 * Find the allow-list entry matching a concrete method + path (path only, no
 * query string). Returns the logical name or null.
 */
export function matchEndpoint(method: string, path: string): EndpointName | null {
  const upper = method.toUpperCase();
  for (const entry of COMPILED) {
    if (entry.method === upper && entry.re.test(path)) return entry.name;
  }
  return null;
}

/**
 * Guard: validate a method + path against the allow-list. THROWS before the
 * caller sends anything for a non-allow-listed request (R4.8). Returns the
 * logical endpoint name for request counting (R12.13).
 */
export function assertAllowed(method: string, path: string): EndpointName {
  const name = matchEndpoint(method, path);
  if (!name) {
    throw new Error(`Request not on read-only allow-list: ${method.toUpperCase()} ${path}`);
  }
  return name;
}
