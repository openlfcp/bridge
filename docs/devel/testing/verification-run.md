# The verification scenario: 23 steps, automated, and what stays with a person

The 23-step check of the bridge on real Reminders (R-023) is the scenario `scenarios-v1-auto`. In 0.6
a machine runs it; a person does only the short remainder that no machine can do (T§6). This page
describes the automated scenario, maps each step to what CI checks and what a person checks, and keeps
the manual procedure for a developer or support who reproduces a step by hand.

The scenario writes **only** to a test list `LFCP Verify · …` and a test section (D-010 r4 §7.6,
B16): a write is allowed only to a verification binding, and the helper in `verification` mode refuses
to write outside `LFCP Verify · …`. Normal lists and sections are never touched.

## Where it runs

| Level | Runner | What it covers |
|---|---|---|
| L2 | any | the host with the fake Reminders account, through the service resource `C` and the menu commands |
| L3 / L6 | `macos-15` (arm64), `macos-15-intel` (x86_64), `macos-26` (arm64) | the packaged app on real EventKit, with a test LFCP client in place of the Obsidian UI |

- The arm64 run uses the full set; the Intel run uses the reduced set of the same 23 steps with a test
  LFCP client instead of Obsidian and Accessibility control of the app (`scenariosVersion: v1-intel`).
  This is recorded in the report and the manifest.
- A certification run starts the host with `certification-test on` (E23), so new bindings are
  verification bindings, and writes the report from `verification-report.template.json`.
- A guard that used to need `resume --accept` is answered through `C` or the menu in the scenario.
- A release needs this certification **and** a signed attestation of the human remainder for the same
  candidate (below).

## The 23 steps: CI and the human remainder (T§5)

| Step | Checked in CI (L2 fake + L3/L6 EventKit) | Left for a person (T§6) |
|---|---|---|
| 1 | A task with a due date → a reminder in the list, a date without a time, link `linked` | It shows up on the iPhone through iCloud |
| 2–3 | Rename, both directions | — |
| 4 | EventKit adds a time, an alarm and a note → in LFCP the due date has no time | That a time, alarm and note added **in Reminders.app on the iPhone** are stored where EventKit writes them — spot check |
| 5 | A date moved in Apple → LFCP | — |
| 6 | A rename in LFCP keeps the time, the alarms and the note (EventKit fields compared) | How it looks on the iPhone |
| 7–9 | Priority, completed (with a date), reopen | — |
| 10 | A new reminder in the list → a task | Creating it on the iPhone |
| 11 | **Not equivalent:** the "URL" field of the Reminders.app card is not `EKReminder.url`, and EventKit does not model it | Type your own URL in the card on the iPhone; the link does not change (F3) — **a person only** |
| 12 | cancelled → the reminder completes, the task stays cancelled | — |
| 13 | Deleting a reminder → unlink | — |
| 14–16, 19 | Guards and their answers, through `C`/the menu instead of `resume --accept` | — |
| 17–18 | Pause / resume | — |
| 20 | Host restart | — |
| 21 | Edit on both sides, LFCP wins, `field.apple_overruled` | — |
| 22 | A lost write answer (fault injection) → `unknown_outcome` → needs attention (E19) → resolved with the support CLI | — |
| 23 | A repeating reminder (`EKRecurrenceRule`) → `status_locked` | Completing a repeating reminder on the iPhone (iOS creates a copy) — spot check |

### What a person does (about 10 minutes, once per release)

A separate list, `attest-v1-human.json` (H-1 Gatekeeper and the action count, H-2 the TCC dialog,
H-3 iCloud for step 1, H-4 steps 4 and 6 on the iPhone, H-5 step 11 (the URL field), H-6 step 23 on the
iPhone, H-7 Restore, H-8 update). It is not part of the automated set and is never marked `skipped`
there. It runs in the first 24 hours after Turn on (the strict unlink threshold of more than 1), with a
test section of at least 3 tasks with due dates.

1. Download the DMG, open it, drag, launch: no Gatekeeper warning; count the actions.
2. Continue → system TCC → Allow; the app returns to Obsidian by itself; check the code → Yes.
3. Turn on the test section → Turn on; the reminder appears on the iPhone (iCloud) without a time (step 1).
4. On the iPhone add a time and an alarm and type a URL on the card (step 11); rename the task in
   Obsidian → the iPhone shows the new title with the time, alarm and URL in place (steps 4, 6, 11).
5. Complete a reminder on the iPhone → the task closes in Obsidian; complete a repeating one (step 23).
6. Delete 2 reminders on the iPhone (2 > 1 in the strict 24 hours) → a question → Create new reminders
   from these tasks → they reappear on the iPhone.
7. Update from the previous build with Check for Updates… → no new access prompt.

The release checklist records the ticks. A person's Mac is used only with their consent.

## The expected results of the steps

For both CI and a manual run. Wait up to 30 seconds after each action; iCloud shows a list on the
iPhone with its own delay.

