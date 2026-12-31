# Changelog

## 0.6.1 — unreleased

- **Newer service profile.** A paired `C` whose profile is newer than this bridge knows is not
  opened and none of its requests run; the menu shows "Update LFCP Bridge" (architecture §3.5a).
- **Mixed-versions tests.** `packages/host/test/mixed-versions.test.ts` is the T§3 suite; automatic
  updates are switched on in a release when it is green.

## 0.6.0 — unreleased

The bridge becomes an app: `LFCP Bridge.app` in the menu bar (macOS 15.0 or later, universal
arm64 + x86_64), set up and controlled from the Shared Tasks plugin in Obsidian through a service
resource `C` (SERVICE-CONTROL-PROFILE-01). A person installs the app and grants access to Reminders;
there is no Terminal step. The command line stays for support only. What works and the limits:
[README](README.md); the fields: [docs/fields.md](docs/fields.md).

Upgrading from 0.5: 0.6 connects differently. Old synced lists stay in Reminders; connect again from
Obsidian and turn the sections on. The 0.5 bindings are unbound after the Reminders access is granted.

- **App and install.** A Swift menu-bar shell supervises the host; DMG built and notarized in CI
  (`release.yml`); the first-run window, the Reminders access request, start at login, the menu
  (status, questions, Pause/Resume, Check…, Export diagnostics…, updates, Disconnect, Uninstall).
- **Updates.** Sparkle 2 with EdDSA signatures; an update installs silently through the normal
  shutdown (`shutdown{update}`), the write gate re-checks the new build on its first start, and the
  menu has a Check for Updates entry and an automatic-updates toggle. Automatic updates are on in a
  release only when the mixed-versions tests passed in the same run.
- **Connecting from Obsidian.** The plugin pairs with the app over `C` with a code both sides show;
  sections are previewed and turned on, turned off and removed from Obsidian, one question per
  section at a time. A connection budget and 429 back-off with jitter protect the server.
- **Uninstall and Disconnect** finish current changes, remove the bridge's own reminders, ask Obsidian
  to disconnect the Mac and report a result per section; an interrupted run continues at the next
  launch.
- **Writes are gated by certification.** The bridge writes to ordinary lists only on an artifact
  (build, helper, macOS) whose signed certification manifest matches; otherwise it shows a preview.
  Verification bindings (`certification-test on`) write to `LFCP Verify · …` lists.
- **Guards as questions.** Holds, needs-attention codes, partly-synced status, helper failures and
  Safe Mode surface in the plugin and the menu; Safe Mode is retried once automatically after an hour (E-047).
- **Support.** `lfcp-bridge` in the bundle is a thin client of the running host through `support.sock`
  (`status`, `doctor`, `quarantine`, `bind` decisions, `migrate`, `resume`, `stop`, `links`,
  `safe-mode reset`, `certification-test`, `export`); every command is journaled as "support CLI".
  `lfcp-bridge links` lists the links of the bindings with the reminder ids. The support runbook covers
  each needs-attention code ([docs/support/runbook.md](docs/support/runbook.md)).
- **Export diagnostics.** A zip with an allow-list schema (`diag-schema v1`), structured error codes
  and crash signatures; titles, URLs, paths and error texts are replaced by one-time HMACs.
- **Documentation.** README for people who install the app; [docs/fields.md](docs/fields.md) (what
  syncs and what stays personal); the live helper checklist step 7 (the URL field of the card is not
  the bridge's link, F3); [verification-run.md](docs/devel/testing/verification-run.md) describes the
  automated 23-step scenario with the CI/human split.
- **Changed command syntax.** `bind` decisions take the binding as the flag's value:
  `bind --resolve-list <binding> <list id>|none`, `--resolve-marker <binding> <marker id>|none`,
  `--retry-marker <binding>`. The 0.5 form with `--binding` is still accepted.
- **Removed.** `verify --record` and `writesVerified`: the manifest gate replaces the owner's
  recorded run (E-051).
- **Developer tooling.** A test host on the fake Reminders account, packed for other repositories'
  L2 tests ([docs/devel/test-host.md](docs/devel/test-host.md)); the nightly synthetic year of `C`;
  `scripts/check-runbook.mjs` checks the guides' commands against the CLI sources.

## 0.5.0 — 2026-11-12 (tech preview)

First release of `lfcp-bridge`: an LFCP shared section ↔ an Apple Reminders list, run from the
Terminal on a Mac. Experimental: commands and the database may change between versions. What works
and the known limits: [README](README.md).

- Host `lfcp-bridge`: pairing as one more device of the person, bindings, `dry-run`/`approve`,
  the long-running `run` process, journal (`log`), `status`, STOP/`resume`, Safe Mode.
- Apple Reminders adapter, both directions: title, due date (date only), priority, completion.
  Reminders are never deleted; personal time, alarms and notes stay in Reminders.
- Guards: holds, hourly limits on unlinks, imports and status changes (strict for the first
  24 hours), ownership marker against a second bridge.
- Swift helper `LFCP Reminders Helper.app` 0.3.1 (EventKit, stdio JSON-lines): a deadline on every
  EventKit call; a stalled helper is restarted by the host with backoff.
- Unknown write outcomes go to quarantine, never repeated by themselves:
  `lfcp-bridge quarantine` lists them and resolves them (`accept`, `redo`, `link`, `ignore`).
- Writes to normal bindings need the owner's verification run on that Mac
  ([verification-run.md](docs/devel/testing/verification-run.md)), recorded with
  `lfcp-bridge verify --record`; until then bindings only dry-run.

Verified live on macOS 26.5 (checklist steps 1–20, helper 0.3.1). Steps 21–23 (both-side edit,
lost write answer, repeating reminder) are covered by automated tests on the fake transport;
their live run was not done
before this release.
