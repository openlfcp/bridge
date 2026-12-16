// L2 of E-008 (E-008.A2, E-008.A3 host half) against the Rust reference server: the root's `C`,
// the bridge registered in it as a service device. The shell's IPC goes through AppHost to the
// run process's routing (run/machine.ts menuRouting) and serve-app's Check (app/check.ts
// hostCheck), never a plugin client:
// - an `answer` given in the menu is applied, and the root reads its question resolved in `C`;
// - `retry{bindingId}` lifts helper_unavailable through control_exec, within TryAgain's limits;
// - `check` reports each row's error state, the failures injected at the rows' inputs (the
//   transport, the kept write gate, the server and its 429, the clock, autostart, a unit to `C`).
// Skipped without LFCP_SERVER_BIN.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeStore, FakeTransport } from "@openlfcp/bridge-reminders/fake";
import {
  connectionNetwork,
  fetchDeks,
  leafPayload,
  loadControlChain,
  queueControlRecord,
  queueKeyPackage,
  signChain,
  syncChain,
} from "@openlfcp/client";
import { dataEpoch, toBase64url } from "@openlfcp/core";
import { principalRef } from "@openlfcp/shared-objects";
import {
  SERVICE_CONTROL_PROFILE_ID,
  type ServiceControlIntent,
} from "@openlfcp/shared-objects/service-control";
import { nodeUpgradeProbe } from "@openlfcp/storage-node";
import { DEVICE_KIND, sealKeyPackage, signControlRecord } from "@openlfcp/wire";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hostCheck } from "../src/app/check.js";
import { AppHost } from "../src/app/serve.js";
import { retryHelperOp } from "../src/control/retry-helper.js";
import {
  ControlClient,
  type ControlPort,
  Holds,
  MENU_AUTHOR,
  openBridgeDatabase,
  type QuestionEvent,
  Questions,
  SectionHost,
} from "../src/index.js";
import { menuRouting } from "../src/run/machine.js";
import type { RunningProcess } from "../src/runtime.js";
import { installation, memory, ownedSection } from "./support/lfcp.js";
import { type LiveServer, serverSkip, startServer, waitFor } from "./support/server.js";

const skip = serverSkip();
let server: LiveServer | undefined;
beforeAll(async () => {
  if (skip === undefined) server = await startServer();
}, 60_000);
afterAll(async () => {
  await server?.dispose();
});

const network = connectionNetwork({ now: () => Date.now() });
const R1 = "33".repeat(32);
const R2 = "44".repeat(32);
const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;
let n = 0;
const uuid7 = () => `0196f2a0-0000-7000-8000-${String(++n).padStart(12, "0")}`;
type Reply = {
  id: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; detail?: string };
};

