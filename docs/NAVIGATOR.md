# Navigator

Where things are in lfcp-bridge, and where they will be. The design is D-010
(`design-b-010.md`); section numbers below (§) are its sections, PR numbers its §11.

## Packages

| Package | Directory | Owns | Never |
|---|---|---|---|
| `@openlfcp/bridge` (bin `lfcp-bridge`) | `packages/host` | CLI (§2.1), the `run` process, `bridge.sqlite` (§3), intents and recovery (§5.6–5.9), guards and holds (§7), bootstrap and ownership (§6.5), the LFCP side (SectionHost, §5.8) | — |
| `@openlfcp/bridge-reminders` | `packages/reminders` | projections (§4.4–4.5), matching (§5.4), reconciliation, filter (§6.1); `transport.ts` (§4.2), `capabilities.ts` (§4.3); `fake/` | imports the host |
| `@openlfcp/bridge-transport-eventkit` | `packages/transport-eventkit` | the Node side of the helper: spawn, FIFO, protocol v2 (§8), stages in DurableKV | imports anything of the adapter but `transport` and `capabilities`; imports the host |
| Swift helper | `helper/` | `LFCP Reminders Helper.app`: HelperCore, HelperApp (EventKit) | — |
| Swift shell | `app/` | `LFCP Bridge.app` (MVP 0.6): status item and menu, the host's supervisor, SMAppService, `lfcp-bridge://`; `BridgeShellCore` (tested with a fake host) and `LFCPBridge` (AppKit) | — |

`scripts/check-boundaries.mjs` enforces the column "Never" (`pnpm lint`).

## Host (planned layout, by PR)

