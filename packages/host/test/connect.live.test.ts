// L2 of E-031 against the Rust reference server (A§4.1, A§4.4): a test plugin client (the root P, a
// node installation) creates C (initialized with the attempt), its Identity Resource with C in the
// roster and a pairing session J. The link reaches the host as the shell's openURL, the way
// «Paste connection link…» hands the clipboard's link over; BaseConnect journals the handshake,
// asks with requestPairing kind 1 scope [C], shows the code and calls back request-ready; app-ready
// once the transport works. P approves (Service, [C]) with the approval record A3 in C: first A3 is
// not acknowledged (consumed, C not ready) and a newer link must leave the attempt alone; then A3
// and A4 go through, completePairing records the base, the run process restarts and opens C
// (installationPorts, ControlClient) and writes `service`: what the plugin reads as `ready`.
// Then the same root again → already-connected{c}, another root → other-account. Apart: a restart
// between the request's ACK and the journaled operation takes the SDK's request up.
// Skipped without LFCP_SERVER_BIN.

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addToRoster,
  approvePairing,
  cancelPairing,
  createIdentityResource,
  createPairingSession,
  PairingLinkText,
  type PairingReview,
  pairingRequests,
  previewRevocation,
  requestPairing,
  resumeApproval,
  revokeDevice,
  storeDek,
  syncChain,
} from "@openlfcp/client";
import { dataEpoch, generateResourceId, type ResourceId, toHex } from "@openlfcp/core";
import { dekCommitment, generateResourceDEK } from "@openlfcp/crypto";
import { SERVICE_CONTROL_PROFILE_ID } from "@openlfcp/shared-objects/service-control";
import { type NodeInstallation, openNodeInstallation } from "@openlfcp/storage-node";
import { signControlRecord, validateControlChain } from "@openlfcp/wire";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BASE_LABEL, BaseConnect, callbackUrl } from "../src/app/connect.js";
import type { Event } from "../src/app/ipc.js";
import { AppHost } from "../src/app/serve.js";
import { ControlClient } from "../src/control/client.js";
import type { BridgeDatabase } from "../src/db/database.js";
import { openBridgeDatabase } from "../src/db/database.js";
import { SectionHost } from "../src/lfcp/section-host.js";
import { installationPorts } from "../src/run/machine.js";
import type { RunningProcess } from "../src/runtime.js";
import { type LiveServer, serverSkip, startServer, waitFor } from "./support/server.js";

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

const iso = () => `${new Date().toISOString().slice(0, 19)}Z`;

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
    // C's chain stored here: P opens C through its SectionHost.
    await syncChain(root.storage, ch, C);
  } finally {
    ch.close();
  }
  await storeDek(root.storage, root.secrets, chain, dataEpoch(0n), dek);
  return C;
}

/** The plugin's side up to the link: C initialized for `attempt`, I with C in the roster, J. */
async function plugin(name: string, url: string, attempt: string, shared?: NodeInstallation) {
  const root = shared ?? (await openNodeInstallation(join(dir, name)));
  const C = await hostC(root, url);
  const host = new SectionHost({
    url,
    installation: root.installation,
    storage: root.storage,
    secrets: root.secrets,
    tickMs: 100,
  });
  const rootC = await host.openControl(C, "root");
  host.start();
  expect(
    await rootC.commit(
      [{ intent: "initialize", attemptId: attempt, createdAt: iso() }],
      `init:${attempt}`,
    ),
  ).not.toMatchObject({ kind: "rejected" });
  await waitFor("P has C", () => rootC.state() !== undefined);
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
  const connect = (a: string) =>
    `lfcp-bridge://connect?attempt=${a}&vault=My%20Vault&c=${toHex(C)}&root=${rootHex}` +
    `&j=${toHex(session.pairingDevice)}#link=${encodeURIComponent(session.link.reveal())}`;
  /** P sees the request in J: the code, kind 1, the label, scope exactly [C]. */
  const review = async (code: string | undefined): Promise<PairingReview> => {
    const [r] = await pairingRequests({ ...root.flow, session: session.session });
    if (r === undefined) throw new Error("the root sees no request");
    expect(r.kind).toBe(1);
    expect(r.label).toBe(BASE_LABEL);
    expect(r.fingerprint).toBe(code);
    expect(r.requestedScope.map(toHex)).toEqual([toHex(C)]);
    return r;
  };
  /** A3 is done once C acknowledges the record: resumeApproval until then, then A4. */
  const finish = async (operation: string) => {
    let kind = "";
    await waitFor("A3 acknowledged, A4 done", async () => {
      kind = (await resumeApproval({ ...root.flow, control: rootC.serviceControl }, operation))
        .kind;
      if (kind !== "approved" && kind !== "approval-record-pending") throw new Error(kind);
      return kind === "approved";
    });
  };
  const close = async () => {
    await host.stop();
    if (shared === undefined) root.close();
  };
  /** The plugin revokes J (its [No], cancel or deadline). */
  const cancel = async () => {
    const r = await cancelPairing({ ...root.flow, session: session.session });
    expect(r.kind).not.toBe("unavailable");
  };
  return { root, C, rootC, session, rootHex, connect, review, finish, close, cancel };
}

