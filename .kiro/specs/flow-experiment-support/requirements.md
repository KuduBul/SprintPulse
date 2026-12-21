# Requirements Document

## Introduction

Flow Experiment Support extends the Jira Evidence Engine (spec `jira-evidence-engine`) so that a Facilitator can run and review a time-boxed process experiment on any board they can connect, for example a three-Sprint Scrumban trial that changes how a team pulls work, limits work in progress, makes blocked work visible and separates planned work from operational demand. The goal is to answer one question with evidence: does the team get more of what it commits to into Done within a Sprint, and what changed in flow when it did?

The base engine already produces one immutable Evidence_Snapshot per Iteration with status age, carry-over, blocking, rework and never-started results. It is deliberately a single-Iteration, evidence-only tool. This spec adds three things the experiment needs:

1. Measures the base engine does not compute: throughput of delivery items, Done versus Cancelled, commitment completion, scope churn, WIP, item age, cycle time and lead time, demand mix, blocker category, readiness at commitment, testing runway and clone detection.
2. Honest handling of missing instrumentation: blocking, classification and readiness are often not recorded before an experiment starts. They must read as "not recorded", never as zero, so that a baseline is not mistaken for a better or worse result.
3. A comparison layer: an Experiment record that groups Iterations into a baseline period and an experiment period, a backfill of past closed Iterations using the same definitions, a Comparison_View, an instrumentation coverage panel and an export.

Principles inherited from the base spec and kept here:

- Evidence, not verdict. The Comparison_View states differences in words such as "higher" and "lower". It never states "improved", "worsened", "better", "worse" or "significant", and it never ranks.
- No individual ranking or scoring. Assignee is never a grouping, breakdown or comparison dimension.
- Missing or partial evidence yields "unknown", never zero or false.
- Every Measure exposes its definition version, sample size, Confidence and Quality_State.
- The domain model stays connector-neutral. Jira terms stay inside the Jira_Adapter.

Out of scope: cause classification, forecasting and Monte Carlo simulation, statistical significance testing, write-back to Jira, automatic workflow or field configuration in Jira, reading comment text, and a per-individual view of any kind. Expected resolution dates and dependency references remain in Jira and are not read.

Dependencies: this spec requires Milestone 1 and Milestone 2 of `jira-evidence-engine` (implemented). It reuses that spec's Team_Configuration versioning, Extraction_Job_Runner, Rate_Limiter, Evidence_Snapshot publication, Quality_Assessor and Evidence_View. The status-mapping editor in base task 21.1 is helpful but not required: this spec adds its own Definitions screen for the new configuration fields.

Delivery note: the work is split so that the baseline-critical measures (Milestones A and B) can be finished before the first experiment Sprint begins. The baseline must be captured with the same definitions used during the experiment.

## Glossary

Terms defined in the base spec (Facilitator, Connection, Scope, Connection_Scope, Iteration, Work_Item, Iteration_Member, Stage, Flow_Event, Team_Configuration, Evidence_Snapshot, Measure, Confidence, Quality_State, Quality_Issue, Working_Day, As_Of_Time, Threshold) keep their meaning. Additional terms:

- **Flow_Experiment**: A named, facilitator-owned record attached to one Connection_Scope that groups Iterations into a baseline period and an experiment period.
- **Experiment_Period**: One of `baseline` or `experiment`, assigned per Iteration within a Flow_Experiment.
- **Item_Population**: The Iteration_Members that count toward the new Measures, after applying the Team_Configuration delivery-item rules (Requirement 2).
- **Delivery_Item_Type**: A source work type name configured as counting toward throughput and flow Measures (for example Story, Task, Bug).
- **Committed_Items**: Item_Population members whose Iteration membership was open at the Iteration start instant.
- **Done_Item**: An Item_Population member that entered a terminal Stage that is not in the cancelled status set at some instant after the Iteration start and up to the As_Of_Time, and is in that Stage and still an Iteration_Member at the As_Of_Time.
- **Cancelled_Item**: An Item_Population member that entered a status in the cancelled status set after the Iteration start and up to the As_Of_Time.
- **Backlog_Status_Set**: The Team_Configuration list `backlogStatusIds` of status IDs that mean a Work_Item has not yet started. A Work_Item is "started" when it is in any status outside this set.
- **Started_Instant**: The first instant a Work_Item was in a status that is not in the Backlog_Status_Set; for a Work_Item created directly in such a status, its creation instant. The clock for item age, cycle time and WIP runs from the Started_Instant until the Work_Item reaches Done and includes time spent blocked or waiting.
- **Demand_Class**: One of `PLANNED`, `BAU`, `INCIDENT`, `EXPEDITE` or `UNCLASSIFIED`.
- **Blocker_Category**: A Team_Configuration-defined enum code (default set: external vendor, integration or data, business decision, environment, internal capacity, other) attached to a blocking incident.
- **Blocking_Signal**: A per-Snapshot state, `recorded` or `absent`, stating whether the source contains any evidence that blocking is being recorded (Requirement 7).
- **Measure_Set_Version**: An integer identifying the set and definitions of Measures an Evidence_Snapshot was built with. Existing Milestone 1 Snapshots have version 1; Snapshots built under this spec have version 2 or higher.
- **Definition_Hash**: A hash of the Team_Configuration fields that change what a definition-sensitive Measure means (Requirement 14).
- **Comparison_View**: The screen and API that show per-Iteration Measures side by side for the baseline and experiment periods.
- **Backfill_Run**: A persisted, resumable request to build Evidence_Snapshots for an ordered list of past Iterations with the current definitions.
- **Coverage_Panel**: The panel that reports how completely the experiment instrumentation (blocker category, demand class, readiness) is being recorded.
- **Discussion_Signals_Page**: The primary page of an experiment. It opens a CSV prepared outside SprintPulse and shows it beside the Sprint's Snapshot, in the browser only (Requirement 22).
- **Rovo_Prompt**: The generic prompt text the Facilitator copies into Atlassian Rovo to prepare the Discussion signals CSV. It holds only the placeholders `{sprintName}` and `{teamName}`.

## Requirements

### Requirement 1: Board-agnostic experiments and feature gating

**User Story:** As a Facilitator, I want to run an experiment on whichever board I choose, so that the tool works for any team I support.

#### Acceptance Criteria

1. THE Flow_Experiment feature SHALL be available only when the Diagnostics_Flag is exactly `"true"` and the server environment variable `DIAGNOSTICS_EXPERIMENTS_ENABLED` is exactly `"true"`. WHEN either is not exactly `"true"`, every experiment route SHALL return the generic not-found response before authentication, validation or database access, and no experiment navigation entry SHALL render.
2. THE Evidence_Engine SHALL NOT contain any board ID, project key, team name, vendor name or Sprint name in source code, configuration defaults, fixtures or documentation. A Flow_Experiment SHALL attach to a Connection_Scope chosen by the Facilitator.
3. WHEN a Facilitator creates a Flow_Experiment, THE Evidence_View SHALL list every Connection_Scope the Facilitator owns, and SHALL offer a link to the existing flow for linking another board visible to the Connection, so that any board the Connection can read can be analysed.
4. THE Evidence_Engine SHALL scope every experiment record by Tenant_Key. A request for another tenant's experiment, backfill or comparison SHALL return the same not-found response as a missing record and SHALL write nothing.
5. THE new database objects SHALL be additive only: no existing table, column, index or trigger SHALL be altered or dropped.

### Requirement 2: Item population and delivery-item definition

**User Story:** As a Facilitator, I want throughput and flow measured on delivery items only, so that parent Features and other containers do not distort the numbers.

#### Acceptance Criteria

1. THE Team_Configuration SHALL accept optional `deliveryItemTypes` (a list of source work type names) and `excludedItemTypes` (a list of names), each at most 20 entries of at most 100 characters, and a boolean `excludeClonedItems` (default false).
2. WHEN `deliveryItemTypes` is non-empty, THE Calculator SHALL include in the Item_Population only Iteration_Members whose type name equals an entry (case-sensitive exact match) and does not equal an `excludedItemTypes` entry. WHEN `deliveryItemTypes` is empty, THE Calculator SHALL include every Iteration_Member that is not in `excludedItemTypes`. WHEN `excludeClonedItems` is true, THE Calculator SHALL also exclude Work_Items flagged as clones (Requirement 12).
3. THE Calculator SHALL record on each Measure it computes under this spec the Item_Population size, the number of Iteration_Members excluded by type, and the number excluded as clones. Work_Items outside the Item_Population SHALL remain in the Evidence_Snapshot and in every Measure of Measure_Set_Version 1.
4. THE Normalizer SHALL retain the type name on every Work_Item. IF a Work_Item has no type name, THEN THE Calculator SHALL treat the Work_Item as outside the Item_Population when `deliveryItemTypes` is non-empty and SHALL count it in the Quality_Issue `ITEM_TYPE_MISSING` with the affected count.
5. THE Evidence_View SHALL show, on every Snapshot that uses an Item_Population rule, the rule in words and the counts from criterion 3.
6. FOR ALL Item_Populations, the Item_Population SHALL be a subset of the Iteration_Members, and size plus excluded-by-type plus excluded-as-clones SHALL equal the number of Iteration_Members (invariant property).

