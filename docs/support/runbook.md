# Support runbook: needs-attention cases (E19)

This is the procedure for the rare cases the 0.6 app does not ask the user about. The plugin shows
the binding as **needs attention** with a structured code (`bindings[X].needsAttention.code`), an
**Export diagnostics** action and a **Contact support** link. Support resolves the case with the
`lfcp-bridge` command line of the app bundle. There is no promise of a UI for any of it; the
questions in the UI for these cases are planned for 0.7.

The runbook follows the recovery matrix of the architecture (§7.3), row by row. The commands in the
code blocks are executed by the L2 test `packages/host/test/support-matrix.test.ts` through
`support.sock` on the states `needs-attention.test.ts` defines, and the test fails when a command
below is never executed in the state of its own section. Running every command on a
packaged artifact is the acceptance of the packaged smoke, not of this document.

## How the commands run

- `lfcp-bridge` (in the bundle: `Resources/bin/lfcp-bridge`) is a thin client. It does not open
  EventKit or `bridge.sqlite`. It connects to `support.sock` of the running app host (directory
  `0700`, socket `0600`, the peer must be the same user). When the app is not running it starts it
  and waits up to 30 seconds for the socket; if the app does not come up it says so and exits with
  the "needs a person" code.
- The host runs a command in its own executor, serialized with the sync passes, and journals every
  command with the author `support CLI`. The only Reminders access is the app's own (one TCC grant).
- A command that needs a binding takes its id from `lfcp-bridge status`; one that needs a task,
  intent or reminder takes it from `quarantine list` or `links`.
- A refusal is an answer, not a fault. The refusals below stay refusals: do not work around them
  with the database, with another process or by editing Reminders data the command does not name.
- Exit codes: `0` done; a refusal, or an outcome that needs a person, exits non-zero and prints why
  (so does `migrate abort`, which ends with the migration `aborted`). A usage error exits with the
  usage code; an unknown migration id exits with the not-found code.

Commands every case starts with:

```sh
lfcp-bridge status
lfcp-bridge doctor
```

`status` lists the bindings with their state; `doctor` names the active causes (Reminders access,
helper, server, ownership marker, a missing list, another bridge's marker). Ask the user for
**Export diagnostics** when the case needs more than these two; the export replaces titles, URLs,
paths and error texts with one-time HMACs and the user sends it themselves.

## What each code stops

| Code | Stops |
|---|---|
| `unknown_outcome`, `ambiguous_match`, `shared_item` | only the affected tasks or fields (quarantine) |
| `import_ambiguous` | only new imports; everything else syncs |
| `foreign_bridge`, `ownership_lost`, `migration`, `bootstrap.list.unknown`, `bootstrap.marker.unknown`, `list_missing`, `helper_unavailable` | the whole binding |
| `safe_mode` | the whole bridge |

## `unknown_outcome` (update, completion, `restore_url`)

**Means.** A write to Reminders was sent and the answer was lost, so the bridge does not know if it
happened. The intent is in quarantine; only its task is held.

**Commands.**

```sh
lfcp-bridge quarantine list
lfcp-bridge quarantine accept <intent>
lfcp-bridge quarantine redo <intent>
```

**Person's choice.** Look at the reminder in Reminders. If the change is there: `accept` (the write
happened). If it is not: `redo` (a new operation key, the write is made again). For a `restore_url`
intent `accept` is the same as `redo`.

**Done when.** The conflict is closed and the intent is finished; `quarantine list` prints
`nothing in quarantine` for it.

**Refusals.** An intent that is not quarantined or already resolved is refused with the reason.

## `unknown_outcome` (create)

**Means.** A create was sent and the answer was lost: the reminder may exist without a link.

**Commands.**

```sh
lfcp-bridge quarantine accept <intent>
lfcp-bridge links
lfcp-bridge quarantine link <reminder> <intent>
```

**Person's choice.** `accept` searches all lists for the reminder by the task's link URL. Found: it
is linked. None: the task is released and the next pass creates it. Several found: `accept` is
refused and prints the candidate ids; the person picks the reminder and runs
`quarantine link <reminder> <intent>`, after deleting the extra copies in Reminders if they should
go. If Reminders could not be searched completely, the refusal prints no candidates, only a
placeholder `link` command: run `quarantine accept <intent>` again (after `doctor`) until the search
completes. Do not run `quarantine link` with an id that was not verified: the id must come from a
complete search (the several-candidates refusal) or be checked in Reminders to be the reminder that
carries this task's link.

**Done when.** The link is `linked`, or the task is released and recreated.

**Refusals.** Reminders not available (run `doctor`, try again); several candidates; an incomplete
search. None of these is retried silently. `quarantine link` is refused when another copy of the
task's reminder has no stable `externalId` (it cannot be ignored): the person removes that copy in
Reminders, then repeats `link`.

## `ambiguous_match`, `shared_item`

**Means.** `ambiguous_match`: several reminders claim one task. `shared_item`: the links of two
tasks claim the same reminder (one reminder, two tasks; it does not mean a reminder shared with
other people). In both cases the links are quarantined and only those tasks stop.

