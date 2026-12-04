// The cold connection of the synthetic year (A§3.5, T§3): a new personal client of the root, in a
// process of its own, connects to `C` with nothing stored — the chain, its key, then the Snapshot
// and the tail — and is ready when it reads the status the bridge wrote last. It prints one JSON
// line: the time to ready, the time its profile spent admitting units, the peak memory (maxRSS).
//
//   node c-year-cold.mjs '{"url":…,"C":<hex>,"signing":<hex>,"agreement":<hex>,"heartbeatAt":…}'

import {
  connectionNetwork,
  DataUnitApplier,
  dekResolver,
  fetchDeks,
  loadControlChain,
  OutboundQueue,
  SyncClient,
  serviceControlPort,
  serviceControlSignerFacts,
  startSyncDriver,
  syncChain,
} from "@openlfcp/client";
import { fromHex, toHex } from "@openlfcp/core";
import { holdPreparedEd25519, importAgreementKey, importSigningKey } from "@openlfcp/crypto";
import {
  ServiceControlDataProfile,
  serviceControlSignerClass,
} from "@openlfcp/shared-objects/service-control";
import { InMemoryLfcpStorage, InMemorySecretStore } from "@openlfcp/storage";
import {
  controlRecordSigner,
  decodeControlRecord,
  parseDataUnit,
  prepareDataUnits,
  principalDescriptorFromKeys,
  receiveDataUnit,
} from "@openlfcp/wire";

const o = JSON.parse(process.argv[2] ?? "{}");
const started = performance.now();
const C = fromHex(o.C);
const key = importSigningKey(Buffer.from(o.signing, "hex"));
const agreement = importAgreementKey(Buffer.from(o.agreement, "hex"));
const signer = { key, descriptor: principalDescriptorFromKeys(key, agreement) };

// A new device's storage with C's chain and its keys.
async function device() {
  const storage = new InMemoryLfcpStorage();
  const secrets = new InMemorySecretStore();
  const ch = await connectionNetwork({ now: () => Date.now() }).connect(signer, o.url);
  const chain = await syncChain(storage, ch, C);
  await fetchDeks(storage, secrets, ch, chain, { signer, agreement });
  ch.close();
  if ((await loadControlChain(storage, C))?.kind !== "linear") throw new Error("no chain of C");
  return { storage, secrets };
}

const first = await device();
const { storage } = first;
const genesis = decodeControlRecord((await storage.control.records(C))[0].bytes);
// The units a cold client fetched from the server (a Snapshot never truncates the history, SOP
// §56) and the plugin's latest Snapshot. The units are fetched in batches and held as the bytes
// the server sent; then every one is verified and decrypted in bulk (admitCovered) outside
// SyncClient's per-unit storage path, as SERVICE-CONTROL-PROFILE-01 §2.5 step 2 requires. They
// are held, not merged: the profile loads the Snapshot with admission of its changes against the
// units that carry them (§2.5), and only the units it does not cover — the tail — are replayed.
// Mirrors sdk-ts conformance/service-control/cold-client.
const held = [];
let saved;
const profile = new ServiceControlDataProfile({
  resource: C,
  root: genesis.body.owner.principalId,
  genesisSigner: controlRecordSigner(genesis),
  signerClassOf: (u) =>
    u.control === undefined
      ? "other"
      : serviceControlSignerClass(serviceControlSignerFacts(u.control, u.actor)),
  coveredUnits: () => held,
});
const events = [];

/**
 * Takes the units of every DATA_BATCH as received, as bytes, and does nothing else with them: no
 * storage write, no signature check, no merge. admitCovered verifies them afterwards, in bulk.
 */
class FetchOnlyApplier extends DataUnitApplier {
  raw = [];
  view = undefined;
  transaction(call) {
    return call();
  }
  async prepare() {}
  async receiveBatch(view, units) {
    this.view = view;
    for (const bytes of units) this.raw.push(bytes);
    return units.map(() => ({ kind: "duplicate", unitId: new Uint8Array(32) }));
  }
}

/**
 * The record of the units a bulk admission has seen and accepted (the wire's SeenUnits), indexed by
 * actor: wire's InMemorySeenUnits scans every accepted unit for each unit it checks, which is
 * quadratic over a year of C.
 */