### Requirement 3: Done, Cancelled and commitment completion

**User Story:** As a Facilitator, I want Done and Cancelled counted separately and the share of the Sprint commitment that reached Done, so that completion reflects what the team actually delivered.

#### Acceptance Criteria

1. THE Calculator SHALL compute `done_count` (type `count`, unit "Work_Items") as the number of Done_Items and `cancelled_count` (type `count`, unit "Work_Items") as the number of Cancelled_Items. A Work_Item that is terminal at the Iteration start instant SHALL be neither. A Work_Item whose Stage at the As_Of_Time is terminal because its status is in the cancelled set SHALL never be a Done_Item.
2. THE Calculator SHALL compute `committed_count` (type `count`) as the number of Committed_Items and `commitment_completion_rate` (type `proportion`, unit "ratio (0 to 1)") with sample population Committed_Items, numerator the Committed_Items that are Done_Items, and denominator the number of Committed_Items. A Committed_Item that was removed from the Iteration before the As_Of_Time or was cancelled SHALL be counted in the denominator and not in the numerator.
3. WHEN Iteration membership history is not Full_History for a Work_Item, THE Calculator SHALL treat the Work_Item as `unknown` for `committed_count`, `done_count` and `commitment_completion_rate` and SHALL apply Base Requirement 22 criterion 2.
4. THE Calculator SHALL leave the Measure `completion_count` of Measure_Set_Version 1 unchanged and SHALL NOT compute it in Measure_Set_Version 2 Snapshots. THE Evidence_View SHALL show `done_count` and `cancelled_count` in its place and SHALL label Version 1 `completion_count` values on older Snapshots as "includes cancelled items".
5. THE Calculator SHALL provide on `done_count` an optional breakdown by type name (Requirement 13 criterion 1). The breakdown values SHALL sum to the `done_count` value (invariant property).
6. FOR ALL Iterations, every Item_Population member SHALL be exactly one of Done_Item, Cancelled_Item or neither, so that `done_count` plus `cancelled_count` plus the number of members that are neither equals the Item_Population size, and 0 ≤ numerator ≤ denominator for `commitment_completion_rate` (invariant property).

### Requirement 4: Scope churn

**User Story:** As a Facilitator, I want to see how much work was added or removed after the Sprint started, so that mid-Sprint change is visible next to completion.

#### Acceptance Criteria

1. THE Calculator SHALL compute `scope_added_count` as the number of Item_Population members added to the Iteration after the Iteration start instant and up to the As_Of_Time, and `scope_removed_count` as the number removed before the As_Of_Time (Base Requirement 8 criteria 5 and 6), each of type `count`.
2. THE Calculator SHALL compute `scope_added_share` (type `proportion`) with numerator `scope_added_count` and denominator the number of Item_Population members that were Iteration_Members at any instant up to the As_Of_Time, and `scope_removed_share` with numerator `scope_removed_count` and the same denominator.
3. WHEN ITERATION_HISTORY is unsupported or the history of a Work_Item is partial, THE Calculator SHALL record the Work_Item as `unknown` for these Measures. THE Evidence_Snapshot SHALL store per-Work_Item added-after-start and removed instants in the item results.
4. THE Calculator SHALL record `cancelled_count` of Requirement 3 as the measure of cancellation after start, and SHALL NOT include Cancelled_Items in `scope_removed_count` unless they were also removed from the Iteration.

### Requirement 5: Work in progress

**User Story:** As a Facilitator, I want to see how many items were in progress and how that changed through the Sprint, so that WIP limits can be tuned from evidence.

#### Acceptance Criteria

1. THE Calculator SHALL compute `wip_count` (type `count`, unit "Work_Items") as the number of Item_Population members that are Iteration_Members at the As_Of_Time, are started (their status at the As_Of_Time is not in the Backlog_Status_Set) and are not in a terminal Stage at the As_Of_Time, with a breakdown by Stage name. Items waiting in a status such as dependency, discovery or ready count as WIP once they have left the Backlog_Status_Set.
2. THE Calculator SHALL compute `wip_series` (type `series`, unit "Work_Items") with one point per Working_Day boundary in the business timezone from the Iteration start to the As_Of_Time, each point holding the WIP count at the end of that Working_Day (or at the As_Of_Time for the last point). THE Calculator SHALL emit at most 62 points and SHALL record a Quality_Issue `SERIES_TRUNCATED` when it truncates.
3. WHEN Full_History is not available for a Work_Item, THE Calculator SHALL exclude it from every point and SHALL record the excluded-unknown count on the series.
4. FOR ALL Iterations, the last point of `wip_series` SHALL equal `wip_count` (invariant property).
5. WHEN `backlogStatusIds` is empty, THE Calculator SHALL record `wip_count` and `wip_series` as `unknown` with the UnknownReason `BACKLOG_NOT_CONFIGURED` and THE Evidence_View SHALL name the Definitions screen as the place to set it. THE Calculator SHALL NOT fall back to a Stage-based definition of started.

### Requirement 6: Item age, cycle time and lead time

**User Story:** As a Facilitator, I want to see how old unfinished items are and how long finished items took, so that flow can be compared across Sprints.

#### Acceptance Criteria

1. THE Team_Configuration SHALL accept optional `backlogStatusIds` (at most 200 status IDs, none of which may appear in the terminal or cancelled status sets). THE Calculator SHALL compute for each Item_Population member its Started_Instant from the status history, SHALL record `unknown` when the Started_Instant cannot be determined from Full_History, and SHALL record the Measures `item_age` and `cycle_time` as `unknown` with the UnknownReason `BACKLOG_NOT_CONFIGURED` when `backlogStatusIds` is empty. `lead_time` does not depend on the Started_Instant and is unaffected.
2. THE Calculator SHALL compute `item_age` (type `distribution`, unit "Working_Days") with sample population the Item_Population members started and not terminal at the As_Of_Time, each value the Working_Days from Started_Instant to the As_Of_Time.
3. THE Calculator SHALL compute `cycle_time` (type `distribution`, unit "Working_Days") with sample population the Done_Items, each value the Working_Days from Started_Instant to the instant the Work_Item last entered its terminal Stage. THE Calculator SHALL compute `lead_time` (type `distribution`, unit "Working_Days") with the same sample population, from the Work_Item creation instant to the same end instant.
4. THE Calculator SHALL report on each of these distributions the first quartile, median, third quartile and 85th percentile, all calculated by linear interpolation between closest ranks (consistent with Base Requirement 22 criterion 9), and the number of values.
5. A Work_Item that left its terminal Stage after entering it and is not terminal at the As_Of_Time SHALL be treated as unfinished for `item_age`. A Work_Item that returned to a Backlog status after starting and is in the Backlog_Status_Set at the As_Of_Time SHALL be treated as not started at the As_Of_Time (excluded from `item_age` and `wip_count`); if it later reaches Done, its `cycle_time` SHALL run from its first Started_Instant.
6. FOR ALL Work_Items in `cycle_time`, 0 ≤ cycle time ≤ lead time. FOR ALL distributions, first quartile ≤ median ≤ third quartile ≤ 85th percentile (invariant property).

### Requirement 7: Blocking-evidence sufficiency

**User Story:** As a Facilitator, I want blocking to read "not recorded" when a team has not been recording it, so that a baseline without blocker data is not mistaken for a Sprint without blockers.

#### Acceptance Criteria

