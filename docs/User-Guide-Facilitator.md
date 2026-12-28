# SprintPulse — Facilitator User Guide

## Overview

As a facilitator, you create teams, manage polls and retros, control live sessions, and view results. This guide covers everything you need to run engaging workshops, retrospectives, and PI events using SprintPulse.

---

## Getting Started

### Creating Your Account

1. Navigate to your app URL and click **Facilitator** (e.g., `https://sprintpulse-app.vercel.app`)
2. Click the **Register** tab
3. Enter your **display name**, **email**, and **password** (minimum 8 characters)
4. Click **Create Account**
5. You're now logged in and can start creating teams and polls

### Signing In

1. Navigate to the app and click **Facilitator**
2. Enter your **email** and **password**
3. Click **Sign In**

### Resetting Your Password

1. On the login screen, click **Forgot password?**
2. Enter your email address
3. Click **Send Reset Link**
4. Check your email for a password reset link
5. Follow the link to set a new password

Your session persists across browser tabs and page refreshes. Click **Logout** in the top-right to sign out.

---

## Managing Teams

Teams let you organize polls for different groups. Each team has a unique PIN that participants use to access their team's polls.

### Creating a Team

1. Click **Teams** in the navigation bar
2. Enter a team name (e.g., "Sprint Team Alpha") in the input field
3. Click **Create Team**
4. A unique PIN is auto-generated (e.g., "A3K7")

### Sharing the Team PIN

- The PIN is displayed prominently next to each team name
- Click the **copy** button to copy the PIN to your clipboard
- Share the PIN with participants verbally, via chat, or on screen

### Renaming a Team

1. On the Teams page, click the team name to edit it
2. Type the new name and confirm

### Deleting a Team

1. Click **Delete** next to the team
2. Confirm the action
3. Polls previously assigned to this team become visible to all participants

---

## Managing Polls

### Creating a New Poll

1. From the **Sessions** page (your admin home), click **Create New Poll**
2. Fill in:
   - **Team** (required) — select which team this poll belongs to
   - **Title** (required, max 200 characters) — displayed to participants
   - **Description** (optional, max 1000 characters) — context for participants
   - **Background Image** (optional) — JPEG, PNG, or WebP, max 5 MB
3. Click **Create Poll**

### Editing a Poll

1. Find the poll in the list on the **Sessions** page
2. Click **Edit**
3. Update the title, description, team assignment, or background image
4. Add or edit questions in the **Questions** section
5. Position questions on the **Visual Canvas Editor**
6. Click **Save Changes** at the bottom of the page (below all sections)

**After saving:**

- **Success** — you are returned to the **Sessions** page and a brief **"Changes saved."** confirmation appears at the top of the list
- **Failure** — you stay on the Edit page and an error banner appears. The page scrolls to the banner automatically, so you will not miss it on a long page. Fix the problem described and click **Save Changes** again

### Filtering Polls by Team

- Use the **team filter dropdown** at the top of the poll list to show only polls for a specific team

### Cloning a Poll

1. Click **Clone** next to the poll
2. A new poll is created with "(Copy)" appended to the title

**What is copied**

| Activity | Copied to the clone | Not copied |
|----------|--------------------|------------|
| **Pulse poll** | All questions, and the original's live-session settings (responses open/closed, live results, anonymisation, reveal stage) | Participant responses |
| **Retro** | Template, votes per user, background image, and all lanes (title, icon, color, order). The phase is reset to **Gather** | Cards, votes, and action items |

A clone is a fresh, reusable copy of your setup, ready for the next session.

**Check before you share:** because a cloned poll keeps the original's live-session settings, it may start with responses **open** or results **revealed**. Open **Facilitate** and review the controls before giving participants the PIN.

### Resetting Responses

To clear all participant responses (e.g., for a fresh session):

