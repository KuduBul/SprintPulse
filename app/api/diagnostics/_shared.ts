import { NextResponse } from 'next/server';
import { isNotFoundError, tenantNotFound } from '@/lib/api/diagnosticsGuard';
import {
  internalError,
  validationError,
  type ApiError,
} from '@/lib/api/errors';
import {
  ApiTokenModeDisabledError,
  ConnectionConfigError,
  CredentialsRejectedError,
  ReauthorizationRequiredError,
} from '@/lib/services/connectionService';
import {
  OAuthCallbackFailedError,
  OAuthCallbackRejectedError,
  OAuthPendingNotFoundError,
  OAuthSiteNotAllowedError,
} from '@/lib/services/oauthService';
import { AuditWriteError } from '@/lib/services/auditLogger';
import { DiagnosticsConfigError } from '@/lib/diagnostics/env';
import { VaultConfigError } from '@/lib/services/tokenVault';
import { redactSecrets } from '@/lib/diagnostics/redact';
import { ConfigConflictError, ScopeLinkError } from '@/lib/services/configurationService';
import {
  ConnectionNotReadyError,
  DiscoveryFailedError,
} from '@/lib/services/discoveryService';
import {
  AnnotationsUnavailableError,
  AsOfOutOfRangeError,
  IterationRequiredError,
  PublishPreconditionError,
  RestageUnavailableError,
  SnapshotFrozenError,
} from '@/lib/services/snapshotService';
import { BackfillRuleError, ExperimentRuleError } from '@/lib/services/experimentErrors';

/**
 * Shared error-mapping and request helpers for the Delivery Diagnostics API
 * routes (task 13.10). Centralising the mapping keeps every route file to its
 * HTTP shape and guarantees that:
 *   - a missing OR cross-tenant resource returns the IDENTICAL `notFoundError()`
 *     body, so a tenant mismatch is indistinguishable from a missing record
 *     (R29.2, R32.6); and
 *   - each service's typed error maps to one agreed HTTP status with a stable
 *     error code and no credential or source detail in the body.
 *
 * The ordering contract — Diagnostics_Flag guard OUTSIDE auth, auth before Zod,
 * Zod before the service call — is enforced by the route composition
 * `withDiagnosticsFlag(withAuth(handler))` plus per-route validation; this
 * module is only reached once a handler is actually executing.
 */

// ---------------------------------------------------------------------------
// Error responses not already provided by lib/api/errors
// ---------------------------------------------------------------------------

/** 503 — a retryable dependency failure (connection not ready / unreachable). */
function serviceUnavailableError(
  code: string,
  message: string,
  extra?: Record<string, unknown>,
): NextResponse<ApiError> {
  return NextResponse.json(
    { error: { code, message, ...(extra ? { details: extra } : {}) } },
    { status: 503 },
  );
}

/** 502 — an upstream source could not be reached after retries. */
function badGatewayError(code: string, message: string): NextResponse<ApiError> {
  return NextResponse.json({ error: { code, message } }, { status: 502 });
}

/** 409 — a typed conflict carrying structured detail (e.g. `currentVersion`). */
function conflictWithDetail(
  code: string,
  message: string,
  details: Record<string, unknown>,
): NextResponse<ApiError> {
  return NextResponse.json({ error: { code, message, details } }, { status: 409 });
}

/** 500 — a server misconfiguration; names the variable at most, never a value. */
function configError(message: string): NextResponse<ApiError> {
  return NextResponse.json({ error: { code: 'CONFIG_ERROR', message } }, { status: 500 });
}

/** 400 — a bad-request with an explicit code (distinct from Zod validation). */
function badRequestError(code: string, message: string): NextResponse<ApiError> {
  return NextResponse.json({ error: { code, message } }, { status: 400 });
}

// ---------------------------------------------------------------------------
// Central error mapper
// ---------------------------------------------------------------------------

