/**
 * Secret redaction for text that reaches server logs (R3.7, R30.6).
 *
 * Unexpected errors are logged by the diagnostics routes with their message and
 * top stack frames. An upstream library could quote a credential in a message
 * (for example a failed request that echoes an Authorization header), so the
 * text is scrubbed before it is written: every configured secret value, and
 * the pieces of composite values such as the vault keyring, are replaced, as
 * are bearer/basic credentials by shape.
 *
 * Reads `process.env` at call time. Never logs or returns a secret.
 */

/** Env variables whose values are secrets. Composite values are split into pieces. */
const SECRET_ENV_NAMES = [
  'DIAGNOSTICS_JIRA_API_TOKEN',
  'DIAGNOSTICS_JIRA_EMAIL',
  'DIAGNOSTICS_VAULT_KEYS',
  'DIAGNOSTICS_PSEUDONYM_KEY',
  'JIRA_OAUTH_CLIENT_SECRET',
  'CRON_SECRET',
  'DATABASE_URL',
  'DIRECT_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
] as const;

/** Pieces shorter than this are skipped so ordinary words are never redacted. */
const MIN_SECRET_LENGTH = 8;

const REDACTED = '[redacted]';

function secretPieces(value: string): string[] {
  const pieces = [value, ...value.split(/[\s,;:]+/)];
  return pieces.filter((piece) => piece.length >= MIN_SECRET_LENGTH);
}

/** Replaces known secret values and credential-shaped strings with `[redacted]`. */
export function redactSecrets(text: string, env: NodeJS.ProcessEnv = process.env): string {
  let out = text;
  const needles = new Set<string>();
  for (const name of SECRET_ENV_NAMES) {
    const value = env[name];
    if (typeof value === 'string') for (const piece of secretPieces(value)) needles.add(piece);
  }
  // Longest first, so a composite value is replaced before its own pieces.
  for (const needle of [...needles].sort((a, b) => b.length - a.length)) {
    out = out.split(needle).join(REDACTED);
  }
  return out
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${REDACTED}`)
    .replace(/\b(access_token|refresh_token|client_secret|code|state)=([^&\s"']{4,})/gi, `$1=${REDACTED}`);
}
