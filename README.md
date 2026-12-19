# LFCP Bridge

LFCP Bridge keeps a shared section of an Obsidian note in step with a list in Apple Reminders, so the
tasks you share show up on your iPhone and Mac. It runs as an app in the menu bar of your Mac and
works as one more device of yours. You set it up from Obsidian: **you do not need Terminal**.

Needs macOS 15.0 or later (Apple silicon or Intel), the Shared Tasks plugin for Obsidian, and the
same Apple ID on the devices where you want to see the reminders.

## Install and connect

1. In Obsidian, open Settings → Shared Tasks → **Connect Apple Reminders**, then **Download for Mac**.
2. Open the downloaded `.dmg`, drag **LFCP Bridge** to Applications and open it. macOS asks once
   whether to open an app downloaded from the internet: **Open**.
3. In the Welcome window, press **Continue** and **Allow** access to Reminders. The app takes you back
   to Obsidian by itself. If it does not, open Obsidian → Settings → Shared Tasks → Connect Apple
   Reminders, or paste the connection link with **Other ways ▸ Paste connection link**.
4. The app shows a code like `k7qm-2xd4-rw5a-hn3e`. Check that Obsidian shows the same one and
   answer **Yes, it matches**.
5. In a note, switch a shared section on in the section pane and press **Turn on**. A list named after
   the section appears in Reminders.

If the app is already installed, connecting takes four actions: Connect, Yes, the section switch,
Turn on. If you used the 0.5 tech preview, LFCP Bridge 0.6 connects differently: your old synced lists
stay in Reminders; connect again and turn the sections on.

If the app asks to start at login (System Settings → General → Login Items), allow it, so syncing
continues after you restart the Mac.

## What syncs

Title, due date, priority and completion sync both ways. Times, alarms, notes and repeat settings stay
only in Reminders. The link in a reminder is used by LFCP Bridge; it doesn't open Obsidian. The
complete list of fields, with what happens to each: [docs/fields.md](docs/fields.md).

The bridge never deletes a reminder and never moves or deletes your alarms. A task that leaves the
section's filter, or is deleted from the shared section, stays in the list in Reminders.

## Day to day

The menu bar icon shows the state: normal, a dot when something needs your attention, or a crossed-out
icon when syncing is stopped. The menu has:

- the status and your sections; a question about a section comes with its buttons, and macOS shows a
  notification once per question;
- **Pause syncing** / **Resume**;
- **Paste connection link…**, **Check…** (a check of the bridge's own setup on this Mac);
- **Export diagnostics…** — saves a zip you send to support yourself; it contains no task names, list
  names or links ([what it holds](docs/reference/diag-schema-v1.md));
- **Settings ▸ Install updates automatically** and **Check for Updates…**; updates install quietly
  when you quit the app or at night;
- **Disconnect from Obsidian…**, **Uninstall…**, **Quit**.

The same questions and status appear in Obsidian, next to the section.

## Update, disconnect, uninstall

- **Update.** Automatically, or **Check for Updates…**. The app does not ask for access again.
- **Disconnect from Obsidian…** stops syncing and removes this Mac as a device, without removing the
  app.
- **Uninstall…** does the same and removes the app. Your lists in Reminders stay. Obsidian finishes
  disconnecting the Mac the next time it is open on a computer where you manage devices. If some
  changes were not confirmed, the app tells you and offers **Export diagnostics first** or **Uninstall
  anyway**.

## If something goes wrong

The app tells you what happened and what to press. If it asks you to contact support, use **Export
diagnostics…** and send the file. Support works with the `lfcp-bridge` command line inside the app
bundle: [docs/support/runbook.md](docs/support/runbook.md). **The command line is for support, not for
users.**

## Limits

- **One bridge per Apple ID.** A second bridge is detected and stops (hold `foreign_bridge`); nothing
  locks. Moving to another Mac: remove the Mac in Obsidian (the plugin's list of devices), uninstall the app on the old Mac, then install the app on the new one and connect it from the plugin. If a list is in the way, contact support.
- **Only the fields in [docs/fields.md](docs/fields.md) sync.** Tags, subtasks, flags, images,
  attachments and scheduled dates do not.
- **A personal time or alarm wins** over clearing the due date: that becomes a question, not a write.
  A reminder you made repeating locks the task's status and due date.
- **No guessing.** A write whose outcome is unknown is never repeated by itself: you are asked, or it
  goes to support.
- **Writes depend on certification.** The bridge writes to your ordinary lists only on a build and a
  macOS version that were certified together; otherwise it shows a preview and does not write.
- **Mobile Obsidian** shows the status only; answer questions on your computer or in LFCP Bridge on
  your Mac.

## For developers and support

The rest of this page is for people who build or support the bridge. Design: D-010
(`design-b-010.md`); the map of this repository: [docs/NAVIGATOR.md](docs/NAVIGATOR.md).
The bridge is a Node 24 host plus a Swift shell and an EventKit helper, packaged as
`LFCP Bridge.app`. Running it from source in Terminal (`lfcp-bridge run`, the runbook in
[docs/guides/running-the-bridge.md](docs/guides/running-the-bridge.md)) is a development and support
path; the 23-step verification scenario is in
[docs/devel/testing/verification-run.md](docs/devel/testing/verification-run.md).

## Layout

| Path | What |
|---|---|
| `packages/host` | `@openlfcp/bridge`, bin `lfcp-bridge`: CLI, long-running process, bridge database, intent executor, guards, LFCP side |
| `packages/reminders` | `@openlfcp/bridge-reminders`: the Apple Reminders adapter (projections, reconciliation, matching, filter), its transport contract and the fake transport |
| `packages/transport-eventkit` | `@openlfcp/bridge-transport-eventkit`: the Node side of the Swift helper |
| `app/` | Swift shell `LFCP Bridge.app`: status item, menu, the host's supervisor |
| `helper/` | Swift helper `LFCP Reminders Helper.app` (EventKit, stdio JSON-lines) |
| `scripts/check-boundaries.mjs` | package boundaries (D-010 §1.1) |

Boundaries: `reminders` never imports `host`; a `transport-*` package imports only the
adapter's `transport` and `capabilities`.

## Development

Node 24 (`.node-version`) and pnpm 10.

```sh
node scripts/sdk-ts-pack.mjs   # the SDK pin: needs a clone of openlfcp/sdk-ts in ../sdk-ts
pnpm install --frozen-lockfile
pnpm build        # tsc -b
pnpm lint         # biome, package boundaries
pnpm typecheck    # tsc -b, and the tests' types
pnpm test         # vitest
```

Until `@openlfcp/*` 0.7.0 is on npm, the LFCP SDK is built from the sdk-ts commit in
`sdk-ts.lock` and packed into `vendor/sdk-ts/`: [docs/devel/sdk-pin.md](docs/devel/sdk-pin.md).

## License

Apache-2.0. See [LICENSE](LICENSE).
