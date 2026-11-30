/**
 * OAuth site picker (task 19.7, R2.12). Reached from the callback redirect when
 * the grant covers several Jira sites. Only the opaque `pendingId` is in the
 * URL; the site list is fetched through the tenant-filtered pending route.
 */
import { SiteSelector } from '@/components/diagnostics/SiteSelector';

export const dynamic = 'force-dynamic';

export default async function DiagnosticsSelectSitePage({
  searchParams,
}: {
  searchParams: Promise<{ pendingId?: string | string[] }>;
}) {
  const { pendingId } = await searchParams;
  const id = Array.isArray(pendingId) ? pendingId[0] : pendingId;
  return <SiteSelector pendingId={id ?? null} />;
}
