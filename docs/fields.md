# What syncs between a shared section and Apple Reminders

The field inventory of Apple Reminders against LFCP (PB-12). Every Reminders field is in one of three
groups:

- **Synced** — the bridge writes it in the direction shown.
- **Personal** — it lives only in Reminders. The bridge never writes it, never moves it and never
  deletes it, and it never reaches the shared Task (B2, B12, B15).
- **Not available** — Reminders does not expose it to the bridge, or LFCP has no counterpart.

For people, the same list is the "Learn more" text in Obsidian (U П7):

> Title, due date, priority and completion sync both ways. Times, alarms, notes and repeat settings
> stay only in Reminders. The link in a reminder is used by LFCP Bridge; it doesn't open Obsidian.

## The inventory

The EventKit column is confirmed: it is what the bridge reads and writes in 0.6. The CloudKit Web
column comes from protocol research (R-002 §5), not from a live run of the bridge: the CloudKit Web
transport starts in 0.7, so nothing there has been verified against a real account. "Native" means
the protocol has the field; "not found" means the research did not find it; "unknown" means it was
not checked. Whether Reminders shows a field the bridge can store is checked separately.

| Reminders field | Visible to EventKit | Visible to CloudKit Web | LFCP counterpart | Decision |
|---|---|---|---|---|
| Title | yes | native (`TitleDocument`; written by editing the document, riskier than EventKit) | Task title | **Synced**, both ways. A line break becomes a space on the way to Reminders |
| Completed | yes | native (`Completed`, `CompletionDate`) | Task status and completion date | **Synced**, both ways (see below) |
| Due date (date only) | yes | native (`DueDate`, `AllDay`, `TimeZone`) | Task due date | **Synced**, both ways; only the date |
| Due time | yes | native (same `DueDate` field) | none | **Personal.** Kept when the date moves |
| Priority | yes | native (`Priority`, same 0/1/5/9 scale) | Task priority | **Synced**, both ways, in three buckets (see below) |
| Notes | yes | native (`NotesDocument`) | none | **Personal** |
| Alarms (by time or by place) | yes | native (alarm records, location triggers) | none | **Personal.** Never moved or deleted, even when one matches the due date |
| Early reminder | yes | native (`DueDateDeltaAlertsData`) | none | **Personal** |
| Repeat rule | yes | native (`RecurrenceRule`; completion runs on the server) | none | **Personal**, and it locks the Task's status and due date (see below) |
| Location | yes | native (`AlarmTrigger` with a location) | none | **Personal** |
| URL field of the reminder card | no: the card's field is not `EKReminder.url` | native (`Attachment` of type URL, a separate record) | none | **Personal**; the bridge does not see it and never touches it |
| Link of the bridge (`lfcp://task/…`) | yes, in `EKReminder.url` | no `url` field on the record; stored as a separate `Attachment` record | the Task's identity | **Used by the bridge**; Reminders does not show it on the card, and it does not open Obsidian |
| Tags | no (EventKit has none) | native (`Hashtag`, `HashtagIDs`) | none | **Not available.** Tags added in Reminders stay there |
| Flag | not reliably | native (`Flagged`) | none | **Not available** |
| Subtasks | not as a field | native (`ParentReminder`) | none | **Not available** |
| Images, attachments | no | unknown (only URL attachments are documented) | none | **Not available** |
| Sections inside a list | no | native (`ListSection`) | none | **Not available** |
| Start (scheduled) date | `EKReminder.startDateComponents` exists; its round trip and visibility in Reminders are not yet verified live | not found | Task scheduled date | **Not synced** in 0.6: a decision of the bridge, not a limit of the API |
| Assignee | no | unknown (the protocol has an "assigned" list, but no field was found; needs a traffic capture) | Task assignee | **Not synced.** A new reminder comes in unassigned |

## How the synced fields behave

- **Due date.** Only the date travels. If the due date is cleared in LFCP while the reminder has a
  time or an alarm, the bridge writes nothing and leaves the date, the time and the alarms alone; the
  person is asked (conflict `due_cleared_in_lfcp`).
- **Priority.** Three buckets. In Reminders 1–4 is high, 5 and 0 are none, 6–9 are low. In LFCP highest
  and high are high, normal is none, low and lowest are low. A change inside a bucket is not a change.
- **Completion.** A Task that is done or cancelled shows as completed in Reminders. A cancelled Task
  stays cancelled in LFCP when it is completed in Reminders; it never turns into done.
  "Completed" wins over "reopened" when the two sides disagree.
- **Repeating reminders.** A reminder that repeats locks the Task's status and due date: neither is
  synced while it repeats. Completing a repeating reminder in Reminders creates the next copy there,
  which the bridge does not treat as a new Task.
- **Both sides changed.** The shared Task wins, and the journal records `field.apple_overruled`. The
  time, the alarms and the notes of the reminder are kept.
- **Deleting.** The bridge never deletes a reminder. A Task that leaves the list's filter, or is
  deleted in the shared section, leaves its reminder in the list.

## Sources

- R-002 §5 (`apple-notes-bridge/research/r-002-cloudkit-reminders-protocol.md`): the CloudKit Web
  column; protocol research, not verified live. R-001 question 14: the start date in EventKit.
- B2, B12, B15 (`apple-notes-bridge/DECISIONS.md`): personal time, alarms and notes; the due-cleared
  conflict; alarms are never moved.
- D-010 §4.3 (capabilities) and §4.4 (field projections): which fields are declared and how each maps.
- R-023 F3: the URL field of the card is not the bridge's link.
- Checked by: `docs/devel/testing/verification-run.md` steps 1–13 and 21–23 (a live run), the
  adapter's tests for the projections.
