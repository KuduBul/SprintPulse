/**
 * Comparison screen (flow-experiment-support Milestone E). Resolves the Next.js 15
 * `params` promise and hands the ID to the Client Component. Requires
 * `DIAGNOSTICS_EXPERIMENTS_ENABLED` exactly "true"; otherwise a plain not-found.
 */
import { notFound } from 'next/navigation';
import { ComparisonView } from '@/components/diagnostics/experiments/ComparisonView';
import { isExperimentsEnabled } from '@/lib/diagnostics/flag';
import { Breadcrumbs, experimentCrumbs } from '@/components/diagnostics/Breadcrumbs';
import { ExperimentNav } from '@/components/diagnostics/experiments/ExperimentNav';

export const dynamic = 'force-dynamic';

export default async function DiagnosticsComparisonViewPage({
  params,
}: {
  params: Promise<{ experimentId: string }>;
}) {
  if (!isExperimentsEnabled()) notFound();
  const { experimentId } = await params;
  return (
    <>
      <Breadcrumbs items={[...experimentCrumbs(experimentId), { label: 'Comparison' }]} />
      <ExperimentNav experimentId={experimentId} current="comparison" />
      <ComparisonView experimentId={experimentId} />
    </>
  );
}