1. THE Quality_Assessor SHALL assign each Evidence_Snapshot a Blocking_Signal. THE Blocking_Signal SHALL be `recorded` when at least one Iteration_Member has a blocking flag change inside the evidence window or entered a status in the configured blocked set inside the evidence window, or when the Iteration start instant is on or after the Team_Configuration `blockingRecordedSince` date (optional ISO date, business timezone). OTHERWISE it SHALL be `absent`.
2. WHEN the Blocking_Signal is `absent`, THE Calculator SHALL record `blocking_incidence_per_10` and every blocking-derived Measure of this spec as `unknown` with the UnknownReason `BLOCKING_SIGNAL_ABSENT`, SHALL set their Confidence to `unknown`, and THE Observation_Engine SHALL record the rules CURRENTLY_BLOCKED and REPEATEDLY_BLOCKED as `unknown` and emit no Observation for them.
3. WHEN the Blocking_Signal is `absent`, THE Quality_Assessor SHALL add the Quality_Issue `BLOCKING_SIGNAL_ABSENT` with severity `warning`, affected Capability BLOCKING_HISTORY, the affected Measures, and remediation text naming how to record blocking (flag the item or move it to a blocked status, or set `blockingRecordedSince`).
4. THE Evidence_View SHALL render an absent Blocking_Signal as "Blocking not recorded for this Sprint" and SHALL render a recorded signal with a count of incidents, including zero.
5. THE Evidence_Snapshot SHALL store the Blocking_Signal, and THE Comparison_View SHALL show it per Iteration (Requirement 17).
6. THE Calculator SHALL leave Milestone 1 Snapshots unchanged. THE Blocking_Signal SHALL be computed only for Measure_Set_Version 2 Snapshots.
7. FOR ALL Snapshots with an `absent` Blocking_Signal, no blocking Measure SHALL have a numeric value (invariant property).

### Requirement 8: Blocker category and blocked-time breakdown

**User Story:** As a Facilitator, I want blocked time split by blocker category, so that dependency waiting can be told apart from other causes.

#### Acceptance Criteria

1. THE Team_Configuration SHALL accept an optional `blockerCategory` object with a source (`field` with a source field name, or `label_prefix` with a prefix string of at most 50 characters), and a list of at most 12 categories, each with a code (`[A-Z_]{2,30}`), a display label of at most 60 characters, and a list of at most 10 match values.
2. WHEN the source is `field`, THE Jira_Adapter SHALL resolve the field by exact name, requiring exactly one match (as Base Requirement 7 criterion 5), SHALL include the resolved field ID in the changelog field list, and SHALL report the Capability BLOCKER_CATEGORY as `partial` or `unsupported` with a reason when it cannot resolve the field.
3. THE Calculator SHALL attach to each merged blocking incident the Blocker_Category in effect at the incident start instant, replayed from Flow_Events as of that instant, or `unknown` when field history is unavailable or no configured value matches.
4. THE Calculator SHALL compute `blocked_time_by_category` (type `count`, unit "Working_Days") whose value is the total Working_Days of blocking incidents and whose breakdown is by Blocker_Category code plus `UNCATEGORISED`. The breakdown SHALL sum to the value.
5. THE Calculator SHALL compute `blocker_category_coverage` (type `proportion`) with sample population the merged blocking incidents overlapping the evidence window, and numerator those with a known Blocker_Category. WHEN the Blocking_Signal is `absent`, the Measure SHALL be `unknown` with the reason `BLOCKING_SIGNAL_ABSENT`.
6. THE Observation_Engine SHALL expose the category code as an Observation attribute and SHALL NOT include any free text from the source field in an Observation or label (Base Requirement 25 criterion 3).

### Requirement 9: Demand classification and mix

**User Story:** As a Facilitator, I want work classified as planned, BAU, incident or expedite, so that the real capacity available for feature work is visible.

#### Acceptance Criteria

1. THE Team_Configuration SHALL accept an optional ordered list `demandClassification` of at most 30 rules, each with a Demand_Class and a match object with optional lists of type names, labels, components and priority names (each list at most 20 entries of at most 100 characters). A rule matches when every non-empty list contains at least one matching value (exact, case-sensitive). THE Calculator SHALL assign the Demand_Class of the first matching rule, or `UNCLASSIFIED` when no rule matches or the list is empty.
2. THE Jira_Adapter SHALL include labels, components and priority in the requested fields only when `demandClassification` is non-empty or `blockerCategory` uses `label_prefix`. THE Normalizer SHALL carry only the derived Demand_Class and Blocker inputs into the Evidence_Snapshot and SHALL NOT persist the raw label, component or priority values in Snapshot rows.
3. THE Calculator SHALL compute `demand_mix_items` (type `count`, unit "Work_Items") over the Item_Population Iteration_Members, with a breakdown by Demand_Class, and `demand_mix_done` over Done_Items with the same breakdown. Each breakdown SHALL sum to its value.
4. THE Calculator SHALL compute `classification_coverage` (type `proportion`) with sample population the Item_Population Iteration_Members and numerator those whose Demand_Class is not `UNCLASSIFIED`.
5. WHEN the labels, components or priority were not retrieved for the job that built the Snapshot, THE Calculator SHALL record the affected Measures as `unknown` with the UnknownReason `FIELD_NOT_RETRIEVED` and remediation text asking for a re-pull (Requirement 13 criterion 5).
6. FOR ALL Work_Items, classification SHALL be deterministic and independent of the order of Work_Items; changing the order of rules SHALL be the only way to change which rule wins (invariant property).

### Requirement 10: Readiness at commitment

**User Story:** As a Facilitator, I want to know how much of the Sprint commitment was ready when the Sprint started, so that readiness rules can be assessed.

#### Acceptance Criteria

1. THE Team_Configuration SHALL accept an optional `readiness` object with `readyStatusIds` (list of at most 200 status IDs) and `notReadyStatusIds` (list of at most 200 status IDs); a status ID SHALL NOT appear in both lists.
2. THE Calculator SHALL compute `ready_at_commitment_rate` (type `proportion`) with sample population the Committed_Items. A Committed_Item SHALL count in the numerator when its status at the Iteration start instant is in `readyStatusIds`, or when its Stage at that instant is active, testing or terminal. A Committed_Item SHALL count in the denominator only, and not the numerator, when its status at that instant is in `notReadyStatusIds`. A Committed_Item in any other status SHALL be `unknown`.
3. WHEN `readyStatusIds` is empty and `notReadyStatusIds` is empty, THE Calculator SHALL record `ready_at_commitment_rate` as `unknown` with the UnknownReason `READINESS_NOT_CONFIGURED`.
4. THE Evidence_View SHALL describe the measure in words ("share of committed items that were ready at Sprint start by the configured statuses") and SHALL NOT describe it as compliance with a Definition of Ready.

### Requirement 11: Testing runway and Sprint close timing

**User Story:** As a Facilitator, I want to see how much time testing had before the Sprint ended, so that late hand-offs into testing are visible.

#### Acceptance Criteria

1. THE Calculator SHALL compute `qa_runway` (type `distribution`, unit "Working_Days") with sample population the Item_Population members that entered a testing Stage after the Iteration start and up to the As_Of_Time, each value the Working_Days from the first such entry to the Iteration planned end, clipped at 0. THE distribution SHALL report the first quartile, median, third quartile and 85th percentile.
2. THE Calculator SHALL compute `late_to_testing_share` (type `proportion`) with the same sample population and numerator those whose first testing entry was within the last `qaRunway.lateWindowHours` calendar hours before the Iteration planned end or after it. THE Team_Configuration SHALL accept `qaRunway.lateWindowHours` as an integer from 1 to 336 with default 72.
3. A Work_Item that never entered a testing Stage SHALL NOT be in the sample population. WHEN no Stage is mapped as testing, THE Calculator SHALL record both Measures as `unknown` with the UnknownReason `TESTING_STAGE_NOT_MAPPED`.
4. THE Evidence_Snapshot SHALL store `closeLagHours` as the signed number of hours from the Iteration planned end to the Iteration_Completion_Time for a closed Iteration, or null otherwise, and THE Comparison_View SHALL show it per Iteration.

### Requirement 12: Bulk-clone detection

**User Story:** As a Facilitator, I want a warning when many items in a Sprint look like bulk clones, so that inflated rosters are not read as team performance.

#### Acceptance Criteria