const codeOf = (events: readonly Event[]) => {
  const e = [...events].reverse().find((x) => x.type === "pairing" && x.state === "code");
  return e?.type === "pairing" ? e.code : undefined;
};

/** The run process's part in C (run/machine.ts): every active installation's C, its service. */
async function runC(db: BridgeDatabase, granted: () => boolean): Promise<RunningProcess> {
  const opened = await installationPorts(db, { sectionHost: { tickMs: 100 } });
  const clients: ControlClient[] = [];
  for (const p of opened.ports) {
    p.host.start();
    if (p.control === undefined) continue;
    const client = new ControlClient({
      db,
      installation: p.id,
      port: p.control,
      tickMs: 100,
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
    clients.push(client);
    client.start();
  }
  return {
    transport: {
      status: () => ({ state: granted() ? "ok" : "unknown" }),
    } as unknown as NonNullable<RunningProcess["transport"]>,
    stop: async () => {
      await Promise.allSettled(clients.map((c) => c.stop()));
      await Promise.allSettled(opened.ports.map((p) => p.host.stop()));
      opened.close();
    },
  };
}

describe.skipIf(skip !== undefined)("BaseConnect, live", { timeout: 240_000 }, () => {
  it("pasted link → handshake → code → request-ready → app-ready → A1…A4 → completePairing → ready", async () => {
    const url = (server as LiveServer).url;
    const db = openBridgeDatabase(join(dir, "bridge.sqlite"));
    const installations = join(dir, "installations");
    const events: Event[] = [];
    const logs: string[] = [];
    const stops: string[] = [];
    let granted = false;
    let starts = 0;
    const app = new AppHost({
      home: mkdtempSync(join(dir, "home-")),
      version: "0.6.0-test",
      pid: 1,
      exit: () => {},
      start: async () => {
        starts++;
        const p = await runC(db, () => granted);
        return {
          ...p,
          stop: async (why) => {
            stops.push(why ?? "");
            await p.stop();
          },
        };
      },
      sections: () => [],
      write: (l) => events.push(JSON.parse(l) as Event),
      log: (l) => logs.push(l),
      connectTickMs: 200,
      connect: (emit, restart) =>
        new BaseConnect({
          db,
          installations,
          emit,
          log: (l) => logs.push(l),
          connected: restart,
          newId: () => "base-1",
        }),
    });
    const send = (id: string, cmd: Record<string, unknown>) =>
      app.input(`${JSON.stringify({ v: 1, id, ...cmd })}\n`);
    const callbacks = () => events.filter((e) => e.type === "callback").map((e) => e.url);
    await app.begin();

    const p = await plugin("root", url, "att-1");
    const attempt = { vault: "My Vault", attempt: "att-1" };
    // «Paste connection link…»: the clipboard's text, trimmed (Connect.pasted), as an openURL.
    const pasted = `  ${p.connect("att-1")}\n`.trim();
    send("1", { cmd: "openURL", url: pasted });
    await waitFor("request-ready", () =>
      callbacks().includes(callbackUrl("request-ready", attempt)),
    );
    expect(events).toContainEqual(
      expect.objectContaining({ type: "reply", id: "1", ok: true, result: { handled: true } }),
    );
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
    const code = codeOf(events);
    expect(code).toEqual(expect.any(String));

    // TCC: no app-ready while the transport does not work, once after.
    expect(callbacks().filter((u) => u.includes("app-ready"))).toEqual([]);
    granted = true;
    await waitFor("app-ready", () => callbacks().includes(callbackUrl("app-ready")));
    await new Promise((r) => setTimeout(r, 600));
    expect(callbacks().filter((u) => u.includes("app-ready"))).toHaveLength(1);

    // [Yes]: A1 consume, A2 grant; A3 not acknowledged in C yet (C does not take the write).
    const review = await p.review(code);
    const pending = await approvePairing({
      ...p.root.flow,
      review,
      preset: "service",
      scope: [p.C],
      control: { ...p.rootC.serviceControl, commit: async () => ({ kind: "queued" }) },
      approvalRecord: { role: "base", origin: "att-1" },
    });
    expect(pending.kind).toBe("approval-record-pending");
    if (pending.kind !== "approval-record-pending") throw new Error(pending.kind);

    // A newer link meanwhile (A§4.4: no cancel after the consume): the consumed attempt stays.
    send("2", { cmd: "openURL", url: p.connect("att-2") });
    const again = callbackUrl(
      "already-connected",
      { vault: "My Vault", attempt: "att-2" },
      toHex(p.C),
    );
    await waitFor("the newer link answered", () => callbacks().includes(again));
    expect(
      JSON.parse(
        (
          db.prepare("SELECT value FROM meta WHERE key = 'connect.handshake'").get() as {
            value: string;
          }
        ).value,
      ),
    ).toMatchObject({ attempt: "att-1", installation: "base-1", operation: expect.any(String) });
    expect(events.filter((e) => e.type === "pairing" && e.state === "failed")).toEqual([]);

    // A3 in C, then A4: the bridge's completePairing finds C ready, the base is recorded, the run
    // process opens C and writes service: the plugin's `ready`.
    await p.finish(pending.operation);
    await waitFor(
      "the plugin reads service in C",
      () => p.rootC.state()?.service !== undefined,
      120_000,
    );
    expect(p.rootC.state()?.service).toMatchObject({ kind: "reminders", instance: "bridge-1" });
    expect(events).toContainEqual({ v: 1, type: "pairing", state: "connected" });
    expect(stops).toEqual(["restart: connected"]);
    expect(starts).toBe(2);
    expect(Object.values(p.rootC.state()?.approvals ?? {})).toEqual([
      expect.objectContaining({ role: "base", origin: "att-1" }),
    ]);
    expect(db.prepare("SELECT id, root, label, status FROM installations").all()).toEqual([
      { id: "base-1", root: p.rootHex, label: "LFCP Bridge", status: "active" },
    ]);
    expect(db.prepare("SELECT value FROM meta WHERE key = 'connect.base'").get()).toEqual({
      value: "base-1",
    });
    expect(db.prepare("SELECT 1 FROM meta WHERE key = 'connect.handshake'").get()).toBeUndefined();

    // The same root again (a second vault, or Paste connection link…): already_connected{c}.
    events.length = 0;
    send("3", { cmd: "openURL", url: p.connect("att-3") });
    await waitFor("already-connected", () => events.some((e) => e.type === "pairing"));
    expect(events.filter((e) => e.type === "callback" || e.type === "pairing")).toEqual([
      {
        v: 1,
        type: "callback",
        url: callbackUrl("already-connected", { vault: "My Vault", attempt: "att-3" }, toHex(p.C)),
      },
      { v: 1, type: "pairing", state: "failed", reason: "already_connected" },
    ]);

    // Another account's plugin: other-account, nothing requested.
    const q = await plugin("other", url, "att-4");
    events.length = 0;
    send("4", { cmd: "openURL", url: q.connect("att-4") });
    await waitFor("other-account", () => events.some((e) => e.type === "pairing"));
    expect(events.filter((e) => e.type === "callback" || e.type === "pairing")).toEqual([
      {
        v: 1,
        type: "callback",
        url: callbackUrl("other-account", { vault: "My Vault", attempt: "att-4" }),
      },
      { v: 1, type: "pairing", state: "failed", reason: "other_account" },
    ]);
    expect(await pairingRequests({ ...q.root.flow, session: q.session.session })).toEqual([]);

    // The link's secret is never in a log line.
    const secret = p.session.link.reveal().split("#")[1] ?? "";
    expect(logs.join("\n")).not.toContain(secret);
    app.input(`${JSON.stringify({ v: 1, id: "9", cmd: "shutdown", reason: "quit" })}\n`);
    expect(await app.ended).toBe("quit");
    await p.close();
    await q.close();
    db.close();
  });

  it("a restart after the request's ACK, before its operation is journaled: the request goes on", async () => {
    const url = (server as LiveServer).url;
    const db = openBridgeDatabase(join(dir, "bridge-restart.sqlite"));
    const installations = join(dir, "installations-restart");
    const p = await plugin("root-restart", url, "att-r");
    // What BaseConnect did before the crash: the handshake journaled, the request ACKed by the
    // server in the installation's SDK journal, the operation not in the handshake yet.
    db.prepare("INSERT INTO meta (key, value) VALUES ('connect.handshake', ?)").run(
      JSON.stringify({
        attempt: "att-r",
        vault: "My Vault",
        c: toHex(p.C),
        root: p.rootHex,
        installation: "base-r",
        createdAt: Date.now(),
      }),
    );
    const node = await openNodeInstallation(join(installations, "base-r"));
    const principal = toHex(node.installation.signer.descriptor.principalId);
    const r = await requestPairing({
      ...node.flow,
      link: new PairingLinkText(p.session.link.reveal()),
      label: BASE_LABEL,
      kind: 1,
      scope: [p.C],
      platform: "macOS",
    });
    node.close();
    expect(r.kind).toBe("requested");
    if (r.kind !== "requested") throw new Error(r.kind);

    // The restarted host: no link in memory.
    const events: Event[] = [];
    const connected: string[] = [];
    const bridge = new BaseConnect({
      db,
      installations,
      emit: (e) => events.push(e),
      log: () => {},
      connected: (id) => void connected.push(id),
    });
    await bridge.tick(false);
    expect(events).toEqual([
      { type: "pairing", state: "code", code: r.fingerprint },
      {
        type: "callback",
        url: callbackUrl("request-ready", { vault: "My Vault", attempt: "att-r" }),
      },
    ]);
    expect(
      JSON.parse(
        (
          db.prepare("SELECT value FROM meta WHERE key = 'connect.handshake'").get() as {
            value: string;
          }
        ).value,
      ),
    ).toMatchObject({ installation: "base-r", operation: r.operation, code: r.fingerprint });

    // The same request, the same Principal, approved through to C ready.
    const approved = await approvePairing({
      ...p.root.flow,
      review: await p.review(r.fingerprint),
      preset: "service",
      scope: [p.C],
      control: p.rootC.serviceControl,
      approvalRecord: { role: "base", origin: "att-r" },
    });
    if (approved.kind !== "approved" && approved.kind !== "approval-record-pending")
      throw new Error(approved.kind);
    if (approved.kind === "approval-record-pending") await p.finish(approved.operation);
    for (let i = 0; i < 60 && connected.length === 0; i++) {
      await bridge.tick(false);
      if (connected.length === 0) await new Promise((ok) => setTimeout(ok, 250));
    }
    expect(connected).toEqual(["base-r"]);
    expect(db.prepare("SELECT id, principal FROM installations").all()).toEqual([
      { id: "base-r", principal },
    ]);
    await p.close();
    db.close();
  });
  /** Two links of the same root: the older J waits when the newer link arrives (A§4.4). */
  async function superseded(tag: string, open?: (path: string) => Promise<NodeInstallation>) {
    const url = (server as LiveServer).url;
    const db = openBridgeDatabase(join(dir, `bridge-${tag}.sqlite`));
    const installations = join(dir, `installations-${tag}`);
    const events: Event[] = [];
    const connected: string[] = [];
    const ids = [`base-${tag}-old`, `base-${tag}-new`];
    const clock = { skew: 0 };
    const svc = { label: "test" };
    const options = {
      db,
      installations,
      emit: (e: Event) => events.push(e),
      log: () => {},
      connected: (id: string) => void connected.push(id),
      ...(open === undefined ? {} : { open }),
      newId: () => ids.shift() as string,
      now: () => Date.now() + clock.skew,
      service: () => ({
        instance: "bridge-1",
        kind: "reminders",
        label: svc.label,
        platform: "macos",
        app: "",
        protocol: { v: 1, ops: [], questionKinds: [] },
        artifactSliceId: "",
        macos: "",
        cert: { state: "uncertified", manifestSeq: 0, certTestMode: false },
        capacity: { sections: 0, max: 8, devicesFree: 8 },
      }),
    };
    let bridge = new BaseConnect(options);
    // A process restart: a new BaseConnect over the same database and installations.
    const restart = () => {
      bridge = new BaseConnect(options);
    };
    const older = await plugin(`root-${tag}`, url, "att-old");
    const newer = await plugin(`root-${tag}`, url, "att-new", older.root);
    expect(await bridge.open(older.connect("att-old"))).toBe("requested");
    // The newer link while the older J still waits: the older attempt is kept, keys intact.
    expect(await bridge.open(newer.connect("att-new"))).toBe("requested");
    const meta = (k: string) =>
      (db.prepare("SELECT value FROM meta WHERE key = ?").get(k) as { value: string } | undefined)
        ?.value;
    expect(JSON.parse(meta("connect.superseded") ?? "[]")).toEqual([
      expect.objectContaining({ attempt: "att-old", installation: ids0(tag, "old") }),
    ]);
    expect(JSON.parse(meta("connect.handshake") ?? "{}")).toMatchObject({
      attempt: "att-new",
      installation: ids0(tag, "new"),
    });
    expect(existsSync(join(installations, ids0(tag, "old")))).toBe(true);
    const tick = async (until: () => boolean) => {
      for (let i = 0; i < 80 && !until(); i++) {
        await bridge.tick(false);
        if (!until()) await new Promise((ok) => setTimeout(ok, 250));
      }
      expect(until()).toBe(true);
    };
    return {
      db,
      installations,
      events,
      connected,
      get bridge() {
        return bridge;
      },
      restart,
      older,
      newer,
      meta,
      tick,
      clock,
      svc,
    };
  }
  const ids0 = (tag: string, w: "old" | "new") => `base-${tag}-${w}`;

  it("the older J is consumed after a newer link: the older attempt becomes the base and reaches ready, the newer reports already_connected", async () => {
    const t = await superseded("won");
    const { older, newer, db, events, installations } = t;
    const review = await older.review(codeOf(events.slice(0, 2)));
    const approved = await approvePairing({
      ...older.root.flow,
      review,
      preset: "service",
      scope: [older.C],
      control: older.rootC.serviceControl,
      approvalRecord: { role: "base", origin: "att-old" },
    });
    if (approved.kind !== "approved" && approved.kind !== "approval-record-pending")
      throw new Error(approved.kind);
    if (approved.kind === "approval-record-pending") await older.finish(approved.operation);
    await t.tick(() => t.connected.length > 0);
    expect(t.connected).toEqual([ids0("won", "old")]);
    expect(t.meta("connect.base")).toBe(ids0("won", "old"));
    expect(db.prepare("SELECT id, root FROM installations").all()).toEqual([
      { id: ids0("won", "old"), root: older.rootHex },
    ]);
    expect(events).toContainEqual({
      type: "callback",
      url: callbackUrl(
        "already-connected",
        { vault: "My Vault", attempt: "att-new" },
        toHex(older.C),
      ),
    });
    expect(events).toContainEqual({
      type: "pairing",
      state: "failed",
      reason: "already_connected",
    });
    expect(t.meta("connect.handshake")).toBeUndefined();
    // The newer attempt's J is not settled: its installation stays until it is.
    expect(existsSync(join(installations, ids0("won", "new")))).toBe(true);

    // The run process opens C and writes service: the older attempt is `ready`, not stuck.
    const running = await runC(db, () => true);
    await waitFor("service in C", () => older.rootC.state()?.service !== undefined, 120_000);
    await running.stop();

    // The newer J is revoked: now it is settled and its installation goes.
    await newer.cancel();
    await t.tick(() => !existsSync(join(installations, ids0("won", "new"))));
    expect(t.meta("connect.superseded")).toBeUndefined();
    expect(existsSync(join(installations, ids0("won", "old")))).toBe(true);
    await older.close();
    await newer.close();
    older.root.close();
    db.close();
  });

  it("the older J revoked after a newer link: the older installation is deleted, the newer attempt goes on", async () => {
    const t = await superseded("rej");
    const { older, newer, db, events, installations } = t;
    await older.cancel();
    await t.tick(() => !existsSync(join(installations, ids0("rej", "old"))));
    expect(t.meta("connect.superseded")).toBeUndefined();
    expect(JSON.parse(t.meta("connect.handshake") ?? "{}")).toMatchObject({
      attempt: "att-new",
      installation: ids0("rej", "new"),
    });
    expect(existsSync(join(installations, ids0("rej", "new")))).toBe(true);
    expect(events.filter((e) => e.type === "pairing" && e.state === "failed")).toEqual([]);
    expect(t.connected).toEqual([]);
    await older.close();
    await newer.close();
    older.root.close();
    db.close();
  });

  it("the host deadline does not end a submitted request: J still waiting after 36 minutes keeps both attempts", async () => {
    const t = await superseded("late");
    t.clock.skew = 36 * 60_000;
    await t.bridge.tick(false);
    expect(JSON.parse(t.meta("connect.handshake") ?? "{}")).toMatchObject({
      attempt: "att-new",
      installation: ids0("late", "new"),
    });
    expect(existsSync(join(t.installations, ids0("late", "new")))).toBe(true);
    expect(existsSync(join(t.installations, ids0("late", "old")))).toBe(true);
    expect(t.events.filter((e) => e.type === "pairing" && e.state === "failed")).toEqual([]);
    await t.older.close();
    await t.newer.close();
    t.older.root.close();
    t.db.close();
  });

  it("the older J wins while the newer request is journaled only in the SDK: the newer installation stays as a rival", async () => {
    const t = await superseded("sdk");
    const cur = JSON.parse(t.meta("connect.handshake") ?? "{}") as Record<string, unknown>;
    delete cur.operation;
    delete cur.code;
    t.db
      .prepare("UPDATE meta SET value = ? WHERE key = 'connect.handshake'")
      .run(JSON.stringify(cur));
    const review = await t.older.review(codeOf(t.events.slice(0, 2)));
    const approved = await approvePairing({
      ...t.older.root.flow,
      review,
      preset: "service",
      scope: [t.older.C],
      control: t.older.rootC.serviceControl,
      approvalRecord: { role: "base", origin: "att-old" },
    });
    if (approved.kind !== "approved" && approved.kind !== "approval-record-pending")
      throw new Error(approved.kind);
    if (approved.kind === "approval-record-pending") await t.older.finish(approved.operation);
    await t.tick(() => t.connected.length > 0);
    expect(t.connected).toEqual([ids0("sdk", "old")]);
    expect(existsSync(join(t.installations, ids0("sdk", "new")))).toBe(true);
    expect(JSON.parse(t.meta("connect.superseded") ?? "[]")).toEqual([
      expect.objectContaining({ installation: ids0("sdk", "new"), lost: true }),
    ]);
    await t.older.close();
    await t.newer.close();
    t.older.root.close();
    t.db.close();
  });

  it("a superseded attempt approved after another became the base: it reaches ready, is removed, the base stays", async () => {
    const t = await superseded("rival");
    const { older, newer, db, events, installations } = t;
    const approve = async (p: typeof older, review: PairingReview, origin: string) => {
      const approved = await approvePairing({
        ...p.root.flow,
        review,
        preset: "service",
        scope: [p.C],
        control: p.rootC.serviceControl,
        approvalRecord: { role: "base", origin },
      });
      if (approved.kind !== "approved" && approved.kind !== "approval-record-pending")
        throw new Error(approved.kind);
      if (approved.kind === "approval-record-pending") await p.finish(approved.operation);
    };
    // The newer attempt is approved first: it is the base.
    await approve(newer, await newer.review(codeOf(events)), "att-new");
    await t.tick(() => t.connected.length > 0);
    expect(t.connected).toEqual([ids0("rival", "new")]);
    const kept = JSON.parse(t.meta("connect.superseded") ?? "[]") as { installation: string }[];
    expect(kept.map((x) => x.installation)).toEqual([ids0("rival", "old")]);
    expect(existsSync(join(installations, ids0("rival", "old")))).toBe(true);
    const answered = callbackUrl(
      "already-connected",
      { vault: "My Vault", attempt: "att-old" },
      toHex(newer.C),
    );
    expect(events.filter((e) => e.type === "callback" && e.url === answered)).toHaveLength(1);

    // The older J is approved all the same (A§4.4: no cancel after A1): it is not rejected, its
    // keys are intact, A3/A4 complete and only then it is removed with its Principal.
    const old = await openNodeInstallation(join(installations, ids0("rival", "old")));
    const oldPrincipal = old.installation.signer.descriptor.principalId;
    old.close();
    const review = await older.review(codeOf(events.slice(0, 2)));
    await approve(older, review, "att-old");
    // Ready first: the rival's service is published while no uninstall exists yet.
    let sawServiceFirst = false;
    const sampler = setInterval(() => {
      const st = older.rootC.state();
      if (st?.service !== undefined && st.lifecycle === undefined) sawServiceFirst = true;
    }, 5);
    try {
      await t.tick(() => (t.meta("connect.superseded") ?? "").includes('"uninstalled":true'));
    } finally {
      clearInterval(sampler);
    }
    expect(sawServiceFirst).toBe(true);
    expect(older.rootC.state()?.service).toMatchObject({ kind: "reminders" });
    expect(older.rootC.state()?.lifecycle).toMatchObject({ op: "uninstall" });
    expect(existsSync(join(installations, ids0("rival", "old")))).toBe(true);
    expect(JSON.parse(t.meta("connect.superseded") ?? "[]")).toEqual([
      expect.objectContaining({
        installation: ids0("rival", "old"),
        retiring: (server as LiveServer).url,
      }),
    ]);
    // The plugin (the managing client, SERVICE-CONTROL §7.2) revokes the Principal; the bridge
    // sees the revocation proven and only then deletes the installation.
    // (Both plugins share one root, whose I lists the later C only: the older C joins its roster.)
    const added = await addToRoster({
      ...older.root.flow,
      resource: older.C,
      url: (server as LiveServer).url,
    });
    expect(["added", "present"]).toContain(added.kind);
    // §5.3: the approval of the Principal is revoked in C, then the Principal itself.
    const approvals = Object.keys(older.rootC.state()?.approvals ?? {});
    expect(approvals).toHaveLength(1);
    expect(older.rootC.state()?.approvals[approvals[0] as string]?.revoked).toBe(false);
    const marked = await older.rootC.commit(
      [
        {
          intent: "approval.revoke",
          principal: approvals[0] as string,
          at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
        },
      ],
      "t:revoke-approval",
    );
    expect(marked.kind).not.toBe("rejected");
    await waitFor(
      "approval revoked",
      () => older.rootC.state()?.approvals[approvals[0] as string]?.revoked === true,
    );
    expect(existsSync(join(installations, ids0("rival", "old")))).toBe(true);
    const revoked = await revokeDevice({
      ...older.root.flow,
      device: oldPrincipal,
      reason: 0n,
    });
    expect(revoked.kind).toBe("revoked");
    await t.tick(() => !existsSync(join(installations, ids0("rival", "old"))));
    expect(t.meta("connect.superseded")).toBeUndefined();
    expect(t.meta("connect.base")).toBe(ids0("rival", "new"));
    expect(t.connected).toEqual([ids0("rival", "new")]);
    expect(db.prepare("SELECT id, root FROM installations").all()).toEqual([
      { id: ids0("rival", "new"), root: newer.rootHex },
    ]);
    expect(events.filter((e) => e.type === "callback" && e.url === answered)).toHaveLength(1);
    expect(existsSync(join(installations, ids0("rival", "new")))).toBe(true);
    // Its Principal is revoked in the plugin's I and C.
    const preview = await previewRevocation({ ...older.root.flow, device: oldPrincipal });
    expect(preview.resources.map((x) => x.status)).not.toContain("ok");
    await older.close();
    await newer.close();
    older.root.close();
    db.close();
  });

  it("a restart between the uninstall write and the revocation resumes and finishes the removal", async () => {
    const t = await superseded("crash");
    const { older, newer, db, events, installations } = t;
    const approve = async (p: typeof older, review: PairingReview, origin: string) => {
      const approved = await approvePairing({
        ...p.root.flow,
        review,
        preset: "service",
        scope: [p.C],
        control: p.rootC.serviceControl,
        approvalRecord: { role: "base", origin },
      });
      if (approved.kind !== "approved" && approved.kind !== "approval-record-pending")
        throw new Error(approved.kind);
      if (approved.kind === "approval-record-pending") await p.finish(approved.operation);
    };
    await approve(newer, await newer.review(codeOf(events)), "att-new");
    await t.tick(() => t.connected.length > 0);
    const old = await openNodeInstallation(join(installations, ids0("crash", "old")));
    const oldPrincipal = old.installation.signer.descriptor.principalId;
    old.close();
    await approve(older, await older.review(codeOf(events.slice(0, 2))), "att-old");
    await t.tick(() => (t.meta("connect.superseded") ?? "").includes('"uninstalled":true'));
    expect(JSON.parse(t.meta("connect.superseded") ?? "[]")).toEqual([
      expect.objectContaining({ installation: ids0("crash", "old"), uninstalled: true }),
    ]);
    // The process stops here: uninstall is written, nothing is revoked yet.
    t.restart();
    await t.tick(() => true);
    expect(existsSync(join(installations, ids0("crash", "old")))).toBe(true);
    const added = await addToRoster({
      ...older.root.flow,
      resource: older.C,
      url: (server as LiveServer).url,
    });
    expect(["added", "present"]).toContain(added.kind);
    expect(
      (await revokeDevice({ ...older.root.flow, device: oldPrincipal, reason: 0n })).kind,
    ).toBe("revoked");
    t.restart();
    await t.tick(() => !existsSync(join(installations, ids0("crash", "old"))));
    expect(t.meta("connect.superseded")).toBeUndefined();
    expect(t.meta("connect.base")).toBe(ids0("crash", "new"));
    await older.close();
    await newer.close();
    older.root.close();
    db.close();
  });

  it("a rival's service payload is fixed at its first write: a changed label does not change a retry", async () => {
    const t = await superseded("label");
    const { older, newer, db, events, installations } = t;
    const approve = async (p: typeof older, review: PairingReview, origin: string) => {
      const approved = await approvePairing({
        ...p.root.flow,
        review,
        preset: "service",
        scope: [p.C],
        control: p.rootC.serviceControl,
        approvalRecord: { role: "base", origin },
      });
      if (approved.kind !== "approved" && approved.kind !== "approval-record-pending")
        throw new Error(approved.kind);
      if (approved.kind === "approval-record-pending") await p.finish(approved.operation);
    };
    await approve(newer, await newer.review(codeOf(events)), "att-new");
    await t.tick(() => t.connected.length > 0);
    await approve(older, await older.review(codeOf(events.slice(0, 2))), "att-old");
    await t.tick(() => (t.meta("connect.superseded") ?? "").includes('"retiring"'));
    expect(JSON.parse(t.meta("connect.superseded") ?? "[]")[0].service).toMatchObject({
      label: "test",
    });
    // The hostname changes; the process restarts and retries the removal.
    t.svc.label = "renamed";
    t.restart();
    await t.tick(() => (t.meta("connect.superseded") ?? "").includes('"uninstalled":true'));
    expect(older.rootC.state()?.service).toMatchObject({ label: "test" });
    expect(existsSync(join(installations, ids0("label", "old")))).toBe(true);
    await older.close();
    await newer.close();
    older.root.close();
    db.close();
  });

  it("the link of a rival whose J was just consumed, before the next poll, gets no already-connected callback", async () => {
    const t = await superseded("reopen");
    const { older, newer, db, events } = t;
    const approve = async (p: typeof older, review: PairingReview, origin: string) => {
      const approved = await approvePairing({
        ...p.root.flow,
        review,
        preset: "service",
        scope: [p.C],
        control: p.rootC.serviceControl,
        approvalRecord: { role: "base", origin },
      });
      if (approved.kind !== "approved" && approved.kind !== "approval-record-pending")
        throw new Error(approved.kind);
      if (approved.kind === "approval-record-pending") await p.finish(approved.operation);
    };
    await approve(newer, await newer.review(codeOf(events)), "att-new");
    await t.tick(() => t.connected.length > 0);
    const answered = (a: string) =>
      events.filter(
        (e) => e.type === "callback" && e.url.includes("already-connected") && e.url.includes(a),
      ).length;
    expect(answered("att-old")).toBe(1);
    await approve(older, await older.review(codeOf(events.slice(0, 2))), "att-old");
    // No poll yet: the reopened link reads J now and is not answered as already connected.
    expect(await t.bridge.open(older.connect("att-old"))).toBe("waiting");
    expect(answered("att-old")).toBe(1);
    expect(JSON.parse(t.meta("connect.superseded") ?? "[]")[0]).toMatchObject({ consumed: true });
    await older.close();
    await newer.close();
    older.root.close();
    db.close();
  });

  it("both attempts consumed before a winner is recorded: the other gets no already-connected callback", async () => {
    const t = await superseded("both");
    const { older, newer, events } = t;
    const approve = async (p: typeof older, review: PairingReview, origin: string) => {
      const approved = await approvePairing({
        ...p.root.flow,
        review,
        preset: "service",
        scope: [p.C],
        control: p.rootC.serviceControl,
        approvalRecord: { role: "base", origin },
      });
      if (approved.kind !== "approved" && approved.kind !== "approval-record-pending")
        throw new Error(approved.kind);
      if (approved.kind === "approval-record-pending") await p.finish(approved.operation);
    };
    await approve(older, await older.review(codeOf(events.slice(0, 2))), "att-old");
    await approve(newer, await newer.review(codeOf(events)), "att-new");
    await t.tick(() => t.connected.length > 0);
    expect(
      events.filter((e) => e.type === "callback" && e.url.includes("already-connected")),
    ).toEqual([]);
    expect(events.filter((e) => e.type === "pairing" && e.state === "failed")).toEqual([]);
    await older.close();
    await newer.close();
    older.root.close();
    t.db.close();
  });

  it("reopening a consumed rival with an unreadable journal defers the callback", async () => {
    let inaccessible = false;
    const t = await superseded("unread-reopen", async (path) => {
      if (inaccessible && path.endsWith("-new")) throw new Error("new journal inaccessible");
      return openNodeInstallation(path);
    });
    try {
      const current = JSON.parse(t.meta("connect.handshake") ?? "{}");
      delete current.operation;
      delete current.code;
      t.db
        .prepare("UPDATE meta SET value = ? WHERE key = 'connect.handshake'")
        .run(JSON.stringify(current));
      const approve = async (p: typeof t.older, code: string | undefined, attempt: string) => {
        const approval = await approvePairing({
          ...p.root.flow,
          review: await p.review(code),
          preset: "service",
          scope: [p.C],
          control: p.rootC.serviceControl,
          approvalRecord: { role: "base", origin: attempt },
        });
        if (approval.kind === "approval-record-pending") await p.finish(approval.operation);
        else expect(approval.kind).toBe("approved");
      };
      await approve(t.older, codeOf(t.events.slice(0, 2)), "att-old");
      await approve(t.newer, codeOf(t.events), "att-new");
      t.restart();
      inaccessible = true;
      await t.tick(() => t.connected.length > 0);
      expect(t.connected).toEqual(["base-unread-reopen-old"]);
      const [rival] = JSON.parse(t.meta("connect.superseded") ?? "[]");
      expect(rival).toMatchObject({ attempt: "att-new", answer: "current", lost: true });
      expect(rival.operation).toBeUndefined();
      const callbacks = () =>
        t.events.filter(
          (e) =>
            e.type === "callback" &&
            e.url.includes("event=already-connected") &&
            e.url.includes("attempt=att-new"),
        );
      expect(callbacks()).toHaveLength(0);
      const reopened = await t.bridge.open(t.newer.connect("att-new"));
      expect({ result: reopened, callbacks: callbacks().length }).toEqual({
        result: "waiting",
        callbacks: 0,
      });
    } finally {
      await t.older.close();
      await t.newer.close();
      t.older.root.close();
      t.db.close();
    }
  });

  it("the link of a kept attempt again takes that attempt up: no new installation, the other is kept", async () => {
    const t = await superseded("again");
    const { older, newer, db, events, installations } = t;
    // ids has no third entry: a new installation would throw.
    expect(await t.bridge.open(older.connect("att-old"))).toBe("requested");
    expect(JSON.parse(t.meta("connect.handshake") ?? "{}")).toMatchObject({
      attempt: "att-old",
      installation: ids0("again", "old"),
    });
    expect(
      (JSON.parse(t.meta("connect.superseded") ?? "[]") as { installation: string }[]).map(
        (x) => x.installation,
      ),
    ).toEqual([ids0("again", "new")]);
    expect(existsSync(join(installations, ids0("again", "new")))).toBe(true);
    expect(events.at(-1)).toEqual({
      type: "callback",
      url: callbackUrl("request-ready", { vault: "My Vault", attempt: "att-old" }),
    });
    await older.close();
    await newer.close();
    older.root.close();
    db.close();
  });
});
