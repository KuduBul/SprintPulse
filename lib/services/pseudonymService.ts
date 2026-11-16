import crypto from 'crypto';
import { getPseudonymKey } from '@/lib/diagnostics/env';

/**
 * Tenant-scoped pseudonymous account references (R26.1, R26.2, R32.4).
 *
 *   tenantKey_k = HMAC-SHA256(DIAGNOSTICS_PSEUDONYM_KEY, "sp-diag-tenant:" + tenantKey)
 *   ref         = "p_" + base64url(HMAC-SHA256(tenantKey_k, accountId))[0..22]
 *
 * Stable for the same (tenant, account), different across tenants, and not
 * reversible without the server key. Nothing is stored or logged: neither the
 * raw account ID nor any key material leaves this function.
 */
export interface PseudonymService {
  /** Returns the pseudonymous reference for an account within a tenant. */
  ref(tenantKey: string, accountId: string): string;
}

const TENANT_PREFIX = 'sp-diag-tenant:';
const REF_LENGTH = 22;

/**
 * Creates a PseudonymService. The key provider is read on every call so a
 * rotated `DIAGNOSTICS_PSEUDONYM_KEY` takes effect without a module reload.
 */
export function createPseudonymService(
  getKey: () => Buffer = getPseudonymKey,
): PseudonymService {
  return {
    ref(tenantKey: string, accountId: string): string {
      const tenantDerivedKey = crypto
        .createHmac('sha256', getKey())
        .update(TENANT_PREFIX + tenantKey, 'utf8')
        .digest();
      const digest = crypto
        .createHmac('sha256', tenantDerivedKey)
        .update(accountId, 'utf8')
        .digest('base64url');
      return 'p_' + digest.slice(0, REF_LENGTH);
    },
  };
}

/** Singleton instance for app-wide use. */
export const pseudonymService = createPseudonymService();