1. THE Jira_Adapter SHALL request issue links only when `excludeClonedItems` is true or clone warnings are enabled (default enabled), SHALL map the source clone link type to the neutral link kind `cloned_from`, and SHALL pass only the link kind and direction (not the linked item key) to the Normalizer.
2. THE Normalizer SHALL set `isClone` on a Work_Item that has a `cloned_from` link in the cloned direction.
3. WHEN the number of Iteration_Members with `isClone` is at least `cloneWarning.minItems` (default 10) and at least `cloneWarning.minShare` (default 0.2) of the Iteration_Members, THE Quality_Assessor SHALL add the Quality_Issue `BULK_CLONED_ITEMS` with severity `warning`, the clone count and Iteration_Member count, and remediation text suggesting `excludeClonedItems`.
4. WHEN the links were not retrieved for the job, THE Quality_Assessor SHALL record clone detection as not performed through the Quality_Issue `CLONE_DETECTION_NOT_RUN` with severity `info`.
5. THE warning SHALL NOT change any Measure unless `excludeClonedItems` is true.

### Requirement 13: Measure model extensions and measure-set versioning

**User Story:** As a Facilitator, I want new measures to be clearly versioned and older snapshots to stay valid, so that history is never silently reinterpreted.

#### Acceptance Criteria

1. THE Measure type SHALL gain optional fields: `breakdown` (a list of key and value pairs, at most 30 keys, keys restricted to type names, Demand_Class codes, Blocker_Category codes and Stage names, never an assignee or account), `series` (a list of at most 62 points, each with an instant and a value), and `percentiles` (the 85th percentile alongside the existing quartiles). THE Measure `type` enum SHALL gain `series`. Existing Measures SHALL be unchanged.
2. THE Evidence_Snapshot SHALL store `measureSetVersion` and `definitionHash` (Requirement 14). Snapshots built before this spec SHALL be treated as `measureSetVersion` 1 with no `definitionHash`.
3. THE Idempotency_Hash of a refresh request SHALL include the Measure_Set_Version and the Definition_Hash, so that a refresh under new definitions creates a new revision and never alters a published Snapshot.
4. THE Evidence_Engine SHALL record, per Extraction_Job, the set of source fields that were requested, and SHALL use it to decide `FIELD_NOT_RETRIEVED` (Requirements 9, 10, 12).
5. THE Evidence_Engine SHALL support re-evaluating a published Snapshot from its stored Raw_Payloads without any source request (a restage) when the Raw_Payloads are within retention. A restage SHALL create a new revision under the current definitions. WHEN a required field was not retrieved or the payloads were purged, THE Evidence_View SHALL say that a re-pull is required.
6. THE Calculator SHALL apply Base Requirement 22 to every new Measure: sample size plus excluded-unknown count equals the sample population size, and a Measure with sample size 0 has value `unknown` and Confidence `unknown`.

### Requirement 14: Definition hash and comparability

**User Story:** As a Facilitator, I want the comparison to refuse to compare Sprints built with different definitions, so that a changed definition is never mistaken for a changed result.

#### Acceptance Criteria

1. THE Evidence_Engine SHALL compute the Definition_Hash as a SHA-256 hash of the canonical JSON of: the Measure_Set_Version, `deliveryItemTypes`, `excludedItemTypes`, `excludeClonedItems`, the status ID sets and Stage mapping with ranks, `backlogStatusIds`, `demandClassification`, `blockerCategory`, `readiness`, `qaRunway`, the business timezone, the holiday calendar and the working weekdays.
2. THE Comparison_View SHALL treat two Snapshots as comparable for a definition-sensitive Measure only when their Definition_Hash values are equal. WHEN they differ, THE Comparison_View SHALL show "Not comparable: definitions changed" for that Measure, SHALL show which configuration groups differ, and SHALL NOT compute a period summary or difference across them.
3. THE Comparison_View SHALL treat two Snapshots as not comparable for a threshold-dependent Measure (`ageing_wip_rate`, `testing_wait_rate`) when the Resolved_Thresholds differ, using the same rule as Base Requirement 28 criterion 12.
4. THE Evidence_View SHALL offer "Rebuild with current definitions" on a Snapshot with a different Definition_Hash from the current Team_Configuration; the action SHALL use the restage of Requirement 13 criterion 5 when possible and a re-pull otherwise.
5. FOR ALL pairs of Snapshots with equal Definition_Hash, the hash SHALL be independent of the order of list entries in configuration (invariant property).

### Requirement 15: Experiment record and period assignment

**User Story:** As a Facilitator, I want to record an experiment and say which Sprints are baseline and which are experiment, so that comparisons are unambiguous.

#### Acceptance Criteria

1. THE Evidence_Engine SHALL store a Flow_Experiment with name (1 to 120 characters), optional description (up to 2,000 characters), the Connection_Scope, status (`draft`, `running`, `completed` or `abandoned`), planned experiment Iteration count (1 to 12, default 3), creation and start timestamps, and soft deletion.
2. THE Evidence_Engine SHALL store the assignment of Iterations to periods as rows of Iteration source ID, Experiment_Period and order, unique per Flow_Experiment and Iteration. An Iteration SHALL belong to at most one period per Flow_Experiment.
3. WHEN a Facilitator assigns an Iteration to `baseline`, THE Evidence_Engine SHALL require the Iteration to be closed. WHEN assigning to `experiment`, it SHALL accept any state. THE Evidence_Engine SHALL require every baseline Iteration to start before every experiment Iteration, and SHALL reject the assignment with an error naming the violated rule otherwise.
4. THE Experiment name and description are Facilitator-authored text. THEY SHALL NOT appear in any Observation text, and the Evidence_View SHALL render them as plain text.
5. THE Evidence_Engine SHALL record DIAG_EXPERIMENT_CREATED, DIAG_EXPERIMENT_UPDATED, DIAG_EXPERIMENT_ITERATIONS_ASSIGNED and DIAG_EXPERIMENT_DELETED audit entries in the same transaction as the mutation, with metadata restricted to IDs, enums and counts.
6. WHEN a Facilitator changes an experiment's status, THE Evidence_Engine SHALL record the status and the timestamp, and SHALL NOT delete or alter any Evidence_Snapshot.
7. WHEN a Facilitator changes an experiment's status to `running`, THE Evidence_View SHALL offer, and never apply automatically, to set the Team_Configuration `blockingRecordedSince` date to the start date of the first experiment Iteration in the business timezone (editable before saving), with a plain-language explanation that Iterations starting on or after that date will show recorded blocking, including real zeros. THE offer SHALL be skipped when `blockingRecordedSince` is already set on or before that date. WHEN the Facilitator accepts, THE Configuration_Service SHALL save a new Team_Configuration version through the versioned save of the base spec and SHALL audit the version creation. WHEN the Facilitator declines, nothing SHALL change and the offer MAY be shown again on the next status change to `running`.

### Requirement 16: Backfill of historical Iterations

**User Story:** As a Facilitator, I want to build snapshots for past Sprints in one go, so that I can capture a baseline with the same definitions without repeating each request by hand.

#### Acceptance Criteria

1. THE Evidence_Engine SHALL accept a Backfill_Run for one Connection_Scope with an ordered list of 1 to 12 closed Iteration IDs. IF any Iteration is not closed, THEN THE Evidence_Engine SHALL reject the request naming the Iteration.
2. THE Backfill_Run SHALL process Iterations sequentially, starting each refresh through the existing refresh operation (Base Requirement 11) and starting the next only after the previous Extraction_Job is terminal. A failed Iteration SHALL NOT stop the run; the run SHALL record the failure reason and continue.
3. THE Backfill_Run SHALL be resumable: a later invocation SHALL continue at the first Iteration without a terminal job, and SHALL NOT start a second job for an Iteration that already has an open job. At most one active Backfill_Run SHALL exist per Connection_Scope.
4. THE Backfill_Run SHALL respect the Rate_Limiter budgets and gates for the tenant (Base Requirement 12), SHALL show before starting an estimate of request cost derived from the recorded request counts of earlier jobs for the Connection_Scope (and "unknown" when there are none), and SHALL refuse to start while the Connection is not healthy.
5. THE Backfill_Run SHALL support cancellation, which SHALL stop starting new jobs and cancel the open job through the existing cancel operation.
6. THE Backfill_Run SHALL record DIAG_BACKFILL_REQUESTED and DIAG_BACKFILL_CANCELLED audit entries with metadata restricted to IDs, enums and counts.

### Requirement 17: Comparison view

**User Story:** As a Facilitator, I want to see baseline and experiment Sprints side by side, so that management can review what changed without anyone reading raw data.

#### Acceptance Criteria

