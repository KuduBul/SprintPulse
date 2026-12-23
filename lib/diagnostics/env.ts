/**
 * Typed, server-only environment access for the Jira Evidence Engine.
 *
 * - Every getter reads `process.env` at call time (never captured at module
 *   load), so a restart/redeploy with new values takes effect on the next
 *   request.
 * - Validation runs on use. Errors name the variable only and never include
 *   its value. Nothing in this module logs.
 * - Must never be imported by client code (enforced by `server-only`).
 *
 * Requirements: 4.2, 4.5, 4.6, 11.2, 11.11, 12.4, 8.10
 */
import 'server-only';

export class DiagnosticsConfigError extends Error {
  readonly variable: string;
  constructor(variable: string) {
    super(`${variable} is not configured correctly`);
    this.name = 'DiagnosticsConfigError';
    this.variable = variable;
  }
}

type Env = Record<string, string | undefined>;

function readRequired(env: Env, name: string): string {
  const value = env[name];
  if (value === undefined || value.trim() === '') throw new DiagnosticsConfigError(name);
  return value;
}

function readInt(env: Env, name: string, fallback: number, min: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d+$/.test(raw)) throw new DiagnosticsConfigError(name);
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min) throw new DiagnosticsConfigError(name);
  return n;
}

function readFraction(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  if (!/^\d*\.?\d+$/.test(raw)) throw new DiagnosticsConfigError(name);
  const n = Number(raw);
  if (!(n >= 0 && n < 1)) throw new DiagnosticsConfigError(name);
  return n;
}

function decode32ByteKey(value: string, name: string): Buffer {
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(value)) throw new DiagnosticsConfigError(name);
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32) throw new DiagnosticsConfigError(name);
  return key;
}

// ---------------------------------------------------------------------------
// API-token prototype mode (R4.2, R4.5, R4.6)
// ---------------------------------------------------------------------------

/** Enabled only when exactly `"true"` (case-sensitive, no trimming). */
export function isApiTokenModeEnabled(env: Env = process.env): boolean {
  return env.DIAGNOSTICS_API_TOKEN_MODE === 'true';
}

export interface ApiTokenModeEnv {
  siteUrl: string;
  email: string;
  apiToken: string;
}

const ATLASSIAN_SITE = /^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.atlassian\.net$/i;

/**
 * Returns the API-token mode settings. Throws if the mode is disabled or any
 * variable is missing/malformed. Callers must not log the returned values.
 */
export function getApiTokenModeEnv(env: Env = process.env): ApiTokenModeEnv {
  if (!isApiTokenModeEnabled(env)) throw new DiagnosticsConfigError('DIAGNOSTICS_API_TOKEN_MODE');
  const rawSite = readRequired(env, 'DIAGNOSTICS_JIRA_SITE_URL').replace(/\/$/, '');
  if (!ATLASSIAN_SITE.test(rawSite)) throw new DiagnosticsConfigError('DIAGNOSTICS_JIRA_SITE_URL');
  const email = readRequired(env, 'DIAGNOSTICS_JIRA_EMAIL');
  if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new DiagnosticsConfigError('DIAGNOSTICS_JIRA_EMAIL');
  return {
    siteUrl: rawSite.toLowerCase(),
    email,
    apiToken: readRequired(env, 'DIAGNOSTICS_JIRA_API_TOKEN'),
  };
}

// ---------------------------------------------------------------------------
// Jira OAuth 2.0 (3LO) app settings (R2.1)
// ---------------------------------------------------------------------------

export interface JiraOAuthEnv {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

/**
 * Reads the OAuth app settings at call time. Errors name the variable only.
 * The redirect URI must be https (http only for localhost development).
 */
export function getJiraOAuthEnv(env: Env = process.env): JiraOAuthEnv {
  const clientId = readRequired(env, 'JIRA_OAUTH_CLIENT_ID').trim();
  const clientSecret = readRequired(env, 'JIRA_OAUTH_CLIENT_SECRET');
  const redirectUri = readRequired(env, 'JIRA_OAUTH_REDIRECT_URI').trim();
  let parsed: URL;
  try {
    parsed = new URL(redirectUri);
  } catch {
    throw new DiagnosticsConfigError('JIRA_OAUTH_REDIRECT_URI');
  }
  const isLocalHttp = parsed.protocol === 'http:' && parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw new DiagnosticsConfigError('JIRA_OAUTH_REDIRECT_URI');
  }
  return { clientId, clientSecret, redirectUri };
}

// ---------------------------------------------------------------------------
// Vault and pseudonym keys
// ---------------------------------------------------------------------------

export interface VaultEnv {
  activeKid: string;
  keys: ReadonlyMap<string, Buffer>;
}

