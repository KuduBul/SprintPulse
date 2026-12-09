'use client';
/**
 * Discussion_Signals_Page (flow-experiment-support Requirement 22).
 *
 * The primary page of an experiment. The owner prepares a "Discussion signals"
 * CSV OUTSIDE SprintPulse (Atlassian Rovo, from Jira data including comments)
 * and opens it here.
 *
 * DATA POLICY: the file is read with the File API and parsed in the browser.
 * Only the parsed rows, the file name, the ignored column names and counts are
 * held, in React state. Nothing from the file is sent anywhere, stored (no
 * Storage, cookies, database or audit record) or logged. Reloading clears it.
 * Every parsed value is rendered as plain React text.
 *
 * API routes called (GET only; none carries file data):
 * - /api/diagnostics/experiments/{id}
 * - /api/diagnostics/connection-scopes/{scopeId}/iterations
 * - /api/diagnostics/connection-scopes/{scopeId}/snapshots
 * - /api/diagnostics/snapshots/{snapshotId}
 * - /api/diagnostics/connection-scopes (board name, via useBoardContext)
 *
 * The one exception is POST /api/diagnostics/experiments/{id}/discussion-retro
 * ("Start retro from these signals", retro flag on, owner-initiated). Its body
 * is ONLY validated ticket keys, fixed category names, the Iteration id and the
 * Sprint display name; see StartRetroFromSignals and lib/diagnostics/signals/retroPayload.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import Link from 'next/link';
import type { Route } from 'next';
import { useApi } from '@/lib/hooks/useApi';
import type { ExperimentDetailDTO, SnapshotListDTO } from '@/lib/services';
import type { IterationSummary } from '@/lib/diagnostics/core/types';
import { useBoardContext } from '@/components/diagnostics/useBoardContext';
import {
  CATEGORY_MEASURE,
  SIGNAL_CATEGORIES,
  TICKET_KEY_PATTERN,
  type SignalCategory,
} from '@/lib/diagnostics/signals/categories';
import {
  MAX_FILE_BYTES,
  parseSignalsCsv,
  type SignalRow,
} from '@/lib/diagnostics/signals/parseSignalsCsv';
import { buildRovoPrompt } from '@/lib/diagnostics/signals/rovoPrompt';
import { describeApiError, formatUtcDate } from './format';
import { StartRetroFromSignals } from './StartRetroFromSignals';

export interface DiscussionSignalsProps {
  experimentId: string;
}

// ---------------------------------------------------------------------------
// Snapshot summary (server data only; never mixed with file content)
// ---------------------------------------------------------------------------

interface SnapshotPayload {
  id: string;
  iteration?: { name?: string };
  workItems?: Array<{ sourceId: string; data?: { key?: string; sourceLink?: string | null } }>;
  measureRows?: Array<{
    measureKey: string;
    data?: { id?: string; value?: { known?: boolean; value?: unknown } };
  }>;
}

interface TicketRef {
  sourceId: string;
  sourceLink: string | null;
}

interface SnapshotSummary {
  id: string;
  /** Work_Items by Jira key. */
  tickets: ReadonlyMap<string, TicketRef>;
  /** https origin of the Jira site, taken from links the API already returned. */
  jiraOrigin: string | null;
  /** Measure id → known numeric value, or null when unknown. Absent = not computed. */
  measures: ReadonlyMap<string, number | null>;
}

type SnapshotState =
  | { status: 'loading' }
  | { status: 'none' }
  | { status: 'error'; message: string }
  | { status: 'ready'; summary: SnapshotSummary };