/**
 * Maps a thrown service error to its HTTP response. Unknown errors fall through
 * to {@link internalError} so no stack or source detail ever leaks (R29.2).
 *
 * Status choices follow the design's API Routes table and service contracts:
 *   - `NotFoundError`            → 404 identical to a missing resource (R32.6)
 *   - `ConfigConflictError`      → 409 CONFIG_CONFLICT + `currentVersion` (R6.11)
 *   - `ScopeLinkError`           → 409 (duplicate) / 400 (team not owned/deleted)
 *   - `ConnectionNotReadyError`  → 409 CONNECTION_NOT_READY (client must act:
 *                                   re-run the health check) (R7.9)
 *   - `DiscoveryFailedError`     → 502 (upstream page failed after retries, R7.11)
 *   - `CredentialsRejectedError` → 502 (source rejected the credentials)
 *   - `ReauthorizationRequiredError` → 409 (stored credentials unreadable, R3.6)
 *   - `ApiTokenModeDisabledError`→ 409 API_TOKEN_MODE_DISABLED (R4.4)
 *   - `ConnectionConfigError`    → 500 CONFIG_ERROR naming the variable (R4.6)
 *   - `IterationRequiredError`   → 400 ITERATION_REQUIRED (refresh did not
 *                                   identify exactly one Iteration, R11.1/R8.8)
 *   - `AsOfOutOfRangeError`      → 400 AS_OF_OUT_OF_RANGE + the violated `bound`
 *                                   (the requested/computed As_Of_Time is out of
 *                                   range, R9.11); no job is created
 *   - `PublishPreconditionError` → 409 PUBLISH_PRECONDITION_* (a staged Snapshot
 *                                   failed a publication precondition if ever
 *                                   surfaced to a route, R27.1/R27.11)
 *   - `SnapshotFrozenError`      → 409 SNAPSHOT_FROZEN (a write against a
 *                                   published/frozen Snapshot, R27.5)
 *   - `ExperimentRuleError`      → 400 EXPERIMENT_RULE_VIOLATED + the rule
 *   - `BackfillRuleError`        → 400 / 409 BACKFILL_RULE_VIOLATED + the rule
 *   - `RestageUnavailableError`  → 409 RESTAGE_UNAVAILABLE + the reason
 */