class SeenIndex {
  #valid = new Map();
  #actors = new Map();
  #actor(resource, actor) {
    const key = `${toHex(resource)}:${toHex(actor)}`;
    let a = this.#actors.get(key);
    if (a === undefined) {
      a = { bySeq: new Map(), max: 0n };
      this.#actors.set(key, a);
    }
    return a;
  }
  recordSignatureValid(resource, actor, seq, unitId) {
    const key = `${toHex(resource)}:${toHex(actor)}:${seq}`;
    let ids = this.#valid.get(key);
    if (ids === undefined) {
      ids = new Map();
      this.#valid.set(key, ids);
    }
    const hex = toHex(unitId);
    const firstSeen = !ids.has(hex);
    ids.set(hex, unitId);
    const unitIds = [...ids.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, id]) => id);
    return Promise.resolve({ unitIds, firstSeen });
  }
  acceptedAt(resource, actor, seq) {
    return Promise.resolve(this.#actor(resource, actor).bySeq.get(seq));
  }
  acceptedIn(resource, actor, from, to) {
    const a = this.#actor(resource, actor);
    const out = [];
    if (from > a.max) return Promise.resolve(out);
    const hi = to < a.max ? to : a.max;
    if (hi - from <= 64n) {
      for (let q = from; q <= hi; q++) {
        const unitId = a.bySeq.get(q);
        if (unitId !== undefined) out.push({ seq: q, unitId });
      }
    } else {
      for (const [q, unitId] of a.bySeq) if (q >= from && q <= hi) out.push({ seq: q, unitId });
      out.sort((x, y) => (x.seq < y.seq ? -1 : x.seq > y.seq ? 1 : 0));
    }
    return Promise.resolve(out);
  }
  markAccepted(resource, actor, seq, unitId) {
    const a = this.#actor(resource, actor);
    a.bySeq.set(seq, unitId);
    if (seq > a.max) a.max = seq;
    return Promise.resolve();
  }
}

const CHUNK = 512;
/**
 * §2.5 step 2 for every unit fetched, in bulk: the signatures of a chunk are verified in one pass
 * (prepareDataUnits), then each unit goes through the LFCP checks of receiveDataUnit (actor,
 * authorization at its control_ref, the actor chain, the DEK commitment, AEAD decryption, and the
 * profile's check of the change) against an in-memory record, not SyncClient's storage.
 */
async function admitCovered(view, raw, dekOf) {
  const seen = new SeenIndex();
  const deks = new Map();
  const dek = async (epoch) => {
    if (!deks.has(epoch)) deks.set(epoch, await dekOf(epoch));
    return deks.get(epoch);
  };
  while (raw.length > 0) {
    const chunk = raw.splice(0, CHUNK);
    const parsed = chunk.map((b) => parseDataUnit(b));
    const hold = holdPreparedEd25519();
    try {
      await prepareDataUnits(view, parsed, hold);
      for (const [i, bytes] of chunk.entries()) {
        const p = parsed[i];
        const r = await receiveDataUnit(view, bytes, {
          seen,
          dek,
          profile: profile.codecFor({ resourceId: C, actor: p.payload.actor }),
          parsed: p,
        });
        if (r.kind !== "accepted")
          throw new Error(
            `a covered unit was not accepted: ${r.kind} ${r.reason ?? r.code ?? r.message ?? ""}`,
          );
        const state = view.stateAt(p.payload.controlHead);
        held.push({
          unitId: r.unitId,
          actor: r.actor,
          seq: r.seq,
          control: state,
          bytes: r.value.bytes,
          // The unit's decode, handed on: admission takes it without checking the bytes again.
          change: r.value,
        });
      }
    } finally {
      hold.release();
    }
  }
}

/**
 * Syncs C on a device and waits until it is live. A client that loads a Snapshot is not sent the
 * units it covers (SOP §13, §56), so two syncs: the first with no Snapshot binding, which brings
 * every unit of the history (fetched, not merged); the second offers the Snapshot, which is kept
 * until the units are in hand.
 */