1. Click **Reset** next to the poll
2. Confirm the action
3. All responses are permanently removed
4. Participants can now re-submit (they'll need to refresh their page)

### Deleting a Poll

1. Click **Delete** next to the poll
2. Confirm the action

A deleted poll disappears from your list immediately. Deleted **Pulse** polls are permanently removed after 30 days (see Data Retention below).

### Data Retention

SprintPulse runs an automatic clean-up every day:

| Data | What happens |
|------|--------------|
| **Pulse** participant responses | Permanently removed after 90 days |
| **Pulse** polls you have deleted | Permanently removed 30 days after deletion |
| **Retro** boards, cards, votes, and action items | Not removed by the daily clean-up, so retro history is kept across sprints |

Export or record anything you want to keep (for example, a Pulse results summary) before these periods end.

---

## Managing Questions

### Adding Questions

1. Navigate to the poll's **Edit** page
2. Scroll down to the **Questions** section
3. Click **+ Add Question**
4. Fill in:
   - **Question Text** (required, max 500 characters)
   - **Options** (2–10 predefined choices)
   - **Allow custom free-text answer** (checkbox)
5. Click **Add Question**

### Editing and Deleting Questions

- Click **Edit** next to a question to modify it
- Click **Delete** to remove it (with confirmation)

### Question Limits

- Maximum 20 questions per poll
- 2–10 options per question
- Question text: max 500 characters

---

## Visual Canvas Editor

Position questions visually on a background image. The canvas editor appears on the Edit page once you have at least one question.

### Placing Questions

1. Scroll to the **Visual Canvas Editor** section
2. Drag questions from the **sidebar** onto the canvas
3. Positions are saved automatically

### Repositioning and Resizing

- Drag a placed question to move it
- Use corner handles to resize
- Right-click → "Remove from canvas" to unplace

### Canvas Background

- Upload via the poll form (JPEG, PNG, or WebP, max 5 MB)
- Questions are positioned as percentages, so they scale across screen sizes

---

## Running a Live Session

### Opening the Facilitator Dashboard

1. Click **Facilitate** next to the poll
2. The live control dashboard opens

### Session Controls

| Control | Default | Description |
|---------|---------|-------------|
| **Responses** | Closed | Opens/closes participant submissions |
| **Live Results** | Off | Auto-refreshes results every 3 seconds |
| **Anonymisation** | On | Hides participant names in results |

### Reveal Stages

| Stage | What's Shown |
|-------|-------------|
| **HIDDEN** | No results visible |
| **COUNTS** | Aggregated totals and percentages per option |
| **DETAILS** | Full results including free-text responses and participant names for all response types |

When **DETAILS** is selected and **Anonymisation** is off, participant names are shown for both custom free-text responses and predefined option selections (e.g., you can see which participants selected each option).

### Typical Session Flow

1. Create team → create poll → add questions → position on canvas
2. Share the **team PIN** with participants
3. Open the facilitator dashboard → **Open responses**
4. Monitor submissions via live statistics
5. **Close responses** when ready
6. **Reveal results** progressively: HIDDEN → COUNTS → DETAILS

### Testing Your Poll

Before going live, you can submit test responses to verify everything works:

1. Open the poll in a separate browser/incognito window as a participant
2. Submit test responses (these are flagged as test data)
3. In the facilitator dashboard, switch to the **Test Responses** tab to see only your test submissions
4. The **Results** tab always shows only real participant responses
5. Click **Clear Test Responses** to remove test data before the live session

---

## Running a Retro Session

Retro boards provide a collaborative space for team retrospectives. Participants add anonymous cards to themed lanes, vote on what matters most, and the team captures action items to drive improvement.

---

### Creating a Retro

1. From the **Sessions** page, click **Create New Poll**
2. Select **Retro** as the activity type
3. Fill in:
   - **Team** (required) — select which team this retro belongs to
   - **Title** (required, max 200 characters) — displayed to participants
   - **Template** — choose a built-in template or start from scratch
   - **Votes per User** — how many votes each participant can cast (default: 5)
   - **Background Image** (optional) — JPEG, PNG, or WebP, max 5 MB
4. Click **Create Poll**

---

### Templates

SprintPulse includes several built-in templates, each pre-configured with themed columns, icons, and colors:

| Template | Columns | Best For |
|----------|---------|----------|
| **Start/Stop/Continue** | Start, Stop, Continue | General sprint retros |
| **4Ls** | Liked, Learned, Lacked, Longed For | Broader reflection sessions |
| **Mad/Sad/Glad** | Mad, Sad, Glad | Emotional pulse checks |
| **Sailboat** | Wind (helps), Anchor (hinders), Rocks (risks), Island (goals) | Visual metaphor retros |
| **Custom** | You define your own | Any custom format |

Each template comes with distinct lane colors and icons for easy visual identification.

---

### Custom Template

To create a retro with your own structure:

1. Select **Custom** as the template
2. Click **+ Add Column** to add lanes
3. For each column, configure:
   - **Title** — the lane heading (e.g., "What went well?")
   - **Icon** — choose from the icon picker
   - **Color** — select a lane color
4. Add as many columns as you need
5. Click **Create Poll**

---

### Editing a Retro

1. Find the retro in the list on the **Sessions** page
2. Click **Edit**
3. On the Edit page you can:
   - Change **Votes per User**
   - Add new columns with **+ Add Column**
   - Edit existing column **title**, **icon**, or **color**
   - Delete columns (with confirmation)
   - Update the background image
4. Click **Save Changes** at the bottom of the page. You are returned to the **Sessions** page with a **"Changes saved."** confirmation. If the save fails, an error banner appears and the page scrolls to it

---

### Facilitating a Retro Session

A retro progresses through three phases, controlled from the Facilitate page:

#### Gather Phase

1. Click **Facilitate** next to the retro
2. Set the phase to **Gather**
3. Participants add anonymous cards to any lane
4. Cards are anonymous by default — participants see only their own cards and a count of others
5. As facilitator, you can see all cards across all lanes in real time

#### Vote Phase

1. Advance the phase to **Vote**
2. All cards become visible to everyone
3. Participants vote on cards by clicking the thumbs-up icon
4. Each participant is limited to the configured votes-per-user count
5. You can begin adding action items during this phase

#### Closed Phase

1. Advance the phase to **Closed**
2. The board becomes read-only — no new cards or votes
3. Action items are visible to all participants
4. Export the board for record-keeping

---

### Managing Columns at Runtime

You can add, edit, delete, and reorder columns during a live retro session directly from the Facilitate page:

1. Click the **column settings** icon on the Facilitate page
2. **Add** — click **+ Add Column** and configure title, icon, and color
3. **Edit** — click a column's edit icon to change its title, icon, or color
4. **Delete** — click the delete icon next to a column (with confirmation)
5. **Reorder** — drag columns to rearrange their order

Changes are reflected to all participants in real time.

---

### Action Items

Capture next steps during the Vote or Closed phase:

1. Click **+ Add Action Item** on the Facilitate page
2. Fill in:
   - **Text** (required) — describe the action
   - **Assignee** (required) — who is responsible
   - **Due Date** (optional) — when it should be completed
3. Click **Add**
4. Action items appear on the board for all participants in the Closed phase

---

### Exporting

Two export formats are available from the Facilitate page during the Closed phase:

| Format | Contents |
|--------|----------|
| **PDF** | Styled report with lane headings, cards, vote counts, and action items |
| **JSON** | Structured data export of all lanes, cards, votes, and action items |

Click the **Export** button and select your preferred format.

---

### Preview as Participant

To see exactly what participants see during a session:

1. On the Facilitate page, click the **Preview** button
2. A participant-perspective view opens
3. Verify card visibility, lane layout, and phase indicators
4. Close the preview to return to the facilitator view

---

### Sharing the Retro

Share the retro with your team using either method:

1. **Team PIN** — participants join via PIN and see the retro in their list (same as polls)
2. **Direct Link / QR Code** — click the **Share** button on the Facilitate page to copy the unique URL or display a QR code for participants to scan

---

<!-- experiments:start -->
## Running a Flow Experiment

A flow experiment compares how a team's delivery flow looked in the Sprints **before** a change (the baseline) with the Sprints **after** it. The comparison describes team flow, not individual performance. Open it from **Diagnostics** in the navigation bar, then **Experiments**. Your board must already be connected and linked under Diagnostics.

### Creating an Experiment

1. Click **Experiments**, then create a new experiment.
2. Choose the board, and enter a **Name** and an optional **Description**.
3. Set **Planned experiment Iterations** (a whole number from 1 to 12; the default is 3).

### Choosing the Baseline and Experiment Sprints

On the **Setup** tab, under **Baseline and experiment Iterations**, assign each Sprint as baseline or experiment.

- A baseline Sprint must be closed.
- Every baseline Sprint must start before the first experiment Sprint.
- Use **Experiment status** to mark the experiment as running. Changing the status never changes a snapshot.

### Setting the Retro Point

Retros usually happen before the Sprint closes, so a Sprint is best measured at the moment of its retro. Under **Diagnostics → Definitions → Retro point**, set when the team holds its retro, for example "11:00 on the second-last working day" or "09:15 on the first day of the new Sprint". Working days and holidays follow the board's working calendar. Each Sprint is then measured at its own retro point. A Sprint that has not reached its retro point yet shows **In progress** and is left out of the period summary.

### Backfilling Past Sprints

Under **Backfill closed Iterations**, tick the past Sprints to measure (at most 12).

1. Click **Estimate requests** to see roughly how many Jira requests it will take.
2. Click **Start backfill**. The Sprints are built one at a time, and a progress page shows each one.
3. Tick **Pull fresh from Jira, even if a snapshot already exists** only when you want to re-measure Sprints that already have a snapshot, for example after a fix. It takes as long as the first backfill.

### Reading the Comparison

The **Comparison** tab shows one column per Sprint, then a summary for the baseline period and the experiment period.

- Each column shows the Sprint dates, **In progress** if it is still open, when it was **Measured**, and whether it was built with the current definitions.
- A summary shows the median, the lowest and the highest value, and how many Sprints it covers. With fewer than 3 known Sprints it warns that differences may reflect normal variation.
- Sprints left out of a summary are counted underneath: **unknown left out** (value could not be determined), **not comparable left out** (definitions changed), or in progress.
- **Not measured at the retro point** marks a snapshot taken at another moment.
- **Not comparable: definitions changed** means the Sprint was built with other definitions. Open **Built with other definitions** and click **Rebuild with current definitions** to fix it.
- **Blocking not recorded for this Sprint** means blocking was not tracked for that Sprint, so it is not shown as zero.
- **Export CSV** and **Export JSON** download the comparison. Open a CSV in a spreadsheet you trust.

The **Coverage** tab shows how completely the experiment is being recorded. Its targets are for reference only.

### Discussion Signals

The **Discussion signals** tab gives the team factual prompts to discuss in a Sprint. They are not conclusions about causes. The signals come from Jira comments, so SprintPulse never receives them: you prepare them yourself in Atlassian Rovo.

1. Choose the **Sprint**.
2. Choose the prompt: **Mid-Sprint check** (one row per ticket and signal, with ticket key and title as a Jira link) or **Retrospective summary** (one table with Signal, Evidence and Question for the team).
3. Click **Copy prompt** and run it in Rovo.
4. Open the CSV that Rovo produced under **Open a Discussion signals file**. The file stays in your browser tab. It is not sent, saved or logged, and reloading the page clears it.

From the loaded file you can:

- **Copy as email**: builds an email in the browser from the rows shown.
- **Copy discussion points**: copies each point as one line (signal, then question) to paste into a SprintPulse retro board as cards. Nothing is stored.
- **Retro from these signals**: creates a retro board with one column per category and one card per ticket key (at most 500). Only ticket keys and category names are sent to SprintPulse.

### Running a Discussion Retro from the Retrospective Summary

Use this when the team should discuss each Signal from the summary and add their tickets under the matching topic.

1. On **Discussion signals**, open the **Retrospective summary** file, use the search to choose the points to discuss (a retro has at most 12 lanes), and click **Copy as lane titles**. This copies only the Signal names, one per line, each cut to 100 characters.
2. Create a retro with the **Custom** template and paste into the first lane. Each line fills its own lane.
3. Open the retro's **Facilitate** page. Under **Discussion points**, open the same summary file. Each lane that matches a Signal shows its **Evidence** and **Question for the team**. Use **Previous lane** and **Next lane**, or **Present on screen** for a large view with Escape to close.
4. Participants see only the lane titles. They find the topic you are showing, read the Evidence and Question on the room screen, and add their tickets as cards in that lane.

The Evidence and the Question stay in your browser tab. They are not sent to SprintPulse, saved or logged, and reloading the page clears them. Only the lane titles (short topic labels) are stored with the retro.

### Deleting an Experiment

At the bottom of **Setup**, **Delete this experiment** hides it from your list. Snapshots are not changed.
<!-- experiments:end -->
---
## Profile Management

1. Click **Profile** in the navigation bar
2. View your email (read-only) and edit your display name
3. Click **Save Changes**

---

## Tips

- Create separate teams for different groups (e.g., "Dev Team", "Design Team")
- Share the team PIN at the start of each session
- Test your poll before going live using a different browser/incognito window
- Use the HIDDEN → COUNTS → DETAILS progression to build suspense
- Enable anonymisation for sensitive topics
- Clone a poll or retro you run regularly instead of rebuilding it, then check its **Facilitate** controls before the session

---

## Troubleshooting

| Issue | Solution |
|-------|----------|
| Can't sign in | Check email/password; use "Forgot password?" to reset |
| Forgot password | Click "Forgot password?" on the login screen to receive a reset link |
| Participants can't see polls | Ensure they entered the correct team PIN |
| Results not updating | Enable "Live Results" toggle |
| Participants can't submit | Check that voting is open |
| Reset didn't work | Participants need to refresh their page after a reset |
| Test Responses tab shows wrong data | Ensure you're using the Test Responses tab (not Results) to view test submissions |
| Changes did not save | An error banner appears on the Edit page and the page scrolls to it. Read the message, correct the field, and click **Save Changes** again. A successful save returns you to the Sessions page with "Changes saved." |
| A cloned poll already accepts responses or shows results | Clones keep the original's live-session settings. Open **Facilitate** and set responses, live results, anonymisation, and the reveal stage as you want them |
| A cloned retro has no cards | This is expected. Clones copy the template, lanes, and settings but not cards, votes, or action items, and start in the Gather phase |

---

*SprintPulse v3.1.0*
