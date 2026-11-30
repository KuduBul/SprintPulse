/**
 * Jira OAuth read-only scope ALLOW-LIST (R2.1, R2.2, R2.14).
 *
 * Pure module: no network, database, environment or secrets. Only the exact,
 * case-sensitive scopes below may ever be requested. Write/delete/manage scopes
 * and every admin scope except the read-only board-scope admin are rejected.
 */

export const JIRA_OAUTH_SCOPES = [
  'offline_access',
  'read:jira-work',
  'read:jira-user',
  'read:board-scope:jira-software',
  'read:sprint:jira-software',
  'read:board-scope.admin:jira-software',
  'read:project:jira',
] as const;

const ALLOWED_SCOPES: ReadonlySet<string> = new Set(JIRA_OAUTH_SCOPES);

const FORBIDDEN_FRAGMENTS = ['write:', 'delete:', 'manage:'] as const;

/** The single admin-named scope that is explicitly read-only. */
const ALLOWED_ADMIN_SCOPE = 'read:board-scope.admin:jira-software';

export interface ScopeGuardErrorOptions {
  readonly scopes: readonly string[];
}

/** Thrown when a scope outside the allow-list is requested. Names only. */
export class ScopeGuardError extends Error {
  readonly code = 'SCOPE_NOT_ALLOWED' as const;
  readonly scopes: readonly string[];

  constructor({ scopes }: ScopeGuardErrorOptions) {
    super(`Jira OAuth scope not allowed: ${scopes.join(', ')}`);
    this.name = 'ScopeGuardError';
    this.scopes = scopes;
  }
}

export function isAllowedScope(scope: string): boolean {
  if (typeof scope !== 'string' || scope.length === 0) return false;
  if (FORBIDDEN_FRAGMENTS.some((fragment) => scope.includes(fragment))) return false;
  if (scope.includes('admin') && scope !== ALLOWED_ADMIN_SCOPE) return false;
  return ALLOWED_SCOPES.has(scope);
}

export function assertReadOnlyScopes(scopes: readonly string[]): void {
  const offending = scopes.filter((scope) => !isAllowedScope(scope));
  if (offending.length > 0) throw new ScopeGuardError({ scopes: offending });
}

/** Builds the space-separated scope string, asserting read-only first. */
export function buildScopeString(
  scopes: readonly string[] = JIRA_OAUTH_SCOPES,
): string {
  assertReadOnlyScopes(scopes);
  return scopes.join(' ');
}

// Fail fast if the allow-list is ever edited to include a disallowed scope.
assertReadOnlyScopes(JIRA_OAUTH_SCOPES);
