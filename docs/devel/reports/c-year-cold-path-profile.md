# The cold path of the synthetic year of `C`: a CPU profile

E-030, A§3.5. Where the cold client of the synthetic year (`docs/devel/testing/c-year.md`) spends its
time, and which sdk-ts changes would bring the cold connection under its 10 s budget.

## The runs

| Run | Head | Mode |
|---|---|---|
| baseline, 46722008923 | `5755038` | the year, no profile |
| profiled, 46821601284 | `60d5cc8` (the same code plus the `cold_prof` input) | the year, `--cpu-prof` on the cold client |

Both runs use sdk-ts `461fb778` (`sdk-ts.lock`). The profiled run failed its Figures step on the
quoting bug that `f1018c8` fixes; the figures and the profile were uploaded.

## Figures

| Measure | Budget | macos-15 base / prof | macos-26 base / prof | macos-15-intel base / prof |
|---|---|---|---|---|
| Cold connection | 10000 ms | 16405 / 12573 ms | 13439 / 12485 ms | 21006 / 24337 ms |
| of which: the chain | | 160 / 215 ms | 146 / 141 ms | 416 / 254 ms |
| of which: the DEKs (cumulative) | | 170 / 224 ms | 153 / 148 ms | 432 / 267 ms |
| of which: `C`'s units (cumulative) | | 10214 / 8631 ms | 8218 / 8801 ms | 13365 / 14065 ms |
| Admission of the whole history | 5000 ms | 5896 / 3733 ms | 4945 / 3515 ms | 6912 / 9481 ms |
| Peak memory of the cold client | 350 MiB | 342.3 / 349.2 MiB | 342.3 / 367.4 MiB | 310.9 / 327.1 MiB |

The code under test is the same in both runs: the differences are the runners' variance, and the
profiler's own cost (its samples are held in memory, part of the higher peak). Covered units: 20933;
units admitted: 20996. History of `C`: 25.9 MiB of 32 MiB in both runs.

The cold connection is over its budget on every runner. Admission is over it on macos-15-intel in both
runs, on macos-15 in the baseline, and under it on the arm64 runners in the profiled run.

## Where the time goes

The profile is split by time windows between the phase marks, not by call stacks: after an `await`,
V8 keeps only the frames since the microtask started, so a filter on "under `fetchCovered`" misses
most of `verifyUnit`. Figures below are macos-15; macos-26 agrees within a few percent. macos-15-intel
is below them.

### `C`'s units (`fetchCovered`, 8.3 s of CPU, 3% idle)

The phase is CPU-bound. The network waits that a pipeline of `DATA_GET` would hide are under 0.25 s.

| Cost | Time | Share |
|---|---|---|
| Ed25519 verify (`verifyOneShot`, native, one per unit, about 101 µs) | 2116 ms | 25% |
| Garbage collection | 1654 ms | 20% |
| `parseDataUnit`, called twice per unit: by the cold client (for `controlHead` and the actor) and in `verifyUnit` | 749 + 633 ms | 17% |
| The profile codec's `decode` (`unframeChange`, `checkChange`, canonical re-encode) | 776 ms | 9% |
| CBOR encode (canonical checks) | 555 ms | 7% |
| SHA-256 | 324 ms | 4% |
| AEAD decrypt | 270 ms | 3% |
| `deriveActorDataKey` + `dekCommitment` | 204 + 42 ms | 3% |
| The cold client's `SeenUnits` (hex keys per call) | about 310 ms | 4% |
| Network wait (idle) | 238 ms | 3% |

### Admission (`snapshot.load`, 3.8 s of CPU)

| Cost | Time | Share |
|---|---|---|
| Garbage collection | 1023 ms | 27% |
| `receiveChanges` (the Snapshot's changes against their units), of which `admitBatch` 855 ms | 1530 ms | 41% |
| `refusedChangeHash` (SHA-256 of every change) | 377 ms | 10% |
| `entryDiagnostics` | 346 ms | 9% |
| Automerge `load` | 287 ms | 8% |

### macos-15-intel

The same costs, slower, with garbage collection first in both phases:

| Phase | CPU | Garbage collection | Ed25519 verify | `parseDataUnit` | Profile `decode` |
|---|---|---|---|---|---|
| `C`'s units | 13.8 s | 3675 ms (27%) | 2211 ms (16%) | 2898 ms (both calls) | 1484 ms |
| Admission | 9.7 s | 3162 ms (33%) | | | |

In admission there, `receiveChanges` is 3.8 s (`admitBatch` 2.3 s), `entryDiagnostics` 0.86 s,
`refusedChangeHash` 0.67 s, Automerge `load` 0.69 s.

## The sdk-ts changes, ranked

By the time each would remove from the cold connection (macos-15, profiled; on macos-15-intel, 3 comes first):

1. **Verify the units' signatures off the main thread** (a worker pool over `verifySignedObject`, or
   a verify-ahead stage in `receiveDataUnit` while the previous unit is decoded): up to 2.1 s. One
   verify per unit already; `node:crypto` has no batch Ed25519 verify, so the gain is parallelism.
2. **Return `controlHead` (or the parsed payload) from an accepted `receiveDataUnit`**, so a caller
   does not parse the unit a second time: 0.75 s here (1.0 s on macos-26), and its garbage. The
   bridge's cold client then takes the actor from the range of the batch.
3. **Allocate less on receive and admission**: GC is 2.7 s of the 13.1 s sampled on macos-15, 6.8 s of 25.1 s on macos-15-intel. The canonical checks re-encode
   every change (CBOR encode 0.56 s); `checkChange` runs at receive and again at admission. The cold
   client runs with `--max-semi-space-size=4` for the memory budget, so a larger young generation is not
   the answer: the peak is already at the 350 MiB budget.
4. **Hash each change once**: `refusedChangeHash` and the admission's hashes, 0.38 s.
5. **Memoize `dekCommitment` per epoch and `deriveActorDataKey` per (epoch, actor)**: 0.25 s.
6. **Pipeline several `DATA_GET` ranges**: under 0.25 s; the phase does not wait on the network.
7. **One storage transaction per batch**: not measured here; the cold client stores in memory.

Changes 1 and 2 together would take the profiled macos-15 run from 12.6 s to 9.7 s at best, just under the
budget; macos-15-intel (24.3 s profiled) also needs 3, and is unlikely to meet 10 s on these three alone.
