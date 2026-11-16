/**
 * Connections list page (task 16.3).
 *
 * The parent `app/admin/diagnostics/layout.tsx` already enforces the
 * Diagnostics_Flag (`notFound()` when off) and renders the shell with its `<h1>`
 * and the prototype badge, so this page only mounts the interactive list. The
 * list itself is a Client Component because creating, revoking and
 * health-checking Connections must reflect immediately (the rest of the admin
 * area fetches the same way via `useApi`).
 *
 * _Requirements: 4.3, 5.7, 5.8, 7.2, 29.1_
 */
import { ConnectionsList } from '@/components/diagnostics/ConnectionsList';

export const dynamic = 'force-dynamic';

export default function DiagnosticsConnectionsPage() {
  return <ConnectionsList />;
}