1. THE Comparison_View SHALL show, for a Flow_Experiment, one column per assigned Iteration, grouped under `baseline` and `experiment` headings in start order, and one row per Measure in these groups: Reliability (`commitment_completion_rate`, `done_count`, `cancelled_count`, `scope_added_share`, `scope_removed_share`, `carry_over_rate`), Flow (`cycle_time`, `lead_time`, `item_age`, `wip_count`, `wip_series`), Demand (`demand_mix_items`, `demand_mix_done`), Dependencies (`blocked_time_by_category`, `blocking_incidence_per_10`, `ready_at_commitment_rate`), Testing (`qa_runway`, `late_to_testing_share`, `status_age`, `time_in_testing`) and Data quality (Blocking_Signal, `classification_coverage`, `blocker_category_coverage`, clone warning, `closeLagHours`).
2. THE Comparison_View SHALL show for each cell the value or "Unknown — reason", the unit, the sample size, Confidence and Quality_State as text, and a link to the Snapshot. A series SHALL render both as a small chart and as a table, and every chart SHALL have a text alternative.
3. THE Comparison_View SHALL show per period and Measure a period summary: the median of the Iteration values that are known, their minimum and maximum, and the number of Iterations with a known value. WHEN fewer than 3 Iterations in a period have a known value, THE Comparison_View SHALL show the period summary with the fixed note "Few Sprints: differences may reflect normal variation". THE summary SHALL be computed only across comparable Snapshots (Requirement 14).
4. THE Comparison_View SHALL show the difference between the experiment and baseline period medians as the signed value and the words "higher", "lower" or "same", and SHALL NOT use any of the words improved, worsened, better, worse, significant, success or failure, nor any colour or icon that signals good or bad (the prohibited-term check of Base Requirement 25 SHALL extend to these words).
5. THE Comparison_View SHALL use, for each assigned Iteration, the latest published revision built with the default As_Of_Time mode. WHEN an Iteration has no such Snapshot, THE column SHALL show "No snapshot yet" with a refresh action. An active Iteration's Snapshot SHALL be labelled "In progress" and SHALL be excluded from period summaries unless the Facilitator includes it.
6. THE Comparison_View SHALL show per Iteration whether it was built with the current Definition_Hash and offer "Rebuild with current definitions" (Requirement 14 criterion 4).
7. THE Comparison_View SHALL meet the accessibility requirements of Base Requirement 29: text labels not colour alone, keyboard operable controls and a polite live region for loading and result changes.
8. THE Comparison_View SHALL NOT group, filter or break down by assignee or any person-derived value.

### Requirement 18: Instrumentation coverage panel

**User Story:** As a Facilitator, I want to see how completely the experiment's tracking is being used, so that I know whether the experiment data can be trusted.

#### Acceptance Criteria

1. THE Coverage_Panel SHALL show, for each experiment Iteration, `blocker_category_coverage`, `classification_coverage` and `ready_at_commitment_rate`, each with its counts, and SHALL show the Blocking_Signal.
2. THE Team_Configuration SHALL accept optional informational targets `coverageTargets.blockerCategory` and `coverageTargets.classification` (ratios from 0 to 1; default 0.95). THE Coverage_Panel SHALL show the target next to the value and the words "at or above target" or "below target". It SHALL NOT label an experiment as passed or failed.
3. THE Coverage_Panel SHALL show for the experiment as a whole whether a comparable baseline exists for each Measure group, and SHALL list which Measure groups are unknown for lack of instrumentation.

### Requirement 19: Export

**User Story:** As a Facilitator, I want to export the comparison, so that management can review it in the tools they already use.

#### Acceptance Criteria

1. THE Evidence_Engine SHALL provide the Comparison_View data as CSV and JSON for the authenticated owner only. A row SHALL hold: experiment ID, period, Iteration ID, Iteration name, Iteration start and end, Measure ID, value, unit, numerator, denominator, sample size, excluded-unknown count, Confidence, Quality_State, Measure_Set_Version, Definition_Hash, Snapshot revision and As_Of_Time in UTC. A value that is `unknown` SHALL be exported as an empty value with the UnknownReason in a separate reason column, and SHALL never be exported as 0.
2. THE export SHALL NOT contain any assignee, account reference, Work_Item key, title or free text from the source.
3. THE CSV writer SHALL neutralise formula injection by prefixing any cell that begins with `=`, `+`, `-`, `@`, a tab or a carriage return with a single quote, and SHALL quote cells containing commas, quotes or newlines (invariant property).
4. THE export route SHALL return the generic not-found response for any experiment not owned by the caller and SHALL record a DIAG_EXPERIMENT_EXPORTED audit entry.

### Requirement 20: Privacy and language guardrails

**User Story:** As a Facilitator, I want the experiment tooling to stay about the system, so that it can never be used to judge individuals.

#### Acceptance Criteria

1. THE Evidence_Engine SHALL NOT add any Measure, breakdown, series, comparison column or export field derived from assignee, reporter, creator, comment author or any Pseudonymous_Account_Reference (extends Base Requirement 26 criteria 6 and 8).
2. THE evaluation of every new Measure SHALL satisfy the base property that changing, removing or permuting person data leaves the output unchanged (Base Property 83).
3. THE prohibited-term list SHALL be extended with improved, worsened, better, worse, significant, success, failure, winner and loser, and the extended list SHALL apply to every template, label and fixed phrase in the Comparison_View. The list version SHALL be incremented.
4. THE Comparison_View and export SHALL carry the fixed statement "This comparison describes team flow, not individual performance" in the page and as a field in the JSON export.

### Requirement 21: Audit, data model, retention and golden fixtures

**User Story:** As a maintainer, I want the new data to follow the existing conventions, so that it can be operated and tested like the rest of the engine.

#### Acceptance Criteria

1. THE new Prisma models SHALL be additive, carry a non-empty `tenantKey` with an index, use `@db.Timestamptz(3)` times and soft deletion where mutable, and SHALL be applied to the dev database through the reviewed hand-written SQL procedure used for the base engine. No migration SHALL run against any other database as part of implementation.
2. Experiments, period assignments and backfill records SHALL be covered by the retention and purge rules of Base Requirement 30 with the same window as Evidence_Snapshots, and SHALL be removed when their Connection_Scope is permanently removed.
3. THE Evidence_Engine SHALL provide synthetic golden fixtures, using only the synthetic hosts, keys and names of the base spec, for at least: done versus cancelled with items already done at start; commitment completion with a removed and an added item; WIP and `wip_series` across a DST change; cycle time and lead time with a reopened item; an absent versus recorded Blocking_Signal; blocker categories with an unmatched value; demand classification with first-match precedence; readiness not configured; testing runway with a late entry; a bulk-clone Sprint; started-clock cases (created outside Backlog, returned to Backlog and restarted, waiting in a dependency status counted as started, `backlogStatusIds` not configured); and a three-Iteration baseline against a three-Iteration experiment comparison including a definition change.
4. THE golden fixture harness SHALL pin every new Rule_Version and the Measure_Set_Version, and SHALL fail with a message naming the fixture and the changed version, as Base Requirement 31 criterion 6.
5. THE Evidence_Engine SHALL pass the existing test suite unchanged with the Diagnostics_Flag and `DIAGNOSTICS_EXPERIMENTS_ENABLED` unset.

### Requirement 22: Discussion signals (browser-only)

**User Story:** As a Facilitator, I want to open a "Discussion signals" CSV, prepared outside SprintPulse from Jira data including comments, beside the Sprint's measured evidence, so that the team can pick factual signals to talk about without any comment-derived text reaching SprintPulse's servers.

#### Acceptance Criteria

**Data policy (never leaves the browser)**

1. THE Discussion_Signals_Page SHALL read the chosen file with the browser File API only, and SHALL hold the parsed rows in React component state only.
2. WHEN a file is opened, THE Discussion_Signals_Page SHALL NOT issue any network request whose URL, headers or body contains the file name, the file content or any value parsed from it. No request SHALL be added that receives the file.
3. THE Discussion_Signals_Page SHALL NOT write the file name, content or parsed values to `localStorage`, `sessionStorage`, IndexedDB, cookies, the database, an audit record or any log (console included).
4. WHEN the page is reloaded, navigated away from or closed, THE parsed rows SHALL be gone. THE status message SHALL say "Not saved — reloading the page clears it."
5. THE Evidence_Engine SHALL NOT add a Prisma model, audit action or retention class for Discussion signals, and SHALL NOT add any API route that receives the file or any text from it. The single route allowed is the retro route of criteria 25 to 33, which accepts ticket keys and fixed category names only.

**No people**

