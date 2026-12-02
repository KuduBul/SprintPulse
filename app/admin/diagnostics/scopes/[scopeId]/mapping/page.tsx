/**
 * Mapping page (task 16.4) — the minimal mapping step.
 *
 * The parent diagnostics layout enforces the Diagnostics_Flag and renders the
 * shell. This Server Component resolves the Next.js 15 `params` promise and
 * passes the Connection_Scope id to the interactive `MappingProposalView`
 * Client Component, which shows the default mapping proposal and saves it as
 * configuration version 1. The full editor is Milestone 3 / task 21.1.
 *
 * _Requirements: 6.3, 6.7, 29.1_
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
