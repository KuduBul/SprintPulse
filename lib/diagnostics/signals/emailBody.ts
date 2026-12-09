/**
 * Pure builder for the "Copy as email" action (flow-experiment-support R22.35 to R22.43).
 *
 * Runs in the browser on rows already parsed from the file. It performs no I/O,
 * keeps nothing between calls and returns strings only; the page writes them to
 * the user's clipboard and nowhere else. The HTML uses inline styles only
 * (Outlook ignores <style> and classes), no images and no scripts, and every
 * piece of file text is escaped. The HTML is never rendered into the page.
 */
import { SIGNAL_CATEGORIES, TICKET_KEY_PATTERN, type SignalCategory } from './categories';
import type { SignalRow } from './parseSignalsCsv';

export interface EmailInput {
  /** The rows to include: the CURRENT filter and search selection. */
  rows: readonly SignalRow[];
  sprintName: string;
  /** YYYY-MM-DD. */
  date: string;
  /** Jira link for a ticket key, or null. Only valid https links are used. */
  resolveHref: (ticketKey: string) => string | null;
}

export interface EmailContent {
  subject: string;
  html: string;
  text: string;
}

export const EMAIL_INTRO =
  'These are prompts for discussion, not conclusions. They were generated from Jira data.';

export const EMPTY_SELECTION_TEXT = 'No signals match the current selection.';

const COLUMNS = ['Ticket', 'Factual observation', 'Discussion question', 'Evidence', 'Data gap'] as const;

const FONT = "font-family:'Segoe UI',Arial,sans-serif;";
const CELL = `${FONT}font-size:13px;border:1px solid #888888;padding:6px 8px;vertical-align:top;text-align:left;white-space:pre-wrap;`;

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** A link is used only when it is a parseable https URL. Returns the normalised href. */
export function safeHttpsHref(href: string | null): string | null {
  if (!href) return null;
  try {
    const url = new URL(href);
    return url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

function singleLine(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

export function buildEmailSubject(sprintName: string, date: string): string {
  return `Discussion signals — ${singleLine(sprintName)} — ${date}`;
}

interface Group {
  category: SignalCategory;
  rows: SignalRow[];
}

export function groupByCategory(rows: readonly SignalRow[]): Group[] {
  return SIGNAL_CATEGORIES.map((category) => ({
    category,
    rows: rows.filter((r) => r.category === category),
  })).filter((g) => g.rows.length > 0);
}

function hrefFor(row: SignalRow, input: EmailInput): string | null {
  // Same rule as the page: a link only for a valid key with a valid https link.
  if (!TICKET_KEY_PATTERN.test(row.ticketKey)) return null;
  return safeHttpsHref(input.resolveHref(row.ticketKey));
}

function ticketCellHtml(row: SignalRow, href: string | null): string {
  const label = escapeHtml(row.ticketKey === '' ? '(no ticket key)' : row.ticketKey);
  return href ? `<a href="${escapeHtml(href)}" style="color:#0b57d0;">${label}</a>` : label;
}

export function buildEmail(input: EmailInput): EmailContent {
  const subject = buildEmailSubject(input.sprintName, input.date);
  const groups = groupByCategory(input.rows);
  const sprint = singleLine(input.sprintName);
  const footer = `Prepared with SprintPulse for ${sprint}.`;

  // --- HTML --------------------------------------------------------------
  const body: string[] = [];
  body.push(`<p style="${FONT}font-size:14px;margin:0 0 12px 0;">${escapeHtml(EMAIL_INTRO)}</p>`);
  if (groups.length === 0) {
    body.push(`<p style="${FONT}font-size:14px;margin:0 0 12px 0;">${escapeHtml(EMPTY_SELECTION_TEXT)}</p>`);
  }
  for (const g of groups) {
    body.push(
      `<h3 style="${FONT}font-size:16px;margin:16px 0 6px 0;">${escapeHtml(g.category)} (${g.rows.length})</h3>`,
    );
    const head = COLUMNS.map(
      (c) => `<th style="${CELL}background-color:#f0f0f0;font-weight:bold;">${escapeHtml(c)}</th>`,
    ).join('');
    const trs = g.rows
      .map((r) => {
        const cells = [
          ticketCellHtml(r, hrefFor(r, input)),
          escapeHtml(r.observation),
          escapeHtml(r.question),
          escapeHtml(r.evidence),
          escapeHtml(r.gap),
        ];
        return `<tr>${cells.map((c) => `<td style="${CELL}">${c}</td>`).join('')}</tr>`;
      })
      .join('');
    body.push(
      `<table cellpadding="6" cellspacing="0" border="1" style="border-collapse:collapse;border:1px solid #888888;width:100%;"><thead><tr>${head}</tr></thead><tbody>${trs}</tbody></table>`,
    );
  }
  body.push(`<p style="${FONT}font-size:12px;color:#555555;margin:16px 0 0 0;">${escapeHtml(footer)}</p>`);
  const html = `<div style="${FONT}font-size:14px;color:#222222;">${body.join('')}</div>`;

  // --- Plain text --------------------------------------------------------
  const lines: string[] = [EMAIL_INTRO, ''];
  if (groups.length === 0) lines.push(EMPTY_SELECTION_TEXT, '');
  for (const g of groups) {
    const heading = `${g.category} (${g.rows.length})`;
    lines.push(heading, '='.repeat(heading.length), '');
    for (const r of g.rows) {
      const href = hrefFor(r, input);
      const key = r.ticketKey === '' ? '(no ticket key)' : r.ticketKey;
      lines.push(
        `Ticket: ${href ? `${key} (${href})` : key}`,
        `Factual observation: ${r.observation}`,
        `Discussion question: ${r.question}`,
        `Evidence: ${r.evidence}`,
        `Data gap: ${r.gap}`,
        '',
      );
    }
  }
  lines.push('--', footer);
  return { subject, html, text: lines.join('\n') };
}
