/**
 * Error states (task 29.2; R5.7, R6.13, R7.9, R7.11, R29.12, R30.6).
 * Synthetic data only.
 *
 * Each row of the design's Error Handling table that a route or the UI has to
 * show maps to a status, a stable code and a message. Unexpected errors give
 * the generic 500 body and log redacted text.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/db/client', () => ({ prisma: {} }));

import { mapDiagnosticsError } from '@/app/api/diagnostics/_shared';
import { NotFoundError } from '@/lib/api/diagnosticsGuard';
import { AuditWriteError, createAuditLogger } from '@/lib/services/auditLogger';
import {
  ApiTokenModeDisabledError,
  ConnectionConfigError,
  CredentialsRejectedError,
  ReauthorizationRequiredError,
} from '@/lib/services/connectionService';
import { ConfigConflictError, ScopeLinkError } from '@/lib/services/configurationService';
import { ConnectionNotReadyError, DiscoveryFailedError } from '@/lib/services/discoveryService';
import {
  AsOfOutOfRangeError,
  IterationRequiredError,
  PublishPreconditionError,
  RestageUnavailableError,
  SnapshotFrozenError,
} from '@/lib/services/snapshotService';
import { VaultConfigError } from '@/lib/services/tokenVault';
import { errorText, jobFailureText } from '@/components/diagnostics/errorText';

const logged: string[] = [];
beforeEach(() => {
  logged.length = 0;
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void logged.push(a.join(' ')));
});
afterEach(() => vi.restoreAllMocks());

async function map(error: unknown) {
  const res = mapDiagnosticsError(error);
  return { status: res.status, body: (await res.json()) as { error: { code: string; message: string; details?: unknown } } };
}

describe('route error mapping', () => {
  const rows: Array<[string, unknown, number, string]> = [
    ['missing or foreign resource', new NotFoundError(), 404, 'NOT_FOUND'],
    ['stale configuration base', new ConfigConflictError(4), 409, 'CONFIG_CONFLICT'],
    ['team not owned', new ScopeLinkError('TEAM_NOT_OWNED'), 400, 'SCOPE_LINK_TEAM_NOT_OWNED'],
    ['team deleted', new ScopeLinkError('TEAM_DELETED'), 400, 'SCOPE_LINK_TEAM_DELETED'],
    ['duplicate scope link', new ScopeLinkError('DUPLICATE'), 409, 'SCOPE_LINK_DUPLICATE'],
    ['connection not ready', new ConnectionNotReadyError('degraded', 'Run the health check'), 409, 'CONNECTION_NOT_READY'],
    ['discovery page failure', new DiscoveryFailedError(), 502, 'DISCOVERY_FAILED'],
    ['credentials rejected', new CredentialsRejectedError(), 502, 'CREDENTIALS_REJECTED'],
    ['stored credentials unreadable', new ReauthorizationRequiredError(), 409, 'REAUTHORIZATION_REQUIRED'],
    ['API-token mode off', new ApiTokenModeDisabledError(), 400, 'API_TOKEN_MODE_DISABLED'],
    ['API-token variable missing', new ConnectionConfigError('DIAGNOSTICS_JIRA_EMAIL'), 500, 'CONFIG_ERROR'],
    ['vault misconfigured', new VaultConfigError('DIAGNOSTICS_VAULT_KEYS'), 500, 'CONFIG_ERROR'],
    ['no single iteration', new IterationRequiredError(), 400, 'ITERATION_REQUIRED'],
    ['as-of out of range', new AsOfOutOfRangeError('FUTURE_ITERATION', 'Not yet started'), 400, 'AS_OF_OUT_OF_RANGE'],
    ['write to frozen snapshot', new SnapshotFrozenError(), 409, 'SNAPSHOT_FROZEN'],
    ['publish precondition', new PublishPreconditionError('PUBLISH_PRECONDITION_LEDGER', 'pending pages'), 409, 'PUBLISH_PRECONDITION_LEDGER'],
    ['restage not possible', new RestageUnavailableError('PAYLOADS_PURGED'), 409, 'RESTAGE_UNAVAILABLE'],
    ['audit insert failed', new AuditWriteError('DIAG_SCOPE_LINKED'), 500, 'OPERATION_NOT_SAVED'],
    ['unexpected error', new Error('boom'), 500, 'INTERNAL_ERROR'],
  ];

  it.each(rows)('%s', async (_name, error, status, code) => {
    const res = await map(error);
    expect(res.status).toBe(status);
    expect(res.body.error.code).toBe(code);
  });

  it('keeps the specific messages the UI relies on', async () => {
    expect((await map(new AuditWriteError('DIAG_SCOPE_LINKED'))).body.error.message).toBe('The operation was not saved');
    expect((await map(new VaultConfigError('DIAGNOSTICS_VAULT_KEYS'))).body.error.message).toBe(
      'Credential encryption is not configured',
    );
    const conflict = await map(new ConfigConflictError(4));
    expect(conflict.body.error.details).toEqual({ currentVersion: 4 });
    const notReady = await map(new ConnectionNotReadyError('degraded', 'Run the health check'));
    expect(notReady.body.error.details).toEqual({ status: 'degraded', remediation: 'Run the health check' });
    const asOf = await map(new AsOfOutOfRangeError('FUTURE_ITERATION', 'Not yet started'));
    expect(asOf.body.error.details).toEqual({ bound: 'FUTURE_ITERATION' });
    expect((await map(new RestageUnavailableError('PAYLOADS_PURGED'))).body.error.details).toEqual({
      reason: 'PAYLOADS_PURGED',
    });
  });

  it('gives an unexpected error the generic body with no class name, message or stack', async () => {
    const error = new Error('driver said: password=hunter2hunter2 for row 42');
    error.name = 'PrismaClientKnownRequestError';
    const res = await map(error);
    expect(res.body).toEqual({ error: { code: 'INTERNAL_ERROR', message: 'An unexpected error occurred' } });
    expect(JSON.stringify(res.body)).not.toMatch(/Prisma|hunter2|row 42/);
  });

  it('logs the class name for an unexpected error, with secrets redacted', async () => {
    process.env.CRON_SECRET = 'SENTINEL_CRON_SECRET_for_errors';
    const error = new Error('failed with SENTINEL_CRON_SECRET_for_errors in the request');
    error.name = 'FetchError';
    await map(error);
    delete process.env.CRON_SECRET;
    expect(logged.join('\n')).toContain('FetchError');
    expect(logged.join('\n')).not.toContain('SENTINEL_CRON_SECRET_for_errors');
  });
});

describe('audit write failure', () => {
  it('becomes AuditWriteError for a diagnostics action and keeps the driver error out', async () => {
    const create = vi.fn().mockRejectedValue(new Error('unique violation on metadata SECRET-VALUE'));
    const logger = createAuditLogger();
    const tx = { auditLog: { create } } as never;
    const failure = await logger
      .log({ action: 'DIAG_SCOPE_LINKED', actor: 'u', metadata: {} }, tx)
      .catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(AuditWriteError);
    expect((failure as Error).message).toBe('The operation was not saved');
    expect(JSON.stringify(failure)).not.toContain('SECRET-VALUE');
  });

  it('leaves the error of an existing action unchanged', async () => {
    const original = new Error('db down');
    const tx = { auditLog: { create: vi.fn().mockRejectedValue(original) } } as never;
    await expect(createAuditLogger().log({ action: 'POLL_CREATED', actor: 'u' }, tx)).rejects.toBe(original);
  });
});

describe('UI error text', () => {
  it.each([
    ['CONNECTION_NOT_READY', /health check/i],
    ['DISCOVERY_FAILED', /try again/i],
    ['REAUTHORIZATION_REQUIRED', /re-authorised/i],
    ['SNAPSHOT_FROZEN', /refresh/i],
    ['RESTAGE_UNAVAILABLE', /re-pull/i],
    ['OPERATION_NOT_SAVED', /not saved/i],
    ['API_TOKEN_MODE_DISABLED', /disabled/i],
    ['NETWORK_ERROR', /try again/i],
  ])('%s says what to do next', (code, pattern) => {
    expect(errorText({ code, message: 'server text' }, 'fallback')).toMatch(pattern);
  });

  it('names the setting for a server configuration error and falls back to the server message', () => {
    expect(errorText({ code: 'CONFIG_ERROR', message: 'DIAGNOSTICS_JIRA_EMAIL is not configured correctly' }, 'x')).toContain(
      'DIAGNOSTICS_JIRA_EMAIL',
    );
    expect(errorText({ code: 'SOMETHING_NEW', message: 'Server says so' }, 'fallback')).toBe('Server says so');
    expect(errorText({ code: 'SOMETHING_NEW' }, 'fallback')).toBe('fallback');
    expect(errorText(undefined, 'fallback')).toBe('fallback');
  });

  it.each([
    'JOB_TIMEOUT',
    'JOB_ATTEMPTS_EXHAUSTED',
    'PUBLISH_PRECONDITION_LEDGER',
    'PUBLISH_PRECONDITION_COMPLETENESS',
    'PUBLISH_PRECONDITION_REFERENCES',
    'RULESET_REJECTED',
    'CONNECTION_REVOKED',
  ])('job failure %s has readable text that keeps the code', (reason) => {
    const text = jobFailureText(reason);
    expect(text.length).toBeGreaterThan(reason.length + 10);
    expect(text).toContain(reason);
  });

  it('never shows a blank or a bare zero for a missing reason', () => {
    expect(jobFailureText(null)).toMatch(/^Unknown/);
    expect(jobFailureText('SOME_OTHER_CODE')).toBe('SOME_OTHER_CODE');
  });
});
