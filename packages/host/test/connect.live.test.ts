// L2 of E-031 against the Rust reference server (A§4.1): a test plugin client (the root P, a node
// installation) creates C, its Identity Resource with C in the roster and a pairing session J, and
// hands the bridge `lfcp-bridge://connect?…#link=…`; BaseConnect journals the handshake, asks with
// requestPairing kind 1 scope [C], shows the code and calls back request-ready; app-ready once the
// transport works; P approves (Service, [C]); completePairing until C is ready records the base.
// Then the same root again → already-connected, another root → other-account. Skipped without
// LFCP_SERVER_BIN.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  approvePairing,
  createIdentityResource,
  createPairingSession,
  pairingRequests,
  storeDek,
} from "@openlfcp/client";
import { dataEpoch, generateResourceId, type ResourceId, toHex } from "@openlfcp/core";
import { dekCommitment, generateResourceDEK } from "@openlfcp/crypto";
import { SERVICE_CONTROL_PROFILE_ID } from "@openlfcp/shared-objects/service-control";
import { type NodeInstallation, openNodeInstallation } from "@openlfcp/storage-node";
import { signControlRecord, validateControlChain } from "@openlfcp/wire";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BaseConnect, callbackUrl } from "../src/app/connect.js";
import type { Event } from "../src/app/ipc.js";
import { openBridgeDatabase } from "../src/db/database.js";
import { type LiveServer, serverSkip, startServer } from "./support/server.js";

const skip = serverSkip();
let server: LiveServer | undefined;
let dir = "";
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "lfcp-bridge-connect-"));
  if (skip === undefined) server = await startServer();
}, 60_000);
afterAll(async () => {
  await server?.dispose();
  rmSync(dir, { recursive: true, force: true });
});