/** Parses `DIAGNOSTICS_VAULT_KEYS` (`kid:base64key,...`) and `DIAGNOSTICS_VAULT_ACTIVE_KID`. */
export function getVaultEnv(env: Env = process.env): VaultEnv {
  const NAME = 'DIAGNOSTICS_VAULT_KEYS';
  const raw = readRequired(env, NAME);
  const keys = new Map<string, Buffer>();
  for (const entry of raw.split(',')) {
    const sep = entry.indexOf(':');
    if (sep <= 0) throw new DiagnosticsConfigError(NAME);
    const kid = entry.slice(0, sep).trim();
    if (!/^[A-Za-z0-9_-]+$/.test(kid) || keys.has(kid)) throw new DiagnosticsConfigError(NAME);
    keys.set(kid, decode32ByteKey(entry.slice(sep + 1).trim(), NAME));
  }
  const activeKid = readRequired(env, 'DIAGNOSTICS_VAULT_ACTIVE_KID').trim();
  if (!keys.has(activeKid)) throw new DiagnosticsConfigError(NAME);
  return { activeKid, keys };
}

/** 32-byte server key for tenant-scoped assignee pseudonyms. */
export function getPseudonymKey(env: Env = process.env): Buffer {
  const NAME = 'DIAGNOSTICS_PSEUDONYM_KEY';
  return decode32ByteKey(readRequired(env, NAME).trim(), NAME);
}

// ---------------------------------------------------------------------------
// Rate, backoff, step budget, job limits, supplementary cap
// ---------------------------------------------------------------------------

export interface RateEnv {
  tenantPerHour: number;
  tenantPerSecond: number;
  appReserveFraction: number;
  backoffBaseMs: number;
  backoffMaxMs: number;
  backoffMaxAttempts: number;
}

export function getRateEnv(env: Env = process.env): RateEnv {
  const backoffBaseMs = readInt(env, 'DIAGNOSTICS_BACKOFF_BASE_MS', 1_000, 1);
  const backoffMaxMs = readInt(env, 'DIAGNOSTICS_BACKOFF_MAX_MS', 60_000, 1);
  if (backoffMaxMs < backoffBaseMs) throw new DiagnosticsConfigError('DIAGNOSTICS_BACKOFF_MAX_MS');
  return {
    tenantPerHour: readInt(env, 'DIAGNOSTICS_RATE_TENANT_PER_HOUR', 2_000, 1),
    tenantPerSecond: readInt(env, 'DIAGNOSTICS_RATE_TENANT_PER_SECOND', 5, 1),
    appReserveFraction: readFraction(env, 'DIAGNOSTICS_RATE_APP_RESERVE_FRACTION', 0.2),
    backoffBaseMs,
    backoffMaxMs,
    backoffMaxAttempts: readInt(env, 'DIAGNOSTICS_BACKOFF_MAX_ATTEMPTS', 5, 1),
  };
}

export interface JobEnv {
  stepBudgetSeconds: number;
  leaseSeconds: number;
  functionMaxSeconds: number;
  maxStepAttempts: number;
  maxMinutes: number;
  sweepMaxJobs: number;
  supplementaryMaxItems: number;
}

/**
 * Validates `stepBudget <= functionMax - 10` and `lease > stepBudget` (R11.2).
 *
 * Defaults leave headroom: a step stops STARTING new work after 30 s, so one slow
 * source page or database write after that still finishes inside the 60 s
 * function limit; the 75 s lease outlasts a function that is killed, so a retry
 * is not blocked for long.
 */
export function getJobEnv(env: Env = process.env): JobEnv {
  const functionMaxSeconds = readInt(env, 'DIAGNOSTICS_FUNCTION_MAX_SECONDS', 60, 11);
  const stepBudgetSeconds = readInt(env, 'DIAGNOSTICS_STEP_BUDGET_SECONDS', 30, 1);
  const leaseSeconds = readInt(env, 'DIAGNOSTICS_LEASE_SECONDS', 75, 1);
  if (stepBudgetSeconds > functionMaxSeconds - 10) {
    throw new DiagnosticsConfigError('DIAGNOSTICS_STEP_BUDGET_SECONDS');
  }
  if (leaseSeconds <= stepBudgetSeconds) throw new DiagnosticsConfigError('DIAGNOSTICS_LEASE_SECONDS');
  return {
    stepBudgetSeconds,
    leaseSeconds,
    functionMaxSeconds,
    maxStepAttempts: readInt(env, 'DIAGNOSTICS_JOB_MAX_STEP_ATTEMPTS', 5, 1),
    maxMinutes: readInt(env, 'DIAGNOSTICS_JOB_MAX_MINUTES', 30, 1),
    sweepMaxJobs: readInt(env, 'DIAGNOSTICS_SWEEP_MAX_JOBS', 3, 0),
    supplementaryMaxItems: readInt(env, 'DIAGNOSTICS_SUPPLEMENTARY_MAX_ITEMS', 2_000, 0),
  };
}
