import { notFound } from 'next/navigation';
import { isDiagnosticsEnabled } from '@/lib/diagnostics/flag';
import '@/components/diagnostics/diagnostics.css';

/**
 * Admin shell for Delivery Diagnostics (the Jira Evidence Engine).
 *
 * This is a Server Component. It evaluates the Diagnostics_Flag on the server
 * for every request and calls `notFound()` before rendering any diagnostics
 * content when the flag is off, so a Facilitator who requests a diagnostics URL
 * directly while the flag is disabled gets the same not-found response
 * SprintPulse returns for any non-existent route and sees no diagnostics
 * content (Requirements 1.6, 1.3).
 *
 * `dynamic = 'force-dynamic'` forces the flag check to run per request rather
 * than being frozen at build time, so flipping
 * `NEXT_PUBLIC_DIAGNOSTICS_ENABLED` takes effect on the next request after a
 * restart with no database change (Requirement 1.8).
 *
 * It renders inside `app/admin/layout.tsx`, which already provides the
 * authenticated-Facilitator guard, the admin navigation, the Inter font, the
 * `globals.css` design tokens, the skip-link and the `#main-content`
 * landmark (Requirement 29.1). This shell only scopes the diagnostics area and
 * labels it as an unreleased prototype.
 */
export const dynamic = 'force-dynamic';

export default function DiagnosticsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // Server-side flag check runs before anything diagnostics-specific renders.
  if (!isDiagnosticsEnabled()) {
    notFound();
  }

  return (
    <div className="diag-shell">
      <header className="diag-shell__header">
        <h1 className="diag-shell__title">Delivery Diagnostics</h1>
        {/*
          Prototype marker. The visible text and the aria-label are the same
          phrase so the "prototype" status is part of the accessible name and
          is conveyed by text, not colour alone (Requirement 29.6).
        */}
        <span
          className="diag-badge diag-badge--prototype"
          aria-label="Prototype — not a released feature"
        >
          prototype
        </span>
      </header>
      {children}
    </div>
  );
}