/** C: a service-control Resource owned and hosted by the root, its DEK stored. */
async function hostC(root: NodeInstallation, url: string): Promise<ResourceId> {
  const C = generateResourceId();
  const dek = generateResourceDEK();
  const genesis = signControlRecord(
    { resourceId: C, controlSeq: 0n, prevControlId: null },
    {
      type: "GENESIS",
      dataProfile: SERVICE_CONTROL_PROFILE_ID,
      owner: root.installation.signer.descriptor,
      dekCommitment: dekCommitment(C, dataEpoch(0n), dek),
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
  } finally {
    ch.close();
  }
  await storeDek(root.storage, root.secrets, chain, dataEpoch(0n), dek);
  return C;
}

/** The plugin's side up to the link: C, I with C in the roster, J. */
async function plugin(name: string, url: string) {
  const root = await openNodeInstallation(join(dir, name));
  const C = await hostC(root, url);
  const created = await createIdentityResource({
    ...root.flow,
    url,
    label: "Obsidian",
    roster: [
      {
        resource: C,
        entry: { profile: SERVICE_CONTROL_PROFILE_ID, endpoints: [url], coordinator: url },
      },
    ],
  });
  if (created.kind !== "created") throw new Error(JSON.stringify(created));
  const session = await createPairingSession(root.flow);
  if (session.kind !== "created") throw new Error(JSON.stringify(session));
  const rootHex = toHex(root.installation.signer.descriptor.principalId);
  const connect = (attempt: string) =>
    `lfcp-bridge://connect?attempt=${attempt}&vault=My%20Vault&c=${toHex(C)}&root=${rootHex}` +
    `&j=${toHex(session.pairingDevice)}#link=${encodeURIComponent(session.link.reveal())}`;
  return { root, C, session, rootHex, connect };
}

describe.skipIf(skip !== undefined)("BaseConnect, live", { timeout: 180_000 }, () => {
  it("connect → handshake → code → request-ready → app-ready → completePairing → ready", async () => {
    const url = (server as LiveServer).url;
    const db = openBridgeDatabase(join(dir, "bridge.sqlite"));
    const events: Event[] = [];
    const logs: string[] = [];
    const connected: string[] = [];
    const bridge = new BaseConnect({
      db,
      installations: join(dir, "installations"),
      emit: (e) => events.push(e),
      log: (l) => logs.push(l),
      connected: (id) => void connected.push(id),
      newId: () => "base-1",
    });
    const p = await plugin("root", url);
    const attempt = { vault: "My Vault", attempt: "att-1" };
    const link = p.connect("att-1");

    expect(await bridge.open(link)).toBe("requested");
    const handshake = db.prepare("SELECT value FROM meta WHERE key = 'connect.handshake'").get() as
      | { value: string }
      | undefined;
    expect(JSON.parse(handshake?.value ?? "{}")).toMatchObject({
      attempt: "att-1",
      vault: "My Vault",
      c: toHex(p.C),
      root: p.rootHex,
      installation: "base-1",
    });
    const code = events.find((e) => e.type === "pairing" && e.state === "code");
    expect(code).toMatchObject({ code: expect.any(String) });
    expect(events).toContainEqual({ type: "callback", url: callbackUrl("request-ready", attempt) });

    // TCC: nothing before the transport works, app-ready once after.
    await bridge.tick(false);
    expect(events.filter((e) => e.type === "callback")).toHaveLength(1);
    await bridge.tick(true);
    await bridge.tick(true);
    expect(events.filter((e) => e.type === "callback" && e.url.includes("app-ready"))).toEqual([
      { type: "callback", url: callbackUrl("app-ready") },
    ]);

    // P: the request in J, the same code, scope exactly [C]; approved as Service, [C].
    const [review] = await pairingRequests({ ...p.root.flow, session: p.session.session });
    if (review === undefined) throw new Error("the root sees no request");
    expect(review.kind).toBe(1);
    expect(review.label).toBe("LFCP Bridge");
    expect(review.fingerprint).toBe(code?.type === "pairing" ? code.code : "");
    expect(review.requestedScope.map(toHex)).toEqual([toHex(p.C)]);
    const approved = await approvePairing({
      ...p.root.flow,
      review,
      preset: "service",
      scope: [p.C],
    });
    expect(approved.kind).toBe("approved");

    for (let i = 0; i < 40 && connected.length === 0; i++) await bridge.tick(true);
    expect(connected).toEqual(["base-1"]);
    expect(events.at(-1)).toEqual({ type: "pairing", state: "connected" });
    expect(db.prepare("SELECT id, root, label, status FROM installations").all()).toEqual([
      { id: "base-1", root: p.rootHex, label: "LFCP Bridge", status: "active" },
    ]);
    expect(db.prepare("SELECT value FROM meta WHERE key = 'connect.base'").get()).toEqual({
      value: "base-1",
    });
    expect(db.prepare("SELECT 1 FROM meta WHERE key = 'connect.handshake'").get()).toBeUndefined();

    // The same root again (a second vault, or Paste connection link…): already connected.
    events.length = 0;
    expect(await bridge.open(p.connect("att-2"))).toBe("already-connected");
    expect(events).toEqual([
      {
        type: "callback",
        url: callbackUrl("already-connected", { vault: "My Vault", attempt: "att-2" }),
      },
      { type: "pairing", state: "failed", reason: "already_connected" },
    ]);

    // Another account's plugin: other-account, nothing requested.
    const q = await plugin("other", url);
    events.length = 0;
    expect(await bridge.open(q.connect("att-3"))).toBe("other-account");
    expect(events).toEqual([
      {
        type: "callback",
        url: callbackUrl("other-account", { vault: "My Vault", attempt: "att-3" }),
      },
      { type: "pairing", state: "failed", reason: "other_account" },
    ]);
    expect(await pairingRequests({ ...q.root.flow, session: q.session.session })).toEqual([]);

    // The link's secret is never in a log line.
    const secret = p.session.link.reveal().split("#")[1] ?? "";
    expect(logs.join("\n")).not.toContain(secret);
    p.root.close();
    q.root.close();
    db.close();
  });
});
