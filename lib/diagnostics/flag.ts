/**
 * Feature flag for Delivery Diagnostics (the Jira Evidence Engine).
 *
 * Follows the pattern in `lib/featureFlags.ts`:
 * - Enabled ONLY when `NEXT_PUBLIC_DIAGNOSTICS_ENABLED` is exactly `"true"`
 *   (case-sensitive, no trimming). Unset or any other value is disabled
 *   (Requirements 1.1, 1.5).
 * - Server-side checks call {@link isDiagnosticsEnabled}, which reads
 *   `process.env` at call time so a changed value applies on the next request
 *   after a restart, with no database change (Requirement 1.8).
 *
 * Free of server-only imports so it is safe in client and server code.
 */

/** Evaluates the diagnostics flag at call time. */
export function isDiagnosticsEnabled(): boolean {
  return process.env.NEXT_PUBLIC_DIAGNOSTICS_ENABLED === 'true';
}

/**
 * Static snapshot evaluated at module load. Client/UI only (the value is
 * inlined at build time); server guards must use {@link isDiagnosticsEnabled}.
 */
export const DIAGNOSTICS_ENABLED = isDiagnosticsEnabled();

/**
 * Experiments flag (Flow Experiment Support). Two names, one meaning:
 * - `DIAGNOSTICS_EXPERIMENTS_ENABLED` is the SERVER check. It must be exactly
 *   `"true"` (case-sensitive, no trimming) and is read at call time.
 * - `NEXT_PUBLIC_DIAGNOSTICS_EXPERIMENTS_ENABLED` exists only so the client
 *   navigation can be gated at build time. It never grants server access.
 * Experiments need Delivery Diagnostics too: every route and the nav entry
 * require BOTH this flag and the Diagnostics flag.
 */
export function isExperimentsEnabled(): boolean {
  return process.env.DIAGNOSTICS_EXPERIMENTS_ENABLED === 'true';
}

/** Client-only nav check, evaluated on call from the build-time public variable. */
export function isExperimentsNavEnabled(): boolean {
  return (
    process.env.NEXT_PUBLIC_DIAGNOSTICS_ENABLED === 'true' &&
    process.env.NEXT_PUBLIC_DIAGNOSTICS_EXPERIMENTS_ENABLED === 'true'
  );
}

/** Static snapshot for client/UI code (inlined at build time). */
export const EXPERIMENTS_NAV_ENABLED = isExperimentsNavEnabled();
