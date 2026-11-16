/**
 * Job progress page (task 16.5).
 *
 * The parent diagnostics `layout.tsx` enforces the Diagnostics_Flag and renders
 * the shell. This Server Component resolves the Next.js 15 `params` promise and
 * hands the Extraction_Job id to the interactive `JobProgress` Client
 * Component, which drives the step loop, polls for progress, shows the rate-wait
 * countdown, request-count table and failure/completion states, and announces
 * phase changes and the final state through a polite ARIA live region.
 *
 * _Requirements: 11.6, 12.6, 12.13, 29.3, 29.9, 29.12_
 */
import { JobProgress } from '@/components/diagnostics/JobProgress';

export const dynamic = 'force-dynamic';

export default async function DiagnosticsJobPage({
  params,
}: {
  params: Promise<{ jobId: string }>;
}) {
  const { jobId } = await params;
  return <JobProgress jobId={jobId} />;
}
