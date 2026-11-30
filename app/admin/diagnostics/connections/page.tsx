/**
 * Connections list page (task 16.3, OAuth results in 19.7).
 *
 * The parent `app/admin/diagnostics/layout.tsx` already enforces the
 * Diagnostics_Flag (`notFound()` when off) and renders the shell with its `<h1>`
 * and the prototype badge, so this page only mounts the interactive list. The
 * list itself is a Client Component because creating, revoking and
 * health-checking Connections must reflect immediately (the rest of the admin
 * area fetches the same way via `useApi`).
 *
 * `?result=` is narrowed to a known OAuth result code here; anything else is
 * ignored, so arbitrary query text can never be rendered.
 *
 * _Requirements: 2.11, 2.12, 4.3, 5.7, 5.8, 7.2, 29.1_
 */
import { ConnectionsList } from '@/components/diagnostics/ConnectionsList';
import { parseOAuthResult } from '@/components/diagnostics/oauthResults';

export const dynamic = 'force-dynamic';

export default async function DiagnosticsConnectionsPage({
  searchParams,
}: {
  searchParams: Promise<{ result?: string | string[] }>;
}) {
  const { result } = await searchParams;
  const code = parseOAuthResult(Array.isArray(result) ? result[0] : result);
  return <ConnectionsList oauthResult={code} />;
}