function summarise(payload: SnapshotPayload): SnapshotSummary {
  const tickets = new Map<string, TicketRef>();
  let jiraOrigin: string | null = null;
  for (const wi of payload.workItems ?? []) {
    const key = wi.data?.key;
    const link = typeof wi.data?.sourceLink === 'string' ? wi.data.sourceLink : null;
    if (typeof key === 'string') tickets.set(key, { sourceId: wi.sourceId, sourceLink: link });
    if (jiraOrigin === null && link) {
      try {
        const url = new URL(link);
        if (url.protocol === 'https:') jiraOrigin = url.origin;
      } catch {
        // An unparseable link is ignored; no origin is guessed.
      }
    }
  }
  const measures = new Map<string, number | null>();
  for (const row of payload.measureRows ?? []) {
    const id = row.data?.id ?? row.measureKey;
    const value = row.data?.value;
    measures.set(id, value?.known === true && typeof value.value === 'number' ? value.value : null);
  }
  return { id: payload.id, tickets, jiraOrigin, measures };
}

const SUMMARY_MEASURES: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'committed_count', label: 'Committed' },
  { id: 'done_count', label: 'Done' },
  { id: 'cancelled_count', label: 'Cancelled' },
  { id: 'scope_added_count', label: 'Scope added' },
  { id: 'scope_removed_count', label: 'Scope removed' },
];

// ---------------------------------------------------------------------------
// Sprint picker
// ---------------------------------------------------------------------------

interface SprintOption {
  iterationId: string;
  name: string;
  period: 'baseline' | 'experiment';
  startMs: number;
  ordinal: number;
}

function sprintOptions(
  experiment: ExperimentDetailDTO,
  iterations: readonly IterationSummary[],
): SprintOption[] {
  const byId = new Map(iterations.map((it) => [it.id, it] as const));
  const options = experiment.iterations.map((row): SprintOption => {
    const it = byId.get(row.iterationId);
    const startMs = it?.startTime ? Date.parse(it.startTime) : Number.NaN;
    return {
      iterationId: row.iterationId,
      name: it?.name ?? `Iteration ${row.iterationId}`,
      period: row.period,
      startMs: Number.isNaN(startMs) ? Number.NEGATIVE_INFINITY : startMs,
      ordinal: row.ordinal,
    };
  });
  const rank = (o: SprintOption): number => (o.period === 'experiment' ? 0 : 1);
  // Experiment period first, then baseline; most recent first within each.
  return options.sort(
    (a, b) => rank(a) - rank(b) || b.startMs - a.startMs || b.ordinal - a.ordinal,
  );
}

// ---------------------------------------------------------------------------
// File reading (File API only)
// ---------------------------------------------------------------------------

function readFileText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(new Error('read failed'));
    reader.readAsText(file, 'utf-8');
  });
}

