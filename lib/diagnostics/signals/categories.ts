/**
 * Fixed signal categories for the "Discussion signals" CSV (flow-experiment-support
 * R22.12), their display order, and the category→measure map used for drill-down.
 * Pure data, no I/O.
 */

/** The fixed list, in display order. "Other" is last. */
export const SIGNAL_CATEGORIES = [
  'Carryover',
  'Recorded blocker or dependency',
  'Impediment flagging',
  'Scope added mid-sprint',
  'Scope removed mid-sprint',
  'Stalled in status',
  'Late start',
  'Unstarted work',
  'Status reset or rapid transitions',
  'Work split or cloning',
  'Cancellation',
  'Estimate change or missing estimate',
  'Done definition or board mapping',
  'Testing deferred or queued',
  'Other',
] as const;

export type SignalCategory = (typeof SIGNAL_CATEGORIES)[number];

const BY_LOWER: ReadonlyMap<string, SignalCategory> = new Map(
  SIGNAL_CATEGORIES.map((c) => [c.toLowerCase(), c] as const),
);

/** Matches a raw value to the fixed list (trimmed, case-insensitive), or null. */
export function matchCategory(raw: string): SignalCategory | null {
  return BY_LOWER.get(raw.trim().toLowerCase()) ?? null;
}

/** Related Measure id on the Snapshot detail page, or null when there is none. */
export const CATEGORY_MEASURE: Readonly<Record<SignalCategory, string | null>> = {
  Carryover: 'carry_over_rate',
  'Recorded blocker or dependency': 'blocking_incidence_per_10',
  'Impediment flagging': 'blocking_incidence_per_10',
  'Scope added mid-sprint': 'scope_added_count',
  'Scope removed mid-sprint': 'scope_removed_count',
  'Stalled in status': 'status_age',
  'Late start': 'item_age',
  'Unstarted work': 'never_started_share',
  'Status reset or rapid transitions': 'backward_transitions',
  'Work split or cloning': null,
  Cancellation: 'cancelled_count',
  'Estimate change or missing estimate': null,
  'Done definition or board mapping': null,
  'Testing deferred or queued': 'time_in_testing',
  Other: null,
};

/** Jira issue key shape; only a matching key is ever linked. */
export const TICKET_KEY_PATTERN = /^[A-Z][A-Z0-9_]*-\d+$/;

export interface TextPart {
  text: string;
  /** Set when the part is a ticket key found inside free text. */
  key?: string;
}

/**
 * Splits free text into plain parts and ticket keys (`ABC-123`). Used to link
 * keys inside the summary Evidence text. Pure; the parts joined give back the
 * input, so no text is lost or altered.
 */
export function splitByTicketKeys(text: string): TextPart[] {
  // A capture group makes split() keep the matches, at odd indexes.
  return text
    .split(/(\b[A-Z][A-Z0-9_]*-\d+\b)/)
    .flatMap((part, index): TextPart[] =>
      part === '' ? [] : index % 2 === 1 ? [{ text: part, key: part }] : [{ text: part }],
    );
}
