/**
 * Generic Rovo prompt for preparing a "Discussion signals" CSV (flow-experiment-support
 * R22.22). The repository is public: only the placeholders {sprintName} and
 * {teamName} appear here, never a real team, board or Sprint name.
 */
export const ROVO_PROMPT_TEMPLATE = `Prepare a "Discussion signals" CSV to support a Delivery Diagnostic session for {sprintName} with the {teamName} team.

Goal
Identify factual patterns in {sprintName} ticket data that may be useful for the team to investigate when discussing why work did not reach Done. The signals are prompts for discussion, not conclusions about causes.

Sources and scope
- Use only the ticket data and documentation I provide or explicitly authorise.
- Include tickets the supplied data shows as belonging to {sprintName} that did not reach the supplied definition of "Done".
- Use the available sprint membership, status, estimate, dependency, comment and history fields as evidence. Do not assume a field exists if it is not supplied.
- If sprint membership, "Done" or the sprint time period is unclear, do not silently choose a definition. Flag the ambiguity in the "Uncertainty or data gap" column.
- Do not fill data gaps with guesses or outside information.

Analysis instructions
- Look for factual signals that may merit discussion, such as carryover, recorded unresolved dependencies, late status changes, missing estimates, or other observable patterns in the supplied data.
- Include a signal only when specific supplied data supports it. Keep observations separate from interpretations.
- Phrase each discussion question as a neutral question for the team. Do not state or imply that a signal caused work not to reach Done.
- Do not assign blame, assess individual performance or make personal judgements.
- Do not include any person's name, username, email address or account ID in any column. Refer to roles only if essential (for example "the tester").
- Flag missing, inconsistent or ambiguous data, including uncertainty about status definitions, sprint history and timestamps.

Signal category
Use exactly one of these values per row:
Carryover; Recorded blocker or dependency; Impediment flagging; Scope added mid-sprint; Scope removed mid-sprint; Stalled in status; Late start; Unstarted work; Status reset or rapid transitions; Work split or cloning; Cancellation; Estimate change or missing estimate; Done definition or board mapping; Testing deferred or queued; Other.

Output format
Return only a valid CSV file named "Discussion signals.csv", UTF-8, comma-separated, with this exact header row and column order:
"Ticket key","Signal category","Factual observation","Discussion question","Evidence fields or values","Uncertainty or data gap"
- One row per ticket and signal combination.
- Quote every field with double quotes; escape a double quote inside a field by doubling it.
- Write dates as YYYY-MM-DD and times as YYYY-MM-DDTHH:MM:SSZ (UTC).
- Do not start any field with =, +, - or @.
- Keep wording concise. Leave a field blank rather than inventing information.
- If no supported signals are found, return only the header row and say so in your reply, not in the file.`;

/** Prompt for an active Sprint (R22.34). Same structure, columns and rules. */
export const ROVO_MID_SPRINT_PROMPT_TEMPLATE = `Prepare a "Discussion signals" CSV to support a mid-Sprint check for {sprintName} with the {teamName} team, while the Sprint is still active.

Goal
Identify factual patterns in {sprintName} ticket data, part-way through the Sprint, that may be useful for the team to review while there is still time to act. The signals are prompts for discussion, not predictions or conclusions.

Sources and scope
- Use only the ticket data and documentation I provide or explicitly authorise.
- Include tickets the supplied data shows as belonging to {sprintName} that have not yet reached the supplied definition of "Done", as of the time the data was taken. State that as-of time (YYYY-MM-DDTHH:MM:SSZ, UTC) in the "Evidence fields or values" column.
- Use the available sprint membership, status, estimate, dependency, comment and history fields as evidence. Do not assume a field exists if it is not supplied.
- If sprint membership, "Done" or the sprint time period is unclear, do not silently choose a definition. Flag the ambiguity in the "Uncertainty or data gap" column.
- Do not fill data gaps with guesses or outside information.

Analysis instructions
- Look for factual signals that may merit discussion, such as carryover, recorded unresolved dependencies, late status changes, missing estimates, or other observable patterns in the supplied data.
- Include a signal only when specific supplied data supports it. Keep observations separate from interpretations.
- Phrase each discussion question as a neutral question for the team. Do not state or imply a cause, and do not suggest an outcome for the ticket.
- Do not predict whether a ticket will reach Done.
- Do not assign blame, assess individual performance or make personal judgements.
- Do not include any person's name, username, email address or account ID in any column. Refer to roles only if essential (for example "the tester").
- Flag missing, inconsistent or ambiguous data, including uncertainty about status definitions, sprint history and timestamps.

Signal category
Use exactly one of these values per row:
Carryover; Recorded blocker or dependency; Impediment flagging; Scope added mid-sprint; Scope removed mid-sprint; Stalled in status; Late start; Unstarted work; Status reset or rapid transitions; Work split or cloning; Cancellation; Estimate change or missing estimate; Done definition or board mapping; Testing deferred or queued; Other.

Output format
Return only a valid CSV file named "Discussion signals.csv", UTF-8, comma-separated, with this exact header row and column order:
"Ticket key","Signal category","Factual observation","Discussion question","Evidence fields or values","Uncertainty or data gap"
- One row per ticket and signal combination.
- Quote every field with double quotes; escape a double quote inside a field by doubling it.
- Write dates as YYYY-MM-DD and times as YYYY-MM-DDTHH:MM:SSZ (UTC).
- Do not start any field with =, +, - or @.
- Keep wording concise. Leave a field blank rather than inventing information.
- If no supported signals are found, return only the header row and say so in your reply, not in the file.`;

export type RovoPromptVariant = 'mid-sprint' | 'retrospective';

/**
 * Fills both placeholders in one pass, so a value that itself contains a
 * placeholder or a `$` is inserted literally.
 */
export function buildRovoPrompt(
  values: { sprintName: string; teamName: string; asOf?: string },
  variant: RovoPromptVariant = 'retrospective',
): string {
  const template = variant === 'mid-sprint' ? ROVO_MID_SPRINT_PROMPT_TEMPLATE : ROVO_PROMPT_TEMPLATE;
  const filled = template.replace(
    /\{(sprintName|teamName)\}/g,
    (_match, key: 'sprintName' | 'teamName') => values[key],
  );
  if (!values.asOf) return filled;
  // The as-of line closes the "Sources and scope" list, before the analysis rules.
  const line = `- Use the state of the tickets as at ${values.asOf} (business time) and ignore later changes.`;
  const marker = '\nAnalysis instructions';
  const at = filled.indexOf(marker);
  return at === -1 ? `${filled}\n${line}` : `${filled.slice(0, at)}\n${line}${filled.slice(at)}`;
}
