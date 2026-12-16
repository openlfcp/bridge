// L2 of E-032 against the Rust reference server (A§4.3, A§5.2, E11): a test plugin (the root P, a
// node installation) owns C and an Identity Resource I over its sections; the bridge's base B is
// bound in C with the base approval and runs its ControlClient with the pair-section op. For a
// section X, P opens a pairing session J_X and writes `requests/<rid> = pair-section{X, link}`;
// the bridge makes D_X, asks with requestPairing scope [X], writes `pairing/<rid>` and
// request-ready; P approves without the human (autoApproveSection, A1…A4); the bridge reaches
// ready, then applied, its D_X recorded.
//
// 1. Seven sections are taken already (one turned off: its binding stays): the 8th pairs, the
//    9th is rejected{capacity}.
// 2. A 429 storm (the server's limit lowered, its minute used up by others on the same IP):
//    pair-section stays executing{server_429}, each retry after full jitter (5 s…5 min) and the
//    bridge's new connections within 6 a minute; its writes to C stay within C's lowered byte
//    quota (no unit per retry); once the storm is over the section pairs.
// Skipped without LFCP_SERVER_BIN; the second case takes about two minutes.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  autoApproveSection,
  createIdentityResource,
  createPairingSession,
  fetchDeks,
  leafPayload,
  loadControlChain,
  platformWebSocket,
  queueControlRecord,
  queueKeyPackage,
  type SectionApprovalResult,
  signChain,
  storeDek,
  syncChain,
  type UpgradeProbe,
  type WebSocketFactory,
} from "@openlfcp/client";
import { dataEpoch, generateResourceId, type ResourceId, toBase64url, toHex } from "@openlfcp/core";
import { dekCommitment, generateResourceDEK } from "@openlfcp/crypto";
import { principalRef } from "@openlfcp/shared-objects";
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
import { afterAll, describe, expect, it } from "vitest";
import {
  type BridgeDatabase,
  ControlClient,
  ControlExec,
  type ControlPort,
  openBridgeDatabase,
  pairSectionOp,
  SectionHost,
} from "../src/index.js";
import {
  BUDGET_WINDOW_MS,
  ConnectionBudget,
  JITTER_MAX_MS,
  JITTER_MIN_MS,
  NEW_PER_MINUTE,
} from "../src/lfcp/budget.js";
import { installation, memory } from "./support/lfcp.js";
import { type LiveServer, serverSkip, startServer, waitFor } from "./support/server.js";

const skip = serverSkip();
const servers: LiveServer[] = [];
const dir = mkdtempSync(join(tmpdir(), "lfcp-bridge-pair-"));
afterAll(async () => {
  await Promise.all(servers.map((s) => s.dispose()));
  rmSync(dir, { recursive: true, force: true });
});

const iso = () => `${new Date().toISOString().slice(0, 19)}Z`;
let n = 0;
const uuid7 = () => `0196f2a0-0000-7000-8000-${String(++n).padStart(12, "0")}`;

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
 * The bridge's connections to the server and its 429s: every WebSocket and upgrade probe of its
 * identity flows (budget.webSocket, budget.probe) and of its C host (`counted`, budget.probe).
 */
class Recorded extends ConnectionBudget {
  readonly opened: number[] = [];
  readonly refusedAt: number[] = [];
  /** A factory whose sockets are recorded (the C host's: its slots are planned, not noted). */
  counted(inner: WebSocketFactory = platformWebSocket()): WebSocketFactory {
    return (u, p) => {
      this.opened.push(Date.now());
      return inner(u, p);
    };
  }
  override webSocket(inner: WebSocketFactory): WebSocketFactory {
    return super.webSocket(this.counted(inner));
  }
  override probe(inner: UpgradeProbe, stopped?: () => boolean): UpgradeProbe {
    return super.probe((u, p) => {
      this.opened.push(Date.now());
      return inner(u, p);
    }, stopped);
  }
  override rateLimited(retryAfterMs?: number): void {
    this.refusedAt.push(this.now());
    super.rateLimited(retryAfterMs);
  }
}

