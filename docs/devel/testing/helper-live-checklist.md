# Helper: live EventKit check (for the owner)

What can only be checked on a Mac with access to Reminders (a person clicks the TCC dialog). The rest
is covered without TCC:

- `helper/scripts/build.sh` — HelperCore tests on the memory backend;
- `helper/scripts/smoke.mjs` — the whole app: `status`, `serve`, `open` + FIFO, exit when the host pid dies.

The live run writes **only** to a new list, `LFCP Verify · Helper <time>` (verification mode, D-010 r4
§7.6). Real lists are not touched: the helper refuses to write outside `LFCP Verify · …`, which check 2
proves.

## Commands

Run from a checkout of this repository:

```sh
cd helper
scripts/build.sh
scripts/sign-dev.sh --login-keychain
node scripts/smoke.mjs
node scripts/live-check.mjs
```

- `scripts/sign-dev.sh --login-keychain` creates the self-signed certificate "LFCP Bridge Dev" in the
  login keychain once and signs the app with it. Without the flag the script only reads the login
  keychain and stops if the certificate is missing. At the first signing macOS may ask "codesign wants
  to use the key…" → **Always Allow**.
- `live-check.mjs` starts the app through `open`, as the bridge does. The first run shows the dialog
  "LFCP Reminders Helper" → Reminders → **Allow**.
- Manual steps are highlighted in yellow; press Enter after each. `s` + Enter skips a step.
- The result is `helper/build/live-check-<time>.json`; send it back.
- Without an iPhone and manual steps: `node scripts/live-check.mjs --no-manual`.

After the run, delete the list "LFCP Verify · Helper …" in Reminders by hand: the helper never deletes
lists.

## What `live-check.mjs` checks

| # | Check | How |
|---|---|---|
| 1 | The app is its own TCC subject (parent `launchd`), and access was granted to it, not to Terminal | `ready.parentPath`, `access.request` |
| 2 | The write gate: without `hello writes` → `writes_disabled`; in verification mode only `LFCP Verify · …` | `lists.create` |
| 3 | `lists.create`; a repeated title → `list_exists` | — |
| 4 | create: `written` equals what is read back; idempotent by link; a full snapshot | `items.create`, `items.snapshot` |
| 5 | update with the current `rev`; a stale one → `conflict_changed`; the `rev` in the answer equals the record's `rev` | `items.update`, `items.get` |
| 6 | **Manual.** A time of 09:00, a note and an alarm set by a person survive the bridge changing the date (B2, B15); `dueDate: null` → `personal_conflict` (B12) | iPhone + `items.update` |
| 7 | **Manual (F3).** The bridge's link lives in `EKReminder.url`, and Reminders.app (iOS and macOS 26) does not show that field. The "URL" field on the reminder card is a different store that EventKit cannot see. The script checks what can be observed: (a) the helper reads the link back; (b) an `https://example.com` a person types into the card's "URL" field does not touch the link; (c) `restoreUrl` when the link is already there answers ok and writes nothing. The link is not visible on the card — expected, and the person-facing text says so ("The link in a reminder is used by LFCP Bridge; it doesn't open Obsidian"). `restoreUrl` on an empty link and on a foreign URL (`personal_conflict`) is covered in `helper/Tests/HelperCoreTests/WriteTests.swift`: Reminders cannot produce that state | iPhone + `items.get`, `items.restoreUrl` |
| 8 | Markers: create (a completed item), idempotence, retire only the exact marker | `markers.*` |
| 9 | `EKEventStoreChanged` after its own write and after an edit from the iPhone (with a delay) | `changed` events |
| 10 | **Manual.** `sleep` / `wake` from NSWorkspace | put the Mac to sleep for ~30 s |

In the automated scenario (`verification-run.md`, step 11) this check is the part that only a person
can do: typing a URL into the card on the iPhone.

## Beyond the script

1. **The signature survives a rebuild (O6).** After a successful run:
   ```sh
   scripts/sign-dev.sh
   node scripts/live-check.mjs --no-manual
   ```
   There must be no second TCC dialog, and the first check is `full Reminders access granted`. If a
   dialog appears, record it: TCC did not accept the stable signature.
2. **Stale object, `-3002`, delays, repeats** — the R-001 spike run (the helper has the same EventKit
   behaviour). Three values of its `results.json` matter for the bridge's gate (§7.6):
   - `questions.alarms.staleObjectWrite.userNotesPreserved`;
   - `questions.alarms.notesUntouched`;
   - `questions.identity.timeline`.
3. **TCC in Settings.** System Settings → Privacy & Security → Reminders must list "LFCP Reminders
   Helper", not Terminal. Turning access off while the helper runs sends the `access_changed` event.

## What is checked nowhere but in a live run

- That `requestFullAccessToReminders` from an LSUIElement app started with `open -g` shows its dialog
  over other windows.
- That `NSWorkspace` delivers `didWake` / `willSleep` to a process without windows
  (`NSApplication.shared`, `.accessory`).
- That EventKit saves only the changed properties: a `title` / `priority` / `completed` / date write
  leaves notes, time and alarms alone (check 6, plus stale-object from R-001).
- `com.apple.reminderkit -3002`: it cannot be reproduced on demand. A repeat with `reset()` is checked
  only by a unit test of the policy.