interface LoadedSignals {
  fileName: string;
  rows: SignalRow[];
  ignoredColumns: string[];
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function matchesQuery(row: SignalRow, query: string): boolean {
  if (query === '') return true;
  const haystack = [row.ticketKey, row.categoryRaw, row.observation, row.question, row.evidence, row.gap]
    .join('\n')
    .toLowerCase();
  return haystack.includes(query);
}

// ---------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------

function TicketCell({ row, snapshot }: { row: SignalRow; snapshot: SnapshotState }) {
  const key = row.ticketKey;
  const validKey = TICKET_KEY_PATTERN.test(key);
  const summary = snapshot.status === 'ready' ? snapshot.summary : null;
  const ref = validKey && summary ? (summary.tickets.get(key) ?? null) : null;
  const jiraHref = !validKey
    ? null
    : (ref?.sourceLink ?? (summary?.jiraOrigin ? `${summary.jiraOrigin}/browse/${key}` : null));

  const keyNode = jiraHref ? (
    <a href={jiraHref} target="_blank" rel="noopener noreferrer">
      {key}
      <span className="sr-only"> (opens Jira in a new tab)</span>
    </a>
  ) : (
    <span>{key === '' ? '(no ticket key)' : key}</span>
  );

  const measureId = CATEGORY_MEASURE[row.category];
  const snapshotBase = summary ? `/admin/diagnostics/snapshots/${summary.id}` : null;

  return (
    <>
      {keyNode}
      {!validKey && key !== '' && (
        <p className="diag-section__body">Not a valid ticket key, so no links are offered.</p>
      )}
      {!row.isKnownCategory && (
        <p className="diag-section__body">Category in the file: {row.categoryRaw === '' ? '(blank)' : row.categoryRaw}</p>
      )}
      {validKey && snapshot.status === 'ready' && ref === null && (
        <p className="diag-section__body">Not in this Sprint&apos;s data</p>
      )}
      {validKey && snapshot.status !== 'ready' && (
        <p className="diag-section__body">
          {snapshot.status === 'loading'
            ? 'Snapshot data is loading, so no links are offered yet.'
            : 'No snapshot data for this Sprint, so no links are offered.'}
        </p>
      )}
      {ref && snapshotBase && summary && (
        <ul className="diag-signals__links" aria-label={`Links for ${key}`}>
          <li>
            <Link
              href={`${snapshotBase}#item-${encodeURIComponent(ref.sourceId)}` as Route}
              className="diag-cmp__link"
              target="_blank"
              rel="noopener noreferrer"
            >
              Timeline<span className="sr-only"> for {key} (opens in a new tab)</span>
            </Link>
          </li>
          {measureId !== null && summary.measures.has(measureId) && (
            <li>
              <Link
                href={`${snapshotBase}#measure-${encodeURIComponent(measureId)}` as Route}
                className="diag-cmp__link"
                target="_blank"
                rel="noopener noreferrer"
              >
                Measure<span className="sr-only"> for {key} (opens in a new tab)</span>
              </Link>
            </li>
          )}
          <li>
            <Link
              href={`${snapshotBase}/prepare` as Route}
              className="diag-cmp__link"
              target="_blank"
              rel="noopener noreferrer"
            >
              Prepare<span className="sr-only"> for {key} (opens in a new tab)</span>
            </Link>
          </li>
        </ul>
      )}
    </>
  );
}

function SignalGroup({
  category,
  rows,
  snapshot,
}: {
  category: SignalCategory;
  rows: SignalRow[];
  snapshot: SnapshotState;
}) {
  const headingId = useId();
  return (
    <section className="diag-section" aria-labelledby={headingId}>
      <h4 id={headingId} className="diag-section__heading">
        {category} ({rows.length})
      </h4>
      <div className="diag-cmp__scroll" role="region" aria-label={`${category} signals`} tabIndex={0}>
        <table className="diag-table diag-signals__table">
          <caption className="diag-sr-live">
            {category}: {plural(rows.length, 'signal', 'signals')}
          </caption>
          <thead>
            <tr>
              <th scope="col">Ticket</th>
              <th scope="col">Factual observation</th>
              <th scope="col">Discussion question</th>
              <th scope="col">Evidence</th>
              <th scope="col">Data gap</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.rowNumber}>
                <th scope="row" className="diag-table__rowhead">
                  <TicketCell row={row} snapshot={snapshot} />
                </th>
                <td>{row.observation}</td>
                <td>{row.question}</td>
                <td>{row.evidence}</td>
                <td>{row.gap}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Screen
// ---------------------------------------------------------------------------

export function DiscussionSignals({ experimentId }: DiscussionSignalsProps) {
  const { get } = useApi();
  const fileInputId = useId();
  const categoryId = useId();
  const searchId = useId();
  const sprintId = useId();

  const [experiment, setExperiment] = useState<ExperimentDetailDTO | null>(null);
  const [iterations, setIterations] = useState<IterationSummary[]>([]);
  const [iterationsError, setIterationsError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [pickedIteration, setPickedIteration] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<SnapshotState>({ status: 'loading' });

  // File content lives here and nowhere else. See the data policy above.
  const [signals, setSignals] = useState<LoadedSignals | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [loadedCount, setLoadedCount] = useState(0);
  const [categoryFilter, setCategoryFilter] = useState<'all' | SignalCategory>('all');
  const [query, setQuery] = useState('');
  const [promptNote, setPromptNote] = useState('');

  const statusRef = useRef<HTMLParagraphElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const snapshotRequest = useRef(0);

  const scopeId = experiment?.connectionScopeId ?? null;
  const board = useBoardContext(scopeId);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    const res = await get<ExperimentDetailDTO>(`/api/diagnostics/experiments/${experimentId}`);
    if (res.error || !res.data) {
      setLoadError(describeApiError(res.error, 'The experiment could not be loaded.'));
      setLoading(false);
      return;
    }
    setExperiment(res.data);
    const its = await get<IterationSummary[]>(
      `/api/diagnostics/connection-scopes/${res.data.connectionScopeId}/iterations`,
    );
    if (its.error || !its.data) {
      // The live Sprint list needs a working Jira connection (it is unavailable
      // after the connection is revoked). Fall back to the Sprint names stored
      // with this board's Snapshots, so the page stays usable.
      const stored = await get<SnapshotListDTO>(
        `/api/diagnostics/connection-scopes/${res.data.connectionScopeId}/snapshots`,
      );
      const fromSnapshots: IterationSummary[] = [];
      const seen = new Set<string>();
      for (const s of stored.data?.snapshots ?? []) {
        if (seen.has(s.iterationId)) continue;
        seen.add(s.iterationId);
        fromSnapshots.push({ id: s.iterationId, name: s.iterationName } as IterationSummary);
      }
      setIterations(fromSnapshots);
      setIterationsError(
        'Sprint details could not be loaded from Jira, so names come from the saved snapshots. If this board’s Jira connection was replaced or revoked, re-link the board on the new connection.',
      );
    } else {
      setIterationsError(null);
      setIterations(its.data);
    }
    setLoading(false);
  }, [get, experimentId]);

  useEffect(() => {
    void load();
  }, [load]);

  const options = useMemo(
    () => (experiment ? sprintOptions(experiment, iterations) : []),
    [experiment, iterations],
  );
  const selectedId =
    pickedIteration && options.some((o) => o.iterationId === pickedIteration)
      ? pickedIteration
      : (options[0]?.iterationId ?? null);
  const selected = options.find((o) => o.iterationId === selectedId) ?? null;

  // Load the latest published Snapshot of the chosen Iteration.
  useEffect(() => {
    if (!scopeId || !selectedId) return;
    const current = ++snapshotRequest.current;
    setSnapshot({ status: 'loading' });
    void (async () => {
      const list = await get<SnapshotListDTO>(`/api/diagnostics/connection-scopes/${scopeId}/snapshots`);
      if (current !== snapshotRequest.current) return;
      if (list.error || !list.data) {
        setSnapshot({ status: 'error', message: describeApiError(list.error, 'The snapshots could not be loaded.') });
        return;
      }
      const matches = list.data.snapshots.filter((s) => s.iterationId === selectedId);
      const latest = matches.reduce<(typeof matches)[number] | null>(
        (best, s) => (best === null || (s.revision ?? -1) > (best.revision ?? -1) ? s : best),
        null,
      );
      if (!latest) {
        setSnapshot({ status: 'none' });
        return;
      }
      const detail = await get<SnapshotPayload>(`/api/diagnostics/snapshots/${latest.id}`);
      if (current !== snapshotRequest.current) return;
      if (detail.error || !detail.data) {
        setSnapshot({ status: 'error', message: describeApiError(detail.error, 'The snapshot could not be loaded.') });
        return;
      }
      setSnapshot({ status: 'ready', summary: summarise(detail.data) });
    })();
  }, [get, scopeId, selectedId]);

  // Move focus to the status message once a file has loaded.
  useEffect(() => {
    if (loadedCount > 0) statusRef.current?.focus();
  }, [loadedCount]);

  async function onFileChange(event: React.ChangeEvent<HTMLInputElement>) {
    const input = event.target;
    const file = input.files?.[0] ?? null;
    // Reset so the same file can be opened again after Clear.
    input.value = '';
    if (!file) return;
    setSignals(null);
    setFileError(null);
    setCategoryFilter('all');
    setQuery('');

    // Over-size files are refused from the File API size, before any read.
    if (file.size > MAX_FILE_BYTES) {
      const refused = parseSignalsCsv('', { byteLength: file.size });
      if (!refused.ok) setFileError(refused.error.message);
      return;
    }
    let text: string;
    try {
      text = await readFileText(file);
    } catch {
      setFileError('The file could not be read.');
      return;
    }
    const result = parseSignalsCsv(text, { byteLength: file.size });
    if (!result.ok) {
      setFileError(result.error.message);
      return;
    }
    setSignals({ fileName: file.name, rows: result.rows, ignoredColumns: result.ignoredColumns });
    setLoadedCount((n) => n + 1);
  }

  function clearSignals() {
    setSignals(null);
    setFileError(null);
    setCategoryFilter('all');
    setQuery('');
    setLoadedCount(0);
    fileInputRef.current?.focus();
  }

  const promptText = useMemo(
    () =>
      buildRovoPrompt({
        sprintName: selected?.name ?? '[Sprint name]',
        teamName: board.boardName ?? '[team name]',
      }),
    [selected, board.boardName],
  );

  async function copyPrompt() {
    try {
      await navigator.clipboard.writeText(promptText);
      setPromptNote('Prompt copied.');
    } catch {
      setPromptNote('Copying is not available here. Open the prompt below and select the text.');
    }
  }

  const rows = useMemo(() => signals?.rows ?? [], [signals]);
  const ticketCount = useMemo(
    () => new Set(rows.map((r) => r.ticketKey).filter((k) => k !== '')).size,
    [rows],
  );
  const presentCategories = useMemo(() => {
    const counts = new Map<SignalCategory, number>();
    for (const r of rows) counts.set(r.category, (counts.get(r.category) ?? 0) + 1);
    return counts;
  }, [rows]);
  const normalisedQuery = query.trim().toLowerCase();
  const visibleRows = useMemo(
    () =>
      rows.filter(
        (r) => (categoryFilter === 'all' || r.category === categoryFilter) && matchesQuery(r, normalisedQuery),
      ),
    [rows, categoryFilter, normalisedQuery],
  );
  const groups = useMemo(
    () =>
      SIGNAL_CATEGORIES.map((category) => ({
        category,
        rows: visibleRows.filter((r) => r.category === category),
      })).filter((g) => g.rows.length > 0),
    [visibleRows],
  );

  // --- Render -------------------------------------------------------------
  if (loading) {
    return (
      <section className="diag-section" aria-labelledby="diag-signals-heading">
        <h2 id="diag-signals-heading" className="diag-section__heading">
          Discussion signals
        </h2>
        <p className="diag-section__body">Loading the experiment…</p>
      </section>
    );
  }
  if (loadError || !experiment) {
    return (
      <section className="diag-section" aria-labelledby="diag-signals-heading">
        <h2 id="diag-signals-heading" className="diag-section__heading">
          Discussion signals
        </h2>
        <p role="alert" className="diag-alert diag-alert--error">
          {loadError ?? 'This experiment could not be found.'}
        </p>
        <div className="diag-next-steps">
          <button type="button" className="diag-btn" onClick={() => void load()}>
            Retry
          </button>
          <Link href="/admin/diagnostics/experiments" className="diag-btn">
            Back to experiments
          </Link>
        </div>
      </section>
    );
  }

  if (options.length === 0) {
    return (
      <section className="diag-section" aria-labelledby="diag-signals-heading">
        <h2 id="diag-signals-heading" className="diag-section__heading">
          Discussion signals
        </h2>
        <p className="diag-section__body">Experiment: {experiment.name}.</p>
        <p className="diag-section__body">
          No Iterations are assigned to this experiment yet, so there is no Sprint to show signals for.
          Assign Iterations on the Setup page.
        </p>
        <div className="diag-next-steps">
          <Link href={`/admin/diagnostics/experiments/${experimentId}` as Route} className="diag-btn diag-btn--primary">
            Go to Setup
          </Link>
        </div>
      </section>
    );
  }

  const experimentOptions = options.filter((o) => o.period === 'experiment');
  const baselineOptions = options.filter((o) => o.period === 'baseline');
  const summary = snapshot.status === 'ready' ? snapshot.summary : null;
  const statusText = signals
    ? `Loaded ${signals.fileName}: ${plural(rows.length, 'signal', 'signals')} across ${plural(
        ticketCount,
        'ticket',
        'tickets',
      )}. Not saved — reloading the page clears it.`
    : '';

  return (
    <>
      <section className="diag-section" aria-labelledby="diag-signals-heading">
        <h2 id="diag-signals-heading" className="diag-section__heading">
          Discussion signals
        </h2>
        <p className="diag-section__body">Experiment: {experiment.name}.</p>
        <p className="diag-section__body">
          Signals are factual prompts for the team to discuss. They are not conclusions about causes. The file
          you open stays in this browser tab: it is not sent, saved or logged, and reloading the page clears it.
        </p>
        {iterationsError && (
          <p role="status" className="diag-alert diag-alert--warning">
            {iterationsError}
          </p>
        )}
        <div className="diag-field">
          <label htmlFor={sprintId} className="diag-field__label">
            Sprint
          </label>
          <select
            id={sprintId}
            className="diag-select"
            value={selectedId ?? ''}
            onChange={(e) => setPickedIteration(e.target.value)}
          >
            {experimentOptions.length > 0 && (
              <optgroup label="Experiment period">
                {experimentOptions.map((o) => (
                  <option key={o.iterationId} value={o.iterationId}>
                    {o.name}
                  </option>
                ))}
              </optgroup>
            )}
            {baselineOptions.length > 0 && (
              <optgroup label="Baseline period">
                {baselineOptions.map((o) => (
                  <option key={o.iterationId} value={o.iterationId}>
                    {o.name}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </div>
      </section>

      {/* ---- Snapshot summary ------------------------------------------- */}
      <section className="diag-section" aria-labelledby="diag-signals-summary-heading">
        <h3 id="diag-signals-summary-heading" className="diag-section__heading">
          Sprint summary{selected ? `: ${selected.name}` : ''}
        </h3>
        {snapshot.status === 'loading' && <p className="diag-section__body">Loading the snapshot…</p>}
        {snapshot.status === 'error' && (
          <p role="alert" className="diag-alert diag-alert--error">
            {snapshot.message}
          </p>
        )}
        {snapshot.status === 'none' && (
          <>
            <p className="diag-section__body">
              No published snapshot exists for this Sprint yet. Open the board page to refresh it.
            </p>
            <div className="diag-next-steps">
              <Link href={`/admin/diagnostics/scopes/${experiment.connectionScopeId}` as Route} className="diag-btn">
                Open the board page
              </Link>
            </div>
          </>
        )}
        {summary && (
          <>
            <dl className="diag-kv">
              {SUMMARY_MEASURES.map((m) => {
                const value = summary.measures.get(m.id);
                return (
                  <div key={m.id} className="diag-kv__row">
                    <dt className="diag-kv__key">{m.label}</dt>
                    <dd className="diag-kv__val">
                      {value === undefined ? 'Not computed in this snapshot' : value === null ? 'Unknown' : value}
                    </dd>
                  </div>
                );
              })}
            </dl>
            <div className="diag-next-steps">
              <Link href={`/admin/diagnostics/snapshots/${summary.id}` as Route} className="diag-btn">
                Open the snapshot
              </Link>
              <Link href={`/admin/diagnostics/experiments/${experimentId}/comparison` as Route} className="diag-btn">
                Comparison
              </Link>
              <Link href={`/admin/diagnostics/experiments/${experimentId}/coverage` as Route} className="diag-btn">
                Coverage
              </Link>
            </div>
          </>
        )}
        {selected && snapshot.status === 'ready' && (
          <p className="diag-section__body">
            {selected.period === 'experiment' ? 'Experiment period' : 'Baseline period'}
            {Number.isFinite(selected.startMs) ? `, starts ${formatUtcDate(new Date(selected.startMs).toISOString())}` : ''}.
          </p>
        )}
      </section>

      {/* ---- Prompt and file -------------------------------------------- */}
      <section className="diag-section" aria-labelledby="diag-signals-file-heading">
        <h3 id="diag-signals-file-heading" className="diag-section__heading">
          Open a Discussion signals file
        </h3>
        <p className="diag-section__body">
          Prepare the CSV in Atlassian Rovo with the prompt below, then open it here. SprintPulse never receives
          the file.
        </p>
        <div className="diag-next-steps">
          <button type="button" className="diag-btn" onClick={() => void copyPrompt()}>
            Copy prompt
          </button>
        </div>
        <p role="status" aria-live="polite" className="diag-section__body">
          {promptNote}
        </p>
        <details className="diag-cmp__details">
          <summary>Show the Rovo prompt</summary>
          <pre className="diag-signals__prompt" tabIndex={0} aria-label="Rovo prompt text">
            {promptText}
          </pre>
        </details>

        <div className="diag-signals__controls">
          <div className="diag-field">
            <label htmlFor={fileInputId} className="diag-field__label">
              Open CSV file
            </label>
            <input
              id={fileInputId}
              ref={fileInputRef}
              type="file"
              accept=".csv,text/csv"
              className="diag-input"
              onChange={(e) => void onFileChange(e)}
            />
          </div>
          {signals && (
            <button type="button" className="diag-btn" onClick={clearSignals}>
              Clear
            </button>
          )}
        </div>

        <div role="status" aria-live="polite">
          {signals && (
            <p ref={statusRef} tabIndex={-1} className="diag-signals__status">
              {statusText}
            </p>
          )}
        </div>
        {fileError && (
          <p role="alert" className="diag-alert diag-alert--error">
            {fileError}
          </p>
        )}
        {signals && signals.ignoredColumns.length > 0 && (
          <p className="diag-section__body">
            Columns ignored and not shown: {signals.ignoredColumns.join(', ')}.
          </p>
        )}
      </section>

      {/* ---- Retro (keys and category names only) ------------------------- */}
      {signals && selected && (
        <StartRetroFromSignals
          key={loadedCount}
          experimentId={experimentId}
          iterationId={selected.iterationId}
          sprintName={selected.name}
          rows={rows}
        />
      )}

      {/* ---- Signals ----------------------------------------------------- */}
      {signals && (
        <section className="diag-section" aria-labelledby="diag-signals-list-heading">
          <h3 id="diag-signals-list-heading" className="diag-section__heading">
            Signals by category
          </h3>
          <div className="diag-signals__controls">
            <div className="diag-field">
              <label htmlFor={categoryId} className="diag-field__label">
                Category
              </label>
              <select
                id={categoryId}
                className="diag-select"
                value={categoryFilter}
                onChange={(e) => setCategoryFilter(e.target.value as 'all' | SignalCategory)}
              >
                <option value="all">All categories</option>
                {SIGNAL_CATEGORIES.filter((c) => presentCategories.has(c)).map((c) => (
                  <option key={c} value={c}>
                    {c} ({presentCategories.get(c)})
                  </option>
                ))}
              </select>
            </div>
            <div className="diag-field">
              <label htmlFor={searchId} className="diag-field__label">
                Search signals
              </label>
              <input
                id={searchId}
                type="search"
                className="diag-input"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
          </div>
          <p className="diag-section__body">
            Showing {visibleRows.length} of {plural(rows.length, 'signal', 'signals')}.
          </p>
          {rows.length === 0 && (
            <p className="diag-section__body">The file has a header row and no signals.</p>
          )}
          {rows.length > 0 && groups.length === 0 && (
            <p className="diag-section__body">No signals match the category and search.</p>
          )}
          {groups.map((g) => (
            <SignalGroup
              key={g.category}
              category={g.category}
              rows={g.rows}
              snapshot={snapshot}
            />
          ))}
        </section>
      )}
    </>
  );
}
