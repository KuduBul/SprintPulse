/**
 * In-page navigation shared by the experiment pages (flow-experiment-support
 * R22.14): Discussion signals (the primary page), Setup, Comparison, Coverage.
 * The current page is marked with `aria-current="page"` and is not a link.
 */
import Link from 'next/link';
import type { Route } from 'next';

export type ExperimentPage = 'signals' | 'setup' | 'comparison' | 'coverage';

export interface ExperimentNavProps {
  experimentId: string;
  current: ExperimentPage;
}

export function ExperimentNav({ experimentId, current }: ExperimentNavProps) {
  const base = `/admin/diagnostics/experiments/${experimentId}`;
  const items: ReadonlyArray<{ page: ExperimentPage; label: string; href: string }> = [
    { page: 'signals', label: 'Discussion signals', href: `${base}/signals` },
    { page: 'setup', label: 'Setup', href: base },
    { page: 'comparison', label: 'Comparison', href: `${base}/comparison` },
    { page: 'coverage', label: 'Coverage', href: `${base}/coverage` },
  ];
  return (
    <nav aria-label="Experiment sections" className="diag-expnav">
      <ul className="diag-expnav__list">
        {items.map((item) => (
          <li key={item.page} className="diag-expnav__item">
            {item.page === current ? (
              <span className="diag-expnav__current" aria-current="page">
                {item.label}
              </span>
            ) : (
              <Link href={item.href as Route} className="diag-expnav__link">
                {item.label}
              </Link>
            )}
          </li>
        ))}
      </ul>
    </nav>
  );
}
