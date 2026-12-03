'use client';

/**
 * Site picker for a multi-site Atlassian grant (task 19.7, R2.12).
 *
 * Accessibility: a labelled radio group in a fieldset/legend, native keyboard
 * operation, and one polite live region for loading / progress / error text.
 *
 * API: GET /api/diagnostics/oauth/pending?pendingId=  (sites)
 *      POST /api/diagnostics/oauth/select-site         ({ pendingId, siteId })
 */
import { useEffect, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { useApi } from '@/lib/hooks/useApi';
import type { ConnectionDTO } from '@/lib/services';
import Link from 'next/link';
import { OAUTH_START_PATH } from './oauthResults';
import { Breadcrumbs, DIAGNOSTICS_HOME, CONNECTIONS_CRUMB } from './Breadcrumbs';

interface PendingSite {
  id: string;
  name: string;
  url: string;
}

export function SiteSelector({ pendingId }: { pendingId: string | null }) {
  const { get, post } = useApi();
  const router = useRouter();

  const [sites, setSites] = useState<PendingSite[]>([]);
  const [selected, setSelected] = useState<string>('');
  const [loading, setLoading] = useState(pendingId !== null);
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState(
    pendingId ? 'Loading sites…' : 'No pending site selection was found.',
  );
  const [failed, setFailed] = useState(pendingId === null);

  useEffect(() => {
    if (!pendingId) return;
    let cancelled = false;
    (async () => {
      const res = await get<PendingSite[]>(
        `/api/diagnostics/oauth/pending?pendingId=${encodeURIComponent(pendingId)}`,
      );
      if (cancelled) return;
      if (res.error || !res.data) {
        setFailed(true);
        setMessage('This site selection is no longer available. Start the connection again.');
      } else {
        setSites(res.data);
        setMessage('');
      }
      setLoading(false);
    })();
    return () => {
      cancelled = true;
    };
  }, [get, pendingId]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!pendingId || !selected) {
      setMessage('Choose a site to continue.');
      return;
    }
    setSubmitting(true);
    setMessage('Connecting…');
    const res = await post<ConnectionDTO>('/api/diagnostics/oauth/select-site', {
      pendingId,
      siteId: selected,
    });
    if (res.error) {
      setFailed(res.status === 404);
      setMessage(
        res.status === 404
          ? 'This site selection is no longer available. Start the connection again.'
          : 'That site could not be connected. Choose another site or try again.',
      );
      setSubmitting(false);
      return;
    }
    router.push('/admin/diagnostics/connections?result=connected');
  }

  return (
    <>
    <Breadcrumbs items={[DIAGNOSTICS_HOME, CONNECTIONS_CRUMB, { label: 'Choose a site' }]} />
    <section className="diag-section" aria-labelledby="diag-select-site-heading">
      <h2 id="diag-select-site-heading" className="diag-section__heading">
        Choose a Jira site
      </h2>

      {/* A failure is announced once, by its own alert; progress text is polite. */}
      <p className="diag-sr-live" role="status" aria-live="polite">
        {failed ? '' : message}
      </p>
      {message && !loading && failed && (
        <p role="alert" className="diag-alert diag-alert--error">
          {message}
        </p>
      )}
      {message && !loading && !failed && <p className="diag-section__body">{message}</p>}

      {failed && (
        <div className="diag-next-steps">
          <a href={OAUTH_START_PATH} className="diag-btn diag-btn--primary">
            Start again
          </a>
          <Link href="/admin/diagnostics/connections" className="diag-btn">
            Back to connections
          </Link>
        </div>
      )}

      {!loading && !failed && sites.length > 0 && (
        <form onSubmit={handleSubmit} className="diag-site-picker">
          <fieldset className="diag-site-picker__group">
            <legend className="diag-section__body">
              Your Atlassian account can access several sites. Pick the one to connect.
            </legend>
            {sites.map((site) => {
              const inputId = `diag-site-${site.id}`;
              return (
                <div key={site.id} className="diag-site-picker__option">
                  <input
                    id={inputId}
                    type="radio"
                    name="site"
                    value={site.id}
                    checked={selected === site.id}
                    onChange={() => setSelected(site.id)}
                  />
                  <label htmlFor={inputId}>
                    <span className="diag-card__title">{site.name}</span>{' '}
                    <span className="diag-card__url">{site.url}</span>
                  </label>
                </div>
              );
            })}
          </fieldset>
          <button
            type="submit"
            className="diag-btn diag-btn--primary"
            disabled={submitting || !selected}
          >
            {submitting ? 'Connecting…' : 'Connect site'}
          </button>
        </form>
      )}
      {!failed && (
        <p className="diag-section__cta">
          <Link href="/admin/diagnostics/connections" className="diag-btn">
            Cancel and go back to connections
          </Link>
        </p>
      )}
    </section>
    </>
  );
}
