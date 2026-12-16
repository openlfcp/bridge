# Support runbook: needs-attention cases (E19)

This is the procedure for the rare cases the 0.6 app does not ask the user about. The plugin shows
the binding as **needs attention** with a structured code (`bindings[X].needsAttention.code`), an
**Export diagnostics** action and a **Contact support** link. Support resolves the case with the
`lfcp-bridge` command line of the app bundle. There is no promise of a UI for any of it; the
questions in the UI for these cases are planned for 0.7.

The runbook follows the recovery matrix of the architecture (§7.3), row by row. The commands in the
code blocks are executed by the L2 test `packages/host/test/support-matrix.test.ts` through
`support.sock` on the states `needs-attention.test.ts` defines, and the test fails when a command
below is never executed or a command it executes is not written here. Running every command on a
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
is linked. None: the task is released and the next pass creates it. Several found, or Reminders
could not be searched completely: `accept` is refused and prints the candidates; the person picks
the reminder (ids from `links` or the refusal) and runs `quarantine link <reminder> <intent>`, after
deleting the extra copies in Reminders if they should go.

**Done when.** The link is `linked`, or the task is released and recreated.

**Refusals.** Reminders not available (run `doctor`, try again); several candidates; an incomplete
search. None of these is retried silently.

## `ambiguous_match`, `shared_item`

**Means.** Several reminders claim one task (`ambiguous_match`), or a reminder is shared with other
people (`shared_item`). The link is quarantined.

**Commands.**

```sh
lfcp-bridge quarantine list
lfcp-bridge quarantine link <reminder> <link>
lfcp-bridge quarantine ignore <reminder> <link>
```

**Person's choice.** `quarantine list` prints the candidates with the exact `link` and `ignore`
command for each. The person keeps one reminder (`link`) and the others are ignored (`ignore`), or
decides that a reminder must not be synced (`ignore`).

**Done when.** `quarantine list` is empty for the link and the link is `linked`.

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
lfcp-bridge links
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

**Person's choice.** Look for the list ("LFCP · …") in Reminders. It exists: give its id
(`<listId>`). It does not: `none` (the list is created again).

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
```

**Person's choice.** `--retry-marker` reads the list. If it finds markers it is refused with
`marker_exists` and prints their ids: the person picks the one this bridge wrote and runs
`--resolve-marker <b> <markerId>`. If none exists, `--retry-marker` writes the marker again (or
`--resolve-marker <b> none` records that none was written).

**Done when.** The binding is `active`.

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

**Done when.** The next pass or the next `doctor` no longer names it and the hold is lifted by the
bridge itself. There is no command that lifts this hold.

**Refusals.** None: `doctor` is read-only.

## `migration`

**Means.** A move of sections to a new installation did not finish; the binding is held.

**Commands.**

```sh
lfcp-bridge migrate status
lfcp-bridge migrate resume <id>
lfcp-bridge migrate abort <id>
```

`migrate resume` and `migrate abort` without `<id>` take the only unfinished migration.

**Person's choice.** `status` shows the phase. Resume when the new installation can catch up;
abort when the move should not happen (the old installation stays the owner).

**Done when.** The migration is finished or `aborted` (`migrate status` shows the phase), and the
hold is gone.

**Refusals.** No migration (under way, or with that id): `migrate: no migration`, not-found exit code. A
resume that finds the new installation not live prints the block reason and exits non-zero; a
migration the bridge aborted (work appeared during the pairing) says so, and `sections add` is run
again later.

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

**Refusals.** The hold is not set for this binding or the code is not accepted by `resume`.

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
