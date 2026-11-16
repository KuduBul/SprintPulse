import crypto from 'crypto';
import { getVaultEnv, DiagnosticsConfigError, type VaultEnv } from '@/lib/diagnostics/env';

/**
 * Token_Vault: authenticated encryption for Connection credentials (R3).
 *
 * Algorithm: AES-256-GCM via `node:crypto`.
 *   - 96-bit (12-byte) random IV per encryption (`crypto.randomBytes`). This is
 *     the single permitted source of randomness: the vault is a service, not a
 *     pure-core module, and a fresh IV per call is what makes encryption
 *     non-deterministic (R3.4).
 *   - 128-bit (16-byte) GCM authentication tag.
 *   - Additional authenticated data (AAD) = the key id (`kid`) bytes. Tampering
 *     with the stored `kid` therefore also fails tag verification (R3.5).
 *
 * Envelope (stored form): `{ v: 1, kid, iv, ct, tag }`.
 *   - `v`   envelope version (currently 1).
 *   - `kid` key id that encrypted this value; used to select the decryption key
 *           after rotation and bound in as AAD.
 *   - `iv`  base64url-encoded 12-byte IV.
 *   - `ct`  base64url-encoded ciphertext.
 *   - `tag` base64url-encoded 16-byte auth tag.
 *   All three binary fields use base64url (no padding, URL-safe alphabet). Only
 *   the envelope is persisted; no plaintext credential is ever written (R3.1).
 *
 * Keyring: loaded from `lib/diagnostics/env.ts#getVaultEnv`, which parses
 *   - `DIAGNOSTICS_VAULT_KEYS`       comma-separated `kid:base64key` pairs, each
 *                                    key exactly 32 bytes (256 bits) after decode.
 *   - `DIAGNOSTICS_VAULT_ACTIVE_KID` the kid used to encrypt new values.
 * The env accessor validates missing/empty/malformed input and an active kid
 * absent from the keyring, throwing `DiagnosticsConfigError` with the variable
 * name only (never the value). The vault re-reads the env on every call so a
 * rotated keyring takes effect without a module reload.
 *
 * Rotation / round trip across keyrings (R3.3, R3.8): encryption always uses
 * `activeKid`, but decryption selects the key by the envelope's own `kid`. Add a
 * new key to `DIAGNOSTICS_VAULT_KEYS` and point `DIAGNOSTICS_VAULT_ACTIVE_KID`
 * at it; values written under an older kid still decrypt as long as that older
 * key remains in the keyring. An unknown `kid` fails immediately with no
 * fallback to any other key (R3.9).
 *
 * Errors never leak secrets. `VaultConfigError` names the offending env var
 * only. `VaultDecryptError` names the failure class (tamper / wrong key / bad
 * tag / malformed envelope) and never includes key material, IV, ciphertext or
 * plaintext. Nothing in this module logs.
 *
 * Requirements: 3.1, 3.2, 3.3, 3.4, 3.5, 3.7, 3.8, 3.9, 32.4.
 */

const ENVELOPE_VERSION = 1 as const;
const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12; // 96-bit IV, the GCM standard/recommended length.
const TAG_BYTES = 16; // 128-bit authentication tag.
const KEY_BYTES = 32; // 256-bit key.

/** The versioned, persisted ciphertext envelope. All binary fields base64url. */
export interface VaultEnvelope {
  readonly v: typeof ENVELOPE_VERSION;
  readonly kid: string;
  readonly iv: string;
  readonly ct: string;
  readonly tag: string;
}

/**
 * Raised when the vault is misconfigured (missing/empty/malformed env, a key
 * that is not 256 bits, or an active kid absent from the keyring). The message
 * names the environment variable only and never the key value.
 */
export class VaultConfigError extends Error {
  readonly variable: string;
  constructor(variable: string) {
    super(`${variable} is not configured correctly`);
    this.name = 'VaultConfigError';
    this.variable = variable;
  }
}

/**
 * Raised when a value cannot be decrypted: a malformed envelope, a `kid` not in
 * the current keyring, or a failed tag verification (tampered IV, ciphertext,
 * tag or kid). The message names the failure class only; it never includes key
 * material, the IV, the ciphertext or any plaintext.
 */
export class VaultDecryptError extends Error {
  constructor(reason: string) {
    super(`Credential decryption failed: ${reason}`);
    this.name = 'VaultDecryptError';
  }
}

export interface TokenVault {
  /** Encrypts a plaintext credential under the active key. Never logs. */
  encrypt(plaintext: string): VaultEnvelope;
  /**
   * Decrypts an envelope using the key named by its `kid`. Throws
   * `VaultDecryptError` on any failure and returns no partial plaintext.
   */
  decrypt(envelope: unknown): string;
  /** Throws `VaultConfigError` if the keyring/env is not valid. */
  assertConfigured(): void;
}

