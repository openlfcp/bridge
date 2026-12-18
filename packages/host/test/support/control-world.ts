// The world of the L2 tests of the preview and turn-on ops against the Rust reference server
// (A§6.1, A§9.1): a test plugin (the root P, a node installation) owns C and a section X with
// Tasks; the bridge's base B is bound in C. The bridge host is the run process's wiring
// (run/machine.ts): a BridgeProcess on the fake Reminders account, the section installation
// pair-section records opened by it while it runs (runtimeInstallations, openInstallation), and the
// C client with its ops (hostControl) reading the section through it (previewSourceOf).

import { join } from "node:path";
import type { ListRef } from "@openlfcp/bridge-reminders";
import { FakePerson, FakeStore, FakeTransport } from "@openlfcp/bridge-reminders/fake";
import {
  autoApproveSection,
  createIdentityResource,
  createPairingSession,
  fetchDeks,
  leafPayload,
  loadControlChain,
  queueControlRecord,
  queueKeyPackage,
  receiptOf,
  type SectionApprovalResult,
  signChain,
  storeDek,
  syncChain,
} from "@openlfcp/client";
import {
  dataEpoch,
  generateObjectId,
  generateResourceId,
  toBase64url,
  toHex,
} from "@openlfcp/core";
import { dekCommitment, generateResourceDEK } from "@openlfcp/crypto";
import { createTask, principalRef } from "@openlfcp/shared-objects";
import { SECTIONS_PROFILE_ID } from "@openlfcp/shared-objects/sections";
import {
  SERVICE_CONTROL_PROFILE_ID,
  type ServiceControlIntent,
} from "@openlfcp/shared-objects/service-control";
import { type NodeInstallation, openNodeInstallation } from "@openlfcp/storage-node";
import {
  DEVICE_KIND,
  sealKeyPackage,
  signControlRecord,
  validateControlChain,
} from "@openlfcp/wire";
import { expect } from "vitest";
import { LIST_PREFIX, VERIFY_PREFIX } from "../../src/bootstrap.js";
import { sectionInstallation } from "../../src/control/pair-section.js";
import {
  type BridgeDatabase,
  BridgeProcess,
  type ControlClient,
  Journal,
  openBridgeDatabase,
  SectionHost,
  type TurnOnGate,
  transportStateKV,
} from "../../src/index.js";
import { ConnectionBudget } from "../../src/lfcp/budget.js";
import {
  hostControl,
  openInstallation,
  previewSourceOf,
  runtimeInstallations,
} from "../../src/run/machine.js";
import { installation, memory } from "./lfcp.js";
import { waitFor } from "./server.js";

const iso = () => `${new Date().toISOString().slice(0, 19)}Z`;
let n = 0;
const uuid7 = () => `0196f2a0-0000-7000-8000-${String(++n).padStart(12, "0")}`;
export const INSTANCE = "5e1f0000-0000-4000-8000-0000000c0de0";
/** The write gate's decision (A§9.1) the host runs by. */
export type Gate = TurnOnGate & { readonly state: "certified" | "uncertified" | "unavailable" };
export const CERTIFIED: Gate = { writes: true, state: "certified" };
export const UNCERTIFIED: Gate = { writes: false, state: "uncertified" };
/** No artifact or certification manifest is kept (A§9.1): the gate is closed, "unavailable". */
export const UNAVAILABLE: Gate = { writes: false, state: "unavailable" };

/** A Resource of `profile` owned and hosted by the root, its DEK stored. */
async function hosted(root: NodeInstallation, url: string, profile: string) {
  const R = generateResourceId();
  const dek = generateResourceDEK();
  const genesis = signControlRecord(
    { resourceId: R, controlSeq: 0n, prevControlId: null },
    {
      type: "GENESIS",
      dataProfile: profile,
      owner: root.installation.signer.descriptor,
      dekCommitment: dekCommitment(R, dataEpoch(0n), dek),
      endpoints: [{ url, priority: 0n }],
      coordinatorUrl: url,
    },
    root.installation.signer,
  );
  const chain = validateControlChain([genesis.bytes]);
  if (chain.kind !== "linear") throw new Error(chain.kind);
  const ch = await root.flow.network.connect(root.installation.signer, url);
  try {
    expect((await ch.host(genesis.bytes)).kind).toBe("ack");
    await syncChain(root.storage, ch, R);
  } finally {
    ch.close();
  }
  await storeDek(root.storage, root.secrets, chain, dataEpoch(0n), dek);
  return { R, dek };
}

/**
 * P with C (B bound in it, the base approval written), a section X "Work" with three Tasks, and I
 * over C and X. The bridge: B's storage of C, its database, the fake Reminders account (a list
 * "LFCP · Work" already), and `start(gate)`, the bridge host over them.
 */
