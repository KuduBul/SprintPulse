/** Create step for an experiment (flow-experiment-support task 14.5). Flag-gated like the list. */
import { notFound } from 'next/navigation';
import { ExperimentCreateForm } from '@/components/diagnostics/experiments/ExperimentCreateForm';
import { isExperimentsEnabled } from '@/lib/diagnostics/flag';

export const dynamic = 'force-dynamic';

export default function DiagnosticsNewExperimentPage() {
  if (!isExperimentsEnabled()) notFound();
  return <ExperimentCreateForm />;
}