/**
 * P with C (B bound in it, the base approval written) and I over C and `sections` sections; the
 * bridge: its database (the base installation), its C, its ControlClient with pair-section.
 */
async function world(url: string, name: string, sections: number, budget: ConnectionBudget) {
  const root = await openNodeInstallation(join(dir, `${name}-root`));
  const P = root.installation.signer.descriptor.principalId;
  const { R: C, dek } = await hosted(root, url, SERVICE_CONTROL_PROFILE_ID);
  const X: ResourceId[] = [];
  for (let i = 0; i < sections; i++) X.push((await hosted(root, url, SECTIONS_PROFILE_ID)).R);
  // B: the bridge's base, a kind-1 device of P bound in C, with its key.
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
  await waitFor("P's C sent", async () => (await root.storage.outbound.list(C)).length === 0);
  const created = await createIdentityResource({
    ...root.flow,
    url,
    label: "Obsidian",
    roster: [
      {
        resource: C,
        entry: { profile: SERVICE_CONTROL_PROFILE_ID, endpoints: [url], coordinator: url },
      },
      ...X.map((r, i) => ({
        resource: r,
        entry: {
          profile: SECTIONS_PROFILE_ID,
          endpoints: [url],
          coordinator: url,
          name: `X${i + 1}`,
        },
      })),
    ],
  });
  if (created.kind !== "created") throw new Error(JSON.stringify(created));

  // The bridge: B's C, the base installation in its database, its ControlClient; every
  // connection within the one budget, as installationPorts wires it (run/machine.ts).
  const b = memory();
  const network = budget.identityNetwork();
  const chB = await network.connect(B.signer, url);
  const bChain = await syncChain(b.storage, chB, C);
  await fetchDeks(b.storage, b.secrets, chB, bChain, { signer: B.signer, agreement: B.agreement });
  chB.close();
  const hostB = new SectionHost({
    url,
    installation: B,
    ...b,
    tickMs: 100,
    budget,
    ...(budget instanceof Recorded ? { webSocket: budget.counted() } : {}),
  });
  const bridgeC = await hostB.openControl(C);
  hostB.start();
  await waitFor("B sees its approval", () => {
    const a = bridgeC.state()?.approvals;
    return a !== undefined && Object.keys(a).length === 1;
  });
  const db: BridgeDatabase = openBridgeDatabase(join(dir, `${name}.sqlite`));
  db.prepare(
    "INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES ('base', 'b', ?, ?, 'LFCP Bridge', 'x')",
  ).run(toHex(B.signer.descriptor.principalId), toHex(P));
  /** Every unit the bridge writes to C, with its outcome at the commit. */
  const units: { at: number; op: string; intents: string[]; kind: string }[] = [];
  const port: ControlPort = {
    ...bridgeC,
    commit: async (intents, op) => {
      const r = await bridgeC.commit(intents, op);
      units.push({ at: Date.now(), op, intents: intents.map((i) => i.intent), kind: r.kind });
      return r;
    },
  };
  /** The final status of each of B's batches in C, as the SDK reports it (a NACK: rejected). */
  const batches = new Map<string, string>();
  hostB.onBatch((r, s) => {
    if (toHex(r) === toHex(C)) batches.set(s.operationId, s.rejection ? "rejected" : s.status);
  });
  /** The settled status of each unit (B's outbound queue of C empty). */
  const settled = async () => {
    await waitFor(
      "B's C sent",
      async () => (await b.storage.outbound.list(C)).length === 0,
      60_000,
    );
    return units.map((u) => batches.get(u.op));
  };
  /** When pair-section ran, and how. */
  const runs: { at: number; out: string }[] = [];
  const pair = pairSectionOp({
    db,
    installation: "base",
    installations: join(dir, `${name}-installations`),
    budget,
    write: (intents) => client.write(intents),
    written: (rid) => bridgeC.state()?.pairing[rid] !== undefined,
    published: (rid) => bridgeC.state()?.events[rid]?.state,
  });
  const client: ControlClient = new ControlClient({
    db,
    installation: "base",
    port,
    exec: new ControlExec(db, { dropUnapprovedDevice: (row) => pair.drop(row.id) }),
    budget,
    random: () => 0.5,
    tickMs: 200,
    ops: {
      "pair-section": {
        ...pair,
        run: async (x) => {
          const out = await pair.run(x);
          runs.push({ at: Date.now(), out: JSON.stringify(out) });
          return out;
        },
      },
    },
    service: () => ({
      instance: "bridge-1",
      kind: "reminders",
      label: "mac",
      platform: "macos",
      app: "0.6.0",
      artifactSliceId: "",
      macos: "15.0",
      cert: { state: "uncertified", manifestSeq: 0, certTestMode: false },
      capacity: { sections: 0, max: 8, devicesFree: 8 },
    }),
    status: () => ({ state: "running" }),
  });
  client.start();

  /** P toggles section X on: J_X, then `requests/<rid> = pair-section`. */
  const toggle = async (x: ResourceId) => {
    const session = await createPairingSession(root.flow);
    if (session.kind !== "created") throw new Error(JSON.stringify(session));
    const rid = uuid7();
    await commitP([
      {
        intent: "request.create",
        rid,
        request: {
          op: "pair-section",
          binding: toBase64url(x),
          args: { link: session.link.reveal() },
          client: { app: "0.6.0", protocol: 1 },
          at: iso(),
        },
      },
    ]);
    return { rid, session: session.session, secret: session.link.reveal().split("#")[1] ?? "" };
  };
  const event = (rid: string) => rootC.state()?.events[rid];
  /** P's plugin on request-ready: approves without the human until approved. */
  const approve = async (rid: string, session: string) => {
    let r: SectionApprovalResult | undefined;
    await waitFor(
      "P approved D_X",
      async () => {
        r = await autoApproveSection({ ...root.flow, session, rid, control: rootC.serviceControl });
        if (r.kind === "cancelled" || r.kind === "not-own" || r.kind === "closed")
          throw new Error(JSON.stringify(r));
        return r.kind === "approval" && r.approval.kind === "approved";
      },
      90_000,
    );
  };
  const close = async () => {
    await client.stop();
    await hostB.stop();
    await hostP.stop();
    root.close();
    db.close();
  };
  return { db, C, X, rootC, toggle, event, approve, units, settled, runs, close };
}

