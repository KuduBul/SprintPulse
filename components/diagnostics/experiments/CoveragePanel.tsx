'use client';
/**
 * Coverage_Panel (flow-experiment-support task 20.1; R18).
 *
 * For each experiment Iteration: how completely blocker category, demand class
 * and readiness were recorded, with the counts behind each value, the
 * Blocking_Signal, and an informational target. A target is a reference line,
 * not a pass mark: the only words are "at or above target" and "below target".
 * The panel also says, per Measure group, whether a comparable baseline exists
 * and which groups are unknown for lack of instrumentation.
 *
 * API routes called:
 * - GET /api/diagnostics/experiments/{id}/coverage
 */
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useApi } from '@/lib/hooks/useApi';
import type { CoverageDTO } from '@/lib/services';
import type { CoverageValue } from '@/lib/diagnostics/core/coverage';
import { UnknownValue } from '@/components/diagnostics/labels';
import { PHRASES } from './phrases';
import { describeApiError } from './format';
import { COVERAGE_LABELS, formatNumber } from './comparisonLabels';

export interface CoveragePanelProps {
  experimentId: string;
}

function ValueCell({ value }: { value: CoverageValue }) {
  if (value.value === null) {
    return <UnknownValue reason={value.unknownReason ?? 'NO_SAMPLE'} />;
  }
  return (
    <>
      <p className="diag-cmp__value">{formatNumber(value.value)}</p>
      {value.numerator !== null && value.denominator !== null && (
        <p className="diag-section__body">
          {value.numerator} of {value.denominator}
        </p>
      )}
      {value.target !== null && (
        <p className="diag-section__body">
          Target {formatNumber(value.target)}: <strong>{value.targetWord}</strong>
        </p>
      )}
    </>
  );
}

export function CoveragePanel({ experimentId }: CoveragePanelProps) {
  const { get } = useApi();
  const [data, setData] = useState<CoverageDTO | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await get<CoverageDTO>(`/api/diagnostics/experiments/${experimentId}/coverage`);
    if (res.error || !res.data) {
      setError(describeApiError(res.error, 'The coverage could not be loaded.'));
      setLoading(false);
      return;
    }
    setData(res.data);
    setLoading(false);
  }, [get, experimentId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (loading) {
    return (
      <section className="diag-section" aria-labelledby="diag-cov-heading">
        <h2 id="diag-cov-heading" className="diag-section__heading">
          Coverage
        </h2>
        <p className="diag-section__body" role="status" aria-live="polite">
          Loading the coverage…
        </p>
      </section>
    );
  }
  if (error || data === null) {
    return (
      <section className="diag-section" aria-labelledby="diag-cov-heading">
        <h2 id="diag-cov-heading" className="diag-section__heading">
          Coverage
        </h2>
        <p role="alert" className="diag-alert diag-alert--error">
          {error ?? 'The coverage could not be loaded.'}
        </p>
        <div className="diag-next-steps">
          <button type="button" className="diag-btn" onClick={() => void load()}>
            Retry
          </button>
          <Link href={`/admin/diagnostics/experiments/${experimentId}/signals`} className="diag-btn">
            Back to experiment
          </Link>
        </div>
      </section>
    );
  }

  const missing = data.groups.filter((g) => g.unknownForLackOfInstrumentation);
  return (
    <>
      <section className="diag-section" aria-labelledby="diag-cov-heading">
        <div className="diag-section__header-row">
          <h2 id="diag-cov-heading" className="diag-section__heading">
            Coverage: {data.experimentName}
          </h2>
          <Link href={`/admin/diagnostics/experiments/${experimentId}/comparison`} className="diag-btn">
            Comparison
          </Link>
          <Link href={`/admin/diagnostics/experiments/${experimentId}`} className="diag-btn">
            Experiment setup
          </Link>
        </div>
        <p className="diag-section__body">
          How completely the experiment is being recorded. Targets are for reference only.
        </p>
        {data.iterations.length === 0 ? (
          <p className="diag-section__body">No Iterations are assigned to the experiment period yet.</p>
        ) : (
          <div className="diag-cmp__scroll" role="region" aria-label="Coverage by Iteration" tabIndex={0}>
            <table className="diag-table">
              <caption className="diag-sr-live">Coverage per experiment Iteration</caption>
              <thead>
                <tr>
                  <th scope="col">Iteration</th>
                  <th scope="col">Blocking signal</th>
                  {data.iterations[0]?.values.map((v) => (
                    <th key={v.measureId} scope="col">
                      {COVERAGE_LABELS[v.measureId] ?? v.measureId}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.iterations.map((it) => (
                  <tr key={it.iterationId}>
                    <th scope="row" className="diag-table__rowhead">
                      {it.snapshotId ? (
                        <Link href={`/admin/diagnostics/snapshots/${it.snapshotId}`}>{it.iterationName}</Link>
                      ) : (
                        it.iterationName
                      )}
                      {it.inProgress && <span className="diag-badge">{PHRASES.inProgress}</span>}
                    </th>
                    <td>
                      {it.blockingSignal === 'absent'
                        ? PHRASES.blockingNotRecorded
                        : it.blockingSignal === 'recorded'
                          ? 'Blocking recorded'
                          : PHRASES.noSnapshotYet}
                    </td>
                    {it.values.map((v) => (
                      <td key={v.measureId}>
                        <ValueCell value={v} />
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="diag-section" aria-labelledby="diag-cov-groups">
        <h3 id="diag-cov-groups" className="diag-section__heading">
          Measure groups
        </h3>
        <table className="diag-table">
          <caption className="diag-sr-live">Baseline availability and instrumentation per Measure group</caption>
          <thead>
            <tr>
              <th scope="col">Group</th>
              <th scope="col">Comparable baseline</th>
              <th scope="col">Experiment instrumentation</th>
            </tr>
          </thead>
          <tbody>
            {data.groups.map((g) => (
              <tr key={g.group}>
                <th scope="row" className="diag-table__rowhead">
                  {g.label}
                </th>
                <td>{g.baselineAvailable ? 'Available' : 'Not available'}</td>
                <td>{g.unknownForLackOfInstrumentation ? 'Unknown: not recorded or not configured' : 'Recorded'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {missing.length > 0 && (
          <p className="diag-section__body" role="note">
            Unknown for lack of instrumentation: {missing.map((g) => g.label).join(', ')}.
          </p>
        )}
      </section>

      <p className="diag-section__body" role="note">
        {data.statement}
      </p>
    </>
  );
}
