# The synthetic year of `C`

T§3 "synthetic year of C" (A§3.5, E26 №8; E-030): a year of the history of `C` (SERVICE-CONTROL-PROFILE-01)
written through the host's `ControlClient` and sdk-ts against the reference server, then held to the
budget of A§3.5.

## What it writes

`packages/host/test/support/c-year.ts`, seeded, on a simulated clock:

- the bridge (a service device with the base approval): the host's own `ControlClient` — `service`,
  `status` with the 30-minute heartbeat, `bindings/<X>`, `events`, `questions.resolved`, the 7-day
  cleanup; a preview at each turn-on (a section is turned on at the start and again once a month, a new
  generation) and the questions, through the same port;
- the root (the plugin): an answer to each question, a Snapshot of `C` once a week.

8 sections, 20 transitions a day per binding (a complete check: `lastCompleteCheckAt` moves), 2
questions a week per binding.

## What it measures

| Measure | How | Budget (A§3.5) |
|---|---|---|
| History of `C` on the server | the stored bytes of `C`'s Data Units and Snapshots: `SUM(length(bytes))` over `data_units` and `snapshots` of `C` in the server's `server.sqlite3`, the server stopped | ≤ 32 MiB (Q-18; the 20 MiB target waits until after 0.6) |
| Cold connection | `c-year-cold.mjs`, its own process: a new personal device of the root, nothing stored, until it reads the last status (Snapshot + tail, below) | ≤ 10 s |
| Peak memory | that process's `maxRSS`, run with `--max-old-space-size=200 --max-semi-space-size=4`; reported always, asserted only with `LFCP_SC_RSS_BUDGET=1` (the owner moved the budget to its own task) | ≤ 350 MiB (owner-queue Q-16/Q-17, 2026-11-27, overrides A§3.5's 200 MiB until after 0.6) |
| Admission | the cold client's own figure (`coldAdmissionMs`): Snapshot admission (bulk verification and decryption of the covered units, then the Snapshot load) plus the tail | ≤ 5 s |
| Dedup evidence | every answer the cleanup removed from `C` keeps its `applied` `control_exec` row (A§3.4 step 5) | all |

"History of `C` ≤ 20 MiB" counts the objects the server keeps for `C`, not the size of its database
file (the owner's decision for A§3.5). The figures also give the size of the server's `state_dir`, for
reference only.

### Snapshot + tail (cold connection and admission)

The cold client connects as SERVICE-CONTROL-PROFILE-01 §2.5 says (spec 6faeb917, owner's choice
svc-4a): it loads the plugin's latest Snapshot of `C` and replays only the tail, the units the
Snapshot does not cover. A Snapshot carries no authorship proof, so every covered unit is still
fetched, signature-verified and decrypted (§2.5 step 2); nothing is skipped. It is done in bulk,
outside SyncClient's per-unit storage path:

1. the chain of `C` and its keys, on a fresh device;
2. the history is fetched in `DATA_BATCH`es and held as bytes (a `FetchOnlyApplier`: no storage
   write, no merge). A server never withholds units because a Snapshot exists (SOP §56), but a
   client that offers a Snapshot is not sent the units it covers (§13), hence a first sync without
   one;
3. `admitCovered`: per chunk of 512 units one signature pre-verification (`prepareDataUnits`), then
   `receiveDataUnit` for each unit against an indexed in-memory record (authorization at its
   `control_ref`, the actor chain, the DEK commitment, AEAD, the profile's check of the change);
4. a second sync on fresh storage offers the Snapshot binding, which receives the Snapshot and
   fetches only the tail;
5. `snapshotBinding().load` admits the Snapshot's changes against the covered units, then the tail
   goes through `applyBatch`.

`coldDetail` in the figures shows where the time went: `fetchedMs` (every unit in hand),
`verifyMs` (step 3), `snapshotLoadMs`, `chainMs`, and an event list that has `snapshot-loaded`;
`admittedUnits` is the tail and `coveredUnits` what the Snapshot covers. The first sync ends with a
`NO_PROGRESS` event by design: nothing is stored, so its second data round asks for the same
ranges.

`admissionMs` is `verifyMs + snapshotLoadMs + the tail`. Re-admitting the whole history (`replayStored`
of every unit the bridge holds through a fresh profile, `historyReplayMs`) is a diagnostic only and
is not asserted: it is the path a Snapshot exists to avoid.

Over budget fails the run: a release blocker (A§3.5). There is no report-only switch; a failed cold
client fails the run with its exit code and stderr in the message.

The answer to the history budget is less writing, never fewer
`control_exec` rows: the `ControlClient` writes only the fields that changed, and the heartbeat and a
binding's progress fields (`lastCompleteCheckAt`, `pending`) ride on the next unit it writes anyway, or on
the heartbeat 30 minutes after the last unit.

## Running it

`pnpm c-year` (`LFCP_C_YEAR=1`, `LFCP_REQUIRE_LIVE=1`) with `LFCP_SERVER_BIN` set (see Live tests in
`docs/NAVIGATOR.md`). `LFCP_C_DAYS` and `LFCP_C_TRANSITIONS` change the year; `LFCP_C_REPORT` names a
JSON file for the figures. A whole year takes hours: run it in CI, not locally.

Every `pnpm test` with a server runs eight sparse days (past the cleanup) through the same checks.

`.github/workflows/c-year.yml` runs the year nightly on `macos-15`, `macos-15-intel` and `macos-26`
(the server built at `server.lock`, the SDK packed at `sdk-ts.lock`), 30 days when its own files change,
any length by `workflow_dispatch`. The figures are the job summary and the `c-year-<runner>` artifact.
