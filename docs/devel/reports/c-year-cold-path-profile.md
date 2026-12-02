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
| Admission: `snapshot.load` (the cold client's frame and its callees only) | 520 / 2581 (20.5%) | 483 / 2687 (21.5%) | 1329 / 6228 (25.6%) |
| of which `receiveChanges` | 112 / 1490 (11.9%) | 95 / 1696 (13.6%) | 241 / 3714 (15.3%) |
| of which `admitBatch` | 470 / 855 (6.8%) | 614 / 1134 (9.1%) | 1434 / 2324 (9.5%) |
| of which `refusedChangeHash` | 76 / 377 (3.0%) | 42 / 322 (2.6%) | 93 / 670 (2.8%) |
| of which `entryDiagnostics` | 346 / 346 (2.8%) | 489 / 489 (3.9%) | 858 / 858 (3.5%) |
| of which Automerge `load` | 269 / 269 (2.1%) | 247 / 247 (2.0%) | 665 / 665 (2.7%) |
| of which `#commit` (ServiceControl admission's bookkeeping, not storage) | 41 / 41 (0.3%) | 32 / 32 (0.3%) | 33 / 33 (0.1%) |

The `snapshot.load` rows count only the samples with the cold client's `snapshot.load` frame on
their stack; samples with other frames named `load` but not under it are not counted.
The measured wall time of the Snapshot and its tail, between the first and last sample of the
admission phase, is a separate figure: 3826 ms on macos-15, of which garbage collection 1023 ms.

Of the 1387 ms of `parseDataUnit` on macos-15, 749 ms is the cold client's own call (for
`controlHead` and the actor) and 633 ms the call in `verifyUnit`.

**`DATA_GET` round trips.** `fetchCovered` asks for one range per request (`batchDataRanges(ranges,
1)`), each range at most 1000 seqs of one actor. With 20099 units of the bridge and 834 of the root,
that is at least 22 round trips (⌈20099/1000⌉ + ⌈834/1000⌉, one actor per signer); more actors give
more, shorter ranges. The profile does not time a round trip. Assume all idle time in the units
window is network wait. Then the units phase spends at most 2.6–2.9% of the cold connection waiting
on the network. Divided by the minimum count of 22 requests, that gives a mean proxy of at most
325 / 22 ≈ 15 ms per request on macos-15 (17 ms on macos-26, 32 ms on macos-15-intel). It is a mean
under that assumption, not a maximum for any single request.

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
| `decodeDeterministic` in `verifyUnit`'s `parseDataUnit` | 186 / 219 / 387 | yes, §5.2 re-encode comparison, which the loop's parse already ran on the same bytes (change A9) |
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

The cold client's loop stays as it is; these change only what sdk-ts does inside its calls. The
numbers are kept for the cross-references. Ranked by saving on macos-15, the order is 2, 3, 1 and 4
(about equal), 9, 5, 6, 7, 8.

1. **Reuse the receive-time `checkChange` at admission**: a Snapshot change whose bytes are those of
   a change already checked when its unit was received is not checked again. The lookup key must
   survive from receive to admission. The loop keeps only `r.value.bytes`, the `bytes` of the
   `CheckedChange` that the codec's `decode` returned (`checkChange` makes them with
   `Uint8Array.from`). It drops the `CheckedChange` itself. The Snapshot binding then passes those
   same `Uint8Array` objects as `unit.bytes`, and admission calls `checkChange(unit.bytes)`. So
   `checkChange` records each result in a module-level `WeakMap` keyed by the `bytes` object it
   returns. The bytes are writable, so the object's identity alone does not show that they
   are still the validated bytes. The entry holds a private copy of them. On a lookup hit,
   `checkChange` reuses the result only when the bytes equal that copy, byte for byte
   (`Buffer.equals` on views, no copy). Otherwise it checks them as now.

   The entry cannot hold the `CheckedChange` itself. `PARSED` keeps that object's canonical walk
   (`parsedOf`, every operation and value) alive for as long as the `CheckedChange` lives. Measured
   off the runners, on 20996 changes of 21.5 MiB that each set a status map with `ImmutableString`
   values, the `CheckedChange` objects with their walks retain 136 MiB more than the bytes alone. The
   private copies add another 27 MiB. Scaled to 25.9 MiB, that is about 195 MiB, and the cold client
   runs with a 200 MiB old space (`COLD_NODE_FLAGS`). So the entry holds only the header fields:
   `hash`, `actor`, `seq`, `deps`, `otherActors` and `beginsWithAuthor`. Their strings are copied
   flat, because the ones `checkCanonicalChange` returns are slices that keep the walk's own strings
   alive. A hit returns a new frozen `CheckedChange` of those fields whose `bytes` is a fresh copy
   of the key (`Uint8Array.from`, as now), never the key itself. The replica keeps `change.bytes` in
   its accepted history and admits it again on a rebuild, so that copy is what keeps admitted
   history apart from later writes by the caller to its own bytes, and it keeps the replica from
   holding the key. An entry then lives exactly as long as the caller keeps the key; here that is
   until `covered = []` after the load. With the private copies, the entries retain about 34 MiB more
   than the bytes alone on 21.5 MiB, so about 41 MiB for the year, held until `covered` is cleared.
   It is under the 640 MiB owner budget, but the baseline's 342.3 MiB peak may then exceed the
   harness's 350 MiB gate.

   A hit skips what admission's `checkChange` spends on the expansion check and the hash:
   118 + 76 + 9 = 203 ms on macos-15 (163 ms on macos-26, 461 ms on macos-15-intel). It keeps
   `checkChange`'s own time, where the copy of the bytes falls (46 / 6 / 97 ms self; all of it is
   counted as kept). It does not skip the canonical walk (252 / 263 / 551 ms of that `checkChange`).
   Admission needs the walk's operations (`parsedOf` in `#receive` and in the reference check), and
   the walk is not retained, so `parsedOf` runs it again. The private copy and the comparison cost
   about 20 and 10 ms (measured off the runners, so an estimate). Net: 0.17 s (1.4%; 0.13 s on
   macos-26, about 0.43 s on macos-15-intel).
