/**
 * Experiments list (flow-experiment-support task 14.5).
 *
 * The parent diagnostics layout enforces the Diagnostics_Flag. This Server
 * Component also requires `DIAGNOSTICS_EXPERIMENTS_ENABLED` exactly "true"; with
 * it off the URL is a plain not-found and nothing renders.
 */
import { notFound } from 'next/navigation';
import { ExperimentList } from '@/components/diagnostics/experiments/ExperimentList';
import { isExperimentsEnabled } from '@/lib/diagnostics/flag';
import { Breadcrumbs, DIAGNOSTICS_HOME } from '@/components/diagnostics/Breadcrumbs';

export const dynamic = 'force-dynamic';

export default function DiagnosticsExperimentsPage() {
  if (!isExperimentsEnabled()) notFound();
  return (
    <>
      <Breadcrumbs items={[DIAGNOSTICS_HOME, { label: 'Experiments' }]} />
      <ExperimentList />
    </>
  );
}
