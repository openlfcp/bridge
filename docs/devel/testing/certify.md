# Certification (`certify.yml`)

A§9.2, A§9.3a, T§4 (E-055). The workflow certifies the DMG of a `release.yml` run: the stand of
[`e2e.yml`](e2e-stand.md) on a fresh runner, the scenarios of `scenarios-v1-auto.json`, then a certification
report and, on request, a record in the public certification manifest.

## Runs

| Trigger | Runners | Result |
|---|---|---|
| nightly (`schedule`, 03:17 UTC) | `macos-26` (arm64) | report; the image watch opens an issue for a macOS minor with no certified record. Never publishes |
| `workflow_dispatch` | `runners` (default `macos-15`, `macos-15-intel`, `macos-26`) | reports; with `publish` also the record |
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
