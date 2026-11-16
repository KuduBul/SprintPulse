'use client';

/**
 * Minimal mapping step for the Delivery Diagnostics Evidence_View (task 16.4).
 *
 * This is the MINIMAL mapping screen only. It reads the computed default
 * mapping proposal for a Connection_Scope, shows the proposed status → set
 * assignment keyed by source status ID (with the status name as context), and
 * saves it UNCHANGED as Team_Configuration version 1. The rich editor — set
 * selectors, Stage ranks, timezone/holiday/threshold editing and field-level
 * errors — is Milestone 3 / task 21.1; this screen only turns the proposal into
 * a first version so the Facilitator can get to a refresh.
 *
 * Save-as-v1 flow (R6.7, R6.3):
 * - The proposal is computed and NOT persisted by
 *   `GET .../mapping-proposal` (`MappingProposal`).
 * - On Save we POST `.../configuration` with `{ baseVersion: 0, config }`,
 *   where `config` is the minimal Team_Configuration the proposal maps to:
 *   `scopeId`, the grouped `sets` from the proposal and its `stageRanks`. Every
 *   other field is filled by the server's `withDefaults` (R6.3), so this
 *   minimal screen never has to send timezone/holidays/thresholds.
 * - `baseVersion: 0` means "there is no prior version"; a successful save
 *   creates version 1 (R6.4).
 *
 * Concurrency (R6.11): if someone else saved version 1 first, the service
 * throws `ConfigConflictError`, the route returns 409 CONFIG_CONFLICT with
 * `details.currentVersion`, and this screen shows the conflict and the current
 * version instead of overwriting. Once a configuration already exists, the
 * screen reports it (the minimal step does not re-save over an existing one).
 *
 * Accessibility (R29.1): the proposal is a captioned table with text set
 * labels (colour is never the only signal); Save is a keyboard-operable
 * `<button>`; a polite live region announces the save outcome, the conflict and
 * any source-unreachable failure as text; a source-unreachable banner offers a
 * retry (R6.13).
 *
 * API routes called:
 * - GET  /api/diagnostics/connection-scopes/{id}/mapping-proposal  (MappingProposal)
 * - GET  /api/diagnostics/connection-scopes/{id}/configuration     (current version, may 404)
 * - POST /api/diagnostics/connection-scopes/{id}/configuration     ({ baseVersion, config })
 */
import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useApi } from '@/lib/hooks/useApi';
import type {
  MappingProposal,
  ProposedStatus,
  TeamConfigurationDTO,
} from '@/lib/services';

export interface MappingProposalViewProps {
  scopeId: string;
}

/** Human-readable set names for the three sets the proposal can assign. */
const SET_LABEL: Record<ProposedStatus['proposedSet'], string> = {
  not_started: 'Not started',
  active: 'Active',
  terminal: 'Terminal',
};

/** Source category text shown as context next to each status. */
const CATEGORY_LABEL: Record<ProposedStatus['category'], string> = {
  todo: 'To do',
  in_progress: 'In progress',
  done: 'Done',
};

