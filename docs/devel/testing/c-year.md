# The synthetic year of `C`

T§3 "synthetic year of C" (A§3.5, E26 №8; E-030): a year of the history of `C` (SERVICE-CONTROL-PROFILE-01)
written through the host's `ControlClient` and sdk-ts against the reference server, then held to the
budget of A§3.5.

## What it writes

`packages/host/test/support/c-year.ts`, seeded, on a simulated clock:

- the bridge (a service device with the base approval): the host's own `ControlClient`, ticking every
  30 simulated minutes — `service`, `status` with the heartbeat by E28 (on every unit, alone once
  3 hours pass without one), `bindings/<X>`, `events`, `questions.resolved`, the 7-day cleanup; a
  preview at each turn-on (a section is turned on at the start and again once a month, a new
  generation) and the questions, written through it (`ControlClient.write`), so the heartbeat goes
  with them too;
- the root (the plugin): an answer to each question, a Snapshot of `C` once a week.

8 sections, 20 transitions a day per binding (a complete check: `lastCompleteCheckAt` moves), 2
questions a week per binding. `counts.heartbeats` in the figures is the bridge's units of the heartbeat
alone (status's `heartbeatAt` and bindings' progress, nothing else); the job summary shows it with the
units.

## What it measures

| Measure | How | Budget (A§3.5) |
|---|---|---|
| History of `C` on the server | the stored bytes of `C`'s Data Units and only the latest Snapshot per (resource, publisher), as the server retains: `SUM(length(bytes))` over `data_units` and the latest row of `snapshots` per publisher of `C` in the server's `server.sqlite3`, the server stopped | ≤ 32 MiB (0.6) |
| Cold connection | `c-year-cold.mjs`, its own process: a new personal device of the root, nothing stored — the chain, the DEKs, `C`'s units, the latest Snapshot loaded with admission, the tail — until it reads the last status | ≤ 10 s |
| Peak memory | that process's `maxRSS`, run with `--max-old-space-size=200 --max-semi-space-size=4` | ≤ 350 MiB (0.6) |
| Admission of the whole history | in the cold client: the Snapshot's load, every change admitted against the unit that carries it (SERVICE-CONTROL-PROFILE-01 §2.5), and the tail's merge | ≤ 5 s |
| Dedup evidence | every answer the cleanup removed from `C` keeps its `applied` `control_exec` row (A§3.4 step 5) | all |

The history of `C` counts the objects the server keeps for `C`, not the size of its database
file (the owner's decision for A§3.5). For 0.6 it is 32 MiB over the year (the owner's decision; 25.9 MiB
measured): the 20 MiB of A§3.5 and a compact Snapshot of `C` come after 0.6. The figures also give the
size of the server's `state_dir`, for reference only.

The cold client loads a Snapshot of `C` only with the admission of its changes against the verified
units that carry them (§2.5, the profile's `coveredUnits`): it fetches `C`'s units (`DATA_GET`) and
receives them as the sync client would, in a storage of their own, before it opens `C`; the sync client
then loads the latest Snapshot and replays only the units beyond it. The run fails if the Snapshot did
not load.

The peak memory budget for 0.6 is 350 MiB with the cold client's heap limited as above (the owner's
Q-16/Q-17). The 200 MiB whole-process figure of A§3.5 is the goal for later phases. The bridge's own
replay of every unit it holds (a restart with no profile state) is in the figures for reference.

Over budget fails the run: a release blocker (A§3.5, T§3). Every measure above fails it, the nightly
job included; there is no report-only mode. Admission, the cold connection and its memory depend on
sdk-ts (validating `ServiceControl` at admission), so until the bridge pins an sdk-ts that meets them
on a one-year history, the nightly year fails. The history-bytes, cold-connection and admission budgets
pass on a recorded year (12,553,416 B, 8.4 s, 2.8 s); the peak memory of the cold client (435,982,336 B
measured against the 350 MiB budget, which stays) is the one known failure, until the sdk-ts follow-up
that lowers it lands and is re-pinned.

The answer to the history budget is less writing, never fewer
`control_exec` rows: the `ControlClient` writes only the fields that changed, and the heartbeat and the
bindings' progress fields (`lastCompleteCheckAt`, `pending`) ride on every unit it writes, or make one
unit of their own only once 3 hours pass without one (E28). Before E28 the heartbeat came alone every
30 idle minutes: 16,721 of the bridge's 20,096 units in the nightly year of 2026-12-06.

The cold client runs in its own process with a 30-minute timeout (`COLD_TIMEOUT_MS`), far above the
10 s budget: a slow cold connection still gives its figures before the budget check fails the run, and
the error says how the process ended (killed at the timeout, killed by a signal, or its exit code and stderr).
The client itself stops waiting one minute before the kill and reports how far it got: the time of each
phase (chain, DEKs, start), the units admitted and the time spent admitting them, the state of `C`, the
last heartbeat it read, and its peak memory.
The year prints its progress once a simulated week with the elapsed time, and the cold client's time.
`LFCP_COLD_PROF=<dir>` writes a CPU profile of the cold client (`--cpu-prof`) into that directory.
In CI, dispatch the `C year` workflow with `cold_prof` set: the profile is uploaded in the
`c-year-<runner>` artifact under `prof/`.

## Running it

`pnpm c-year` (`LFCP_C_YEAR=1`, `LFCP_REQUIRE_LIVE=1`) with `LFCP_SERVER_BIN` set (see Live tests in
`docs/NAVIGATOR.md`). `LFCP_C_DAYS` and `LFCP_C_TRANSITIONS` change the year; `LFCP_C_REPORT` names a
JSON file for the figures. A whole year takes hours: run it in CI, not locally.

Every `pnpm test` with a server runs eight sparse days (past the cleanup) through the same checks.

`.github/workflows/c-year.yml` runs the year nightly on `macos-15`, `macos-15-intel` and `macos-26`
(the server built at `server.lock`, the SDK packed at `sdk-ts.lock`), nightly (`schedule`) for the whole year,
and any length by `workflow_dispatch`. The figures are the job summary and the `c-year-<runner>` artifact.
