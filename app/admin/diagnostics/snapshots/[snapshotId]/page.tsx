/**
 * Snapshot detail page (task 16.6).
 *
 * The parent diagnostics `layout.tsx` enforces the Diagnostics_Flag and renders
 * the shell. This Server Component resolves the Next.js 15 `params` promise and
 * hands the Evidence_Snapshot id to the interactive `SnapshotDetail` Client
 * Component, which fetches `GET /api/diagnostics/snapshots/{snapshotId}` and
 * renders the published Snapshot with NO people (R29.7):
 *
 *   Quality_State → Completeness_Record (reason-code counts + the
 *   DELETED_OR_MOVED note) → Quality_Issues → Continuity_Flags → quality banner
 *   → "Patterns that met a configured threshold" → Observations (R29.4/R29.5).
 *
 * The detail view is a Client Component because the Observation/Measure rows are
 * expandable via real `<button aria-expanded>` controls (R29.9/R29.11); the
 * initial fetch happens in the browser through `useApi`, matching the
 * `JobProgress` (16.5) and `ScopeIterations` (16.4) pages, both of which fetch
 * client-side rather than in the server page. Keeping the page a thin async
 * Server Component that only resolves `params` follows those two pages exactly.
 *
 * _Requirements: 9.10, 14.8, 25.4, 25.5, 29.4, 29.5, 29.6, 29.7, 29.11, 29.13_
 */
import { SnapshotDetail } from '@/components/diagnostics/SnapshotDetail';

export const dynamic = 'force-dynamic';

export default async function DiagnosticsSnapshotPage({
  params,
}: {
  params: Promise<{ snapshotId: string }>;
}) {
  const { snapshotId } = await params;
  return <SnapshotDetail snapshotId={snapshotId} />;
}
