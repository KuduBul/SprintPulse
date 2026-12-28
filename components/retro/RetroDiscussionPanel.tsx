'use client';

/**
 * Facilitator panel for a retro whose lanes are discussion topics.
 *
 * The facilitator opens the same Rovo summary CSV used on the Discussion signals page
 * (Signal, Evidence, Question for the team). The panel matches each lane to its point
 * by the Signal name and shows the Evidence and the Question for the selected lane, with
 * a large "Present" view for the room screen. Participants see only the lane titles.
 *
 * Data policy: the file is read in this tab and kept in React state only. It is not sent,
 * saved, logged or put in storage, and reloading the page clears it.
 */
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { MAX_FILE_BYTES, parseSignalsCsv, type SummaryRow } from '@/lib/diagnostics/signals/parseSignalsCsv';
import { matchLaneToPoint } from '@/lib/diagnostics/signals/matchLanePoints';

export interface DiscussionLane {
  id: string;
  title: string;
}

function readFileText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
    reader.onerror = () => reject(new Error('read failed'));
    reader.readAsText(file, 'utf-8');
  });
}

const buttonStyle = {
  padding: 'var(--space-2) var(--space-3)',
  border: '1px solid var(--color-border-strong)',
  borderRadius: 'var(--radius-md)',
  backgroundColor: 'var(--color-bg-primary)',
  cursor: 'pointer',
  fontSize: 'var(--font-size-sm)',
} as const;

