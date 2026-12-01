/** Shared text helpers for the experiment screens. Deterministic (UTC), no locale. */

/** `2030-01-31 09:00 UTC`, or a dash when absent or unparseable. */
export function formatUtcMinute(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '—';
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

/** `2030-01-31`, or a dash when absent or unparseable. */
export function formatUtcDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '—';
  return new Date(ms).toISOString().slice(0, 10);
}

/** Joins the field messages of a validation error body into one sentence. */
export function describeApiError(
  error: { message: string; details?: unknown } | undefined,
  fallback: string,
): string {
  if (!error) return fallback;
  const details = error.details;
  if (Array.isArray(details) && details.length > 0) {
    const parts = details
      .map((d) => {
        if (typeof d !== 'object' || d === null) return null;
        const { path, message } = d as { path?: unknown; message?: unknown };
        if (typeof message !== 'string') return null;
        return Array.isArray(path) && path.length > 0 ? `${path.join('.')}: ${message}` : message;
      })
      .filter((p): p is string => p !== null);
    if (parts.length > 0) return parts.join('; ');
  }
  return error.message || fallback;
}

/** Status words for the experiment record. */
export const EXPERIMENT_STATUS_LABEL = {
  draft: 'Draft',
  running: 'Running',
  completed: 'Completed',
  abandoned: 'Abandoned',
} as const;
