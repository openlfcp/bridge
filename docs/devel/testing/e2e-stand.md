# L6 e2e stand

The stand of `.github/workflows/e2e.yml` (T§2 L6, T§4 items 1–4): the Dev-candidate DMG of the
release chain, installed the way a user does on a fresh `macos-15` (arm64) runner, then scenarios
through public control only (the installed `lfcp-bridge` CLI and the app's own windows; no hooks).

`scripts/e2e/stand.sh <dist> <work> [ID...]` does, in order:

1. checks the DMG's app, and again the installed copy, against `artifact-manifest.json`
   (`scripts/release/artifact-manifest.mjs check`: slice cdhashes, file hashes);
2. copies the app to `/Applications`, adds the Reminders TCC row for the shell
   (`scripts/l3/tcc-grant.sh`), starts it once, then starts it again through launchd (`kickstart`);
3. runs GATE-PREVIEW, which is mandatory and first: with no verification mode and no manifest entry
   the app is in preview, Turn on is unavailable (`cert.state` is not certified), the helper's writes are off (its process still runs to read);
4. runs `lfcp-bridge certification-test on`, checks the fault switch (`certification-test fault <kind>`
   for each kind arms without env vars, the journal's `fault.armed` is authored "support CLI", and the
   command is refused with the mode off), then the scenarios named on the command line;
5. writes `l6-report.json`: `{manifestSha256, artifactSliceId, arch, macOS, osBuild,
   scenariosVersion, mode: "certification-test", verdict, results:[{id,status,evidence}]}`, one row
   per ID that `scenarios/scenarios-v1-auto.json` requires at L6. Only `pass` counts: a missing ID,
   `skipped`, an infra error, known-failing or continue-on-error do not.

## Adding a scenario (the extension point)

1. Put an executable `scripts/e2e/scenarios/<ID>.sh` (the ID is in `scenarios-v1-auto.json` at level
   L6). It gets `E2E_CLI`, `E2E_APP` and `E2E_DATA`; exit 0 is `pass`, anything else `fail`, its
   output tail is the evidence.
2. Add the ID to `SCENARIOS` in `e2e.yml` (it runs after `certification-test on`).

`scripts/e2e/l6.mjs run <dir> <ID>...` is the runner (an ID with no script is `missing`, a script
that cannot start is `infra-error`); `l6.mjs report` writes the report and exits 0 only on a full
pass. GATE-PREVIEW, SMOKE-CONNECT, SMOKE-QUESTION-ANSWER, the ten support smoke scenarios and SMOKE-UPDATE are implemented here, so the job's own gate is that every ID the
stand was asked to run passed, and the report shows the rest as `missing`: not certified. The
`verdict.mjs --level L6` step only prints the full verdict until the later parts of E-054 land;
then it becomes the job's gate.

## The smoke scenarios

The app is driven through Accessibility (`scripts/app/ax`, S-5: `ax-grant.sh` writes the TCC row of the
runner agent); the person at Reminders is `scripts/l3/person`. A test LFCP client (`packages/host/test/
smoke.l6.test.ts`, run with `E2E_AX` set) stands in for Obsidian against the reference server the stand
starts. The menu lists a section only after the next host status (pause/resume), so the question scenario
pauses and resumes from the menu before it reads the card.

SMOKE-QUARANTINE-ACCEPT-CREATE, SMOKE-MARKER-RETRY-RESOLVE, SMOKE-QUARANTINE-IGNORE and SMOKE-NO-EXTERNAL-ID-REFUSAL
(E-054.4.3.2) are the support smoke (A§7.3, TESTING §3): each sets up a section through the test LFCP client
(`bound()` in `smoke.l6.test.ts`) and breaks it through the CLI's fault switch or the person app
(`scripts/l3/person`, which can read a list's reminders and set a reminder's URL), then decides with the
installed `lfcp-bridge` and checks that the journal's `support.command` is authored «support CLI». The
ambiguous match of the IGNORE and NO-EXTERNAL-ID scenarios is built publicly: a second reminder carrying the
Task's link URL. They run before SMOKE-UPDATE.

SMOKE-MIGRATE-STATUS, SMOKE-SUPPORT-JOURNAL-AUTHOR, SMOKE-SUPPORT-SERIALIZED and SMOKE-SAFE-MODE-RESET (E-054.4.4) use the
installed `lfcp-bridge` only. SERIALIZED sends two `quarantine accept` calls for one intent while a new Task keeps passes
running: one decides, the Task keeps one reminder. SAFE-MODE-RESET gets Safe Mode with `launchctl kickstart -k` (two crashed
runs), stops the reference server so doctor sees the cause, expects `safe-mode reset` refused, restarts the server and expects it to work.

SMOKE-CLI-OPENS-APP and SMOKE-CLI-NO-HELPER (E-054.4.5) are shell scenarios over the process table (`scripts/e2e/cli-tree.sh`:
`ps` sampled every 50 ms while the CLI runs, and a PATH shim recording the CLI's `open` arguments). Both stop the app and run the installed `lfcp-bridge` (`status`; NO-HELPER runs
`status` twice). OPENS-APP expects the same command to succeed with the app started, not as a descendant of the CLI (`open -b` hands
the start to launchd). NO-HELPER expects no `lfcp-reminders-helper` below the CLI and any running helper to descend from the
app's host. They run before SMOKE-UPDATE.

SMOKE-UPDATE (E-054.4.1) is the one scenario that replaces the installed app: it builds Dev candidates N
and N+1 (`scripts/app/update-fixture.sh`, shared with the L5 `update-test.sh`; one certificate, a local
EdDSA-signed feed in Info.plist, no hooks), installs N over the stand's app, and updates it through the
menu's «Check for Updates…» and Sparkle's own buttons. It must stay last in `SCENARIOS`.

SMOKE-SECTION, SMOKE-PREVIEW-TURN-ON, SMOKE-TURN-OFF-ON and SMOKE-REMOVE (E-054.4.2) have no script on
this stand: every lifecycle action there comes from Obsidian, so only the obsidian repository's native
harness (`native.yml`, `specs/l6-bridge.e2e.mjs`, TESTING.md §4 step 3) can run them, with the release
plugin; it drives the bridge's menu through the same AX driver and emits their per-ID results, which
`verdict.mjs --level L6` merges with this stand's report.

Start that run from the obsidian repository, on main, with a release.yml run id of this repository
(its artifact `release-dry-run` is installed):

```sh
gh workflow run native.yml -R openlfcp/obsidian --ref main -f bridge_run=<release.yml run id> -f os=macos-15
```

Last green run: https://github.com/openlfcp/obsidian/actions/runs/50845229220 (macos-15, Obsidian 1.14.4,
bridge_run 50842559706 from bridge main 1283e3d, 2026-12-21): SMOKE-SECTION, SMOKE-PREVIEW-TURN-ON,
SMOKE-TURN-OFF-ON and SMOKE-REMOVE are `pass` in its L6 report.