export function RetroDiscussionPanel({ lanes }: { lanes: readonly DiscussionLane[] }) {
  const [points, setPoints] = useState<SummaryRow[] | null>(null);
  const [fileName, setFileName] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [presenting, setPresenting] = useState(false);
  const fileInputId = useId();
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const presentRef = useRef<HTMLButtonElement | null>(null);

  const matches = useMemo(
    () => lanes.map((lane) => ({ lane, point: points ? matchLaneToPoint(lane.title, points) : null })),
    [lanes, points],
  );
  const matchedCount = matches.filter((m) => m.point !== null).length;
  const activeIndex = Math.max(0, matches.findIndex((m) => m.lane.id === activeId));
  const active = matches[activeIndex];

  function go(offset: number) {
    if (matches.length === 0) return;
    const next = (activeIndex + offset + matches.length) % matches.length;
    setActiveId(matches[next]!.lane.id);
  }

  async function onFile(file: File | undefined) {
    if (!file) return;
    setError(null);
    if (file.size > MAX_FILE_BYTES) {
      const refused = parseSignalsCsv('', { byteLength: file.size });
      setError(!refused.ok ? refused.error.message : 'The file is too large.');
      return;
    }
    let text: string;
    try {
      text = await readFileText(file);
    } catch {
      setError('The file could not be read.');
      return;
    }
    const result = parseSignalsCsv(text, { byteLength: file.size });
    if (!result.ok) {
      setError(result.error.message);
      return;
    }
    if (result.kind !== 'summary') {
      setError('This is a signals file with one row per ticket. Open the Retrospective summary file (Signal, Evidence, Question for the team).');
      return;
    }
    setPoints(result.rows);
    setFileName(file.name);
    setActiveId(lanes[0]?.id ?? null);
  }

  function clear() {
    setPoints(null);
    setFileName('');
    setError(null);
    setActiveId(null);
    setPresenting(false);
  }

  // Present view: Escape closes it, arrow keys move between topics, focus is managed.
  useEffect(() => {
    if (!presenting) return;
    closeRef.current?.focus();
    function onKey(event: KeyboardEvent) {
      if (event.key === 'Escape') setPresenting(false);
      if (event.key === 'ArrowRight') go(1);
      if (event.key === 'ArrowLeft') go(-1);
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [presenting, activeIndex, matches.length]);

  function closePresenting() {
    setPresenting(false);
    presentRef.current?.focus();
  }

  const detail = (large: boolean) =>
    active && (
      <div style={{ fontSize: large ? 'var(--font-size-2xl)' : 'var(--font-size-base)', lineHeight: 1.5 }}>
        <h3 style={{ fontSize: large ? '2.25rem' : 'var(--font-size-lg)', fontWeight: 'var(--font-weight-bold)', margin: '0 0 var(--space-3)' }}>
          {active.lane.title}
        </h3>
        {active.point ? (
          <>
            <p style={{ fontWeight: 'var(--font-weight-semibold)', margin: '0 0 var(--space-1)' }}>Evidence</p>
            <p style={{ whiteSpace: 'pre-wrap', margin: '0 0 var(--space-4)' }}>{active.point.evidence || 'No evidence in the file.'}</p>
            <p style={{ fontWeight: 'var(--font-weight-semibold)', margin: '0 0 var(--space-1)' }}>Question for the team</p>
            <p style={{ whiteSpace: 'pre-wrap', margin: 0 }}>{active.point.question || 'No question in the file.'}</p>
          </>
        ) : (
          <p style={{ margin: 0 }}>No discussion point in the file matches this lane.</p>
        )}
      </div>
    );

  return (
    <section
      aria-label="Discussion points"
      style={{ padding: 'var(--space-6)', border: '1px solid var(--color-border-default)', borderRadius: 'var(--radius-lg)', backgroundColor: 'var(--color-bg-secondary)', marginBottom: 'var(--space-6)' }}
    >
      <h2 style={{ fontSize: 'var(--font-size-lg)', fontWeight: 'var(--font-weight-semibold)', marginBottom: 'var(--space-2)' }}>
        Discussion points
      </h2>
      <p style={{ color: 'var(--color-text-secondary)', marginBottom: 'var(--space-4)' }}>
        Show the Evidence and the Question for the team for each lane on the room screen. The file stays in this
        browser tab: it is not sent, saved or logged, and reloading the page clears it. Participants see only the lane
        titles.
      </p>
      {points === null ? (
        <div>
          <label htmlFor={fileInputId} style={{ display: 'block', fontWeight: 'var(--font-weight-medium)', marginBottom: 'var(--space-2)' }}>
            Open the discussion points file (CSV)
          </label>
          <input id={fileInputId} type="file" accept=".csv,text/csv" onChange={(e) => void onFile(e.target.files?.[0])} />
        </div>
      ) : (
        <div>
          <p style={{ marginBottom: 'var(--space-3)' }}>
            Loaded {fileName}: {points.length} {points.length === 1 ? 'point' : 'points'}, {matchedCount} of {lanes.length}{' '}
            {lanes.length === 1 ? 'lane matches' : 'lanes match'}.{' '}
            <button type="button" onClick={clear} style={buttonStyle}>
              Clear
            </button>
          </p>
          <div role="group" aria-label="Choose a lane" style={{ display: 'flex', flexWrap: 'wrap', gap: 'var(--space-2)', marginBottom: 'var(--space-4)' }}>
            {matches.map(({ lane, point }) => (
              <button
                key={lane.id}
                type="button"
                aria-pressed={lane.id === active?.lane.id}
                onClick={() => setActiveId(lane.id)}
                style={{
                  ...buttonStyle,
                  fontWeight: lane.id === active?.lane.id ? 'var(--font-weight-bold)' : 'var(--font-weight-normal)',
                  borderColor: lane.id === active?.lane.id ? 'var(--color-primary-600)' : 'var(--color-border-strong)',
                }}
              >
                {lane.title}
                {point ? '' : ' (no match)'}
              </button>
            ))}
          </div>
          <div style={{ marginBottom: 'var(--space-4)' }}>{detail(false)}</div>
          <div style={{ display: 'flex', gap: 'var(--space-2)' }}>
            <button type="button" onClick={() => go(-1)} style={buttonStyle}>
              Previous lane
            </button>
            <button type="button" onClick={() => go(1)} style={buttonStyle}>
              Next lane
            </button>
            <button type="button" ref={presentRef} onClick={() => setPresenting(true)} style={{ ...buttonStyle, backgroundColor: 'var(--color-primary-700)', color: 'var(--color-text-inverse)' }}>
              Present on screen
            </button>
          </div>
        </div>
      )}
      {error && (
        <p role="alert" style={{ color: 'var(--color-error-700)', marginTop: 'var(--space-3)' }}>
          {error}
        </p>
      )}
      {presenting && active && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Discussion point for the room"
          style={{ position: 'fixed', inset: 0, zIndex: 1000, backgroundColor: 'var(--color-bg-primary)', padding: 'var(--space-8)', overflowY: 'auto' }}
        >
          <div style={{ display: 'flex', gap: 'var(--space-2)', marginBottom: 'var(--space-6)' }}>
            <button type="button" ref={closeRef} onClick={closePresenting} style={buttonStyle}>
              Close
            </button>
            <button type="button" onClick={() => go(-1)} style={buttonStyle}>
              Previous lane
            </button>
            <button type="button" onClick={() => go(1)} style={buttonStyle}>
              Next lane
            </button>
            <span style={{ alignSelf: 'center', color: 'var(--color-text-secondary)' }}>
              Lane {activeIndex + 1} of {matches.length}
            </span>
          </div>
          {detail(true)}
        </div>
      )}
    </section>
  );
}