6. THE page SHALL NOT render, store or count any column other than the six required columns and the optional "Ticket title" column of Requirement 24. WHEN the file has other columns, THE page SHALL ignore their values and show a note that lists the ignored column names only.
7. THE Rovo_Prompt SHALL instruct that no person's name, username, email address or account ID appears in any column.

**CSV contract**

8. THE parser SHALL require the columns "Ticket key", "Signal category", "Factual observation", "Discussion question", "Evidence fields or values" and "Uncertainty or data gap", matched after trimming whitespace and removing a UTF-8 byte order mark, and compared case-insensitively. Columns are found by name, so extra columns may sit anywhere.
9. IF a required column is missing, THEN THE page SHALL render an error that names each missing column and SHALL render no signal rows.
10. THE parser SHALL read RFC 4180 CSV: quoted fields, doubled quotes inside quoted fields, commas, CR and LF inside quoted fields, and CRLF or LF record ends. Writing then parsing any list of records SHALL return the same records.
11. IF the file is larger than 2 MB, has more than 2,000 data rows, or has any field longer than 4,000 characters, THEN THE page SHALL render an error that names the limit and SHALL render no signal rows. THE error SHALL NOT quote file content.
12. THE parser SHALL match a category against the fixed list (Carryover; Recorded blocker or dependency; Impediment flagging; Scope added mid-sprint; Scope removed mid-sprint; Stalled in status; Late start; Unstarted work; Status reset or rapid transitions; Work split or cloning; Cancellation; Estimate change or missing estimate; Done definition or board mapping; Testing deferred or queued; Other), case-insensitively. WHEN a value is not in the list, THE page SHALL group the row under "Other" and SHALL show the original value as text on the row.
13. THE page SHALL render every parsed value as plain React text. It SHALL NOT use `dangerouslySetInnerHTML`, and a value that begins with `=`, `+`, `-` or `@` SHALL be shown unchanged as text.

**Page, navigation and drill-down**

14. THE Discussion_Signals_Page SHALL be the primary page of an experiment: THE experiments list and the experiment breadcrumbs SHALL link to it, and the experiment pages (Discussion signals, Setup, Comparison, Coverage) SHALL share one in-page navigation that marks the current page.
15. THE page SHALL be reachable only when the Diagnostics flag and `DIAGNOSTICS_EXPERIMENTS_ENABLED` are both exactly `"true"`, and SHALL otherwise return the generic not-found response.
16. THE page SHALL offer a Sprint picker of the experiment's assigned Iterations, experiment period first and then baseline, most recent first within each, defaulting to the most recent experiment Iteration. WHEN the experiment has no assigned Iterations, THE page SHALL say so and link to Setup.
17. THE page SHALL show, from the latest published Snapshot of the chosen Iteration, the committed, done, cancelled, scope-added and scope-removed counts with links to the Snapshot, Comparison and Coverage. WHEN there is no published Snapshot, THE page SHALL say so and link to the board page to refresh.
18. WHEN a file is loaded, THE page SHALL show "Loaded <file name>: N signals across M tickets. Not saved — reloading the page clears it." in a polite live region and SHALL move focus to that message.
19. THE page SHALL group signals by category in the fixed order with a heading and count per group, one table per group with the columns Ticket, Factual observation, Discussion question, Evidence and Data gap, and SHALL offer a category filter, a text search and a Clear button that removes the rows from state.
20. WHEN a ticket key matches `^[A-Z][A-Z0-9_]*-\d+$` and is in the Snapshot, THE row SHALL link to Jira (new tab, with "(opens Jira in a new tab)" for screen readers), to the ticket's timeline on the Snapshot detail page, to the related Measure on the Snapshot detail page (by the category-to-measure map) and to the preparation page. WHEN the key is not in the Snapshot, THE row SHALL say "Not in this Sprint's data" and SHALL offer only the Jira link, and only when the Jira site is known from data the API already returned. WHEN the key does not match the pattern, THE row SHALL show it as plain text with a note.
21. THE Snapshot detail page SHALL carry stable anchors `item-<sourceId>` per Work_Item and `measure-<measureId>` per Measure for the drill-down links.

**Rovo prompt and accessibility**

22. THE page SHALL offer a "Copy prompt" button and a collapsible view of the Rovo_Prompt, with the Sprint name and board name filled in. THE prompt template in source SHALL hold only the placeholders `{sprintName}` and `{teamName}`, never a real team, board or Sprint name.
23. THE page SHALL satisfy Requirement 17 criterion 7: labelled controls, tables with captions and header cells, keyboard operation, meaning carried by text rather than colour, and a layout that works at 200 percent zoom.
24. THE page's own fixed text SHALL contain no word from the prohibited-term list and SHALL present signals as prompts for discussion, not as causes. The Rovo_Prompt is owner-approved wording, kept in `lib/diagnostics/signals/rovoPrompt.ts` and shown verbatim, and is outside this scan. Text from the opened file is shown as written and is not scanned.

**Start retro from these signals**

25. WHEN a file is loaded and the retro feature flag (`NEXT_PUBLIC_RETRO_ENABLED`) is exactly `"true"`, THE page SHALL offer a "Start retro from these signals" button with the text "Creates a SprintPulse retro board with one column per category and one card per ticket key. Only ticket keys and category names are sent; the signal text stays in this tab." WHEN the flag is not `"true"`, no file is loaded, or the file holds no valid ticket key, THE button SHALL NOT render.
26. THE only values that SHALL leave the browser for this feature are: ticket keys matching `^[A-Z][A-Z0-9_]*-\d+$`, category names from the fixed list of criterion 12 (a value that does not match SHALL be sent as "Other", never as the raw value), the Iteration ID, and the Sprint display name SprintPulse already holds. THE observation, question, evidence, data gap, raw category text, file name and any other column SHALL NOT be sent, stored, audited or logged.
27. THE server route `POST /api/diagnostics/experiments/{id}/discussion-retro` SHALL validate the body with a strict schema that accepts only those fields: at most 15 categories, each at most once, at most 500 ticket keys in total, keys de-duplicated per category, a Sprint name of 1 to 100 characters without control characters. ANY other field, at any level, SHALL cause a 400 response that does not echo the submitted values, and nothing SHALL be written.
28. THE route SHALL return the generic not-found response, before authentication, validation or database access, when the Diagnostics_Flag, `DIAGNOSTICS_EXPERIMENTS_ENABLED` or the retro flag is not exactly `"true"`. THE route SHALL require an authenticated Facilitator.
29. THE service SHALL return the generic not-found response unless the experiment belongs to the caller, the Iteration is assigned to that experiment, and the experiment's Connection_Scope belongs to the caller. THE retro SHALL be linked to the Connection_Scope's team, and WHEN the caller does not own that team THE route SHALL return 403 and write nothing (the rule of `POST /api/polls`).
30. THE service SHALL create the retro through the existing path: a retro Poll shell (`pollService.createPoll`) and a "custom" board (`retroService.createBoard`) titled "Discussion signals — <Sprint name>", with one lane per category present in the fixed order and one starter card per distinct ticket key in that lane whose text is the ticket key. Starter cards SHALL be authored by the facilitator, the board SHALL start in the gather phase with the default vote cap, and anonymisation, voting and phases SHALL follow the existing retro rules. THE Poll, the board, the lanes, the starter cards and both audit rows (`POLL_CREATED`, `RETRO_BOARD_CREATED`) SHALL be written in one transaction, and the audit metadata SHALL hold counts only, not keys.
31. Because the fixed list has 15 categories and a retro board normally allows 8 lanes, THE creation path SHALL accept up to 15 lanes only for this route. Every other creation path and lane edit SHALL keep the limit of 8.
32. WHEN the retro is created, THE page SHALL open the facilitator page of the new retro in a NEW tab, SHALL keep its own tab and loaded file unchanged, SHALL show a link to the retro board, and SHALL show the participant share link and QR code using the existing retro share components. Participants SHALL use the existing participant retro view to comment, vote and see starter cards during gather; action items SHALL keep the existing retro behaviour.
33. FOR ALL requests built by the page, the serialised body SHALL contain none of the signal text columns or the file name (invariant property).

**Mid-Sprint prompt and Copy as email**