## The verification steps

STEP-01, STEP-02-03, STEP-04, STEP-05, STEP-06, STEP-07-09, STEP-10 and STEP-12 (E-054.5.1, T§5 steps 1–12) are the
L3 steps of `scenarios.l3.test.ts` on the installed app: P (the test LFCP client) edits the Task of a bound section, the
person app (`scripts/l3/person`, whose `show` also reports the due date, its time and the URL field) edits the reminder, and
each step waits on the other side through public reads only (the CLI's `links`, P's replica, the person). Each
`scripts/e2e/scenarios/STEP-*.sh` runs the one test of `smoke.l6.test.ts` named after it. They run before SMOKE-UPDATE.
Step 11 (the card's URL field) is manual (H-5).

E-054.5.2 adds STEP-13, STEP-14-16-19, STEP-17-18, STEP-20, STEP-21, STEP-22 and STEP-23 the same way. The guards of
14–16 and 19 are answered at the status item's menu (the card's button, as in SMOKE-QUESTION-ANSWER), not with
`resume --accept`; 17–18 use Pause syncing / Resume syncing; 20 quits the app from the menu and lets the CLI start it again;
21 edits both sides while syncing is paused; 22 arms `certification-test fault lose-next-write-answer` and accepts the
quarantined intent with the support CLI; 23 sets a daily repeat with the person app. Every STEP ID of T§5 steps 1–23 is
automated except step 11.

## One report over every L6 ID

