/**
 * Breadcrumb trail shared by every Delivery Diagnostics screen.
 *
 * Renders `<nav aria-label="Breadcrumb">` with an ordered list. Every item
 * except the last is a link; the last is plain text with `aria-current="page"`.
 * Separators are drawn by CSS (decorative, hidden from assistive tech), so the
 * trail reads as a plain list of names.
 */
import Link from 'next/link';
import type { Route } from 'next';

export interface Crumb {
  label: string;
  /** Omit on the last (current) item. */
  /** Internal diagnostics path (always built from the routes under /admin/diagnostics). */
  href?: string;
}

export interface BreadcrumbsProps {
  items: readonly Crumb[];
}

export const DIAGNOSTICS_HOME: Crumb = { label: 'Diagnostics', href: '/admin/diagnostics' };
export const CONNECTIONS_CRUMB: Crumb = {
  label: 'Connections',
  href: '/admin/diagnostics/connections',
};
export const EXPERIMENTS_CRUMB: Crumb = {
  label: 'Experiments',
  href: '/admin/diagnostics/experiments',
};

/** Trail up to a board: Diagnostics > Connections > Connection > Board. */
export function boardCrumbs(
  scopeId: string,
  board: { connectionId: string | null; boardName: string | null },
): Crumb[] {
  const crumbs: Crumb[] = [DIAGNOSTICS_HOME, CONNECTIONS_CRUMB];
  if (board.connectionId) {
    crumbs.push({
      label: 'Connection',
      href: `/admin/diagnostics/connections/${board.connectionId}`,
    });
  }
  crumbs.push({
    label: board.boardName || 'Board',
    href: `/admin/diagnostics/scopes/${scopeId}`,
  });
  return crumbs;
}

/**
 * Trail up to an experiment: Diagnostics > Experiments > Experiment. The
 * "Experiment" crumb lands on the primary page, Discussion signals (R22.14).
 */
export function experimentCrumbs(experimentId: string): Crumb[] {
  return [
    DIAGNOSTICS_HOME,
    EXPERIMENTS_CRUMB,
    { label: 'Experiment', href: `/admin/diagnostics/experiments/${experimentId}/signals` },
  ];
}

/** Return `crumbs` with the last item made the current page (no link). */
export function withCurrent(crumbs: readonly Crumb[], label: string): Crumb[] {
  return [...crumbs, { label }];
}

export function Breadcrumbs({ items }: BreadcrumbsProps) {
  const lastIndex = items.length - 1;
  return (
    <nav aria-label="Breadcrumb" className="diag-breadcrumbs">
      <ol className="diag-breadcrumbs__list">
        {items.map((item, i) => {
          const isLast = i === lastIndex;
          return (
            <li key={`${i}-${item.label}`} className="diag-breadcrumbs__item">
              {isLast || !item.href ? (
                <span aria-current={isLast ? 'page' : undefined}>{item.label}</span>
              ) : (
                <Link href={item.href as Route} className="diag-breadcrumbs__link">
                  {item.label}
                </Link>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
