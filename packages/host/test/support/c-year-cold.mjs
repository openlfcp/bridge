// The cold connection of the synthetic year (A§3.5, T§3): a new personal client of the root, in a
// process of its own, connects to `C` with nothing stored — the chain, its key, then the Snapshot
// and the tail — and is ready when it reads the status the bridge wrote last. It prints one JSON
// line: the time to ready, the time its profile spent admitting units, the peak memory (maxRSS).
//
// The Snapshot of `C` loads only with the admission of every change it holds against the verified
// unit that carries it (SERVICE-CONTROL-PROFILE-01 §2.5, the profile's `coveredUnits`): the client
// first fetches C's units (DATA_GET), checks and decrypts them as received units, and gives them to
// the profile; the sync client then loads the latest Snapshot with admission and replays only the
// units beyond it. Admission is the time of the Snapshot's load and of the tail's merge.
//
//   node c-year-cold.mjs '{"url":…,"C":<hex>,"signing":<hex>,"agreement":<hex>,"heartbeatAt":…,"waitMs":…}'
//
// It gives up `waitMs` after its start (the parent's timeout less a margin) and then says how far it
// got: the time of each phase, the units admitted, the state of `C`.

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
import { importAgreementKey, importSigningKey } from "@openlfcp/crypto";
import {
  ServiceControlDataProfile,
  serviceControlSignerClass,
} from "@openlfcp/shared-objects/service-control";
import { InMemoryLfcpStorage, InMemorySecretStore } from "@openlfcp/storage";
import {
  batchDataRanges,
  controlRecordSigner,
  decodeControlRecord,
  missingFrom,
  normalizeLiveHaves,
  parseDataUnit,
  principalDescriptorFromKeys,
  receiveDataUnit,
} from "@openlfcp/wire";

/**
 * The SeenUnits of the fetch (LFCP-WIRE-01 §26.2), indexed by actor: the wire package's
 * InMemorySeenUnits scans every accepted unit on each acceptedIn, quadratic over a year of C.
 */
class ActorSeenUnits {
  #seen = new Map();
  #accepted = new Map();

  #actor(resource, actor) {
    const k = `${toHex(resource)}:${toHex(actor)}`;
    let a = this.#accepted.get(k);
    if (a === undefined) {
      a = { max: 0n, bySeq: new Map() };
      this.#accepted.set(k, a);
    }
    return a;
  }

  recordSignatureValid(resource, actor, seq, unitId) {
    const k = `${toHex(resource)}:${toHex(actor)}:${seq}`;
    let ids = this.#seen.get(k);
    if (ids === undefined) {
      ids = new Map();
      this.#seen.set(k, ids);
    }
    const firstSeen = !ids.has(toHex(unitId));
    ids.set(toHex(unitId), unitId);
    const unitIds = [...ids.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, id]) => id);
    return Promise.resolve({ unitIds, firstSeen });
  }

  acceptedAt(resource, actor, seq) {
    return Promise.resolve(this.#actor(resource, actor).bySeq.get(BigInt(seq)));
  }

  acceptedIn(resource, actor, from, to) {
    const a = this.#actor(resource, actor);
    const out = [];
    if (BigInt(from) <= a.max)
      for (const [seq, unitId] of a.bySeq)
        if (seq >= BigInt(from) && seq <= BigInt(to)) out.push({ seq, unitId });
    return Promise.resolve(out.sort((x, y) => (x.seq < y.seq ? -1 : x.seq > y.seq ? 1 : 0)));
  }

  markAccepted(resource, actor, seq, unitId) {
    const a = this.#actor(resource, actor);
    a.bySeq.set(BigInt(seq), unitId);
    if (BigInt(seq) > a.max) a.max = BigInt(seq);
    return Promise.resolve();
  }
}

const o = JSON.parse(process.argv[2] ?? "{}");
const started = performance.now();
const deadline = Date.now() + (o.waitMs ?? 300_000);
const phases = {};
const phase = (name) => {
  phases[name] = Math.round(performance.now() - started);
};
const C = fromHex(o.C);
const key = importSigningKey(Buffer.from(o.signing, "hex"));
const agreement = importAgreementKey(Buffer.from(o.agreement, "hex"));
const signer = { key, descriptor: principalDescriptorFromKeys(key, agreement) };
const storage = new InMemoryLfcpStorage();
const secrets = new InMemorySecretStore();

const ch = await connectionNetwork({ now: () => Date.now() }).connect(signer, o.url);
const chain = await syncChain(storage, ch, C);
phase("chainMs");
await fetchDeks(storage, secrets, ch, chain, { signer, agreement });
phase("deksMs");
if ((await loadControlChain(storage, C))?.kind !== "linear") throw new Error("no chain of C");

const genesis = decodeControlRecord((await storage.control.records(C))[0].bytes);
const signerClassOf = (u) =>
  u.control === undefined
    ? "other"
    : serviceControlSignerClass(serviceControlSignerFacts(u.control, u.actor));
const options = {
  resource: C,
  root: genesis.body.owner.principalId,
  genesisSigner: controlRecordSigner(genesis),
};

