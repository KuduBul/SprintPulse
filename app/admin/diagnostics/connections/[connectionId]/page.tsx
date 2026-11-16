/**
 * Connection detail page (task 16.3).
 *
 * The parent diagnostics layout enforces the Diagnostics_Flag and renders the
 * shell. This Server Component resolves the Next.js 15 `params` promise and
 * passes the id to the interactive `ConnectionDetail` Client Component, which
 * fetches the Connection and hosts the health / revoke / capability / scope-link
 * UI.
 *
 * _Requirements: 4.3, 5.7, 5.8, 7.2, 29.1_
 */
import { ConnectionDetail } from '@/components/diagnostics/ConnectionDetail';

export const dynamic = 'force-dynamic';

export default async function DiagnosticsConnectionDetailPage({
  params,
}: {
  params: Promise<{ connectionId: string }>;
}) {
  const { connectionId } = await params;
  return <ConnectionDetail connectionId={connectionId} />;
}