| Path | What | PR |
|---|---|---|
| `src/cli.ts`, `src/commands.ts`, `src/exit.ts` | the command table and exit codes; later commands answer "not available in this build" | 1 |
| `src/self-test.ts` | `bridge.mjs --self-test` of the packaged host (T§2 L5): the bundle's node and better-sqlite3, sqlite (WAL), Automerge, helper `ping` (memory backend) | E-005 |
| `src/artifact/manifest.ts` | the detached artifact manifest (A§9.1): canonical JSON, Ed25519, shape, bundle walk, Mach-O slices, comparison with a bundle; built by `release.yml`, read by the write gate | E-052 |
| `src/artifact/certification.ts`, `cache.ts`, `gate.ts`, `write-gate.ts`, `keys.ts` | the write gate by the manifests (A§9.1–9.3): the public certification manifest, the cache of both manifests (`seq` floor), the decision over five checks, when it is checked (first helper start, every restart), the online refresh, `cert.state` in `meta`/status/diagnostics; the trusted key | E-051 |
| `src/db/` | `bridge.sqlite` on better-sqlite3 (WAL, synchronous=FULL, foreign keys): `schema.ts` (migrations over `user_version`, each with its `down`), `database.ts` (open, `migrateTo`, newer schema refused), `holds.ts` (a set per binding), `journal.ts`, `stop.ts` (the STOP file) | 2 |
| `src/lfcp/section-host.ts` | SectionHost: one SyncClient per coordinator (with the SDK's 429 upgrade probe); restore/rebuild of checkpoints, applier, snapshot binding (load only, never publish), sync driver, outbound; `commitGuarded` is the only commit; `onNodesChanged`; `isLive` / `generation` | 3a |
| `src/lfcp/commit-guard.ts` | the atomic basis check (§5.8): a wrapper of `CommitBinding.stage` with a guard registry by array object; unguarded stage → `UnguardedCommitError`, failed check → `BasisChangedError` | 3a |
| `src/lfcp/live.ts` | `lfcp_live` (§5.3, R2-13): LIVE now, in the current generation of the connection; reset on disconnect, wake, rebuild | 3a |
| `src/lfcp/liveness.ts`, `reconnect.ts` | a PING after 15 s of silence, dead after 5 s more → drop and reconnect; backoff 1 s → 15 s ±20 %, restartable; `SectionHost.wake()` (drop, reconnect, new generation) and `networkBack()` | 3b |
| `src/lfcp/access.ts` | `access_checked_now` (an answer in the current generation: allowed or read-only), `offline_commit_allowed` (the last answer kept in `meta`); a refusal or `canWrite` "revoked" → `revocationStatus` (the §8.6 write barrier) → refused / revoked for good; hold `access_refused` | 3b |
| `src/lfcp/delivery.ts` | §5.9: batch status → intent; no-op receipt delivered at once; rejected and partial by the field's generation (`bases.intent_id`), conflicts `lfcp_rejected` / `lfcp_partial`; blocked → hold `access_refused` | 3b |
| `src/executor/permissions.ts` | **the one table** of what an effect needs, for normal / verification / bootstrap / unbind (§7.1, r3 P2-4): `permits(context)` | 7 |
| `src/executor/intents.ts` | intents in `bridge.sqlite` (§5.6): ULID ids, `brg1:<id>`, one open intent per Task and direction, the state steps | 7 |
| `src/executor/executor.ts` | prepare (after the limits) → §7.1 → `effecting` → one call → result → finalize; recovery §5.7 (`unknown_outcome` quarantine, which also holds the Task's fields in both directions until resolved; every unknown outcome is quarantined, nothing inferred from the item — B19; an opKey with an unknown outcome is never sent again — `OutcomeUnknownError` → quarantine, a new opKey only after a person; `OperationInFlightError` and a second runner in this process → `in_flight`, not repeated); an intent is checked against its binding and its payload against its kind before any call; **effects off** (Apple only through the fake transport, LFCP only through `offlineTestPort`) | 7 |
| `src/quarantine.ts` | `quarantine` (B21): the list (unknown outcomes, links in quarantine, the hold import_ambiguous) and the decisions — accept (finalized as written through the real handler), redo (the intent ends, the next pass plans again), link / ignore (the link's ignored ids); each in intent_resolutions and the journal | 12 |
| `src/executor/limits.ts`, `safe-mode.ts`, `transport-state.ts` | sliding-window limits with prepared intents counted (§7.2); runs and Safe Mode (§7.3); the transport's DurableKV in `transport_state` | 7 |
| `src/reconcile/pass.ts`, `section-view.ts` | a pass of one binding (§5.5): the section's Tasks from the replica, the list's snapshot, links / bases / open intents / conflicts → the adapter's plan; guards §7.2 checked without setting them; **dry-run only**: the plan is stored in `runs` (kind `dry`), `apply` answers `dry_run_only` | 8 |
| `src/reconcile/handler.ts` | the adapter's part of the executor (§5.6, §5.8): finalize by direction (R2-1: to_apple — LFCP base from the basis, Apple base from `written`; create also links; to_lfcp — LFCP base from the stored intents applied, Apple base from the basis), B14 journal, the basis check inside stage; `currentLfcp` for delivery (§5.9) | 10 |
| `src/bootstrap.ts`, `src/ownership.ts` | bind: scan → list → marker (§6.5, B16/B17), unknown outcomes resolved by a person; the ownership check (foreign_bridge, ownership_lost) | 9 |
| `src/supervisor.ts` | the helper process: ping 30 s, restart with backoff (1 s → 60 s, reset after 5 min healthy), 3 in 5 min → helper_unavailable (a stall tied to one binding's list does not count), orphan from helper.pid | 9 |
| `src/launchd.ts`, `src/doctor.ts`, `src/runtime.ts`, `src/config.ts` | LaunchAgent, preflight (§7.4), the machine, paths and config.json | 9 |
| `src/migration.ts` | N8 from quiescence (§9 r4, B17 P1-1): precondition, the atomic freeze with quiescence checked again, fresh LIVE, switch, revocation, abort before switching; phase, `blocked_reason` and `aborted_reason` apart | 13 |
| `src/reconcile/links.ts` | a pass's application (§6.1–6.4, B4, B11): global finds first (complete only; several candidates → quarantine), then the whole pass — intents, real unlinks, the dry run's count drop — against the limits on the state before any change (r2 §7.2); then the transitions and the intents; task_gone / out_of_filter, a global find before unlinked (moved_out, deleted_in_apple) and before a new projection on a return (R2-9 (3)), relink as a first link, orphans, quarantine, recurring copies, status_locked; nothing deleted anywhere | 12 |
| `src/reconcile/import-task.ts` | a new reminder's Task (§6.2): its id stable for the reminder (UUIDv7 from a hash of section, binding and the reminder's externalId or id), no assignee | 11 |
| `src/reconcile/bases.ts` | the decisions that write no side (§5.5): "bases" (equivalent sides) and "shadow", recorded by an applied pass, `intent_id` NULL | 9b |
| `src/run/process.ts` | **the run process**: start (Safe Mode, sections, ownership, recovery, write mode, a full pass), one pass at a time per binding (plan → write gate B16/§7.6 → LinkApplier → decisions → intents), triggers (remote nodes, rebuild, LIVE back, the change hint; debounce 400 ms / 3 s; wake; 15 min), delivery, stop | 9b |
| `src/run/machine.ts` | the process on the machine: installations (the SDK's `openNodeInstallation` with its defaults, `storePairedResources`, a SectionHost on the coordinator of `pairedResources`, an AccessTracker with revocationStatus, the root from `deviceIdentity`), the EventKit transport over the supervised helper (restart → reopen; > 3 in 5 min → helper_unavailable; a second stall on one list within 5 min → helper_stall on that binding only), writesVerified | 9b |
| `src/app/ipc.ts`, `src/app/serve.ts` | `run --app`: the host under `LFCP Bridge.app`, commands on stdin, events on stdout (`docs/reference/app-ipc-v1.md`) | E-004 |
| `src/diag/` | Export diagnostics (A§11, E20): structured error codes (`errors.ts`), crash signatures (`crash.ts`), the `diag-schema v1` allow-list, the per-export HMAC and the zip (`export.ts`; `docs/reference/diag-schema-v1.md`) | E-045 |
| `src/run/cli.ts` | `run` (run.lock, until SIGTERM / SIGINT), `dry-run`, `approve` (a planned dry run ≤ 1 h old, ownership not lost, strict 24 h), `pair` (storage-node pair), `sections` (`pairedResources`; "(not ready)" when the SDK says it is not usable here) | 9b |

## Adapter (`packages/reminders/src/adapter/`, PR 8)

Pure: no I/O, no host; the host gives it a view and gets a plan.

| Path | What |
|---|---|
| `projection.ts` | projections of title, due, priority, status (§4.4), equivalence, the Apple write of one field with §4.5 (dates alone; clearing with a time or alarm → `due_cleared_in_lfcp`; an alarm left on the old day → warning) |
| `filter.ts` | `default` (QB10), `mine`, `all` (§6.1); what may get a new projection |
| `link.ts` | `lfcp://task/<T>?s=<R>&b=<instance8>` and the marker URL |
| `matching.ts` | §5.4: markers out, pass 1 (links: matched / tombstone / absent / ambiguous, recurring copies), pass 2 (orphans, foreign bridge, imports, `import_ambiguous`) |
| `plan.ts` | §5.5: per field dL / dA against the bases → write to Apple or to LFCP (one intent per direction and Task), record bases or shadow; the status group by its table; link transitions and imports shown (PR 11, 12); new projections |
| `status-table.ts` | the status group (r3 P2-2): rows with explicit dL / dA predicates, one row for every input (tested over the whole input space); cancelled is (true, —) |
| `lfcp-write.ts` | Apple → LFCP: set_title, set_due / clear_due (the date only, B12), set_priority with the shadow (B13), complete / reopen; `applyLfcpIntents` for the to_lfcp finalize |

## The SDK

`@openlfcp/*` from npm at exact versions (0.6.4); an unpublished sdk-ts commit can be pinned for a
while (`docs/devel/sdk-pin.md`), and a release refuses such a pin (`scripts/check-release-deps.mjs`). The host uses the
SDK's bridge API directly, with no fallbacks of its own: `openNodeInstallation`
(storage-node: identity sessions kept alive 60 s, the 429 upgrade probe), `pairedResources`,
`storePairedResources` and `deviceIdentity` (client), `sectionEnd` (shared-objects/sections).

## Live tests

`packages/host/test/*.live.test.ts` run against the Rust reference server named by
`LFCP_SERVER_BIN` (built at `server.lock`); without it they are skipped, and with
`LFCP_REQUIRE_LIVE=1` a skip fails the run. CI runs them with the `e2e` job (PR 9+).

## CI (§1.3)

| Job | Now |
|---|---|
| `lint` | biome, boundaries, `tsc -b` and the tests' types |
| `unit` | vitest |
| `helper` (`helper.yml`) | HelperCore tests, the app, smoke, sign-dev tests, the sign-release dry run, SwiftPM |
| `helper-protocol` (`helper.yml`) | `transport-eventkit` against the helper (memory backend): unit tests, `transportContract`, open + FIFO |
| `build`, `draft` (`release.yml`) | the release chain (`docs/devel/release-chain.md`): sign, notarize (Developer ID), manifest, DMG, draft release |
| `l5-identity` (`release.yml`) | T§3 artifact identity at L5 on the job's own Dev-signed build: the write gate certified, then preview for a changed byte, a re-signed host, another helper (`scripts/release/l5-identity.sh`) |
| `swift-test`, `smoke` (`app.yml`) | the shell's `swift test`; L5 smoke of a development `.app` (`scripts/app/smoke.sh`) |
| `year` (`c-year.yml`) | nightly: the synthetic year of `C` against the reference server, held to the budget of A§3.5 (`docs/devel/testing/c-year.md`) |
| `crash`, `e2e` | with PRs 7, 9 |

## Testing

| Document | What |
|---|---|
| `docs/devel/release-chain.md` | the release chain (E-052): `release.yml` order, dry-run vs Developer ID, secrets of the environment `release`, the artifact manifest |
| `docs/devel/test-host.md` | the test host (E-025a.3): the host on the fake Reminders account for other repositories' L2 tests — arguments, the ready line, connect over IPC, SIGTERM, packing and pinning it by commit |
| `docs/devel/testing/c-year.md` | the synthetic year of `C` (E-030, T§3): what it writes, the four measures of A§3.5, `pnpm c-year`, the nightly job |
| `docs/devel/testing/e2e-stand.md` | the L6 e2e stand (`e2e.yml`): DMG install, TCC row, launchd, GATE-PREVIEW, `certification-test on`, the L6 report, how to add a scenario |
| `docs/devel/testing/self-hosted-macos-27.md` | the self-hosted macOS 27 runner `lfcp-macos-27` for certify: golden Tart VM, one-job JIT runner, cleanup, security model (E-065) |
| `docs/devel/testing/certify.md` | the `certify.yml` workflow: reports, the Intel `v1-intel` set, the public manifest and its environment, page lists, image watch, the packaged support smoke map (E-055) |
| `docs/devel/testing/helper-live-checklist.md` | the live EventKit check of the helper (TCC, `live-check.mjs`, `sign-dev.sh`), linked to the R-001 live run |
| `docs/devel/testing/verification-run.md` | the 23-step verification scenario (R-023): what CI runs (T§5), what stays with a person (T§6), the expected result of every step, and how to reproduce a step by hand |
| `docs/devel/plans/e-032.2-split.md` | the proposed split of E-032.2 (pair-section) into reviewable parts, by commit |

## Reference

| Document | What |
|---|---|
| `docs/fields.md` | what syncs between a shared section and Reminders, what stays personal, what is not available (PB-12) |
| `docs/reference/app-ipc-v1.md` | the shell ↔ host channel v1: transport, commands, events, restart and shutdown |
| `docs/reference/diag-schema-v1.md` | Export diagnostics: what the zip holds (`diag-schema v1`), what is sealed by HMAC, what is never read |

## Guides

| Document | What |
|---|---|
| `docs/guides/running-the-bridge.md` | **the runbook** (B-014): install from source, LaunchAgent, update and roll back the database, STOP, Safe Mode, holds, unknown outcomes, N8, disconnecting, exit codes, the limits of the MVP |
| `docs/guides/replacing-the-mac.md` | one bridge per Apple ID; replacing the Mac (revoke, delete the marker, rename the list, bind); unknown bootstrap outcomes |
| `docs/guides/signing-the-helper.md` | the release signature of the helper (Developer ID, hardened runtime, notarization) and how the owner gets the notary credentials |

## Support

| Document | What |
|---|---|
| `docs/support/runbook.md` | the support runbook (E19, A§7.3): per needs-attention code, what it means, the `lfcp-bridge` commands through `support.sock`, the person's choice, when it is done, the refusals. Its commands are executed by `packages/host/test/support-matrix.test.ts` |

## Scripts

| Path | What |
|---|---|
| `scripts/bundle-host.mjs` | the host as one ESM file for the app (esbuild; better-sqlite3 external, Automerge `/slim` with its wasm inlined, initialized by `cli.ts`) |
| `scripts/app/build-dev-app.sh`, `scripts/app/smoke.sh` | a development `LFCP Bridge.app` (native slice, ad-hoc; `TEST_HOOKS=1` for the smoke's hooks) and its L5 smoke |
| `scripts/app/package-app.sh`, `scripts/app/make-dmg.sh`, `scripts/app/node-darwin.sha256` | the release `LFCP Bridge.app` and its DMG (`PACKAGE_DMG=0`: the app only, for `release.yml`): universal, Node pinned by `.node-version` and these SHA-256, better-sqlite3 subtree, signed inside out (ad-hoc or `SIGN_IDENTITY`), Sparkle embedded and signed (`embed-sparkle.sh`), its keys and `SUAutomaticallyUpdate` (`SU_AUTO_UPDATE`) in `Info.plist` |
| `scripts/app/update-test.sh`, `scripts/app/appcast.mjs`, `.github/workflows/mixed-versions.yml` | L5 update N → N+1 with Sparkle and a local EdDSA appcast (CI `update` job); the appcast and EdDSA tool; the T§3 gate that must be green before a release turns automatic updates on (fails closed while no `mixed-versions` suite exists) |
| `scripts/app/check-app.sh`, `scripts/app/check-no-test-hooks.sh` | T§2 L5 on the packaged app where it lies: Info.plist, universal Mach-O loadable on 15.0, signature and entitlements, Node and ABI, no test hooks, `bridge.mjs --self-test` |
| `scripts/release/artifact-manifest.mjs` | the artifact manifest (A§9.1): `keygen`, `build` after the staple, `cdhashes` before/after, `check` of a bundle against it |
| `scripts/release/l5-identity.sh`, `scripts/release/l5-identity.mjs` | the L5 job `l5-identity` (CI only): trust this run's key in the job's build, certify it, seed the gate's cache, the T§3 artifact identity checks |
| `scripts/lib/tccdb.sh` | the one way every script finds (and sudo-writes, on macOS ≥ 27) the user TCC.db: `~/Library` below 27, ProtectedSystem from 27 (tested by `scripts/test/tccdb.test.ts`) |
| `scripts/self-hosted/` | build the golden macOS 27 VM, start a one-job runner (`lfcp-runner-once`, `run-once.sh`) |
| `scripts/certify/certify.mjs`, `.github/workflows/certify.yml`, `scripts/e2e/tcc-shell-only.sh` | certification (CI only for the runs): `assemble` the report, `publish` the signed manifest record (`seq + 1`, refuses unless every ID passed), `pages`, `watch`, `ids` |
| `scripts/release/signing-keychain.sh`, `scripts/release/notarize.sh` | `release.yml`'s throwaway keychain (Developer ID from secrets, or a self-signed Dev identity) and notarytool + stapler |
| `scripts/test-host-pack.mjs` | packs the test host (`packages/host/test-host`) into a directory that runs with `node` alone: the bundle, better-sqlite3, `test-host.json` (`docs/devel/test-host.md`) |
| `scripts/sdk-ts-pack.mjs` | the SDK pin: packs the eight `@openlfcp/*` packages of the sdk-ts commit in `sdk-ts.lock` into `vendor/sdk-ts/`, byte-identical on every system (`docs/devel/sdk-pin.md`); `--self-test` |
| `scripts/check-release-deps.mjs` | refuses a release whose SDK is not exact npm versions (`sdk-ts.lock`, `file:`/`link:`, overrides); run by `sign-release.sh` and by `app.yml` on tags, for E-052 |
| `scripts/bridge-db.mjs` | `status` / `backup` / `migrate --to <N>` of `bridge.sqlite` (up and down; needs STOP and no `run`; backs up to a new file first, never over one); `--self-test` |
| `scripts/check-runbook.mjs` | checks the `lfcp-bridge …` commands of the guides against the CLI sources (`--src` for another tree): command ready, flags read by the code, required flags, N8's migration ports |
| `helper/scripts/sign-release.sh` | release signing: Developer ID, hardened runtime, `Support/release.entitlements`, notarytool submit + staple; changes no keychain without `--add-to-search-list` |
| `helper/scripts/test-sign-release.sh` | dry run of `sign-release.sh` with stub `security` / `codesign` / `xcrun` / `ditto` / `spctl` |

## Runtime files (§2.2)

`~/Library/Application Support/org.openlfcp.bridge/`: `config.json`, `bridge.sqlite`,
`installations/<iid>/` (a `storage-node` state directory each), `run.lock`, `STOP`,
`helper.pid`. Logs: `~/Library/Logs/org.openlfcp.bridge/`.
