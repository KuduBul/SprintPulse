/**
 * Comparison screen (flow-experiment-support Milestone E). Resolves the Next.js 15
 * `params` promise and hands the ID to the Client Component. Requires
 * `DIAGNOSTICS_EXPERIMENTS_ENABLED` exactly "true"; otherwise a plain not-found.
 */
import { notFound } from 'next/navigation';
import { ComparisonView } from '@/components/diagnostics/experiments/ComparisonView';
import { isExperimentsEnabled } from '@/lib/diagnostics/flag';

export const dynamic = 'force-dynamic';

export default async function DiagnosticsComparisonViewPage({
  params,
}: {
  params: Promise<{ experimentId: string }>;
}) {
  if (!isExperimentsEnabled()) notFound();
  const { experimentId } = await params;
  return <ComparisonView experimentId={experimentId} />;
}
