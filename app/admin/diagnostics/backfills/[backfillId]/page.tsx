/**
 * Backfill progress (flow-experiment-support task 15.3). Flag-gated like the
 * experiment screens; the Client Component drives the run from the browser.
 */
import { notFound } from 'next/navigation';
import { BackfillProgress } from '@/components/diagnostics/experiments/BackfillProgress';
import { isExperimentsEnabled } from '@/lib/diagnostics/flag';

export const dynamic = 'force-dynamic';

export default async function DiagnosticsBackfillPage({
  params,
}: {
  params: Promise<{ backfillId: string }>;
}) {
  if (!isExperimentsEnabled()) notFound();
  const { backfillId } = await params;
  return <BackfillProgress backfillId={backfillId} />;
}