// The units that carry the Snapshot's changes (§2.5): every unit of C the server holds, received
// as the sync client receives a unit (receiveDataUnit: signature, chain, actor chain, DEK) but not
// stored, so that the sync client still takes the Snapshot.
let covered = await fetchCovered();
const coveredUnits = covered.length;
phase("unitsMs");
ch.close();

async function fetchCovered() {
  const opened = await ch.open(C);
  if (opened.kind !== "opened") throw new Error(`RESOURCE_OPEN of C: ${opened.code}`);
  const view = await loadControlChain(storage, C);
  const dek = dekResolver(storage, secrets, C);
  const seen = new ActorSeenUnits();
  const shape = new ServiceControlDataProfile({ ...options, signerClassOf });
  const out = [];
  // One actor's history in slices, so that no answer holds the whole of it.
  const ranges = missingFrom([], normalizeLiveHaves(opened.haves)).flatMap((r) => {
    const slices = [];
    for (let start = r.start; start <= r.end; start += 1000n) {
      const end = start + 999n < r.end ? start + 999n : r.end;
      slices.push({ actor: r.actor, start, end });
    }
    return slices;
  });
  for (const batch of batchDataRanges(ranges, 1))
    for (const bytes of await ch.dataUnits(C, batch)) {
      const { payload } = parseDataUnit(bytes);
      const profile = shape.codecFor({ resourceId: C, actor: payload.actor });
      const r = await receiveDataUnit(view, bytes, { seen, dek, profile });
      if (r.kind !== "accepted") throw new Error(`a unit of C was not received: ${r.kind}`);
      out.push({
        unitId: r.unitId,
        actor: r.actor,
        seq: r.seq,
        control: view.stateAt(payload.controlHead),
        bytes: r.value.bytes,
      });
    }
  return out;
}

const profile = new ServiceControlDataProfile({
  ...options,
  signerClassOf,
  coveredUnits: () => covered,
});
let admissionMs = 0;
let admittedUnits = 0;
const timed =
  (f, count) =>
  (...a) => {
    const t = performance.now();
    try {
      return f(...a);
    } finally {
      admissionMs += performance.now() - t;
      admittedUnits += count(...a);
    }
  };
const binding = profile.snapshotBinding();
let snapshotLoaded = false;
const snapshot = {
  ...binding,
  load: timed(
    (save) => {
      try {
        binding.load(save);
        snapshotLoaded = true;
      } finally {
        // Loaded or not (the units are then replayed), the client no longer needs them.
        covered = [];
      }
    },
    () => coveredUnits,
  ),
};
const client = new SyncClient({
  url: o.url,
  signer,
  agreement,
  storage,
  secrets,
  outbound: new OutboundQueue({ storage }),
  now: () => Date.now(),
});
client.open({
  resourceId: C,
  applier: new DataUnitApplier({
    storage,
    dek: dekResolver(storage, secrets, C),
    handlers: [
      {
        dataProfile: profile.dataProfile,
        codecFor: (u) => profile.codecFor(u),
        apply: timed(
          (u, v) => profile.apply(u, v),
          () => 1,
        ),
        applyBatch: timed(
          (units) => profile.applyBatch(units),
          (units) => units.length,
        ),
        exclude: (ids) => profile.exclude(ids),
        has: (id) => profile.has(id),
        reset: () => profile.reset(),
      },
    ],
  }),
  commit: profile.commitBinding(signer.descriptor.principalId, "personal"),
  snapshot,
});
const port = serviceControlPort({
  client,
  profile,
  resource: C,
  synchronised: () => client.resourceState(C) === "LIVE",
});
const errors = [];
client.on((e) => {
  if (e.type === "error" && errors.length < 10) errors.push(`${e.code}: ${e.message}`);
});
client.start();
const stopDriver = startSyncDriver(
  client,
  { now: () => Date.now(), setInterval, clearInterval },
  100,
);
phase("startMs");
while (port.state()?.status?.heartbeatAt !== o.heartbeatAt) {
  if (Date.now() > deadline) {
    const progress = {
      ...phases,
      waitedMs: Math.round(performance.now() - started),
      admissionMs: Math.round(admissionMs),
      admittedUnits,
      coveredUnits,
      snapshotLoaded,
      errors,
      state: client.resourceState(C),
      lastHeartbeatAt: port.state()?.status?.heartbeatAt ?? null,
      maxRssBytes: process.resourceUsage().maxRSS * 1024,
    };
    throw new Error(`the cold client never read the last status: ${JSON.stringify(progress)}`);
  }
  await new Promise((r) => setTimeout(r, 20));
}
const coldMs = performance.now() - started;
stopDriver();
await client.stop();
process.stdout.write(
  `${JSON.stringify({
    coldMs: Math.round(coldMs),
    admissionMs: Math.round(admissionMs),
    admittedUnits,
    coveredUnits,
    snapshotLoaded,
    phases,
    maxRssBytes: process.resourceUsage().maxRSS * 1024,
  })}\n`,
);
process.exit(0);