**Commands.**

```sh
lfcp-bridge quarantine list
lfcp-bridge links --binding <b>
lfcp-bridge quarantine link <reminder> <link>
lfcp-bridge quarantine ignore <reminder> <link>
```

**Person's choice.** `quarantine list` prints each quarantined link with the exact `link` and
`ignore` command for each candidate reminder.

- `ambiguous_match`: one entry. The person keeps one reminder (`link`) and the others are ignored
  (`ignore`), or decides that a reminder must not be synced (`ignore`).
- `shared_item`: two entries, marked `(shared_item)`, that show the same `reminder <id>`. Those two
  entries are the two claims; `links --binding <b>` shows them as two `quarantine (shared_item)` rows
  with that reminder. Open the reminder in Reminders and compare it with the two tasks in the plugin:
  the task the reminder was made for owns it (its title matches; the other task's entry also lists
  a reminder of its own among its candidates). For the other task run
  `quarantine ignore <reminder> <other task>`; the next pass matches that task again without this
  reminder. Then run `quarantine link <reminder> <owning task>` to close the owner's entry.

**Done when.** After the next pass, the entries of the affected links no longer appear in
`quarantine list` and those links are `linked` in `links --binding <b>`. Entries of other links may
remain; they do not block completion. `status` prints only a quarantine count, so check after the
next pass with `quarantine list` and `links --binding <b>`; if the collision is still there, the
entries come back and the steps are repeated.

**Refusals.** A candidate without a stable `externalId` (for example a reminder not yet synced to
iCloud) cannot be ignored, so a `link` that would have to ignore it is refused with "cannot be
ignored (no external id)". Procedure: the person deletes that duplicate in Reminders, then runs
`quarantine list` again and repeats `link`. A reminder that is not a candidate of the link is
refused.

## `import_ambiguous`

**Means.** An import could not be told apart from an existing task. A hold stops **new imports
only**; the rest of the binding syncs.

**Commands.**

```sh
lfcp-bridge links --binding <b>
lfcp-bridge resume --accept import_ambiguous --binding <b>
```

**Person's choice.** With the user, check `links` and the list in Reminders for duplicates and
delete the ones that should not become tasks. Then accept.

**Done when.** The hold is lifted and the import goes on at the next pass.

**Refusals.** Imports that are being sent to LFCP at that moment: the command asks to try again when
they finish.

## `bootstrap.list.unknown`

**Means.** Creating the Reminders list was sent and the answer was lost; whether the list exists is
unknown. The binding does not continue.

**Commands.**

```sh
lfcp-bridge doctor
lfcp-bridge bind --resolve-list <b> <listId>
lfcp-bridge bind --resolve-list <b> none
```

**Person's choice.** `doctor` prints the candidate ids on the binding's line:
`bootstrap waits for a person: unknown list …; lists titled "LFCP · …": <id>[, <id>]` (`none` when
Reminders has no list with that title; `doctor` prints the line only while Reminders answers, so
fix access first). The ids are the EventKit ids of the lists that carry exactly the binding's
title. Match one to the intended list in Reminders: the bridge's list is the one with that title
and no reminders in it, because the marker is written after the list. If there is exactly one, give
its id (`<listId>`). If the user made lists with the same title, rename or delete those, run
`doctor` again and give the remaining id. If `doctor` shows `none`, answer `none` (the list is
created again).

**Done when.** The bootstrap continues and the binding goes on to the next step.

**Refusals.** `none` is refused (`list_exists`) while a list with that title is in Reminders: the
person renames or deletes it first, then answers `none`. Also: a binding that is not waiting on this
answer; an id that is not a list; a list that could not be read completely (`doctor`, try again).

## `bootstrap.marker.unknown`

**Means.** Writing this bridge's ownership marker was sent and the answer was lost.

**Commands.**

```sh
lfcp-bridge bind --retry-marker <b>
lfcp-bridge bind --resolve-marker <b> <markerId>
lfcp-bridge bind --resolve-marker <b> none
```

**Person's choice.** `--retry-marker` reads the list. If it finds markers it is refused with
`marker_exists` and prints their ids: the person picks the one this bridge wrote and runs
`--resolve-marker <b> <markerId>`. If none exists, `--retry-marker` writes the marker again (or
`--resolve-marker <b> none` records that none was written and writes it).

**Done when.** The bootstrap is finished: the code is gone and `status` shows the binding as
`pending_dry_run`. The binding is not `active` yet. The activation is the dry run and the
approval, and at this head no app-side command does it: `support.sock` does not accept the 0.5
`dry-run` and `approve`, and the app has no approval step for a bootstrap that support finished.
The activation step stays unavailable; do not run those two commands on the user's machine outside
the app. Tell the user the binding is bound and waiting for approval.

**Refusals.** `marker_exists` (above); markers not readable (`doctor`, try again); a binding that is
not waiting on this answer.

