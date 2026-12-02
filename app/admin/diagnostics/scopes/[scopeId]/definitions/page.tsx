/**
 * Definitions page (flow-experiment-support task 11.1).
 *
 * The parent diagnostics layout enforces the Diagnostics_Flag. This Server
 * Component also requires the experiments flag (`DIAGNOSTICS_EXPERIMENTS_ENABLED`
 * exactly "true"), so with it off the URL is a plain not-found. It resolves the
 * Next.js 15 `params` promise and passes the Connection_Scope id to the
 * interactive `DefinitionsForm` Client Component.
 */
import { notFound } from 'next/navigation';
import { DefinitionsForm } from '@/components/diagnostics/DefinitionsForm';
import { isExperimentsEnabled } from '@/lib/diagnostics/flag';
import { isUuid } from '@/lib/utils/isUuid';

export const dynamic = 'force-dynamic';

export default async function DiagnosticsScopeDefinitionsPage({
  params,
}: {
  params: Promise<{ scopeId: string }>;
}) {
  if (!isExperimentsEnabled()) notFound();
  const { scopeId } = await params;
  if (!isUuid(scopeId)) notFound();
  return <DefinitionsForm scopeId={scopeId} />;
}
