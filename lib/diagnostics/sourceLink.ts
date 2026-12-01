/**
 * Builds the "open in Jira" link for a Work_Item from the Connection's site URL
 * and the item key: `https://<site>/browse/<KEY-123>`.
 *
 * Both inputs are validated so a stored value can never produce a non-HTTPS or
 * script URL: the site must be an https origin, the key must look like a Jira
 * issue key. Anything else returns null (the UI then says "no source link
 * available").
 */
const ISSUE_KEY = /^[A-Z][A-Z0-9_]*-\d+$/;

export function buildSourceLink(siteUrl: unknown, key: unknown): string | null {
  if (typeof siteUrl !== 'string' || typeof key !== 'string') return null;
  if (!ISSUE_KEY.test(key)) return null;
  let origin: string;
  try {
    const url = new URL(siteUrl);
    if (url.protocol !== 'https:') return null;
    origin = url.origin;
  } catch {
    return null;
  }
  return `${origin}/browse/${key}`;
}
