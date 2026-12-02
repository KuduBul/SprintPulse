/**
 * Scope page (task 16.4).
 *
 * The parent diagnostics layout enforces the Diagnostics_Flag and renders the
 * shell. This Server Component resolves the Next.js 15 `params` promise and
 * passes the Connection_Scope id to the interactive `ScopeIterations` Client
 * Component, which lists the Iterations (multiple active shown separately),
 * hosts the optional As_Of override and runs refresh / re-pull.
 *
 * _Requirements: 7.8, 9.11, 27.9, 29.1_
 */
import { notFound } from 'next/navigation';
import { ScopeIterations } from '@/components/diagnostics/ScopeIterations';
import { SnapshotList } from '@/components/diagnostics/SnapshotList';
import { isUuid } from '@/lib/utils/isUuid';

export const dynamic = 'force-dynamic';

export default async function DiagnosticsScopePage({
  params,
}: {
  params: Promise<{ scopeId: string }>;
}) {
  const { scopeId } = await params;
  if (!isUuid(scopeId)) notFound();
  return (
    <>
      <ScopeIterations scopeId={scopeId} />
      <SnapshotList scopeId={scopeId} />
    </>
  );
}
