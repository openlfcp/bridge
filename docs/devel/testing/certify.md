# Certification (`certify.yml`)

A§9.2, A§9.3a, T§4 (E-055). The workflow certifies the DMG of a `release.yml` run: the stand of
[`e2e.yml`](e2e-stand.md) on a fresh runner, the scenarios of `scenarios-v1-auto.json`, then a certification
report and, on request, a record in the public certification manifest.

## Runs

| Trigger | Runners | Result |
|---|---|---|
| nightly (`schedule`, 03:17 UTC) | `macos-26` (arm64) | report; the image watch opens an issue for a macOS minor with no certified record. Never publishes |
| `workflow_dispatch` | `runners` (default `macos-15`, `macos-15-intel`, `macos-26`) | reports; with `publish` also the record |
| `workflow_dispatch` with `lfcp-macos-27` in `runners` | the self-hosted macOS 27 runner ([runbook](self-hosted-macos-27.md)) | the same report; its four native IDs come from the artifact `native-lfcp-macos-27-*` of the `obsidian_runs` run |
| `push` on this workflow or `scripts/certify/**` | `macos-15` | report, then the proof job below (ephemeral test key) |

Inputs of a dispatch: `run` (the `release.yml` run, default the latest successful one with a DMG artifact; the job downloads whichever of
`release-dry-run` / `release-developer-id` that run produced, and fails unless there is exactly one), `obsidian_runs` (a JSON
object `{runner: native.yml run id}`: the four IDs only the native harness of openlfcp/obsidian runs, whose
`l6-results` the job downloads; without one the report lists them `missing` and cannot certify; the run must also upload `candidate.json` with
(manifestSha256, artifactSliceId, arch, macOS, osBuild, scenariosVersion, mode): its rows count only when it equals this
report's key, and an ID both runs report must pass in both), `publish`, `initialize` (the first publication only).

## The report

`scripts/certify/certify.mjs assemble` writes, per runner, `{manifestSha256, artifactSliceId, arch, macOS, osBuild,
scenariosVersion, mode: "certification-test", results, certified}`. `certified` is true only when every ID the arch
requires is `pass`; `skipped`, `known-failing`, an infrastructure error and an absent ID are not. The `publish` tool
recomputes this from the rows and never trusts the flag. `assemble`, `publish` and `certified` are never relaxed.

**The job's colour** (`certify.mjs gate <report> [--tolerant]`, the `Gate` step). `workflow_dispatch` is strict: the
job is red unless the report certifies. `push` and the nightly run have no native-harness rows, so they use
`--tolerant`: green when a report exists and every required ID is `pass`, except that exactly the four native IDs
(SMOKE-SECTION, SMOKE-PREVIEW-TURN-ON, SMOKE-TURN-OFF-ON, SMOKE-REMOVE) may be `missing`. A `fail`, `skipped`,
`known-failing`, infrastructure error, any other missing ID, a report without its facts and an absent report stay red.
The report of such a run still says `certified: false`, so no record can be made from it.

- **arm64:** every ID at level `L6` (`scenariosVersion` = the list's version).
- **x86_64 (Intel):** level `L6-intel`, `scenariosVersion: v1-intel` (T§4 item 5): every L6 ID but the four the
  native harness runs (SMOKE-SECTION, SMOKE-PREVIEW-TURN-ON, SMOKE-TURN-OFF-ON, SMOKE-REMOVE). The test LFCP client
  stands in for Obsidian on every runner; the plugin's UI is checked on arm64 only.

## The record (environment `certify`)

`publish` runs in the environment `certify` (required reviewer: the orchestrator) with the secret
`CERTIFICATION_ED25519_KEY` (PKCS#8 PEM) and the repository variable `CERTIFICATION_PUBLIC_KEY` (raw, base64). It
downloads every `certify-report-*` artifact, fetches the previous manifest from the release `certification` (required and verified: a failed read stops the job;
with no release at all it stops unless `initialize` is set, and `initialize` with an existing manifest stops too), and
writes the next one (`seq + 1`, one `certified` entry per report, `report` = this run's URL) signed with the
key. If any report does not certify, nothing is written (exit 1). It uploads `certification.json` and
`certification-pages.json` to the release `certification`.

### Proof (E-055.A1)

On every push the `proof` job takes the report of the real run on the Dev candidate and calls the publish tool with an
ephemeral test key: with STEP-01 forced to `fail` no manifest is written, with every ID `pass` a signed manifest is
written (the control). The native harness's four rows are filled with a marked fixture in this job only. The unit test
is `scripts/test/certify.test.ts`.

## Pages and the image watch (A§9.3a)

`certify.mjs pages` turns the verified manifest into `certification-pages.json`: `download` lists, per macOS major,
the architectures with a certified record (what the download page of E-060 may claim); `status` lists every record,
withdrawn ones included (the status page). The nightly `watch` step compares the runner image's macOS with the
published manifest (`coverage`, A§9.3) and opens an issue titled `certify: macOS x.y on image <version> is not
certified`; the target is certified within 3 working days, and an image that lacks a minor for 14 days is a question
for the owner (R-601).

## Packaged support smoke (E-055.A3)

The ten SMOKE-* support IDs run on the installed artifact in every certification run. The stand checks the TCC
precondition itself (`scripts/e2e/tcc-shell-only.sh`, before the app starts and after the scenarios): the user
`TCC.db` has a Reminders row for `org.openlfcp.bridge` and none for any other bridge code, the helper included.
The rows of the A§7.3 matrix (runbook of E-061, `docs/support/runbook.md`) and where each is proved:

| Matrix row | Packaged (L6) | Also |
|---|---|---|
| `unknown_outcome` (create) | SMOKE-QUARANTINE-ACCEPT-CREATE | L2 `support-matrix.test.ts` |
| `unknown_outcome` (update, completion, `restore_url`) | STEP-22 (accept after a lost answer) | L2 |
| `ambiguous_match`, `shared_item` | SMOKE-QUARANTINE-IGNORE, SMOKE-NO-EXTERNAL-ID-REFUSAL | L2 |
| `bootstrap.marker.unknown` | SMOKE-MARKER-RETRY-RESOLVE | L2 |
| `migration` | SMOKE-MIGRATE-STATUS | L2 |
| `safe_mode` | SMOKE-SAFE-MODE-RESET | L2 |
| journal author, serialization, CLI starts the app, CLI never spawns the helper | SMOKE-SUPPORT-JOURNAL-AUTHOR, SMOKE-SUPPORT-SERIALIZED, SMOKE-CLI-OPENS-APP, SMOKE-CLI-NO-HELPER | |
| `import_ambiguous`, `bootstrap.list.unknown`, `ownership_lost`, `foreign_bridge`, `list_missing`, `helper_unavailable` | deferred to 0.6.1 (TESTING §3 names the smoke set above) | L2 `support-matrix.test.ts`, executed through `support.sock` |

The packaged support matrix is therefore not complete. Owner decision of 2026-12-29: the six rows
`import_ambiguous`, `bootstrap.list.unknown`, `helper_unavailable`, `ownership_lost`, `foreign_bridge` and
`list_missing` are accepted for 0.6.0 on their L2 proof (`support-matrix.test.ts`, executed through `support.sock`),
and their packaged scenarios are deferred to 0.6.1. They are not packaged in 0.6.0.

`scripts/test/certify.test.ts` keeps the packaged IDs of this table in the L6 list with a script, and
checks that every runbook code has either such an ID or a place among the six deferred rows, each with an L2 case
in `support-matrix.test.ts`.

## Runs on the Dev candidate (E-055.6)

All runs use one candidate: the DMG of `release.yml` run
[52497771222](https://github.com/openlfcp/bridge/actions/runs/52497771222) (built from `dbf057f`, manifest
`ae4b2a18…88a7`). Nothing was published: every dispatch had `publish=false` and `initialize=false`.

**Native harness** (openlfcp/obsidian `native.yml`, against that candidate):
[macos-15, 52531501977](https://github.com/openlfcp/obsidian/actions/runs/52531501977) and
[macos-26, 52601414996](https://github.com/openlfcp/obsidian/actions/runs/52601414996). Each `candidate.json` equals
the bridge report's key (manifestSha256, artifactSliceId, arch, macOS, osBuild, scenariosVersion, mode).

**The dispatch on main** (E-055.6.2): one `workflow_dispatch` of `certify.yml` on `main` (head `9b45ffb`), `run` =
52497771222, `runners` = macos-15, macos-15-intel, macos-26, `obsidian_runs` =
`{"macos-15":52531501977,"macos-26":52601414996}`, `publish=false`, `initialize=false`:
[52768256279](https://github.com/openlfcp/bridge/actions/runs/52768256279), green on all three runners (`proof` and
`publish` skipped, as intended). The macos-15-intel job passed on the first attempt. The macos-15 and macos-26 jobs were
cancelled by GitHub without a runner, macos-15 twice and macos-26 four times ("The job was not acquired by Runner of type hosted even after multiple attempts",
a macOS arm64 capacity notice), and passed on the rerun of the failed jobs that got a runner. No
step of any job failed.

| Runner | macOS (build) | scenariosVersion | Result |
|---|---|---|---|
| macos-15 | 15.8.3 (24H241), arm64 | `scenarios-v1-auto/1` | `certified: true`, 33 IDs `pass`, the four native IDs `pass` |
| macos-15-intel | 15.8.3 (24H241), x86_64 | `v1-intel` | `certified: true`, 29 IDs `pass` |
| macos-26 | 26.7.3 (25G342), arm64 | `scenarios-v1-auto/1` | `certified: true`, 33 IDs `pass`, the four native IDs `pass` |

Every packaged support ID of the table above is `pass` on each runner, and the TCC check holds: a Reminders row for
`org.openlfcp.bridge` (the shell) and no other bridge row, the helper included. The six rows deferred to 0.6.1
(`import_ambiguous`, `bootstrap.list.unknown`, `helper_unavailable`, `ownership_lost`, `foreign_bridge`,
`list_missing`) are L2-only for 0.6.0 and are not a failure at L6. No record was published: the release `certification`
does not exist.

An earlier dispatch on the branch that carried the scenario fixes,
[52696821831](https://github.com/openlfcp/bridge/actions/runs/52696821831), was green too and led to the merge of those
fixes (the main dispatches 52600380218 and 52607095373 had failed on macos-15-intel before them).

**The nightly path.** The schedule run [52732583791](https://github.com/openlfcp/bridge/actions/runs/52732583791)
(main, macos-26, 2026-12-30; GitHub started it about seven hours after the 03:17 UTC slot, the first slot after the
workflow was merged had no run) took the latest successful `release.yml` run with a DMG, the same
52497771222, and was green. Its `Gate` step ran `--tolerant` (`gate: green`: every required ID `pass`, the four native
IDs `missing`, so the report says `certified: false` and cannot be published). Its image-watch step ran and printed
`no published certification manifest yet` as a notice: there is no public manifest, so no uncertified-version issue was opened.

**Pages.** `certify.mjs publish` with a throwaway key over these three reports gave a signed manifest (seq 1, three
entries) and `certify.mjs pages` produced the download list from it: macOS 15 (arm64, x86_64) and macOS 26 (arm64).
That was done locally; no public record exists.

**Defects the runs revealed** (all in the scenario scripts, none in the product or the gate), found on macos-15-intel
where the stand is slower, in runs
[52607095373](https://github.com/openlfcp/bridge/actions/runs/52607095373),
[52621409593](https://github.com/openlfcp/bridge/actions/runs/52621409593),
[52635019754](https://github.com/openlfcp/bridge/actions/runs/52635019754),
[52648058135](https://github.com/openlfcp/bridge/actions/runs/52648058135),
[52664300073](https://github.com/openlfcp/bridge/actions/runs/52664300073),
[52675258146](https://github.com/openlfcp/bridge/actions/runs/52675258146) and
[52685778376](https://github.com/openlfcp/bridge/actions/runs/52685778376):

- SMOKE-UPDATE removed the app's data while the app's host was still running (`rm: Directory not empty`): it now stops
  every process of the bundle first and retries.
- Its button loop was bounded in turns, and an absent button costs 20 s per `press`: it is now bounded in time.
- The local feed server answered late, so Sparkle's single attempt ended with "request timed out": the scenario now
  waits until the feed answers 200 before it starts the check.
- A timed-out scenario lost its output: the L6 report now keeps the script's own last lines as evidence.
- One run (52675258146) lost the runner's network (a Sparkle download and the artifact upload timed out); a rerun was green.