| # | Where | Action | Expected |
|---|---|---|---|
| 1 | Obsidian | a new task "Buy milk" due tomorrow, between the section markers | the reminder in "LFCP Verify · Verify", tomorrow, **no time**; `links` shows it `linked` from `lfcp` |
| 2 | Obsidian | rename it "Buy oat milk" | the reminder is renamed |
| 3 | iPhone | rename the reminder "Buy bread" | the task is "Buy bread" in Obsidian |
| 4 | iPhone | add 18:00, an alarm and a note | the due date in Obsidian is unchanged and has no time; the time, alarm and note stay on the iPhone |
| 5 | iPhone | move the date to the day after tomorrow | the due date in Obsidian follows |
| 6 | Obsidian | rename the task again | the iPhone shows the new title; **the time, alarm and note from step 4 are in place** |
| 7 | iPhone | priority high | priority high in Obsidian |
| 8 | iPhone | mark completed | the task is done with today's date |
| 9 | Obsidian | reopen the task | the reminder is not completed again |
| 10 | iPhone | a new reminder "Call mom" in the list | a task at the end of `Verify`, unassigned; `links` shows it from `apple` |
| 11 | iPhone | type `https://example.com` in the "URL" field of the card, then rename the task in Obsidian | the card's field is not where the bridge keeps its link: your URL stays, the link row in `links` is unchanged, the rename reaches the reminder, and `log` has no `link.user_replaced` |
| 12 | Obsidian | cancel "Call mom" | the reminder is completed; the task stays cancelled, not done |
| 13 | iPhone | delete "Buy bread" | the task stays; the journal says "You deleted the reminder…"; it is not recreated. The first unlink in an hour |
| 14 | both | a new task "Test 1", wait for the reminder, then move it to another list on the iPhone | **expected stop**: in the first 24 hours after approve at most one unlink an hour; `guard_mass_unlink` hold; nothing syncs for the binding until it is answered |
| 15 | answer | accept the hold | the pass runs; the journal says "You moved the reminder to another list…"; the reminder in the other list is not touched |
| 16 | both | a new task "Test 2", wait, then delete the task | the hold again (third unlink in an hour); after the answer the reminder stays on the iPhone; the journal says "The task was deleted in the shared section…" |
| 17 | pause | pause syncing, then rename "Call mom" in Obsidian | the reminder does **not** change |
| 18 | resume | resume syncing | within a few seconds the reminder is renamed |
| 19 | Obsidian | create 4 tasks, wait for 4 reminders, delete all 4 tasks at once | the reminders stay; `guard_mass_unlink` (and maybe `guard_count_drop`); nothing syncs until each hold is answered; four `link.task_gone` lines. **The reminders stay: the bridge deletes nothing in Reminders** |
| 20 | host | stop and start the host | no errors; step 2 works again; the reminders of step 19 are still in the list |
| 21 | both | a task "Test 21" due tomorrow; pause; clear the date on the iPhone; move the date to the day after tomorrow in Obsidian; resume | both edits land in one pass; the shared task wins (§5.5): the reminder gets the later date, with its time and alarm in place; the journal has `field.apple_overruled`; no hold. See the notes |
| 22 | fault | a task "Test 22" due tomorrow; with one write answer dropped (fault injection), rename it | one reminder, renamed once, no duplicate; `intent.unknown_outcome` and one item in quarantine; resolve it with `quarantine accept <intent>` (the write happened); then the title syncs again. See the notes |
| 23 | iPhone, Obsidian | a new reminder "Test 23" repeating daily; wait for the task; rename the other task in Obsidian | the task appears; the journal has `link.status_locked` ("The reminder repeats: its completion and due date are not synchronized while it does"); renames still arrive. A helper stall on a read (`helper.stalled`) with an automatic restart is expected; the hold `helper_unavailable` (more than 3 restarts in 5 minutes) is **not** |

Notes:

- **21, reverse order** (the date cleared in Obsidian, changed on the iPhone). With the `default`
  filter a task with no due date and no assignee leaves the filter (QB10): the result is
  `link.out_of_filter`, and the reminder keeps the iPhone's date. That is an unlink, so in the first 24
  hours expect `guard_mass_unlink`. If the task is assigned to you, the design (§4.5, B12) waits for a
  conflict `due_cleared_in_lfcp`: nothing is written and the reminder's date stays.
- **22.** Why `unknown_outcome` although the write did happen: the helper keeps no journal of opKeys,
  so after a lost answer `recover(opKey)` cannot tell whether the write was saved. The bridge never
  guesses (B19) and never repeats the write, so there is no duplicate and the intent goes to
  quarantine; until it is resolved the title is not written (`intent.field_quarantined`). A person
  chooses: `accept` — the write happened, Reminders stays as it is; `redo` — write again from the
  shared task under a new key. The write is visible on the iPhone here, so `accept`. The fault
  injection works only in the `run` process, only for a verification binding, and only once.
