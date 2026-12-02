/**
 * Preparation_View page (task 21.6). The parent diagnostics layout enforces the
 * Diagnostics_Flag. This thin Server Component resolves `params` and renders
 * the client `PreparationView`, which hides people until the Facilitator
 * reveals them one Work_Item at a time (R26.4, R26.5).
 */
import { notFound } from 'next/navigation';
import { PreparationView } from '@/components/diagnostics/PreparationView';
import { isUuid } from '@/lib/utils/isUuid';

export const dynamic = 'force-dynamic';

export default async function DiagnosticsPreparationPage({
  params,
}: {
  params: Promise<{ snapshotId: string }>;
}) {
  const { snapshotId } = await params;
  if (!isUuid(snapshotId)) notFound();
  return <PreparationView snapshotId={snapshotId} />;
}