export function mapDiagnosticsError(error: unknown): NextResponse<ApiError> {
  // Missing or cross-tenant resource: identical body in both cases (R29.2, R32.6).
  if (isNotFoundError(error)) return tenantNotFound();

  // OAuth. A missing/expired/foreign pending selection is the generic 404 (R29.2).
  if (error instanceof OAuthPendingNotFoundError) return tenantNotFound();
  if (error instanceof OAuthSiteNotAllowedError) {
    return badRequestError(error.code, 'The selected site is not available');
  }
  // The callback route turns these into `?result=` redirects; this mapping is
  // the fallback for any other caller. Bodies never carry reason/failure detail.
  if (error instanceof OAuthCallbackRejectedError) {
    return badRequestError(error.code, 'The authorization callback was rejected');
  }
  if (error instanceof OAuthCallbackFailedError) {
    return badGatewayError(error.code, 'The authorization could not be completed');
  }

  if (error instanceof IterationRequiredError) {
    // The refresh request did not resolve to exactly one Iteration; no job was
    // created. A client-input problem, so 400 rather than a conflict (R11.1).
    return badRequestError(error.code, error.message);
  }

  if (error instanceof AsOfOutOfRangeError) {
    // The requested or computed As_Of_Time fell outside the permitted range.
    // The body carries only the violated bound enum, never an instant (R9.11).
    return NextResponse.json(
      { error: { code: error.code, message: error.message, details: { bound: error.bound } } },
      { status: 400 },
    );
  }

  if (error instanceof AnnotationsUnavailableError) {
    // The annotation table has not been created in this database yet.
    return serviceUnavailableError(error.code, error.message);
  }
  if (error instanceof ExperimentRuleError) {
    // A period assignment broke a rule of R15.3; the body names the rule and,
    // when there is one, the Iteration (a source ID, never a title).
    return NextResponse.json(
      {
        error: {
          code: error.code,
          message: error.message,
          details: {
            rule: error.rule,
            ...(error.iterationId !== undefined ? { iterationId: error.iterationId } : {}),
          },
        },
      },
      { status: 400 },
    );
  }

  if (error instanceof BackfillRuleError) {
    // R16.1: an invalid request names the Iteration (400). R16.3: a second
    // active run for the board is a conflict that names the existing run (409).
    const details = {
      rule: error.rule,
      ...(error.iterationId !== undefined ? { iterationId: error.iterationId } : {}),
      ...(error.activeRunId !== undefined ? { backfillRunId: error.activeRunId } : {}),
    };
    if (error.rule === 'ACTIVE_RUN_EXISTS') return conflictWithDetail(error.code, error.message, details);
    return NextResponse.json(
      { error: { code: error.code, message: error.message, details } },
      { status: 400 },
    );
  }

  if (error instanceof RestageUnavailableError) {
    // R13.5: the stored payloads cannot rebuild this Snapshot; a re-pull is needed.
    return conflictWithDetail(error.code, error.message, { reason: error.reason });
  }

  if (error instanceof PublishPreconditionError) {
    // A staged Snapshot failed a publication precondition. This normally lands
    // on the failed Extraction_Job rather than a route, but if it ever surfaces
    // synchronously it is a conflict carrying the specific precondition code.
    return conflictWithDetail(error.code, error.message, {});
  }

  if (error instanceof SnapshotFrozenError) {
    // A write was attempted against a published/frozen Snapshot (R27.5).
    return conflictWithDetail(error.code, error.message, {});
  }

  if (error instanceof ConfigConflictError) {
    return conflictWithDetail(error.code, error.message, {
      currentVersion: error.currentVersion,
    });
  }

  if (error instanceof ScopeLinkError) {
    // A live duplicate link is a conflict; an un-owned or deleted Team is a
    // bad request naming the field so the Facilitator can correct it (R7.10).
    if (error.reason === 'DUPLICATE') return conflictWithDetail(error.code, error.message, {});
    return badRequestError(error.code, `teamId: ${error.message}`);
  }

  if (error instanceof ConnectionNotReadyError) {
    // The connection exists but its last health check was not healthy; the
    // client must re-run the health check before discovery (R7.9).
    return conflictWithDetail(error.code, error.message, {
      status: error.status,
      remediation: error.remediation,
    });
  }

  if (error instanceof DiscoveryFailedError) {
    return badGatewayError(error.code, error.message);
  }

  if (error instanceof CredentialsRejectedError) {
    return badGatewayError(error.code, error.message);
  }

  if (error instanceof ReauthorizationRequiredError) {
    return conflictWithDetail(error.code, error.message, {});
  }

  if (error instanceof ApiTokenModeDisabledError) {
    return badRequestError(error.code, error.message);
  }

  if (error instanceof ConnectionConfigError || error instanceof DiagnosticsConfigError) {
    // Names only the variable, never its value (R4.6).
    return configError(error.message);
  }

  if (error instanceof VaultConfigError) {
    // The key ring is missing or malformed (R3.2). Logged by variable name only.
    console.error(`[diagnostics] VAULT_CONFIG_ERROR variable=${error.variable}`);
    return configError('Credential encryption is not configured');
  }

  if (error instanceof AuditWriteError) {
    // The audit row could not be written, so the mutation's transaction rolled
    // back and nothing was saved (R32.7). Logged by action name only.
    console.error(`[diagnostics] AUDIT_WRITE_FAILED action=${error.action}`);
    return NextResponse.json(
      { error: { code: error.code, message: error.message } },
      { status: 500 },
    );
  }

  // Unexpected failure: log the error class, message and top stack frames so it
  // is diagnosable from the server log. A third-party error could quote a
  // credential in its message, so known secret values and credential-shaped
  // strings are redacted first (R3.7, R30.6). The client still receives only
  // the generic 500 body.
  if (error instanceof Error) {
    const frames = (error.stack ?? '').split('\n').slice(1, 6).join('\n');
    const name = error.name.replace(/[^A-Za-z0-9_.]/g, '').slice(0, 64);
    console.error(redactSecrets(`[diagnostics] ${name}: ${error.message}\n${frames}`));
  } else {
    console.error('[diagnostics] non-Error thrown');
  }
  return internalError();
}

// ---------------------------------------------------------------------------
// JSON content-type guard for mutations
// ---------------------------------------------------------------------------

/**
 * Enforces a JSON request body on mutations (POST). Returns a 415 response when
 * the `Content-Type` is not JSON, so a mutation never reaches Zod or the
 * service with a non-JSON body. `GET`/`DELETE` routes do not call this.
 */
export function requireJsonContentType(request: Request): NextResponse<ApiError> | null {
  const contentType = request.headers.get('content-type') ?? '';
  // Match `application/json` with optional parameters (e.g. `; charset=utf-8`).
  if (!/^application\/json\b/i.test(contentType.trim())) {
    return NextResponse.json(
      {
        error: {
          code: 'UNSUPPORTED_MEDIA_TYPE',
          message: 'Content-Type must be application/json',
        },
      },
      { status: 415 },
    );
  }
  return null;
}

/**
 * Parses a JSON body, returning `validationError` when the body is absent or not
 * valid JSON so the caller can short-circuit before touching the service. The
 * content-type is assumed to have been checked by {@link requireJsonContentType}.
 */
export async function readJsonBody(
  request: Request,
): Promise<{ ok: true; value: unknown } | { ok: false; response: NextResponse<ApiError> }> {
  try {
    const value = await request.json();
    return { ok: true, value };
  } catch {
    return {
      ok: false,
      response: validationError([{ path: [], message: 'Request body must be valid JSON' }]),
    };
  }
}
