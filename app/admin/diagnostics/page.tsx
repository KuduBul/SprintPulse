/**
 * Delivery Diagnostics landing page.
 *
 * The parent `layout.tsx` calls `notFound()` when the Diagnostics_Flag is off,
 * so this page only renders when the feature is enabled. It uses the existing
 * design tokens via `diagnostics.css` (Requirement 29.9). The Connections list
 * (task 16.3) lives at `/admin/diagnostics/connections`; this landing links to
 * it as the entry point.
 */
import Link from 'next/link';
import { isExperimentsEnabled } from '@/lib/diagnostics/flag';

export const dynamic = 'force-dynamic';

export default function DiagnosticsHomePage() {
  return (
    <section className="diag-section" aria-labelledby="diag-home-heading">
      <h2 id="diag-home-heading" className="diag-section__heading">
        Overview
      </h2>
      <p className="diag-section__body">
        Delivery Diagnostics prepares read-only evidence from your connected
        source for a diagnostic conversation. Start by creating a connection,
        then run a health check and link a scope to a team.
      </p>
      <p className="diag-section__cta">
        <Link href="/admin/diagnostics/connections" className="diag-btn diag-btn--primary">
          Manage connections
        </Link>
        {isExperimentsEnabled() && (
          <>
            {' '}
            <Link href="/admin/diagnostics/experiments" className="diag-btn">
              Experiments
            </Link>
          </>
        )}
      </p>
    </section>
  );
}