export function MappingProposalView({ scopeId }: MappingProposalViewProps) {
  const { get, post } = useApi();

  const [proposal, setProposal] = useState<MappingProposal | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  /** The already-saved current configuration, if one exists. */
  const [current, setCurrent] = useState<TeamConfigurationDTO | null>(null);

  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  /** Set to the current version when a concurrent save wins (R6.11). */
  const [conflictVersion, setConflictVersion] = useState<number | null>(null);

  const fetchProposal = useCallback(async () => {
    setLoading(true);
    setError(null);
    setConflictVersion(null);
    // Read any existing configuration first. A 404 just means "none yet", which
    // is the normal state before the first save; only a real error surfaces.
    const existing = await get<TeamConfigurationDTO>(
      `/api/diagnostics/connection-scopes/${scopeId}/configuration`,
    );
    if (existing.data) {
      setCurrent(existing.data);
    } else {
      setCurrent(null);
    }

    const res = await get<MappingProposal>(
      `/api/diagnostics/connection-scopes/${scopeId}/mapping-proposal`,
    );
    if (res.error) {
      setError(res.error.message || 'Failed to load the mapping proposal');
    } else if (res.data) {
      setProposal(res.data);
    }
    setLoading(false);
  }, [get, scopeId]);

  useEffect(() => {
    fetchProposal();
  }, [fetchProposal]);

  async function handleSave() {
    if (!proposal) return;
    setSaving(true);
    setConflictVersion(null);
    setStatus('Saving the proposed mapping as version 1…');

    // The minimal Team_Configuration the proposal maps to. scopeId plus the
    // grouped sets and Stage ranks is enough; the server fills every other
    // field with its R6.3 default via `withDefaults`.
    const config = {
      scopeId: proposal.scopeId,
      sets: proposal.sets,
      stageRanks: proposal.stageRanks,
    };

    const res = await post<TeamConfigurationDTO>(
      `/api/diagnostics/connection-scopes/${scopeId}/configuration`,
      { baseVersion: 0, config },
    );

    if (res.status === 409 && res.error?.code === 'CONFIG_CONFLICT') {
      const details = res.error.details as { currentVersion?: number } | undefined;
      const version = details?.currentVersion ?? null;
      setConflictVersion(version);
      setStatus(
        `This mapping was already saved by another change. The current version is ${
          version ?? 'unknown'
        }. Reload to see it before saving again.`,
      );
      setSaving(false);
      return;
    }

    if (res.error) {
      setStatus(`Save failed: ${res.error.message}`);
      setError(res.error.message || 'Save failed');
    } else if (res.data) {
      setCurrent(res.data);
      setStatus(`Saved as version ${res.data.version}.`);
    }
    setSaving(false);
  }

  if (loading) {
    return (
      <section className="diag-section" aria-label="Loading mapping">
        <p className="diag-section__body">Loading the mapping proposal…</p>
      </section>
    );
  }

  if (error && !proposal) {
    return (
      <section className="diag-section" aria-label="Mapping error">
        {/* Source-unreachable banner with retry (R6.13). */}
        <p role="alert" className="diag-alert diag-alert--error">
          {error}
        </p>
        <div className="diag-card__actions">
          <button type="button" className="diag-btn" onClick={fetchProposal}>
            Retry
          </button>
          <Link href={`/admin/diagnostics/scopes/${scopeId}`} className="diag-btn">
            Back to scope
          </Link>
        </div>
      </section>
    );
  }

  const alreadySaved = current !== null;

  return (
    <section className="diag-section" aria-labelledby="diag-mapping-heading">
      <div className="diag-section__header-row">
        <h2 id="diag-mapping-heading" className="diag-section__heading">
          Mapping
        </h2>
        <Link href={`/admin/diagnostics/scopes/${scopeId}`} className="diag-btn">
          Back to scope
        </Link>
      </div>

      <p className="diag-section__body">
        This is the default mapping proposed from the source status categories.
        Each source status is keyed by its ID, with its name shown as context.
        Saving records it as configuration version 1. The full mapping editor —
        where you can change sets, Stage ranks, timezone, holidays and
        thresholds — arrives later; this step only creates a first version so you
        can run a refresh.
      </p>

      {alreadySaved && current && (
        <p className="diag-alert diag-alert--warning">
          A configuration already exists for this scope (current version{' '}
          {current.version}). This minimal step does not overwrite it. The full
          editor will let you make a new version.
        </p>
      )}

      {conflictVersion !== null && (
        <p role="alert" className="diag-alert diag-alert--error">
          This mapping was saved by another change first. The current version is{' '}
          {conflictVersion}. Reload the page to see it before saving again.
        </p>
      )}

      {/* Polite live region for the save outcome. */}
      <p className="diag-sr-live" role="status" aria-live="polite">
        {status}
      </p>

      {proposal && proposal.statuses.length > 0 ? (
        <div className="diag-table-wrap">
          <table className="diag-table" aria-describedby="diag-mapping-caption">
            <caption id="diag-mapping-caption" className="diag-table__caption">
              Proposed status to set mapping
            </caption>
            <thead>
              <tr>
                <th scope="col">Status</th>
                <th scope="col">Status ID</th>
                <th scope="col">Source category</th>
                <th scope="col">Proposed set</th>
              </tr>
            </thead>
            <tbody>
              {proposal.statuses.map((s) => (
                <tr key={s.statusId}>
                  <td className="diag-table__rowhead">{s.name}</td>
                  <td>
                    <code className="diag-code">{s.statusId}</code>
                  </td>
                  <td className="diag-table__reason">{CATEGORY_LABEL[s.category]}</td>
                  <td>
                    <span
                      className={`diag-support diag-set diag-set--${s.proposedSet}`}
                    >
                      {SET_LABEL[s.proposedSet]}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="diag-section__body">
          The proposal returned no source statuses to map.
        </p>
      )}

      <div className="diag-card__actions">
        <button
          type="button"
          className="diag-btn diag-btn--primary"
          onClick={handleSave}
          disabled={saving || !proposal || proposal.statuses.length === 0 || alreadySaved}
        >
          {saving ? 'Saving…' : 'Save as version 1'}
        </button>
        <Link href={`/admin/diagnostics/scopes/${scopeId}`} className="diag-btn">
          Go to iterations
        </Link>
      </div>
    </section>
  );
}
