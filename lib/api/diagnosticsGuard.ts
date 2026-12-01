import { NextResponse } from 'next/server';
import { notFoundError, type ApiError } from '@/lib/api/errors';
import { isDiagnosticsEnabled, isExperimentsEnabled } from '@/lib/diagnostics/flag';

/**
 * Server-side guard for all Delivery Diagnostics API routes.
 *
 * When the Diagnostics_Flag is off, routes respond as if they do not exist:
 * HTTP 404 with the shared not-found body, identical for authenticated and
 * unauthenticated callers (Requirement 1.2). Mirrors `retroFlagGuard`.
 *
 * @returns A 404 response when diagnostics is disabled, otherwise `null`.
 */
export function diagnosticsFlagGuard(): NextResponse<ApiError> | null {
  if (!isDiagnosticsEnabled()) {
    return notFoundError('Resource not found');
  }
  return null;
}

/**
 * Gates an entire route handler behind the Diagnostics_Flag. Must be the
 * outermost wrapper so the check runs before auth, Zod and any DB access:
 *
 * ```ts
 * export const POST = withDiagnosticsFlag(
 *   withAuth(async (request, context) => { ... })
 * );
 * ```
 */
export function withDiagnosticsFlag<TArgs extends unknown[]>(
  handler: (...args: TArgs) => Promise<Response> | Response
): (...args: TArgs) => Promise<Response> {
  return async (...args: TArgs): Promise<Response> => {
    const blocked = diagnosticsFlagGuard();
    if (blocked) return blocked;
    return handler(...args);
  };
}

/**
 * Gates an experiments route behind `DIAGNOSTICS_EXPERIMENTS_ENABLED`.
 * Compose inside the diagnostics guard and outside auth, so the not-found
 * response comes before auth, Zod and any database access:
 *
 * ```ts
 * export const POST = withDiagnosticsFlag(withExperimentsFlag(withAuth(...)));
 * ```
 */
export function withExperimentsFlag<TArgs extends unknown[]>(
  handler: (...args: TArgs) => Promise<Response> | Response
): (...args: TArgs) => Promise<Response> {
  return async (...args: TArgs): Promise<Response> => {
    if (!isExperimentsEnabled()) return notFoundError('Resource not found');
    return handler(...args);
  };
}

/**
 * Thrown by diagnostics services when a record is missing OR belongs to a
 * different tenant/owner. Routes map both cases to the same 404 so a tenant
 * mismatch is indistinguishable from a missing resource (R29.2, R32.6).
 */
export class NotFoundError extends Error {
  constructor(message = 'Resource not found') {
    super(message);
    this.name = 'NotFoundError';
  }
}

/** Type guard for {@link NotFoundError}. */
export function isNotFoundError(err: unknown): err is NotFoundError {
  return err instanceof NotFoundError;
}

/**
 * Tenant 404 helper: returns the standard not-found response for a missing or
 * cross-tenant resource. Always uses the generic message so the body never
 * reveals whether the resource exists for another tenant.
 */
export function tenantNotFound(): NextResponse<ApiError> {
  return notFoundError('Resource not found');
}
