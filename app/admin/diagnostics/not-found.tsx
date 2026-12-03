/**
 * Not-found page for the Delivery Diagnostics area. Pages call `notFound()` for
 * malformed ids and for flag-gated screens; this gives the user a way out
 * instead of a dead end. (When the Diagnostics flag itself is off, the layout
 * calls `notFound()` and the app-level not-found renders instead.)
 */
import Link from 'next/link';

export default function DiagnosticsNotFound() {
  return (
    <section className="diag-section" aria-labelledby="diag-not-found-heading">
      <h2 id="diag-not-found-heading" className="diag-section__heading">
        Page not found
      </h2>
      <p className="diag-section__body">
        This Diagnostics page does not exist, or it is not available right now.
      </p>
      <p className="diag-section__cta">
        <Link href="/admin/diagnostics" className="diag-btn diag-btn--primary">
          Back to Diagnostics home
        </Link>
      </p>
    </section>
  );
}
