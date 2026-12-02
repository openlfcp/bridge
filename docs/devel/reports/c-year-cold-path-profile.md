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
| Storage transactions (`commit`, `apply` of `InMemoryLfcpStorage`; the `DATA_BATCH` `commit`) | 0 / 0 (no sample) | 0 / 0 (no sample) | 10 / 21 (0.1%) |
| Storage reads (`InMemoryLfcpStorage`, the client's storage rows; mostly `dekResolver`'s `epochs()` and its deep copy, once per unit) | 64 / 94 (0.7%) | 97 / 120 (1.0%) | 182 / 208 (0.9%) |
| The harness's SeenUnits (`ActorSeenUnits` in the cold client, test code, not sdk-ts) | 353 / 381 (3.0%) | 247 / 266 (2.1%) | 311 / 330 (1.4%) |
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
| of which `#commit` (ServiceControl admission's bookkeeping, not storage) | 41 / 41 (0.3%) | 32 / 32 (0.3%) | 33 / 33 (0.1%) |

Of the 1387 ms of `parseDataUnit` on macos-15, 749 ms is the cold client's own call (for
`controlHead` and the actor) and 633 ms the call in `verifyUnit`.

**`DATA_GET` round trips.** `fetchCovered` asks for one range per request (`batchDataRanges(ranges,
1)`), each range at most 1000 seqs of one actor. With 20099 units of the bridge and 834 of the root,
that is at least 22 round trips (⌈20099/1000⌉ + ⌈834/1000⌉, one actor per signer); more actors give
more, shorter ranges. The profile does not time a round trip. Bound: all idle time in the units
window counts as network wait, so the wait per range is at most 325 / 22 ≈ 15 ms on macos-15 (17 ms on
macos-26, 32 ms on macos-15-intel), and the units phase spends at most 2.6–2.9% of the cold
connection waiting on the network.

**Storage.** The cold client stores in `InMemoryLfcpStorage`; `fetchCovered` stores nothing. The
sync client's transactions (one per `DATA_BATCH` in the pinned sdk-ts) have no sample on macos-15
and macos-26, where the profiler samples about every 6.0 and 4.6 ms (median interval), and 21 ms on
macos-15-intel (2.9 ms). So their cost is below what this profile resolves on the arm64 runners.
The 41 / 32 / 33 ms of `#commit` are ServiceControl admission's own bookkeeping
(`#judge` → `accept`), counted under admission above. The storage reads cost 94 / 120 / 208 ms,
nearly all in `dekResolver`, which reads and deep-copies every epoch row for each unit. The run
does not measure the bridge's SQLite storage.

The `DATA_BATCH` transaction also has a read side: while a batch is open, `ReceiveBatchStorage`
answers `range`, `withStatus` and `at` by merging the batch's held rows into the stored ones
(`#merge`), filtering every held row and re-sorting on each read, so its cost grows with the batch.
It has samples on every runner: 16 / 11 / 9 ms inclusive (0.1% / 0.1% / 0.04%). On macos-15-intel
the whole transaction path, the overlay and both `commit`s, is 31 ms (0.1%), of which 11 ms is
`InMemoryLfcpStorage.commit` copying Control Records (`own` in `putImmutable`, under `#onSnapshot`)
and 10 ms the batch's own `commit`.

**CBOR `encode`, by its nearest caller** (exclusive, ms, macos-15 / macos-26 / macos-15-intel):

| Caller | ms | Required by LFCP-WIRE-01? |
|---|---|---|
| `decodeDeterministic` in the cold client's own `parseDataUnit` | 237 / 258 / 364 | yes, per parse; the parse itself is redundant (change B2) |
| `decodeDeterministic` in `verifyUnit`'s `parseDataUnit` | 186 / 219 / 387 | yes, §5.2 re-encode comparison |
| `sigStructureBytes` in `verifySignedObject` | 63 / 37 / 62 | yes, the signature input |
| `sigStructureBytes` in `prepareSignedObject` | 36 / 38 / 80 | no: with native Ed25519 `prepareSignedObject` does nothing but still builds the Sig_structure |
| `dataUnitAad` | 33 / 86 / 119 | yes, the AEAD's AAD |
| `decodeDeterministic` of the message envelope, other | 4 / 34 / 139 | yes |

The decode side has one more redundancy: `parseWith` decodes the payload again (`decodeStrict`)
after `parseSignedObject` decoded it for its deterministic check: 111 / 137 / 257 ms in
`verifyUnit`'s parse (91 / 97 / 229 ms in the cold client's own parse). The admission window
runs `checkChange` again on the Snapshot's changes, already checked when their units were received:
501 / 432 / 1109 ms (740 / 830 / 1406 ms at receive).

## The changes, ranked

By the time each would remove from the cold connection (macos-15, profiled, 12573 ms). Each keeps the
protocol unchanged and every check of LFCP-WIRE-01 §5.2 (the deterministic re-encode comparison, the
deterministic AAD). The estimates are exclusive: the samples the change removes, not counted twice
(where two changes remove the same samples, as 1 and 2 do, the shared time is counted under the
first). The garbage collection their allocations cause would fall too; it is not credited.

### A. Inside sdk-ts alone

The cold client's loop stays as it is; these change only what sdk-ts does inside its calls.

