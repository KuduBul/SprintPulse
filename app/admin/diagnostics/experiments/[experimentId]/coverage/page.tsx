/**
 * Coverage screen (flow-experiment-support Milestone E). Resolves the Next.js 15
 * `params` promise and hands the ID to the Client Component. Requires
 * `DIAGNOSTICS_EXPERIMENTS_ENABLED` exactly "true"; otherwise a plain not-found.
 */
import { notFound } from 'next/navigation';
import { CoveragePanel } from '@/components/diagnostics/experiments/CoveragePanel';
import { isExperimentsEnabled } from '@/lib/diagnostics/flag';
import { Breadcrumbs, experimentCrumbs } from '@/components/diagnostics/Breadcrumbs';
import { ExperimentNav } from '@/components/diagnostics/experiments/ExperimentNav';

export const dynamic = 'force-dynamic';

export default async function DiagnosticsCoveragePanelPage({
  params,
}: {
  params: Promise<{ experimentId: string }>;
}) {
  if (!isExperimentsEnabled()) notFound();
  const { experimentId } = await params;
  return (
    <>
      <Breadcrumbs items={[...experimentCrumbs(experimentId), { label: 'Coverage' }]} />
      <ExperimentNav experimentId={experimentId} current="coverage" />
      <CoveragePanel experimentId={experimentId} />
    </>
  );
}