## `ownership_lost`

**Means.** The ownership marker in the list is gone or no longer this bridge's.

**Commands.**

```sh
lfcp-bridge doctor
lfcp-bridge status
```

**Person's choice.** First make sure no other bridge is using the list (B16): `doctor` names a
foreign marker. Then, in the plugin, **Remove from Reminders** for the section, and turn the section
on again. That makes a new list (B17); the old reminders are left as they are. There is no adopt or
takeover command in 0.6, so do not edit the old list's marker.

**Done when.** The old binding is `removed` and the new one is `active`.

**Refusals.** Removing the binding is refused while Safe Mode or Stop blocks it.

## `foreign_bridge`

**Means.** The list carries the marker of another bridge instance; this one holds the binding.

**Commands.**

```sh
lfcp-bridge doctor
```

**Person's choice.** `doctor` names the other instance. Turn that bridge off (in the plugin:
Devices) and delete its service reminder in Reminders. Do not delete the marker before that bridge
is off.

**Done when.** The ownership check of the next pass finds only this bridge's marker and lifts the
persisted hold by itself. There is no command that lifts this hold, and `doctor` is read-only, so
it does not lift it: after the marker is gone it can still print `holds: foreign_bridge` for the
binding until that pass. Verify with `doctor` after the pass: no `another bridge marks this
section` and no `holds: foreign_bridge`. If either is still there, the other bridge's marker is
still in the list.

**Refusals.** None: `doctor` is read-only.

## `migration`

**Means.** A move of sections to a new installation did not finish; the binding is held.

**Commands.**

```sh
lfcp-bridge migrate status
lfcp-bridge migrate resume <id>
lfcp-bridge migrate abort <id>
lfcp-bridge migrate resume
lfcp-bridge migrate abort
```

`migrate resume` and `migrate abort` without `<id>` take the only unfinished migration.

**Person's choice.** `status` shows the phase, and the choice depends on it.

- `pairing`, `catching_up`: resume when the new installation can catch up; abort when the move
  should not happen (the old installation stays the owner). These are the only phases where abort
  is accepted.
- `switching` and later (`switched`, `closing`): abort is refused ("after switching only forward").
  The only way is `migrate resume`, which goes on from the stored phase.
- `awaiting_revocation`: the new installation owns the sections and the old device must be revoked.
  Revoke the old device in the plugin, then run `migrate resume <id>` again; resume prints
  `revoke the old device …` and keeps the phase until the revocation is proven. Abort is refused.

**Done when.** The migration is `done` (after `awaiting_revocation` resume saw the revocation) or
`aborted` (`migrate status` shows the phase), and the hold is gone.

**Refusals.** No migration (under way, or with that id): `migrate: no migration`, not-found exit code. A
resume that finds the new installation not live prints the block reason and exits non-zero; a
migration the bridge aborted (work appeared during the pairing) says so, and `sections add` is run
again later. `migrate abort` in `switching` or later, and in a finished migration, is refused with
the phase.

## `list_missing`

**Means.** The bound Reminders list was deleted.

**Commands.**

```sh
lfcp-bridge doctor
```

**Person's choice.** `doctor` says the list is gone. In the plugin, **Remove from Reminders**, then
turn the section on again: a new binding and a new list are made. The deleted list is not restored.

**Done when.** The old binding is `removed`; the new one is `active`.

**Refusals.** `bind` and `unbind` are not support commands; the removal is made by the plugin.

## `helper_unavailable` (after three failed Try again)

**Means.** The helper did not answer after the restart budget and three [Try again] failures within
24 hours; the tries are stopped until support resolves it.

**Commands.**

```sh
lfcp-bridge doctor
lfcp-bridge resume --binding <b> --accept helper_unavailable
```

**Person's choice.** `doctor` names the cause (Reminders access revoked, helper missing, server).
Fix it first: grant access in System Settings, reinstall the app. Then accept.

**Done when.** The supervisor starts the helper and it answers; blocked writes go at the next pass.

**Refusals.** The code is not accepted by `resume`. A binding with no such hold is not a refusal:
`resume` prints `no hold helper_unavailable on <b>` and exits `0`; nothing was lifted and nothing
shows the helper has recovered, so check `doctor` and `status` before telling the user it is fixed.

## `safe_mode`

**Means.** Safe Mode is on (the bridge stopped writing) and its one automatic try, if approved, was
spent. The whole bridge is stopped.

**Commands.**

```sh
lfcp-bridge doctor
lfcp-bridge safe-mode reset
```

**Person's choice.** Find the cause with `doctor` and **Export diagnostics**, and fix it: TCC
(Reminders access), the helper, the server connection. Then reset.

**Done when.** The answer is `Safe Mode off: the next pass runs` and the blocked writes go by
themselves at the next pass.

**Refusals.** `safe-mode reset` is refused, with the cause, while `doctor` shows an active cause
(TCC, helper, server); Safe Mode then stays on. With Safe Mode off it says so and does nothing.
Without the word `reset` it is a usage error.