/** The env name surfaced in config errors (the keyring is the primary input). */
const KEYS_VAR = 'DIAGNOSTICS_VAULT_KEYS';

/**
 * Loads and validates the keyring, translating the env module's
 * `DiagnosticsConfigError` into a `VaultConfigError` so callers get a single,
 * vault-specific error type. Neither error carries a key value.
 */
function loadKeyring(getEnv: (env?: NodeJS.ProcessEnv) => VaultEnv): VaultEnv {
  try {
    return getEnv();
  } catch (err) {
    if (err instanceof DiagnosticsConfigError) throw new VaultConfigError(err.variable);
    throw err;
  }
}

/** True when `value` is a plausible base64url string (URL-safe, no padding). */
function isBase64Url(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && /^[A-Za-z0-9_-]+$/.test(value);
}

/**
 * Narrows unknown input to a well-formed envelope without trusting field types.
 * A malformed envelope is a decrypt failure, not a config error.
 */
function parseEnvelope(envelope: unknown): VaultEnvelope {
  if (typeof envelope !== 'object' || envelope === null) {
    throw new VaultDecryptError('malformed envelope');
  }
  const e = envelope as Record<string, unknown>;
  if (e.v !== ENVELOPE_VERSION) throw new VaultDecryptError('unsupported envelope version');
  if (typeof e.kid !== 'string' || e.kid.length === 0) {
    throw new VaultDecryptError('malformed envelope');
  }
  if (!isBase64Url(e.iv) || !isBase64Url(e.ct) || !isBase64Url(e.tag)) {
    throw new VaultDecryptError('malformed envelope');
  }
  return { v: ENVELOPE_VERSION, kid: e.kid, iv: e.iv, ct: e.ct, tag: e.tag };
}

/**
 * Creates a Token_Vault. The keyring provider is injectable for testing and is
 * read on every operation so a rotated keyring applies without a reload.
 */
export function createTokenVault(
  getEnv: (env?: NodeJS.ProcessEnv) => VaultEnv = getVaultEnv,
): TokenVault {
  function resolveKey(keyring: VaultEnv, kid: string): Buffer {
    const key = keyring.keys.get(kid);
    // Defence in depth: getVaultEnv already guarantees 32-byte keys, but a
    // custom provider might not. Never expose the kid or key in the message.
    if (key === undefined) throw new VaultDecryptError('unknown key id');
    if (key.length !== KEY_BYTES) throw new VaultConfigError(KEYS_VAR);
    return key;
  }

  return {
    assertConfigured(): void {
      const keyring = loadKeyring(getEnv);
      const activeKey = keyring.keys.get(keyring.activeKid);
      if (activeKey === undefined || activeKey.length !== KEY_BYTES) {
        throw new VaultConfigError(KEYS_VAR);
      }
    },

    encrypt(plaintext: string): VaultEnvelope {
      const keyring = loadKeyring(getEnv);
      const kid = keyring.activeKid;
      const key = resolveKey(keyring, kid);

      const iv = crypto.randomBytes(IV_BYTES);
      const cipher = crypto.createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
      cipher.setAAD(Buffer.from(kid, 'utf8'));

      const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();

      return {
        v: ENVELOPE_VERSION,
        kid,
        iv: iv.toString('base64url'),
        ct: ct.toString('base64url'),
        tag: tag.toString('base64url'),
      };
    },

    decrypt(envelope: unknown): string {
      const parsed = parseEnvelope(envelope);
      const keyring = loadKeyring(getEnv);
      // Select strictly by the stored kid. No fallback to any other key (R3.9).
      const key = resolveKey(keyring, parsed.kid);

      const iv = Buffer.from(parsed.iv, 'base64url');
      const tag = Buffer.from(parsed.tag, 'base64url');
      if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
        throw new VaultDecryptError('malformed envelope');
      }
      const ct = Buffer.from(parsed.ct, 'base64url');

      try {
        const decipher = crypto.createDecipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES });
        decipher.setAAD(Buffer.from(parsed.kid, 'utf8'));
        decipher.setAuthTag(tag);
        // GCM verifies the tag in `final()`; a mismatch (tampered IV, ct, tag or
        // kid, or wrong key) throws before any plaintext is returned (R3.5).
        const plaintext = Buffer.concat([decipher.update(ct), decipher.final()]);
        return plaintext.toString('utf8');
      } catch {
        // Swallow the underlying crypto error so no key/IV/ciphertext detail
        // leaks through its message. Return no partial plaintext.
        throw new VaultDecryptError('authentication failed');
      }
    },
  };
}

/** Singleton instance for app-wide use. */
export const tokenVault = createTokenVault();