2. **Hash each change once** (`refusedChangeHash` re-hashes what admission hashed): 377 / 322 /
   670 ms in the admission window. Of that, 76 / 64 / 151 ms is the `refusedChangeHash` called by
   admission's `checkChange`, which change 1 already removes (its entry holds the hash). Counted
   once, A2 adds 0.30 s (2.4%; 0.26 s, 0.52 s). Together, 1 and 2 remove 0.50 s (4.0%; 0.42 s,
   0.98 s), less the cost of 1's private copy and comparison.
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

9. **Reuse the loop's re-encode verdict in `verifyUnit`**: the loop calls `parseDataUnit(bytes)`,
   then `receiveDataUnit` with the same `bytes` object, and `verifyUnit` parses it again with the
   same §5.2 re-encode comparison. `parseDataUnit` records in a module-level `WeakMap`, keyed by the
   `bytes` object, a private copy of the bytes whose re-encode comparison passed. It records only
   that verdict, not the parse result, which the caller may mutate. When `verifyUnit`'s parse finds
   bytes equal to the copy, it decodes them without encoding them again. The bytes' check is
   unchanged; it ran once, on these exact bytes. That parse spends 186 / 219 / 387 ms in CBOR
   `encode`. Its copies and comparisons cost about 30 ms. Each entry lives only as long as one
   `DATA_UNITS` answer. Net: 0.16 s (1.3%; 0.19 s, 0.36 s).

Together about 1.25 s on macos-15: 12.6 s to about 11.3 s at best, still over the 10 s budget. On
macos-15-intel, 1, 3, 5–7 and 9 alone remove about 1.7 s of 24.3 s. This is the in-scope projection.
The next sdk-ts part can deliver every change in A without the loop changing.

### B. Where the caller's interface prevents a saving inside sdk-ts

The loop that receives the units (`fetchCovered` in the cold client, and the bridge's client that it
models) has three properties that block these savings. It parses each unit before `receiveDataUnit`
to pick the codec by `payload.actor`. It awaits one `receiveDataUnit` at a time. It sends one
`DATA_GET` at a time, with one range each (`batchDataRanges(ranges, 1)`).

- **Signature verification** (2133 / 2477 / 2270 ms): nothing within sdk-ts alone. Each verify is
  already a native `node:crypto` call on a cached `KeyObject` (`nodeCryptoVerifier`). The 2148 ms
  under `verifyEd25519` on macos-15 is that call, and the rules 1–3 checks before it take 32 ms.
  `node:crypto` has no batch Ed25519 verify. The only remaining saving is parallel verification on
  worker threads. That needs several units in flight, and `receiveDataUnit` sees one unit per call,
  awaited by the loop before it passes the next. Moving the one verify into a worker only adds a
  message round trip per unit. The saving needs the loop to change (B1).
- **`DATA_GET` round trips** (mean proxy 15 / 17 / 32 ms per request): nothing within sdk-ts alone.
  `ch.dataUnits(C, batch)` answers the ranges it is given, and the loop chooses them: one range per
  request, the next request only after the last answer's units are received. The channel does not
  know the next range, so it cannot send it early. The saving needs the loop to change (B3).

These sdk-ts changes save time only when the loop adopts them. They are outside the next sdk-ts
part, so the projection above does not count them:

1. **Verify several units' signatures in parallel**: a `receiveDataUnits` over one `DATA_UNITS`
   answer that verifies on a worker pool, adopted by the loop in place of its per-unit `await`: up
   to 2.1 s (17.0%).
2. **Drop the loop's own parse**: `receiveDataUnit` takes a codec resolver by actor and returns
   `controlHead` with an accepted unit, and the loop stops calling `parseDataUnit`: 0.75 s (6.0%;
   1.0 s, 1.45 s). A9 then has no verdict to reuse, so its 0.16 s goes.
3. **Pipeline several `DATA_GET` ranges** (an sdk-ts fetch helper the loop adopts). The profile
   gives no per-request bound. It bounds only the aggregate: all the idle time in the units window,
   at most 0.33 s (2.6%), at least 22 round trips.
4. **An indexed SeenUnits in sdk-ts** in place of the cold client's own `ActorSeenUnits`, which sorts
   and hex-encodes per unit: up to 0.38 s (3.0%), its whole cost.

With the loop also changed (A, then B1–B2, without A9), the profiled macos-15 run would take about
8.35 s at best. macos-15-intel (24.3 s profiled) is unlikely to meet 10 s on these changes alone.