describe.skipIf(skip !== undefined)("pair-section, live", { timeout: 300_000 }, () => {
  it("the 8th section pairs (request-ready → ready → applied); the 9th is capacity", async () => {
    const server = await startServer();
    servers.push(server);
    const w = await world(server.url, "cap", 2, new ConnectionBudget());
    // Seven sections already: six on, one turned off (a paused binding keeps its row).
    for (let i = 1; i <= 7; i++)
      w.db
        .prepare(
          "INSERT INTO bindings (id, installation_id, resource_id, adapter, transport, state, created_at) VALUES (?, 'base', ?, 'apple-reminders', 'eventkit', ?, 'x')",
        )
        .run(
          `b${i}`,
          String(i).padStart(2, "0").repeat(32),
          i === 7 ? "pending_dry_run" : "active",
        );
    const t = await w.toggle(w.X[0] as ResourceId);
    await waitFor("request-ready", () => w.event(t.rid)?.state === "request-ready", 60_000);
    const pairing = w.rootC.state()?.pairing[t.rid];
    expect(pairing).toMatchObject({ principal: expect.any(String), fp: expect.any(String) });
    await w.approve(t.rid, t.session);
    await waitFor("applied", () => w.event(t.rid)?.state === "applied", 120_000);
    const states = w.units
      .flatMap((u) => u.intents)
      .filter((i) => i === "event.put" || i === "pairing.create");
    expect(states).toContain("pairing.create");
    const d = w.db
      .prepare("SELECT id, principal, status FROM installations WHERE id <> 'base'")
      .all() as { id: string; principal: string; status: string }[];
    expect(d).toHaveLength(1);
    expect(`p:${Buffer.from(d[0]?.principal ?? "", "hex").toString("base64url")}`).toBe(
      pairing?.principal,
    );

    // The 9th: nothing is made, no pairing is asked.
    const nine = await w.toggle(w.X[1] as ResourceId);
    await waitFor("capacity", () => w.event(nine.rid)?.state === "rejected", 60_000);
    expect(w.event(nine.rid)).toMatchObject({ state: "rejected", code: "capacity" });
    expect(w.rootC.state()?.pairing[nine.rid]).toBeUndefined();
    // E11: a fresh request for the paired section makes no second D_X.
    const again = await w.toggle(w.X[0] as ResourceId);
    await waitFor("not_permitted", () => w.event(again.rid)?.state === "rejected", 60_000);
    expect(w.event(again.rid)).toMatchObject({ state: "rejected", code: "not_permitted" });
    expect(w.rootC.state()?.pairing[again.rid]).toBeUndefined();
    expect(w.db.prepare("SELECT id FROM installations WHERE id <> 'base'").all()).toHaveLength(1);
    // The link's secret never reaches the bridge's database.
    const all = JSON.stringify(w.db.prepare("SELECT * FROM meta").all());
    expect(all).not.toContain(t.secret);
    await w.close();
  });

  it("a 429 storm: server_429 retried with full jitter within the budget; C's writes stay small", async () => {
    const server = await startServer({
      limits: ["connections_per_ip_per_minute = 12", "quota_bytes_per_resource = 1048576"],
    });
    servers.push(server);
    const budget = new Recorded({ random: () => 0.5 });
    const w = await world(server.url, "storm", 1, budget);
    // Others on the same IP use the server's minute up: every new connection is refused.
    const flood = async () => {
      for (let i = 0; i < 20; i++) {
        const ws = new WebSocket(server.url, "lfcp-1");
        await new Promise((r) => {
          ws.onopen = r;
          ws.onerror = r;
          ws.onclose = r;
        });
        ws.close();
      }
    };
    await flood();
    const t = await w.toggle(w.X[0] as ResourceId);
    await waitFor("server_429", () => w.event(t.rid)?.code === "server_429", 60_000);
    expect(w.event(t.rid)?.state).toBe("executing");
    const stormEnd = Date.now() + 70_000;
    while (Date.now() < stormEnd) {
      await flood();
      await new Promise((r) => setTimeout(r, 10_000));
    }
    await waitFor("request-ready", () => w.event(t.rid)?.state === "request-ready", 180_000);

    // Each retry after a 429 waited full jitter, 5 s…5 min (a retry may then wait for the budget's
    // room inside its connection, not run again).
    const refused = w.runs.filter((r) => r.out.includes("server_429"));
    expect(refused.length).toBeGreaterThan(0);
    for (const [i, r] of w.runs.entries()) {
      const next = w.runs[i + 1];
      if (!r.out.includes("server_429") || next === undefined) continue;
      expect(next.at - r.at).toBeGreaterThanOrEqual(JITTER_MIN_MS - 50);
      expect(next.at - r.at).toBeLessThanOrEqual(JITTER_MAX_MS + 30_000);
    }
    // The bridge's new connections: at most 6 in any minute.
    for (const s of budget.opened)
      expect(
        budget.opened.filter((o) => o >= s && o < s + BUDGET_WINDOW_MS - 2000).length,
      ).toBeLessThanOrEqual(NEW_PER_MINUTE);
    expect(budget.refusedAt.length).toBeGreaterThan(0);
    // C: no unit per retry (the executing{server_429} event once), none refused by its quota:
    // every unit settled accepted (each was only queued at its commit: a NACK shows here).
    const during = w.units.filter((u) => u.intents.includes("event.put"));
    expect(during.length).toBeLessThanOrEqual(4);
    expect(w.units.filter((u) => u.kind === "rejected")).toEqual([]);
    expect(await w.settled()).toEqual(w.units.map(() => "accepted"));
    await w.approve(t.rid, t.session);
    await waitFor("applied", () => w.event(t.rid)?.state === "applied", 120_000);
    await w.close();
  });
});
