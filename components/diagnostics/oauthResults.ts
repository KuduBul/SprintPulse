/**
 * `?result=` codes the OAuth callback redirects with (task 19.7, R2.11/2.12).
 * Codes only: no state, code, token or provider text ever travels in the URL,
 * so the user-facing wording lives here.
 */
export const OAUTH_RESULT_MESSAGES = {
  connected: { message: 'Connected to Atlassian.', canRetry: false },
  denied: {
    message: 'Authorization was cancelled, so no connection was made.',
    canRetry: true,
  },
  no_sites: {
    message: 'This Atlassian account has no accessible Jira sites, so no connection was made.',
    canRetry: true,
  },
  rejected: {
    message:
      'The authorization response could not be verified, so it was ignored. Start the connection again.',
    canRetry: true,
  },
  failed: {
    message: 'The connection could not be completed. Try again.',
    canRetry: true,
  },
} as const;

export type OAuthResultCode = keyof typeof OAUTH_RESULT_MESSAGES;

export const OAUTH_START_PATH = '/api/diagnostics/oauth/start';

/** Narrows an untrusted query value to a known result code, else `null`. */
export function parseOAuthResult(value: unknown): OAuthResultCode | null {
  return typeof value === 'string' && Object.hasOwn(OAUTH_RESULT_MESSAGES, value)
    ? (value as OAuthResultCode)
    : null;
}
