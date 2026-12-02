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

| Measure | Threshold | macos-15 base / prof | macos-26 base / prof | macos-15-intel base / prof |
|---|---|---|---|---|
| Cold connection | 10000 ms | 16405 / 12573 ms | 13439 / 12485 ms | 21006 / 24337 ms |
| of which: the chain | | 160 / 215 ms | 146 / 141 ms | 416 / 254 ms |
| of which: the DEKs (cumulative) | | 170 / 224 ms | 153 / 148 ms | 432 / 267 ms |
| of which: `C`'s units (cumulative) | | 10214 / 8631 ms | 8218 / 8801 ms | 13365 / 14065 ms |
| Admission of the whole history | 5000 ms | 5896 / 3733 ms | 4945 / 3515 ms | 6912 / 9481 ms |
| Peak memory of the cold client | 640 MiB owner budget for 0.6; 350 MiB gate of the harness, used in both runs | 342.3 / 349.2 MiB | 342.3 / 367.4 MiB | 310.9 / 327.1 MiB |

The code under test is the same in both runs: the differences are the runners' variance, and the
profiler's own cost (its samples are held in memory, part of the higher peak). Covered units: 20933;
units admitted: 20996. History of `C`: 25.9 MiB of 32 MiB in both runs.

The cold connection is over its budget on every runner. Admission is over it on macos-15-intel in both
runs, on macos-15 in the baseline, and under it on the arm64 runners in the profiled run. Peak memory
is under the 640 MiB owner budget on every runner; the profiled run is over the harness's 350 MiB gate
on macos-26. The gate is not changed here.

## Where the time goes

For each cost centre: **self** is the time of the samples whose innermost cost centre on the stack is
this one (so the rows' self times do not overlap), **incl** is every sample with the centre anywhere on
its stack. Shares are of the whole cold connection of the profiled run (12573 / 12485 / 24337 ms). The
profile also covers about 0.5 s of process start before the cold client's clock starts (13080 /
12828 / 25063 ms sampled), so the shares add up to slightly over 100%.

After an `await`, V8 keeps only the frames since the microtask started, and it samples garbage
collection and idle time as frames of their own. So the inclusive times of the async callers
(`fetchCovered`, `snapshot.load`) miss part of their work; the phase windows (between the first and
last sample of the phase's frames) give their whole time.

| Cost centre (frame) | macos-15 self / incl ms (share) | macos-26 self / incl ms (share) | macos-15-intel self / incl ms (share) |
|---|---|---|---|
| Ed25519 verify (`verifyOneShot`, native, one per unit, about 102 µs) | 2133 / 2133 (17.0%) | 2477 / 2477 (19.8%) | 2270 / 2270 (9.3%) |
| Key derivation (`deriveActorDataKey`, once per unit) | 204 / 204 (1.6%) | 175 / 175 (1.4%) | 343 / 343 (1.4%) |
| DEK commitment (`dekCommitment`, once per unit) | 25 / 42 (0.3%) | 48 / 109 (0.9%) | 46 / 86 (0.4%) |
| AEAD (`decryptDataUnit`, `@noble/ciphers` ChaCha20-Poly1305) | 270 / 270 (2.1%) | 273 / 273 (2.2%) | 437 / 437 (1.8%) |
| Storage transactions (`commit`, `transaction`) | 41 / 41 (0.3%) | 32 / 32 (0.3%) | 55 / 55 (0.2%) |
| Network wait: idle in the units window | 325 (2.6%) | 366 (2.9%) | 695 (2.9%) |
| `parseDataUnit` (twice per unit) | 769 / 1387 (11.0%) | 1105 / 1832 (14.7%) | 1910 / 2928 (12.0%) |
| Profile `decode` (`unframeChange`, `checkChange`) | 1226 / 1362 (10.8%) | 1208 / 1338 (10.7%) | 2380 / 2677 (11.0%) |
| CBOR `encode` (canonical checks) | 546 / 555 (4.4%) | 655 / 664 (5.3%) | 1126 / 1150 (4.7%) |
| SHA-256 | 652 / 652 (5.2%) | 759 / 759 (6.1%) | 1149 / 1149 (4.7%) |
| Garbage collection | 2709 (21.5%) | 1670 (13.4%) | 6884 (28.3%) |
| `verifyUnit` | 418 / 3294 (26.2%) | 385 / 3812 (30.5%) | 570 / 4477 (18.4%) |
| `receiveDataUnit` | 580 / 2624 (20.9%) | 493 / 2929 (23.5%) | 687 / 4764 (19.6%) |
| `fetchCovered` (window: 8450 / 8627 / 14306 ms) | 116 / 1634 (13.0%) | 158 / 2096 (16.8%) | 219 / 3311 (13.6%) |
| Admission: `snapshot.load` (window: 3826 ms on macos-15, of which GC 1023 ms) | 676 / 2737 (21.8%) | 542 / 2746 (22.0%) | 1488 / 6387 (26.2%) |
| of which `receiveChanges` | 152 / 1530 (12.2%) | 139 / 1740 (13.9%) | 350 / 3836 (15.8%) |
| of which `admitBatch` | 470 / 855 (6.8%) | 614 / 1134 (9.1%) | 1447 / 2337 (9.6%) |
| of which `refusedChangeHash` | 94 / 437 (3.5%) | 50 / 389 (3.1%) | 104 / 816 (3.4%) |
| of which `entryDiagnostics` | 346 / 346 (2.8%) | 489 / 489 (3.9%) | 858 / 858 (3.5%) |
| of which Automerge `load` | 269 / 269 (2.1%) | 247 / 247 (2.0%) | 665 / 665 (2.7%) |

Of the 1387 ms of `parseDataUnit` on macos-15, 749 ms is the cold client's own call (for
`controlHead` and the actor) and 633 ms the call in `verifyUnit`.