describe.skipIf(skip !== undefined)("the menu over IPC, live", { timeout: 180_000 }, () => {
  it("answer applied in C, retry through control_exec, check's error states", async () => {
    const live = server as LiveServer;
    const url = live.url;
    const dir = mkdtempSync(join(tmpdir(), "lfcp-bridge-menu-"));
    const db = openBridgeDatabase(join(dir, "bridge.sqlite"));
    // A: the root, owner of C. B: the bridge, a kind-1 device of A bound in C.
    const A = installation();
    const a = memory();
    const { R: C, dek } = await ownedSection(
      A,
      a.storage,
      a.secrets,
      url,
      SERVICE_CONTROL_PROFILE_ID,
    );
    const genesis = (await a.storage.control.records(C))[0]?.bytes as Uint8Array;
    const ch = await network.connect(A.signer, url);
    expect((await ch.host(genesis)).kind).toBe("ack");
    ch.close();
    const B = installation();
    const chain = await loadControlChain(a.storage, C);
    if (chain?.kind !== "linear") throw new Error("no chain");
    const root = A.signer.descriptor.principalId;
    const cert = signChain(
      chain.state,
      A.signer,
      leafPayload(root, B.signer.descriptor, DEVICE_KIND.SERVICE, [1n, 2n], [C]),
    );
    const grant = signControlRecord(
      { resourceId: C, controlSeq: chain.state.seq + 1n, prevControlId: chain.state.head },
      { type: "DEVICE_GRANT", root, chain: cert },
      A.signer,
    );
    await queueControlRecord(a.storage, grant.bytes);
    const kp = await sealKeyPackage({
      resourceId: C,
      epoch: dataEpoch(0n),
      controlHead: grant.recordId,
      recipient: B.signer.descriptor,
      dek,
      signer: A.signer,
    });
    await queueKeyPackage(a.storage, kp.bytes);
    const hostA = new SectionHost({ url, installation: A, ...a, tickMs: 100 });
    const rootC = await hostA.openControl(C, "root");
    hostA.start();
    const commitA = async (intents: ServiceControlIntent[]) =>
      expect(await rootC.commit(intents, `t:${uuid7()}`)).not.toMatchObject({ kind: "rejected" });
    const t0 = Date.now();
    await commitA([{ intent: "initialize", attemptId: "attempt-1", createdAt: iso(t0 - 60_000) }]);
    await commitA([
      {
        intent: "approval.create",
        approval: {
          role: "base",
          resource: toBase64url(C),
          principal: principalRef(B.signer.descriptor.principalId),
          certDigest: toBase64url(cert.leaf.payloadDigest),
          certId: toBase64url(cert.leaf.id),
          generation: 1,
          origin: "pairing",
          at: iso(t0 - 60_000),
        },
      },
    ]);
    await waitFor("A sent", async () => (await a.storage.outbound.list(C)).length === 0);

    const b = memory();
    const chB = await network.connect(B.signer, url);
    const bChain = await syncChain(b.storage, chB, C);
    await fetchDeks(b.storage, b.secrets, chB, bChain, {
      signer: B.signer,
      agreement: B.agreement,
    });
    chB.close();
    // The server's inputs: its 429 (the upgrade probe's answer) and how soon B reconnects.
    let refuse429 = false;
    let reconnectMs = 200;
    const probe = nodeUpgradeProbe();
    const hostB = new SectionHost({
      url,
      installation: B,
      ...b,
      tickMs: 100,
      reconnect: () => reconnectMs,
      upgradeProbe: async (u, p) => (refuse429 ? { status: 429 } : probe(u, p)),
    });
    const bridgeC = await hostB.openControl(C);
    hostB.start();
    await waitFor(
      "B sees the approval",
      () => Object.keys(bridgeC.state()?.approvals ?? {}).length === 1,
    );

    db.prepare(
      "INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES ('i1', 'i', 'p', 'r', 'l', 'x')",
    ).run();
    for (const [id, r] of [
      ["b1", R1],
      ["b2", R2],
    ])
      db.prepare(
        "INSERT INTO bindings (id, installation_id, resource_id, adapter, transport, state, created_at) VALUES (?, 'i1', ?, 'apple-reminders', 'eventkit', 'active', 'x')",
      ).run(id, r);
    const holds = new Holds(db);
    // A unit to `C` fails while `failCommits` (Check's `C` row).
    let failCommits = false;
    const port: ControlPort = {
      state: () => bridgeC.state(),
      authorOf: (c, k) => bridgeC.authorOf(c, k),
      commit: async (intents, op) => {
        if (failCommits) throw new Error("injected: the unit did not go");
        return bridgeC.commit(intents, op);
      },
      settled: (op) => bridgeC.settled?.(op) ?? Promise.resolve({ kind: "queued" }),
    };
    let state = "running";
    const errors: string[] = [];
    const questionListeners = new Set<(e: QuestionEvent) => void>();
    const client = new ControlClient({
      db,
      installation: "i1",
      port,
      ops: { "retry-helper": retryHelperOp({ db }) },
      questions: new Questions(db),
      onQuestion: (e) => {
        for (const l of questionListeners) l(e);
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
        capacity: { sections: 2, max: 8, devicesFree: 6 },
      }),
      onError: (e) => errors.push(String(e)),
      status: () => ({ state }),
    });
    const tickUntil = async (what: string, p: () => boolean) =>
      waitFor(what, async () => {
        await client.tick();
        return p();
      });
    const rootSees = (p: (s: NonNullable<ReturnType<typeof rootC.state>>) => boolean) => () => {
      const s = rootC.state();
      return s !== undefined && p(s);
    };

    // The run process as machineProcess gives it to serve-app: its menu routing, the transport,
    // the server connection.
    const transport = new FakeTransport(new FakeStore());
    transport.setStatus({ state: "ok" });
    const running: RunningProcess = {
      stop: async () => {},
      transport,
      connected: () => hostB.connected,
      refused429: () => hostB.refused429,
      ...menuRouting([client]),
      onQuestion: (l) => {
        questionListeners.add(l);
        for (const e of client.openQuestions()) l(e);
        return () => questionListeners.delete(l);
      },
    };
    let now = Date.now();
    const events: Record<string, unknown>[] = [];
    const home = join(dir, "home");
    mkdirSync(home);
    const host = new AppHost({
      home,
      version: "0.6.0-test",
      pid: 1,
      exit: () => {},
      start: async () => running,
      sections: () => [],
      write: (l) => events.push(JSON.parse(l)),
      log: () => {},
      check: hostCheck(db, () => now),
    });
    const send = async (id: string, cmd: Record<string, unknown>): Promise<Reply> => {
      host.input(`${JSON.stringify({ v: 1, id, ...cmd })}\n`);
      let reply: Reply | undefined;
      await waitFor(`the reply to ${id}`, () => {
        reply = events.find((e) => e.type === "reply" && e.id === id) as Reply | undefined;
        return reply !== undefined;
      });
      return reply as Reply;
    };
    const check = async (id: string, autostart = "enabled") =>
      (await send(id, { cmd: "check", autostart })).result as Record<string, unknown>;

    try {
      await host.begin();

      // E-008.A2: the question of a hold, asked in C; the menu's answer, applied, resolves it.
      holds.set("b1", "helper_unavailable");
      await tickUntil(
        "root sees the question",
        rootSees((s) => Object.keys(s.questions).length === 1),
      );
      const [qid] = Object.keys(rootC.state()?.questions ?? {}) as [string];
      await waitFor("the shell hears the question", () =>
        events.some((e) => e.type === "question" && e.questionId === qid),
      );
      expect(events.find((e) => e.type === "question")).toEqual({
        v: 1,
        type: "question",
        questionId: qid,
        bindingId: "b1",
        kind: "helper-unavailable",
        counts: expect.any(Object),
        items: expect.any(Array),
        options: ["retry"],
        resolved: false,
      });
      expect(await send("a1", { cmd: "answer", questionId: qid, choice: "retry" })).toMatchObject({
        ok: true,
        result: { state: "applied" },
      });
      expect(holds.has("b1", "helper_unavailable")).toBe(false);
      await tickUntil(
        "root sees the question resolved",
        rootSees((s) => s.questions[qid]?.resolved !== undefined),
      );
      const s1 = rootC.state();
      const menuAnswer = db
        .prepare("SELECT id, author, state FROM control_exec WHERE kind = 'answer'")
        .get() as { id: string; author: string; state: string };
      expect(menuAnswer).toMatchObject({ author: MENU_AUTHOR, state: "applied" });
      expect(s1?.questions[qid]?.resolved).toMatchObject({
        answerId: menuAnswer.id,
        choice: "retry",
      });
      // No plugin client: nothing in C.answers, the answer is the host's.
      expect(s1?.answers).toEqual({});
      await waitFor("the shell hears it gone", () =>
        events.some((e) => e.type === "question" && e.questionId === qid && e.resolved === true),
      );

      // E-008.A3: [Try again] lifts the hold through control_exec; too soon, refused.
      holds.set("b2", "helper_unavailable");
      expect(await send("r1", { cmd: "retry", bindingId: "b2" })).toMatchObject({
        ok: true,
        result: { state: "applied" },
      });
      expect(holds.has("b2", "helper_unavailable")).toBe(false);
      holds.set("b2", "helper_unavailable");
      expect(await send("r2", { cmd: "retry", bindingId: "b2" })).toMatchObject({
        ok: false,
        error: { code: "failed", detail: "not_permitted" },
      });
      expect(await send("r3", { cmd: "retry", bindingId: "nope" })).toMatchObject({
        ok: false,
        error: { code: "failed", detail: "unknown_binding" },
      });
      expect(holds.has("b2", "helper_unavailable")).toBe(true);
      expect(
        db
          .prepare(
            "SELECT op, author, state FROM control_exec WHERE kind = 'request' ORDER BY rowid",
          )
          .all(),
      ).toEqual([
        { op: "retry-helper", author: MENU_AUTHOR, state: "applied" },
        { op: "retry-helper", author: MENU_AUTHOR, state: "rejected" },
      ]);
      // The menu's requests are never entries of C.requests.
      expect(bridgeC.state()?.requests).toEqual({});

      // E-008.A3: check. A healthy host first: what B wrote, connected, a certified gate.
      const gate = (g: Record<string, unknown>) =>
        db
          .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('cert_gate', ?)")
          .run(JSON.stringify({ detail: "", macOS: "15.2", at: iso(now - 60_000), ...g }));
      gate({ state: "certified", reason: "certified", artifactSliceId: "s1" });
      // B's writes count as healthy only once C acknowledged them.
      await waitFor("C acknowledged B's writes", async () => {
        await client.tick();
        return client.writeState().pending === undefined;
      });
      const ok = await check("k0");
      expect(ok).toMatchObject({
        tcc: { state: "ok" },
        signature: { state: "ok", artifactSliceId: "s1" },
        server: { state: "ok" },
        clock: { state: "ok" },
        manifest: { state: "ok", certState: "certified", certTestMode: false },
        autostart: { state: "ok" },
        control: { state: "ok", at: expect.any(Number) },
      });

      // Failures at the inputs: Reminders access denied, nested code that does not match, the
      // clock behind the gate's time, autostart awaiting approval, a unit to C refused.
      transport.setStatus({ state: "needs_human", reason: "tcc_denied" });
      gate({ state: "preview", reason: "nested-cdhash", artifactSliceId: "s1" });
      now -= 3600_000;
      failCommits = true;
      state = "reconnecting";
      await client.tick();
      expect(await check("k1", "requiresApproval")).toMatchObject({
        tcc: { state: "error", code: "tcc_denied" },
        signature: { state: "error", code: "nested-cdhash", artifactSliceId: "s1" },
        clock: { state: "error", code: "clock_behind" },
        manifest: { state: "unknown", code: "signature" },
        autostart: { state: "error", code: "requiresApproval" },
        control: { state: "error", code: "commit_failed", at: expect.any(Number) },
      });
      // A withdrawn release: the manifest's own error.
      gate({ state: "preview", reason: "withdrawn" });
      expect((await check("k2")).manifest).toMatchObject({ state: "error", code: "withdrawn" });

      // The server: its 429 while it refuses B's upgrade, ok once B is connected again, and a
      // later drop with no 429 is unreachable, not the 429 of before.
      refuse429 = true;
      await live.stop();
      await waitFor("B refused with 429", () => hostB.refused429);
      expect((await check("k3")).server).toEqual({ state: "error", code: "server_429" });
      await live.restart();
      await waitFor("B connected", () => hostB.connected, 60_000);
      expect((await check("k4")).server).toEqual({ state: "ok" });
      // No upgrade fails from here on: the drop is the only failure.
      refuse429 = false;
      reconnectMs = 600_000;
      await live.stop();
      await waitFor("B dropped", () => !hostB.connected);
      expect((await check("k5")).server).toEqual({ state: "error", code: "unreachable" });
    } catch (e) {
      throw new Error(`${String(e)}; C errors: ${errors.join(" | ")}`);
    } finally {
      if (!hostB.connected) await live.restart();
      await host.end("quit");
      await client.stop();
      await hostB.stop();
      await hostA.stop();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
