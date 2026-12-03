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
import { fromHex } from "@openlfcp/core";
import { importAgreementKey, importSigningKey } from "@openlfcp/crypto";
import { checkChange } from "@openlfcp/shared-objects/admission";
import {
  ServiceControlDataProfile,
  serviceControlSignerClass,
} from "@openlfcp/shared-objects/service-control";
import { InMemoryLfcpStorage, InMemorySecretStore } from "@openlfcp/storage";
import {
  controlRecordSigner,
  decodeControlRecord,
  principalDescriptorFromKeys,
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
// §56) and the plugin's latest Snapshot. They are held, not merged: the profile loads the Snapshot
// with admission of its changes against the units that carry them (§2.5), and only the units it
// does not cover — the tail — are replayed. Mirrors sdk-ts conformance/service-control/cold-client.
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
const hold = (u, v) => {
  held.push({ unitId: u.unitId, actor: u.actor, seq: u.seq, control: u.control, bytes: v.bytes });
  return u.unitId;
};

/**
 * Syncs C on a device and waits until it is live. A client that loads a Snapshot is not sent the
 * units it covers (SOP §13, §56), so two syncs: the first with no Snapshot binding, which brings
 * every unit of the history (held, not merged); the second offers the Snapshot, which is held
 * kept until the units are in hand.
 */
async function sync(dev, withSnapshot) {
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
    applier: new DataUnitApplier({
      storage: dev.storage,
      dek: dekResolver(dev.storage, dev.secrets, C),
      handlers: [
        {
          dataProfile: profile.dataProfile,
          codecFor: (u) => profile.codecFor(u),
          apply: (u, v) => ({
            merged: [withSnapshot ? u.unitId : hold(u, v)],
            objects: [],
            diagnostics: [],
          }),
          applyBatch: (units) => ({
            merged: units.map((x) => (withSnapshot ? x.unit.unitId : hold(x.unit, x.value))),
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
    }),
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
  return client;
}

const chainMs = Math.round(performance.now() - started);
const client = await sync(first, false);
await sync(await device(), true);
const fetchedMs = Math.round(performance.now() - started);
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
    value: checkChange(u.bytes),
  })),
);
if (admitted.rejected.length > 0)
  throw new Error(`the tail was refused: ${admitted.rejected[0].message}`);
const admissionMs = loadMs + (performance.now() - t1);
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
    snapshotLoadMs: Math.round(loadMs),
    events,
    maxRssBytes: process.resourceUsage().maxRSS * 1024,
  })}\n`,
);
process.exit(0);