**`DATA_GET` round trips.** `fetchCovered` asks for one range per request (`batchDataRanges(ranges,
1)`), each range at most 1000 seqs of one actor. With 20099 units of the bridge and 834 of the root,
that is at least 22 round trips (⌈20099/1000⌉ + ⌈834/1000⌉, one actor per signer); more actors give
more, shorter ranges. The profile does not time a round trip. Bound: all idle time in the units
window counts as network wait, so the wait per range is at most 325 / 22 ≈ 15 ms on macos-15 (17 ms on
macos-26, 32 ms on macos-15-intel), and the units phase spends at most 2.6–2.9% of the cold
connection waiting on the network.

**Storage transactions.** The cold client stores in `InMemoryLfcpStorage`: `fetchCovered` stores
nothing, and the sync client's writes (one transaction per `DATA_BATCH` in the pinned sdk-ts) take
41 ms. This is the measurement limit: the run does not measure the transaction cost of the bridge's
SQLite storage.

## The sdk-ts changes, ranked

By the time each would remove from the cold connection (macos-15, profiled; on macos-15-intel, 3
comes first). Each stays inside sdk-ts and keeps the protocol unchanged.

1. **Verify the units' signatures off the main thread** (a worker pool over `verifySignedObject`, or
   a verify-ahead stage in `receiveDataUnit` while the previous unit is decoded): up to 2.1 s (17.0%).
   One verify per unit already; `node:crypto` has no batch Ed25519 verify, so the gain is parallelism.
2. **Return `controlHead` (or the parsed payload) from an accepted `receiveDataUnit`**, so a caller
   does not parse the unit a second time: 0.75 s (6.0%; 1.0 s on macos-26), and its garbage.
3. **Allocate less on receive and admission**: GC is 2.7 s (21.5%) on macos-15, 6.9 s (28.3%) on
   macos-15-intel. Skip the canonical re-encode of every change (CBOR `encode` 0.55 s, 4.4%) and run
   `checkChange` once instead of at receive and again at admission (the profile `decode` in the
   admission window is 0.5 s). Estimate: 1.0 s on macos-15 (the 0.55 s and 0.5 s directly, plus the
   GC of their allocations), 2 s or more on macos-15-intel. A larger young generation is not the
   answer: the cold client runs with `--max-semi-space-size=4` to keep its peak under the gate.
4. **Hash each change once** (`refusedChangeHash` re-hashes what admission hashed): 0.38 s (3.0%).
5. **Memoize `deriveActorDataKey` per (epoch, actor)**: 0.20 s (1.6%). **Memoize `dekCommitment` per
   epoch**: 0.04 s (0.3%). There are a few epochs and actors against 20933 units, so nearly all of
   both goes.
6. **Native AEAD**: decrypt through `node:crypto` `chacha20-poly1305` (the same IETF construction,
   so the same bytes), with `@noble/ciphers` as the fallback, as for Ed25519. The JS cipher costs
   about 12.9 µs per unit (mean ciphertext about 570 bytes); a native call is mostly its fixed
   overhead, a few µs. Estimate: 0.15–0.2 s (1.2–1.6%) of the 0.27 s.
7. **Pipeline several `DATA_GET` ranges** (send the next request before the current answer is
   processed): at most 0.33 s (2.6%), the bound above; at least 22 round trips, at most 15 ms each.
8. **Storage transactions**: the pinned sdk-ts already commits one transaction per `DATA_BATCH`.
   What remains in this run is 41 ms (0.3%), so no further storage change is proposed for the cold
   path; at most 0.04 s here. The SQLite cost is not measured by this harness.

Changes 1 and 2 together would take the profiled macos-15 run from 12.6 s to 9.7 s at best, just
under the budget; 3 to 6 add about 1.8 s more. macos-15-intel (24.3 s profiled) needs 3 first, and is
unlikely to meet 10 s on these changes alone.