34. (Variant names and the retrospective template are replaced by Requirement 25; the Mid-Sprint wording is unchanged apart from Requirement 24.) THE Rovo_Prompt SHALL have two variants with the same structure, categories, columns, CSV format rules, no-names rule, neutral-question rule and data-gap rules, and the same placeholders `{sprintName}` and `{teamName}` only: "Retrospective (after the Sprint)" and "Mid-Sprint check". THE Mid-Sprint variant SHALL be worded for an active Sprint, SHALL scope to tickets that have not yet reached the supplied definition of Done as of the time the data was taken, SHALL ask for that as-of time in the evidence, and SHALL say "Do not predict whether a ticket will reach Done."
35. (Superseded by Requirement 25 criterion 3 for the names and the default.) THE page SHALL offer the variant as a labelled radio group, defaulting to Mid-Sprint check WHEN the selected Iteration is active and to Retrospective WHEN it is closed or its state is unknown. "Copy prompt" and the collapsible view SHALL use the chosen variant.
36. WHEN a file is loaded, THE page SHALL offer "Copy as email", stating that it uses the signals currently shown (the category filter and search), and a read-only subject field "Discussion signals — <Sprint name> — <YYYY-MM-DD>" with its own "Copy subject" button.
37. THE email SHALL hold a fixed intro (prompts for discussion, not conclusions; generated from Jira data), then for each category in the fixed order a heading with the count and a table with the columns Ticket, Factual observation, Discussion question, Evidence and Data gap, then a footer naming SprintPulse and the Sprint. Ticket keys SHALL be links only WHEN the key matches the ticket key pattern and a valid https link is available by the rule of criterion 20; otherwise plain text.
38. THE page SHALL write the email to the clipboard with `navigator.clipboard.write` and a `ClipboardItem` holding both `text/html` (inline styles only, no images, no scripts) and `text/plain`. WHEN `ClipboardItem` is unavailable or the rich write fails, THE page SHALL fall back to `writeText` with the plain text. WHEN the clipboard is unavailable entirely, THE page SHALL show the plain text in a read-only text area with instructions to select and copy it. THE outcome SHALL be announced in the existing polite live region.
39. THE email builder SHALL HTML-escape every value from the file (`&`, `<`, `>`, `"`, `'`), SHALL be a pure function, and THE page SHALL NOT use `dangerouslySetInnerHTML` or render the HTML. THE email SHALL NOT include any column other than the five shown; an ignored column such as a person's name SHALL NOT appear in the HTML or the text.
40. THE page SHALL offer "Preview email", which shows the PLAIN-TEXT version in a read-only text area.
41. "Copy as email", "Copy subject" and "Preview email" SHALL make no network request and SHALL NOT write to `localStorage`, `sessionStorage`, IndexedDB, cookies or any log. The clipboard is the only destination for file text.

### Requirement 23: Retro-point measurement

**User Story:** As a Facilitator, I want every Sprint on a board measured at the same relative moment, the moment the team holds its retro, so that a comparison does not mix Sprints measured after end-of-Sprint clean-up with a Sprint measured earlier.

#### Acceptance Criteria

**Rule shape and meaning**
1. THE Team_Configuration SHALL accept an optional `retroPoint` of the form `{ anchor, workingDay, time }`, where `anchor` is `before_sprint_end` or `after_sprint_end`, `workingDay` is an integer from 0 to 9 and `time` is a 24-hour `HH:MM`. ANY other field, a missing field, an unknown anchor, a fractional or out-of-range day or a malformed time SHALL be rejected with a field-level error. WHEN `retroPoint` is absent, `withDefaults` SHALL NOT add it.
2. WHEN the anchor is `before_sprint_end`, THE Retro_Point SHALL be the working day that is `workingDay` working days before the last working day on or before the Iteration's planned end date (0 is that last working day, 1 the second-last, and so on).
3. WHEN the anchor is `after_sprint_end`, THE Retro_Point SHALL be the working day that is `workingDay` working days after the first working day strictly after the calendar day of the planned end (0 is the first working day after the end, usually the first day of the next Sprint, 1 the second, and so on). The Iteration measured is always the one the retro is about, which may still be open in Jira; the next Iteration SHALL NOT be read. The planned end day itself SHALL NOT be counted, even when it is a working day.
4. THE rule SHALL express at least these moments: 11:00 on the second-last working day of the Sprint, 11:30 on the last working day of the Sprint, and 09:15 on the first working day of the next Sprint.
5. THE day and the time SHALL be evaluated in the configuration's business timezone, using its working weekdays and holiday calendar. A planned end on a weekend or a holiday SHALL count from the nearest working day in the direction the anchor names. A wall-clock time that a daylight-saving change skips SHALL resolve to the first valid instant after it.
6. THE computation SHALL be a pure function of the rule, the planned end, the Iteration start and the calendar. IT SHALL return no instant, with a reason, WHEN the rule is invalid, the planned end is unknown, the calendar has no working day, or the instant falls before the Iteration start.

**Measuring at the Retro_Point**
7. WHEN a refresh asks for As_Of mode `retro_point` and the scope's current configuration has a `retroPoint`, THE Snapshot_Service SHALL compute the Retro_Point and, WHEN it is at or before the request receipt time and not before the Iteration start, SHALL use it as an explicit As_Of_Time (the existing explicit-As_Of validation applying) and store the As_Of mode `retro_point`. This applies to closed and active Iterations.
8. WHEN the Retro_Point is later than the request receipt time, or cannot be computed, THE Snapshot_Service SHALL use the existing default (now for an active Iteration, completion for a closed one) and SHALL return the reason to the caller, with the plain-words text "Retro point not reached yet; measured now" for the first case.
9. WHEN the board has no `retroPoint`, a request for the mode `retro_point` SHALL behave exactly as a request without it.
10. A Retro_Point request SHALL create a new revision under its own identity and SHALL NOT alter any published Snapshot. A repeat request for the same Retro_Point SHALL return the existing published Snapshot, and a re-pull SHALL still enqueue a new job.
11. THE Definition_Hash SHALL include `retroPoint` only when present, so every configuration without one keeps its existing hash. Two configurations that differ only in `retroPoint` SHALL hash differently. THE comparison SHALL name the group "Retro point" when this is the group that differs.

**Backfill**
12. WHEN the board's configuration has a `retroPoint`, THE Backfill_Service SHALL request each Iteration with As_Of mode `retro_point`, SHALL NOT reuse existing completion-mode Snapshots, and SHALL record for each Iteration whether the Retro_Point was used or a fallback applied, with the reason. Sequential, resumable behaviour and the audit rules SHALL be unchanged. THE setup page and the backfill progress SHALL state in one sentence that each Sprint is measured at its retro point.

**Comparison**
13. WHEN the board has a `retroPoint`, THE Comparison_Service SHALL prefer, per Iteration, the latest published Snapshot with As_Of mode `retro_point`. A `retro_point` Snapshot SHALL NOT be in progress, so it counts in period summaries by default even for an Iteration that is still active.
14. WHEN the board has a `retroPoint`, a Snapshot not measured at the retro point (completion, planned end or now) SHALL be shown but SHALL NOT count in a period summary, and SHALL carry the fixed phrase "Not measured at the retro point". THE phrase SHALL contain no verdict word.
15. EACH column with a recorded timezone SHALL show "Measured <weekday date time> (<timezone>)". WHEN the board has no `retroPoint`, the comparison SHALL behave as before.

**Discussion signals**
16. THE Discussion signals page SHALL prefer the latest `retro_point` Snapshot of the Sprint and SHALL show "Measured <date time> (<timezone>)" in the Snapshot summary. WHEN the measured time is known, BOTH Rovo prompt variants SHALL gain, in the scope list, the line "Use the state of the tickets as at {asOf} (business time) and ignore later changes." and SHALL NOT gain it otherwise.

**Definitions screen**
17. THE Definitions screen SHALL offer a "Retro point" group: "Retro is held" ("Before the Sprint's planned end (during its last days)", "After the Sprint's planned end (the Sprint is still open)" or "Not set"), "Working day" (0 to 9, with plain-words help for each anchor) and a time, each with an accessible label and a field-level error.
18. BELOW the group THE screen SHALL show a read-only preview, "Retro point for recent Sprints", which computes the Retro_Point in the browser with the pure function for the Iterations of the scope's latest published Snapshots, using the stored Iteration name, start and end (no source request), or states why none can be computed.
19. THE Snapshot detail page SHALL label As_Of mode `retro_point` as "Retro point".

### Requirement 24: Ticket titles in signals

**User Story:** As a Facilitator, I want the Mid-Sprint check to show each ticket's title as a link to Jira, so that the team reads what the work is, not an opaque key.

#### Acceptance Criteria