async function sync(dev, withSnapshot) {
  const applier = withSnapshot
    ? new DataUnitApplier({
        storage: dev.storage,
        dek: dekResolver(dev.storage, dev.secrets, C),
        handlers: [
          {
            dataProfile: profile.dataProfile,
            codecFor: (u) => profile.codecFor(u),
            apply: (u) => ({ merged: [u.unitId], objects: [], diagnostics: [] }),
            applyBatch: (units) => ({
              merged: units.map((x) => x.unit.unitId),
              pending: [],
              rejected: [],
              objects: [],
              diagnostics: [],
            }),
            exclude: () => ({ objects: [], pending: [] }),
            has: () => false,
            reset: () => {},
          },
        ],
      })
    : new FetchOnlyApplier({
        storage: dev.storage,
        dek: dekResolver(dev.storage, dev.secrets, C),
        handlers: [],
      });
  const client = new SyncClient({
    url: o.url,
    signer,
    agreement,
    storage: dev.storage,
    secrets: dev.secrets,
    outbound: new OutboundQueue({ storage: dev.storage }),
    now: () => Date.now(),
  });
  client.open({
    resourceId: C,
    applier,
    commit: profile.commitBinding(signer.descriptor.principalId, "personal"),
    ...(withSnapshot
      ? {
          snapshot: {
            codec: profile.snapshotBinding().codec,
            current: () => new Uint8Array(),
            load: (save) => {
              saved = save;
            },
          },
        }
      : {}),
  });
  client.on((e) => {
    if (e.type === "snapshot-loaded" || e.type === "error" || e.type === "snapshot-published")
      events.push({
        type: e.type === "snapshot-loaded" ? "snapshot-received" : e.type,
        ...(e.type === "error" ? { code: e.code } : {}),
        atMs: Math.round(performance.now() - started),
      });
  });
  client.start();
  const stopDriver = startSyncDriver(
    client,
    { now: () => Date.now(), setInterval, clearInterval },
    100,
  );
  const deadline = Date.now() + 300_000;
  while (client.resourceState(C) !== "LIVE") {
    if (Date.now() > deadline) throw new Error("the cold client never caught up with C");
    await new Promise((r) => setTimeout(r, 20));
  }
  stopDriver();
  await client.stop();
  return { client, applier };
}

const chainMs = Math.round(performance.now() - started);
const fetchedFrom = await sync(first, false);
const fetchedMs = Math.round(performance.now() - started);
const rawBytes = fetchedFrom.applier.raw.reduce((n, b) => n + b.length, 0);
const fetchedUnits = fetchedFrom.applier.raw.length;
const tv = performance.now();
await admitCovered(
  fetchedFrom.applier.view,
  fetchedFrom.applier.raw,
  dekResolver(first.storage, first.secrets, C),
);
const verifyMs = performance.now() - tv;
const verifiedMs = Math.round(performance.now() - started);
const { client } = await sync(await device(), true);
const snapshotSyncMs = Math.round(performance.now() - started);
if (saved === undefined) throw new Error("the server offered no Snapshot of C");

// Load the Snapshot (admitting its changes against the units that carry them), then admit the tail.
const t0 = performance.now();
profile.snapshotBinding().load(saved);
const loadMs = performance.now() - t0;
events.push({ type: "snapshot-loaded", atMs: Math.round(performance.now() - started) });
const tail = held.filter((u) => !profile.has(u.unitId));
const coveredUnits = held.length - tail.length;
const t1 = performance.now();
const admitted = profile.applyBatch(
  tail.map((u) => ({
    unit: { unitId: u.unitId, resourceId: C, actor: u.actor, seq: u.seq, control: u.control },
    value: u.change,
  })),
);
if (admitted.rejected.length > 0)
  throw new Error(`the tail was refused: ${admitted.rejected[0].message}`);
const admissionMs = verifyMs + loadMs + (performance.now() - t1);
const admittedUnits = tail.length;
const admittedCalls = 1;
held.length = 0;
const port = serviceControlPort({ client, profile, resource: C, synchronised: () => true });
if (port.state()?.status?.heartbeatAt !== o.heartbeatAt)
  throw new Error("the cold client did not read the last status");
const coldMs = performance.now() - started;
process.stdout.write(
  `${JSON.stringify({
    coldMs: Math.round(coldMs),
    admissionMs: Math.round(admissionMs),
    chainMs,
    admittedCalls,
    admittedUnits,
    coveredUnits,
    fetchedMs,
    fetchedUnits,
    fetchedBytes: rawBytes,
    verifyMs: Math.round(verifyMs),
    verifiedMs,
    snapshotSyncMs,
    snapshotLoadMs: Math.round(loadMs),
    events,
    maxRssBytes: process.resourceUsage().maxRSS * 1024,
  })}\n`,
);
process.exit(0);
