/**
 * Mapping page (tasks 16.4, 21.1 set selectors).
 *
 * The parent diagnostics layout enforces the Diagnostics_Flag and renders the
 * shell. This Server Component resolves the Next.js 15 `params` promise and
 * passes the Connection_Scope id to the interactive `MappingProposalView`
 * Client Component, which edits the status-to-set mapping and saves it as a
 * new configuration version. Stage ranks, timezone, holidays and thresholds
 * are still open in task 21.1.
 *
 * _Requirements: 6.1, 6.2, 6.4, 6.5, 6.7, 6.11, 29.1_
 */
import { notFound } from 'next/navigation';
import { MappingProposalView } from '@/components/diagnostics/MappingProposalView';
import { isUuid } from '@/lib/utils/isUuid';

export const dynamic = 'force-dynamic';

export default async function DiagnosticsScopeMappingPage({
  params,
}: {
  params: Promise<{ scopeId: string }>;
}) {
  const { scopeId } = await params;
  if (!isUuid(scopeId)) notFound();
  return <MappingProposalView scopeId={scopeId} />;
}
