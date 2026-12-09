/**
 * Experiment setup (flow-experiment-support tasks 14.5, 14.6). Resolves the
 * Next.js 15 `params` promise and hands the ID to the interactive Client
 * Component. Flag-gated like the list.
 */
import { notFound } from 'next/navigation';
import { ExperimentSetup } from '@/components/diagnostics/experiments/ExperimentSetup';
import { isExperimentsEnabled } from '@/lib/diagnostics/flag';
import { Breadcrumbs, experimentCrumbs } from '@/components/diagnostics/Breadcrumbs';
import { ExperimentNav } from '@/components/diagnostics/experiments/ExperimentNav';

export const dynamic = 'force-dynamic';

export default async function DiagnosticsExperimentPage({
  params,
}: {
  params: Promise<{ experimentId: string }>;
}) {
  if (!isExperimentsEnabled()) notFound();
  const { experimentId } = await params;
  return (
    <>
      <Breadcrumbs items={[...experimentCrumbs(experimentId), { label: 'Setup' }]} />
      <ExperimentNav experimentId={experimentId} current="setup" />
      <ExperimentSetup experimentId={experimentId} />
    </>
  );
}
