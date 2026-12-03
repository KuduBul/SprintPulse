/**
 * Backfill progress (flow-experiment-support task 15.3). Flag-gated like the
 * experiment screens; the Client Component drives the run from the browser.
 */
import { notFound } from 'next/navigation';
import { BackfillProgress } from '@/components/diagnostics/experiments/BackfillProgress';
import { isExperimentsEnabled } from '@/lib/diagnostics/flag';
import { isUuid } from '@/lib/utils/isUuid';

export const dynamic = 'force-dynamic';

export default async function DiagnosticsBackfillPage({
  params,
  searchParams,
}: {
  params: Promise<{ backfillId: string }>;
  searchParams: Promise<{ experimentId?: string | string[] }>;
}) {
  if (!isExperimentsEnabled()) notFound();
  const { backfillId } = await params;
  // Only a well-formed id is used, so query text can never reach a link.
  const { experimentId: rawExperimentId } = await searchParams;
  const candidate = Array.isArray(rawExperimentId) ? rawExperimentId[0] : rawExperimentId;
  const experimentId = candidate && isUuid(candidate) ? candidate : null;
  return <BackfillProgress backfillId={backfillId} experimentId={experimentId} />;
}
