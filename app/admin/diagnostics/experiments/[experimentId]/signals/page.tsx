/**
 * Discussion signals (flow-experiment-support Requirement 22): the primary page
 * of an experiment. Resolves the Next.js 15 `params` promise and hands the ID to
 * the Client Component. Requires `DIAGNOSTICS_EXPERIMENTS_ENABLED` exactly
 * "true"; otherwise a plain not-found. The CSV never reaches the server: this
 * page receives only the experiment ID.
 */
import { notFound } from 'next/navigation';
import { DiscussionSignals } from '@/components/diagnostics/experiments/DiscussionSignals';
import { ExperimentNav } from '@/components/diagnostics/experiments/ExperimentNav';
import { isExperimentsEnabled } from '@/lib/diagnostics/flag';
import { Breadcrumbs, DIAGNOSTICS_HOME, EXPERIMENTS_CRUMB } from '@/components/diagnostics/Breadcrumbs';

export const dynamic = 'force-dynamic';

export default async function DiagnosticsDiscussionSignalsPage({
  params,
}: {
  params: Promise<{ experimentId: string }>;
}) {
  if (!isExperimentsEnabled()) notFound();
  const { experimentId } = await params;
  return (
    <>
      <Breadcrumbs items={[DIAGNOSTICS_HOME, EXPERIMENTS_CRUMB, { label: 'Experiment' }]} />
      <ExperimentNav experimentId={experimentId} current="signals" />
      <DiscussionSignals experimentId={experimentId} />
    </>
  );
}