export async function world(dir: string, url: string, name: string) {
  const root = await openNodeInstallation(join(dir, `${name}-root`));
  const P = root.installation.signer.descriptor.principalId;
  const { R: C, dek } = await hosted(root, url, SERVICE_CONTROL_PROFILE_ID);
  const { R: X } = await hosted(root, url, SECTIONS_PROFILE_ID);
  const B = installation();
  const chain = await loadControlChain(root.storage, C);
  if (chain?.kind !== "linear") throw new Error("no chain of C");
  const cert = signChain(
    chain.state,
    root.installation.signer,
    leafPayload(P, B.signer.descriptor, DEVICE_KIND.SERVICE, [1n, 2n], [C]),
  );
  const grant = signControlRecord(
    { resourceId: C, controlSeq: chain.state.seq + 1n, prevControlId: chain.state.head },
    { type: "DEVICE_GRANT", root: P, chain: cert },
    root.installation.signer,
  );
  await queueControlRecord(root.storage, grant.bytes);
  const kp = await sealKeyPackage({
    resourceId: C,
    epoch: dataEpoch(0n),
    controlHead: grant.recordId,
    recipient: B.signer.descriptor,
    dek,
    signer: root.installation.signer,
  });
  await queueKeyPackage(root.storage, kp.bytes);
  const hostP = new SectionHost({
    url,
    installation: root.installation,
    storage: root.storage,
    secrets: root.secrets,
    tickMs: 100,
  });
  const rootC = await hostP.openControl(C, "root");
  await hostP.open(X);
  hostP.start();
  const commitP = async (intents: ServiceControlIntent[]) =>
    expect(await rootC.commit(intents, `t:${uuid7()}`)).not.toMatchObject({ kind: "rejected" });
  await commitP([{ intent: "initialize", attemptId: "attempt-1", createdAt: iso() }]);
  await commitP([
    {
      intent: "approval.create",
      approval: {
        role: "base",
        resource: toBase64url(C),
        principal: principalRef(B.signer.descriptor.principalId),
        certDigest: toBase64url(cert.leaf.payloadDigest),
        certId: toBase64url(cert.leaf.id),
        generation: 1,
        origin: "attempt-1",
        at: iso(),
      },
    },
  ]);
  // X: two Tasks the default filter includes (unassigned, with a due date), one it excludes
  // (unassigned, without one).
  const S = generateObjectId();
  let last: string | null = null;
  const commitX = async (intent: Record<string, unknown>) =>
    expect(
      await hostP.commitGuarded({
        resource: X,
        intents: [intent as never],
        operationId: `x:${uuid7()}`,
        check: () => true,
      }),
    ).not.toMatchObject({ kind: "rejected" });
  await commitX({ intent: "section.create", sectionId: S, title: "Work", createdBy: P });
  /** P adds a Task to X, unassigned, with `due` if any. */
  const addTask = async (title: string, due?: string) => {
    const task = createTask({ title, createdBy: P, ...(due === undefined ? {} : { due }) }).task;
    await commitX({ intent: "task.create_in_section", task, parent: S, after: last });
    last = task.id;
  };
  await addTask("Call the plumber", "2026-12-20");
  await addTask("Pay the rent", "2026-12-31");
  await addTask("Someday");
  await waitFor(
    "P sent",
    async () =>
      (await root.storage.outbound.list(C)).length === 0 &&
      (await root.storage.outbound.list(X)).length === 0,
  );
  const created = await createIdentityResource({
    ...root.flow,
    url,
    label: "Obsidian",
    roster: [
      {
        resource: C,
        entry: { profile: SERVICE_CONTROL_PROFILE_ID, endpoints: [url], coordinator: url },
      },
      {
        resource: X,
        entry: { profile: SECTIONS_PROFILE_ID, endpoints: [url], coordinator: url, name: "Work" },
      },
    ],
  });
  if (created.kind !== "created") throw new Error(JSON.stringify(created));

  // B's C, as its base installation keeps it; every connection within the one budget.
  const budget = new ConnectionBudget();
  const b = memory();
  const network = budget.identityNetwork();
  const chB = await network.connect(B.signer, url);
  const bChain = await syncChain(b.storage, chB, C);
  await fetchDeks(b.storage, b.secrets, chB, bChain, { signer: B.signer, agreement: B.agreement });
  chB.close();
  const file = join(dir, `${name}.sqlite`);
  const first = openBridgeDatabase(file);
  first
    .prepare(
      "INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES ('base', 'b', ?, ?, 'LFCP Bridge', 'x')",
    )
    .run(toHex(B.signer.descriptor.principalId), toHex(P));
  first.close();
  // The person's Reminders: a list with the name the preview would take first.
  const store = new FakeStore();
  const person = new FakePerson(store);
  person.createList("LFCP · Work");

  /**
   * The bridge host as `lfcp-bridge run` wires it: the process (its section installations opened
   * at the start, as installationPorts opens them), the installations opened while it runs, the C
   * client of the base installation with its ops.
   */
  const start = async (gate: Gate, clock?: { readonly now?: () => number }) => {
    const db: BridgeDatabase = openBridgeDatabase(file);
    const journal = new Journal(db);
    const atStart = (
      db.prepare("SELECT id FROM installations WHERE id <> 'base' AND status = 'active'").all() as {
        id: string;
      }[]
    ).map((r) => r.id);
    const opened = await Promise.all(atStart.map((id) => openInstallation(db, id, { budget })));
    const transport = new FakeTransport(store);
    await transport.open({
      installationKey: "base",
      state: transportStateKV(db, "fake", "base"),
      scope: { listTitlePrefixes: [LIST_PREFIX, VERIFY_PREFIX], listIds: [] as ListRef[] },
    });
    let process: BridgeProcess | undefined;
    const runtime = runtimeInstallations({
      process: () => process,
      open: (id) => openInstallation(db, id, { budget }),
    });
    const hostB = new SectionHost({ url, installation: B, ...b, tickMs: 100, budget });
    const control = await hostB.openControl(C);
    hostB.start();
    const started = new BridgeProcess({
      db,
      transport,
      installations: opened.flatMap((o) => (o.ports === undefined ? [] : [o.ports])),
      instanceId: INSTANCE,
      writesVerified: () => gate.writes,
      stopped: () => false,
      timeZone: "UTC",
    });
    process = started;
    await started.start();
    const client: ControlClient = hostControl({
      db,
      ports: {
        id: "base",
        host: hostB,
        receipt: (r, op) => receiptOf(b.storage, r, op),
        access: { accessCheckedNow: () => true, offlineCommitAllowed: () => true },
        control,
      },
      installations: join(dir, `${name}-installations`),
      budget,
      journal,
      openSection: runtime.open,
      source: previewSourceOf({
        process: () => process,
        open: runtime.open,
        transport: () => transport,
      }),
      decision: () => gate,
      service: { instance: INSTANCE, label: "mac", app: "0.6.0", macos: "15.0" },
      status: () => ({ state: "running" }),
      process: () => process,
      tickMs: 200,
      random: () => 0.5,
      ...(clock?.now === undefined ? {} : { now: clock.now }),
    });
    client.start();
    return {
      db,
      process: started,
      transport,
      /** The bridge's view of C. */
      control,
      async stop() {
        runtime.releasing();
        await client.stop();
        await started.stop();
        await runtime.close();
        for (const o of opened) o.close();
        await hostB.stop();
        await transport.close();
        db.close();
      },
    };
  };

  /** P toggles X on (J_X, `requests/<rid> = pair-section`) and approves D_X without the human. */
  const pair = async () => {
    const session = await createPairingSession(root.flow);
    if (session.kind !== "created") throw new Error(JSON.stringify(session));
    const rid = uuid7();
    await commitP([
      {
        intent: "request.create",
        rid,
        request: {
          op: "pair-section",
          binding: toBase64url(X),
          args: { link: session.link.reveal() },
          client: { app: "0.6.0", protocol: 1 },
          at: iso(),
        },
      },
    ]);
    await waitFor("request-ready", () => event(rid)?.state === "request-ready", 60_000);
    let r: SectionApprovalResult | undefined;
    await waitFor(
      "P approved D_X",
      async () => {
        r = await autoApproveSection({
          ...root.flow,
          session: session.session,
          rid,
          control: rootC.serviceControl,
        });
        if (r.kind === "cancelled" || r.kind === "not-own" || r.kind === "closed")
          throw new Error(JSON.stringify(r));
        return r.kind === "approval" && r.approval.kind === "approved";
      },
      90_000,
    );
    await waitFor("applied", () => event(rid)?.state === "applied", 120_000);
  };
  /** P asks for `op` on X (a preview, by default). */
  const ask = async (op = "preview", args: Record<string, unknown> = {}) => {
    const rid = uuid7();
    await commitP([
      {
        intent: "request.create",
        rid,
        request: {
          op,
          binding: toBase64url(X),
          args,
          client: { app: "0.6.0", protocol: 1 },
          at: iso(),
        },
      },
    ]);
    return rid;
  };
  const event = (rid: string) => rootC.state()?.events[rid];
  /** `bindings/<X>` as P reads C. */
  const shown = () =>
    rootC.state()?.bindings[toBase64url(X)] as Record<string, unknown> | undefined;
  const close = async () => {
    await hostP.stop();
    root.close();
  };
  /** P adds a Task to X and sends it. */
  const add = async (title: string, due?: string) => {
    await addTask(title, due);
    await waitFor("P sent", async () => (await root.storage.outbound.list(X)).length === 0);
  };
  return { X, xHex: toHex(X), store, start, pair, ask, add, event, shown, close };
}

export type World = Awaited<ReturnType<typeof world>>;
export type Host = Awaited<ReturnType<World["start"]>>;

/**
 * Pairs X while the host runs: the host holds X's own installation at once. X has no binding
 * yet: the preview op opens it there, and runs again until it caught up.
 */
export async function paired(w: World, host: Host): Promise<string> {
  await w.pair();
  const id = sectionInstallation(host.db, w.xHex);
  if (id === undefined) throw new Error("X not paired");
  expect(host.process.installation(id)).toBeDefined();
  return id;
}