- **23.** The helper's EventKit stall and why every call is bounded by 30 s:
  [PR #23](https://github.com/openlfcp/bridge/pull/23).

At no step may the bridge delete a reminder, an alarm, a time or a note, or write to another list.

## Reproducing a step by hand (developers and support)

This is not a user procedure: a person who installed the app never opens a terminal. The commands are
for someone who builds the bridge from source and reproduces a step on their own Mac.

Prepare: a test shared section `Verify` in Obsidian (shared, and in the roster before `pair`); write
tasks **between the section markers** (in an empty section the markers are adjacent, and in Live
Preview the cursor easily lands after the closing marker, so the task stays outside the section while
the pane says "synced"); set due dates in the Tasks format, `📅 2026-11-13` (the Dataview form
`[due:: …]` is not understood yet: the task goes out with no due date, and the `default` filter drops
it).

```sh
pnpm install --frozen-lockfile && pnpm build
lfcp-bridge() { node "$PWD/packages/host/dist/cli.js" "$@"; }   # a function, not an alias
lfcp-bridge doctor --request-access      # TCC dialog → Allow; a second doctor shows ok
```

Pair and bind (the bridge is a service device, B-001):

```sh
pbpaste | lfcp-bridge pair --label "Mac bridge" --section Verify   # the link from "Add my other device…"
lfcp-bridge sections
lfcp-bridge verify --section Verify      # creates "LFCP Verify · Verify" and its marker; prints <binding>
lfcp-bridge dry-run <binding>            # an empty plan: would: create 0 …
lfcp-bridge approve <binding>
lfcp-bridge status                       # active (verification), no holds
lfcp-bridge run                          # leave it running; use a second window below
```

Observe in a second window:

```sh
lfcp-bridge log --limit 30
lfcp-bridge links [--binding <binding>]
```

`links` shows each task's link to its reminder: the title when the link appeared (it does not change
on renames), where it came from (`lfcp` or `apple`), the state and the reminder id. With the packaged
app, the `lfcp-bridge` in the bundle's `Resources/bin` is a thin client: it asks the running host
through the support socket (`support.sock`, A§7.3) and needs no database access of its own. A source
build reads the database directly. Use `links` and `log` to verify a link — not the reminder card: the bridge's `lfcp://task/…` link is in
`EKReminder.url`, which Reminders does not show (F3).

Guards: after `approve`, the first 24 hours have strict limits (more than one unlink or three new tasks
from Reminders in an hour stop the binding until accepted; steps 14, 16 and 19 expect that). Accept a
hold with `lfcp-bridge resume --accept <hold> --binding <binding>`.

Fault injection for step 22: stop `run`, start it with `LFCP_BRIDGE_FAULT=lose-next-write-answer
lfcp-bridge run`, rename the task, wait 30 s, then stop it and start `run` again without the variable.
The journal shows, in order, `fault.armed`, `fault.injected` (note the opKey), `effect.lost` and
`intent.unknown_outcome`. Resolve with `lfcp-bridge quarantine`, then `lfcp-bridge quarantine accept
<intent>`.

To report a run: `lfcp-bridge status`, `lfcp-bridge log --limit 300` and `sw_vers -productVersion`,
plus the numbers of the steps where the expected result did not happen. The report follows
`verification-report.template.json`. `verify --record` and `writesVerified` are gone in 0.6 (E-051):
normal bindings write only when the manifest gate (A§9.1) allows this build on this macOS, and
`lfcp-bridge status` shows `cert.state`.

Clean up with `lfcp-bridge unbind <binding>`. The list "LFCP Verify · Verify" and its reminders stay
(the bridge deletes nothing): delete them in Reminders by hand, and the test section in Obsidian if you
like.

## Scenario lists and the L3 gap (E-053, T§2)

The automatic scenario IDs live in `scenarios/scenarios-v1-auto.json`; manual H-IDs live only in
`scenarios/attest-v1-human.json`. Each ID lists the levels where it must report `pass`.
`scripts/scenarios/verdict.mjs --level <L>` fails the job when a required ID is missing or skipped, when
the level is unknown, or when the required set is empty (tests: `scripts/test/scenario-verdict.test.ts`).

L3 (the real EventKit store, `.github/workflows/l3.yml`) currently requires 14 IDs: STEP-01, STEP-02-03,
STEP-04, STEP-05, STEP-06, STEP-07-09, STEP-10, STEP-12, STEP-13, STEP-14-16-19, STEP-21, STEP-23,
S06-PREVIEW and S06-REMOVE-NO-TCC.

**Temporary gap.** These L2 IDs are not yet required at L3 because they are not ported to EventKit.
Separate follow-up tasks of the E-053 split port them and add `L3` to their `levels`:

- STEP-17-18, STEP-20, STEP-22 (steps 17-18, 20 and 22).
- The S06 scenarios not yet ported: S06-BASE, S06-SECTIONS, S06-ANSWERS, S06-RESTORE-SECOND-HOLD,
  S06-TURN-OFF-ON, S06-REMOVE-UNRESOLVED, S06-UNINSTALL-NO-PLUGIN, S06-UPDATE-VS-PAUSE, S06-CAPACITY,
  S06-429 and S06-MIGRATION-05.
- The STEP-14-16-19 answers through C (the parts of that ID not yet covered on EventKit).

Until those tasks land, the T§2 requirement "every L2 scenario also runs at L3" is explicitly not met for
the IDs above; this list shrinks as each follow-up adds its IDs.