1. THE Mid-Sprint Rovo_Prompt SHALL ask for the CSV header row `"Ticket key","Ticket title","Signal category","Factual observation","Discussion question","Evidence fields or values","Uncertainty or data gap"` and SHALL say "Ticket title: the ticket's current Jira summary, copied exactly; leave it blank if you cannot see it."
2. THE parser SHALL treat "Ticket title" as an OPTIONAL column, found by name after trimming and case-insensitively, with all other required columns unchanged. WHEN the column is absent or the cell is blank, THE row SHALL have no title. "Ticket title" SHALL NOT be listed as an ignored column.
3. WHEN a row has a title, THE first column of the signals table SHALL show the title as the visible text. WHEN the key is valid and a https Jira link is available by the rule of Requirement 22 criterion 20, THE title SHALL be the Jira link text (new tab); the link SHALL carry the key as its `title` attribute, and its screen-reader text SHALL be "<title> (<KEY>), opens Jira in a new tab". OTHERWISE the title SHALL be plain text with the existing notes, and the key SHALL remain in the tooltip and screen-reader text.
4. THE key SHALL NOT be shown as visible text of its own for a row with a title. THE Timeline, Measure and Prepare links SHALL still be keyed by the key and SHALL use the title in their screen-reader text.
5. WHEN a row has no title, THE page SHALL show the key exactly as before Requirement 24.
6. THE ticket column SHALL let a title wrap between words, and SHALL keep a key unbroken.
7. THE text search SHALL also match the title.
8. THE email SHALL use the title as the link text (HTML-escaped) and as plain text when no link is available. THE plain-text version SHALL read "Ticket: <title> (<url>)", or "Ticket: <title> (<KEY>)" when there is no URL, and SHALL fall back to the key when there is no title.
9. "Start retro from these signals" SHALL be unchanged: it SHALL send only ticket keys and the fixed category names, and a title SHALL NOT appear in the request.
10. A title SHALL follow the data policy of Requirement 22 criteria 1 to 3 and 13: browser only, plain React text, HTML-escaped in the email.

### Requirement 25: Retrospective summary file

**User Story:** As a Facilitator, I want a retrospective prompt that returns one short table of discussion points for the whole Sprint, and I want the page to read and show that table, so that the team can open and share it without any of its text reaching SprintPulse's servers.

#### Acceptance Criteria

**Prompt**

1. THE Rovo_Prompt SHALL have the variants "Mid-Sprint check" and "Retrospective summary" (`RovoPromptVariant` = `mid_sprint` | `retrospective_summary`). THE per-ticket retrospective template of Requirement 22 criterion 34 SHALL be replaced by the summary template. THE summary template SHALL hold only the placeholders `{teamName}` and `{sprintName}`, SHALL ask for a 3-column table (Signal, Evidence, Question for the team) covering goal achievement and delivery timing, scope stability, board hygiene and delivery patterns, SHALL state these rules (use only visible data, flag gaps in Evidence, neutral questions, no person data, key then short description in brackets, dates as YYYY-MM-DD and times as YYYY-MM-DDTHH:MM:SSZ; no person's name, username, email or account ID, as in Requirement 22 criterion 7), and SHALL ask for a CSV named "Discussion points.csv" with the exact header row `"Signal","Evidence","Question for the team"`, every field quoted, no field starting with `=`, `+`, `-` or `@`, and only the header row when there is no supported signal.
2. WHEN the measured time is known (Requirement 23 criterion 16), THE summary prompt SHALL gain the line "Use the state of the tickets as at {asOf} (business time) and ignore later changes." after its opening sentence.
3. THE radio group SHALL default to "Mid-Sprint check" WHEN the selected Iteration is active, EXCEPT WHEN the Snapshot the page uses for it was measured at the retro point (As_Of mode `retro_point`); in that case, and WHEN the Iteration is closed or its state is unknown, it SHALL default to "Retrospective summary". A manual choice SHALL be kept until the Sprint changes.

**File kinds**

4. THE parser SHALL detect the file kind from the header. A file with the headers "Signal", "Evidence" and "Question for the team" (trimmed, case-insensitive, any order, extra columns ignored by name only, blank-header columns ignored silently) SHALL be a summary file with rows `{ signal, evidence, question }`. A file with every ticket column of Requirement 22 criterion 8 SHALL be a ticket file, even if it also has columns with the summary names. Ticket files written by the earlier retrospective prompt SHALL load and display as before.
5. IF a file is neither kind, THEN THE page SHALL render an error that names the missing columns of BOTH formats and SHALL render no rows. THE limits of Requirement 22 criterion 11 SHALL apply, with at most 200 data rows for a summary file.

**Page**

6. WHEN a summary file is loaded, THE page SHALL show "Loaded <file name>: N discussion points. Not saved. Reloading clears it." in a polite live region and SHALL move focus to it.
7. THE page SHALL show one table "Discussion points" with a caption, column headers with `scope="col"` (Signal, Evidence, Question for the team), fixed column widths of about 20, 45 and 35 percent that never break a header mid-word, and a horizontal scroll region with `tabindex="0"` at narrow widths. THE page SHALL offer the text search and a Clear button. THE page SHALL NOT group by category and SHALL NOT offer "Start retro from these signals" for a summary file.
8. THE page SHALL turn each text that matches `\b[A-Z][A-Z0-9_]*-\d+\b` inside Evidence into a Jira link (new tab, with "(opens Jira in a new tab)" for screen readers) WHEN a https Jira origin is available from data the API already returned, by the rule of Requirement 22 criterion 20; OTHERWISE the key SHALL stay plain text. THE page SHALL build the nodes from split text as React elements and SHALL NOT inject HTML.

**Email**

9. WHEN a summary file is loaded, THE email SHALL have the subject "Retrospective discussion points — <Sprint name> — <YYYY-MM-DD>" with its own "Copy subject" button, the intro sentence "These are factual prompts for discussion, not conclusions; generated from Jira data.", one table with the three columns using inline styles only, a plain-text version with each point as "Signal", "Evidence" and "Question for the team" lines, and a footer naming SprintPulse and the Sprint. Keys inside Evidence SHALL be linked by the rule of criterion 8, with every value HTML-escaped. THE email SHALL respect the text search. "Preview email" SHALL show the plain text. THE clipboard formats and fallbacks of Requirement 22 criterion 38 SHALL apply.

**Data policy**

10. THE summary file's text SHALL follow Requirement 22 criteria 1 to 5 and 13 unchanged: read with the File API, held in React state only, never sent, stored, audited or logged, rendered as plain React text, and gone on reload. No route, model or audit action SHALL be added. Loading a summary file, linking keys, searching, "Copy subject", "Preview email" and "Copy as email" SHALL make no network request and SHALL NOT write to `localStorage`, `sessionStorage`, IndexedDB, cookies or any log.
11. THE Rovo_Prompt wording is owner-approved and outside the prohibited-term scan of Requirement 22 criterion 24; the page's own fixed text SHALL remain inside it.

12. WHEN a summary file is loaded, THE page SHALL offer "Copy discussion points", which writes ONLY to the clipboard one line per discussion point currently shown (after the search), formatted "<Signal>: <Question for the team>" with line breaks and repeated spaces collapsed, the Evidence column left out and any line longer than 480 characters shortened on a word boundary with an ellipsis (a SprintPulse retro card holds at most 500). THE page SHALL announce how many points were copied and how many lines were shortened, SHALL say when there is nothing to copy, and SHALL show the lines in a read-only box when the clipboard is refused. Nothing SHALL be sent to the server or stored (Requirement 22 criteria 1 to 5); creating a retro board from the summary text is deliberately NOT offered, because that text would be stored in the database (owner decision).

## Owner Decisions

1. **Started** means the Work_Item is no longer in a Backlog status. The clock for age, cycle time and WIP runs from that moment until the Work_Item reaches Done, including time blocked or waiting (Glossary: Started_Instant; Requirements 5, 6).
2. `blockingRecordedSince` is offered, never applied automatically, when an experiment moves to `running` (Requirement 15 criterion 7).
3. The fixed phrases and prohibited-term additions are approved as listed in the design appendix "Fixed phrases". Any later wording change is a design change and re-pins the prohibited-term list version.
4. The spec is committed to the repository on the local branch.

## Remaining Questions for Design

1. Whether the expected-resolution date and dependency reference should be read in a later phase (kept out of scope here).
2. Whether the Definitions screen should suggest a Backlog_Status_Set by matching status names (for example a status named "Backlog") or leave the choice entirely to the Facilitator. The current design leaves every box unticked and shows the status category as a hint.
