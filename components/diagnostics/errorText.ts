/**
 * User-facing text for Delivery Diagnostics API errors and job failure reasons
 * (task 29.2; R5.7, R6.13, R7.9, R7.11, R29.12).
 *
 * Each known error code maps to a short sentence that says what happened and
 * what to do next. Unknown codes fall back to the server's own message, which
 * the routes keep free of credentials and source content. Pure functions, no
 * browser APIs.
 */

export interface ApiErrorLike {
  code?: string;
  message?: string;
}

const ERROR_TEXT: Readonly<Record<string, string>> = {
  CONNECTION_NOT_READY:
    'This connection is not ready. Run a health check on the connection, follow its remediation, then try again.',
  DISCOVERY_FAILED:
    'The source could not be reached to list iterations, so no list is shown. Try again in a moment.',
  REAUTHORIZATION_REQUIRED:
    'This connection needs to be re-authorised. Open the connection and reconnect it.',
  CREDENTIALS_REJECTED: 'The source rejected the credentials. Check them and try again.',
  API_TOKEN_MODE_DISABLED:
    'API-token mode is disabled on this server, so a prototype connection cannot be created.',
  SNAPSHOT_FROZEN:
    'This snapshot is published and cannot be changed. Request a refresh to create a new revision.',
  RESTAGE_UNAVAILABLE:
    'The stored data cannot rebuild this snapshot. Re-pull it from the source instead.',
  OPERATION_NOT_SAVED: 'The operation was not saved and nothing was changed. Try again.',
  ANNOTATIONS_UNAVAILABLE: 'Annotations are not available yet in this environment.',
  NETWORK_ERROR: 'The request could not be completed. Check your connection and try again.',
  UNAUTHORIZED: 'Your session has ended. Sign in again to continue.',
  INTERNAL_ERROR: 'Something went wrong on the server. Try again in a moment.',
};

/** Text for an API error; `fallback` is used when the error has no code or message. */
export function errorText(error: ApiErrorLike | undefined, fallback: string): string {
  if (!error) return fallback;
  const known = error.code ? ERROR_TEXT[error.code] : undefined;
  if (known) return known;
  if (error.code === 'CONFIG_ERROR') {
    return `Server configuration problem: ${error.message || 'a required setting is missing'}.`;
  }
  return error.message || fallback;
}

const JOB_FAILURE_TEXT: Readonly<Record<string, string>> = {
  JOB_TIMEOUT: 'The refresh ran past its time limit. Start a new refresh.',
  JOB_ATTEMPTS_EXHAUSTED:
    'The refresh stopped making progress after several attempts. Start a new refresh.',
  PUBLISH_PRECONDITION_LEDGER:
    'The snapshot was not published because some source pages were not fully retrieved. Start a new refresh.',
  PUBLISH_PRECONDITION_COMPLETENESS:
    'The snapshot was not published because its completeness counts did not reconcile. Start a new refresh.',
  PUBLISH_PRECONDITION_REFERENCES:
    'The snapshot was not published because some evidence referred to items that are not in it. Start a new refresh.',
  RULESET_REJECTED:
    'The snapshot was not published because the rule set contains wording that is not allowed. This needs a fix by the owner.',
  CONNECTION_REVOKED: 'The connection was revoked, so the refresh was stopped.',
  CURSOR_LOOP: 'The source repeated the same page, so the refresh was stopped.',
  DISCOVERY_FAILED: 'The source could not be reached to find the iteration. Try again in a moment.',
};

/** Text for a job's failure reason code, followed by the code itself for support. */
export function jobFailureText(reason: string | null | undefined): string {
  if (!reason) return 'Unknown — the job did not record a reason.';
  const text = JOB_FAILURE_TEXT[reason];
  return text ? `${text} (${reason})` : reason;
}