1. **Reuse the receive-time `checkChange` at admission**: a Snapshot change whose bytes are those of
   a change already checked when its unit was received is not checked again. The profile's `decode`
   records its result in a module-level `WeakMap` keyed by the `CheckedChange` it returns, together
   with a private copy of the bytes it validated. The `bytes` of the frozen `CheckedChange` are a
   writable `Uint8Array` (`Uint8Array.from(bytes)`), so neither their identity nor a comparison with
   them shows that they are still the validated bytes; admission reuses the cached result only when
   the Snapshot change's bytes equal the private copy, byte for byte (`Buffer.equals` on views, no
   copy). Admission's `checkChange` is 501 / 432 / 1109 ms. The private copy and the comparison cost
   about 20 and 10 ms for 20996 changes of 25.9 MiB (measured off the runners, so an estimate), and
   the copies hold up to 25.9 MiB more until admission ends. Net: 0.47 s (3.7%; 0.40 s on macos-26,
   about 1.05 s on macos-15-intel).
2. **Hash each change once** (`refusedChangeHash` re-hashes what admission hashed): 377 / 322 /
   670 ms in the admission window. Of it, 76 / 64 / 151 ms is the `refusedChangeHash` that admission's
   `checkChange` calls, which change 1 already removes; counted once, A2 adds 0.30 s (2.4%; 0.26 s,
   0.52 s), and 1 and 2 together remove 0.80 s (6.4%; 0.69 s, 1.63 s) less the cost of 1's check.
3. **Memoize `deriveActorDataKey` per (DEK, epoch, actor)** in `receiveDataUnit`: 0.20 s (1.6%).
   **Memoize `dekCommitment` per epoch**: 0.04 s (0.3%). A few epochs and actors against 20933 units,
   so nearly all of both goes.
4. **Native AEAD**: decrypt through `node:crypto` `chacha20-poly1305` (the same IETF construction,
   so the same bytes), with `@noble/ciphers` as the fallback, as for Ed25519. The JS cipher costs
   about 12.9 µs per unit (mean ciphertext about 570 bytes); a native call is mostly its fixed
   overhead, a few µs. Estimate: 0.15–0.2 s (1.2–1.6%) of the 0.27 s.
5. **Decode the payload once**: `parseSignedObject` returns the value its `decodeDeterministic`
   of the payload already produced, and `parseWith` uses it instead of a second `decodeStrict`. The
   re-encode comparison stays. 0.11 s (0.9%; 0.14 s, 0.26 s).
6. **Memoize the DEK per epoch in `dekResolver`**, instead of reading and copying every epoch row for
   each unit: up to 0.07 s (0.6%; 0.11 s, 0.15 s), the whole of `dekResolver`.
7. **Build the Sig_structure once per unit**: `prepareSignedObject` builds it only when it has a
   non-native verifier to prepare; `verifySignedObject` still builds and verifies it. 0.04 s
   (0.3%; 0.04 s, 0.08 s).
8. **Index the `DATA_BATCH` transaction's held rows**: `ReceiveBatchStorage` keeps its held rows
   also by (resource, actor) in seq order and by (resource, status), so `range`, `withStatus` and
   `at` merge only the held rows they select instead of filtering all of them and re-sorting the
   result on every read. The commit and its one write per unit stay as they are. Estimate, by runner:
   on macos-15 and macos-26 the transactions' `commit`s have no sample, so nothing is claimed for
   them; the saving is at most the overlay's 16 / 11 ms (0.1%). On macos-15-intel the overlay is 9 ms
   and the `commit`s 21 ms; the index removes at most the 9 ms, and the 11 ms of Control Record
   copies stay (the in-memory store copies what it keeps). At most 0.02 s on any runner. The bridge's
   SQLite transactions are not measured here.

Together about 1.4 s on macos-15: 12.6 s to about 11.2 s at best, still over the 10 s budget. On
macos-15-intel, 1, 3 and 5–7 alone remove about 2.0 s of 24.3 s.

### B. sdk-ts changes that need the bridge's client loop to change

The loop that receives the units (`fetchCovered` in the cold client, and the bridge's client that it
models) parses each unit before `receiveDataUnit` to pick the codec by `payload.actor`, awaits one
unit at a time, and sends one `DATA_GET` at a time. sdk-ts can offer the API, but the time goes only
when the loop uses it.

1. **Verify several units' signatures in parallel**: a `receiveDataUnits` over one `DATA_UNITS`
   answer that verifies on a worker pool (`node:crypto` has no batch Ed25519 verify), adopted by
   the loop in place of its per-unit `await`: up to 2.1 s (17.0%).
2. **Drop the loop's own parse**: `receiveDataUnit` takes a codec resolver by actor and returns
   `controlHead` with an accepted unit, and the loop stops calling `parseDataUnit`: 0.75 s (6.0%;
   1.0 s, 1.45 s).
3. **Pipeline several `DATA_GET` ranges** (an sdk-ts fetch helper the loop adopts): at most 0.33 s
   (2.6%), the bound above; at least 22 round trips, at most 15 ms each.
4. **An indexed SeenUnits in sdk-ts** in place of the cold client's own `ActorSeenUnits`, which sorts
   and hex-encodes per unit: up to 0.38 s (3.0%), its whole cost.

A and B1–B2 together would take the profiled macos-15 run to about 8.3 s at best. macos-15-intel
(24.3 s profiled) is unlikely to meet 10 s on these changes alone.