`scripts/e2e/consolidate-smoke.mjs` merges the stand's `l6-report.json` with the obsidian native harness's
`l6-results/` (artifact `native-macos-15-*`) into one report over every ID of `scenarios-v1-auto.json` whose levels
include L6 (STEP-*, SMOKE-*, GATE-PREVIEW; selected by level, not by prefix). Each row cites the run it came from, and
a missing ID stays `missing`. The stand's own rows win; the obsidian rows fill only the IDs the stand does not report
(SMOKE-SECTION, SMOKE-PREVIEW-TURN-ON, SMOKE-TURN-OFF-ON, SMOKE-REMOVE). The report records both run links and the Dev
candidate (`manifestSha256` and `artifactSliceId`) of each run: the bridge report carries them, the obsidian results
dir carries them in `candidate.json` when present; otherwise pass `--obsidian-manifest <artifact-manifest.json>`, the
signed manifest of the release run that native.yml's `bridge_run` selected (the artifact that run installs; native.yml
uploads only the per-ID `<ID>.json` files), and the identity is derived from it for the bridge report's arch. The script exits 0 only when every ID is `pass` and both runs used the same
candidate; `known-failing`, `skipped`, a missing ID, a missing candidate identity or different candidates fail it.
Tests: `scripts/test/consolidate-l6.test.ts`.

### S06-* at L2 and L3 only for 0.6

Owner decision of 2026-12-24: for release 0.6 the 13 S06-* IDs stay at L2 and L3 (both still mandatory and
unchanged); their L6 coverage is deferred to the next phase, so `scenarios-v1-auto.json` no longer lists L6 for them
(the version string is unchanged: the list has no rule for bumping it, and no ID was added or removed). The
consolidated report lists them under `deferredFromL6` with status `deferred`, so the gap is visible and is never
reported as `pass`.

The report of E-054.4.5, `docs/devel/reports/l6-smoke-consolidated.json` (bridge e2e run 50984377645 on d43cb96,
obsidian run 50845229220), predates this and covers the SMOKE-* IDs only.

## The final L6 run of 0.6 (E-054.5.7)

`docs/devel/reports/l6-final-consolidated.json` (written by `consolidate-smoke.mjs`, not edited by hand) is the
consolidated report of the final run: verdict `pass`, 33 of 33 L6 IDs `pass`, the 13 S06-* IDs under `deferredFromL6`.

- Dev candidate: `release.yml` dry run [51924573447](https://github.com/openlfcp/bridge/actions/runs/51924573447) on
  bridge main fc7bc54 (`LFCP-Bridge-0.5.0.dmg`, build 22), `manifestSha256`
  `7477813463485df813e1889d25981bffe5032ebfd9bb5702e4ee2885deae38ba`, `artifactSliceId`
  `c016fc7793bcbc1af90b17aeb8533d8b409bc5b1`. Both runs installed this artifact.
- Bridge `e2e.yml` on macos-15: https://github.com/openlfcp/bridge/actions/runs/51927310008
- Obsidian `native.yml` on macos-15 (`bridge_run=51924573447`): https://github.com/openlfcp/obsidian/actions/runs/51927313797

User flows (E-054.A2) and the L6 ID that covers each:

| Flow | ID | Run |
| --- | --- | --- |
| Connect | SMOKE-CONNECT | bridge e2e |
| Section | SMOKE-SECTION (also SMOKE-PREVIEW-TURN-ON) | obsidian native |
| Question and its answer from the menu (the card's [Add them]) | SMOKE-QUESTION-ANSWER | bridge e2e |
| Turn off / on | SMOKE-TURN-OFF-ON | obsidian native |
| Remove | SMOKE-REMOVE | obsidian native |
| Update N to N+1 | SMOKE-UPDATE | bridge e2e |

### E-054 acceptance

**E-054.A1.** All 33 mandatory automatic L6 IDs are `pass` on macos-15 (15.8.3, arm64) on the Dev candidate: 15 `STEP-*`,
17 `SMOKE-*` and 1 `GATE-*`. Known-failing is not applied. The report is
[`docs/devel/reports/l6-final-consolidated.json`](../reports/l6-final-consolidated.json) (verdict `pass`, `problems`
empty); the runs are bridge [51927310008](https://github.com/openlfcp/bridge/actions/runs/51927310008) and obsidian
[51927313797](https://github.com/openlfcp/obsidian/actions/runs/51927313797), both `success`. The 13 `S06-*` IDs are not
part of the L6 set for 0.6 by the owner decision of 2026-12-24; they are covered at L2 and L3.

**E-054.A2.** Connect, section, question (with the answer from the menu), turn off, remove and update N to N+1 are
covered by the flow table above, and each is `pass` in this run. The final run consists of two workflow runs (bridge
e2e and obsidian native) on the same Dev candidate: both report the same `manifestSha256` and `artifactSliceId`.
