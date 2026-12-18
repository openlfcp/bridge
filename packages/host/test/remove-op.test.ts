// E-034.2: the op `remove` of a ControlClient over a profile-validating `C` in memory, on the run
// process of a real section replica (offline) and the fake Reminders (A§6.3 «Remove from
// Reminders», B19, E19): the hold, the wait for started effects, rejected{unresolved_work} until
// the ack, unbind (the marker retired or markerRetired:false{reason}), the binding removed with its
// intents inert, and `C.lifecycle` naming it.

import { receiptOf } from "@openlfcp/client";
import { toBase64url, toHex } from "@openlfcp/core";
import { principalRef } from "@openlfcp/shared-objects";
import { afterEach, describe, expect, it } from "vitest";
import {
  BridgeProcess,
  ControlClient,
  Holds,
  Journal,
  REMOVE_WAIT_MS,
  type RemoveProcess,
  removedLifecycle,
  removeOp,
  resumeBindingOp,
} from "../src/index.js";
import { markerUrl } from "../src/ownership.js";
import { type Bridge, bridge } from "./support/bridge.js";
import { replicaC } from "./support/replica-c.js";

const INSTANCE = "1b2d3f4a-0000-4000-8000-000000000342";
const T0 = Date.parse("2026-12-18T10:00:00Z");
let b: Bridge;
let p: BridgeProcess | undefined;
let now: number;
afterEach(async () => {
  await p?.stop().catch(() => {});
  p = undefined;
  await b?.close();
});

/** The bridge with its marker; `stub` replaces the run process the op unbinds through. */
async function setup(stub?: (proc: BridgeProcess) => RemoveProcess) {
  b = await bridge();
  now = T0;
  b.person.create(b.list.id, "LFCP bridge · do not delete", {
    url: markerUrl(INSTANCE, toHex(b.R)),
    completed: true,
  });
  const proc = new BridgeProcess({
    db: b.db,
    transport: b.t,
    installations: [
      {
        id: "i",
        host: new Proxy(b.host, {
          get(target, key) {
            if (key === "isLive") return () => true;
            const v = Reflect.get(target, key, target);
            return typeof v === "function" ? v.bind(target) : v;
          },
        }),
        receipt: (r, op) => receiptOf(b.storage, r, op),
        access: { accessCheckedNow: () => true, offlineCommitAllowed: () => true },
        me: principalRef(b.root),
        createdBy: b.root,
      },
    ],
    instanceId: INSTANCE,
    writesVerified: () => true,
    stopped: () => false,
    timeZone: "UTC",
    debounceMs: 5,
    maxDelayMs: 20,
    controlEveryMs: 60_000,
  });
  p = proc;
  await proc.start();
  const ref = toBase64url(b.R);
  const c = replicaC(T0, ref);
  const client = (process: RemoveProcess) =>
    new ControlClient({
      db: b.db,
      installation: "i",
      port: c.port,
      lifecycle: () => removedLifecycle(b.db, "i", now),
      ops: {
        "resume-binding": resumeBindingOp({
          db: b.db,
          journal: new Journal(b.db),
          shown: () => "on",
        }),
        remove: removeOp({
          db: b.db,
          journal: new Journal(b.db),
          process: () => process,
          instanceId: INSTANCE,
          published: (r, generation) =>
            (
              (
                c.port.state()?.lifecycle as {
                  bindings?: { binding?: string; generation?: number }[];
                }
              )?.bindings ?? []
            ).some((x) => x.binding === r && x.generation === generation),
          now: () => now,
        }),
      },
      service: () => ({
        instance: INSTANCE,
        kind: "reminders",
        label: "Test Mac",
        platform: "macos",
        app: "0.6.0",
        artifactSliceId: "",
        macos: "15.0",
        cert: { state: "certified", manifestSeq: 0, certTestMode: false },
        capacity: { sections: 1, max: 8, devicesFree: 7 },
      }),
      status: () => ({ state: "running" }),
      now: () => now,
    });
  const cc = client(stub === undefined ? proc : stub(proc));
  const settle = async (step = 1_000) => {
    for (let i = 0; i < 3; i++) {
      await cc.tick();
      await new Promise((r) => setTimeout(r, 0));
      await proc.idle();
      now += step;
    }
  };
  return { proc, c, cc, settle, ref, client };
}

/** The run process with `apply`/`recover` of its transport replaced. */
const faulty =
  (f: {
    apply?: (op: { opKey: string }) => Promise<never>;
    recover?: (k: string) => unknown;
    /** Without the process's lock (a call that never ends must not hold it). */
    unlocked?: true;
  }) =>
  (proc: BridgeProcess): RemoveProcess => ({
    exclusive: (fn) => (f.unlocked ? fn() : proc.exclusive(fn)),
    writesChanged: () => proc.writesChanged(),
    transport: new Proxy(proc.transport, {
      get(target, key) {
        if (key === "apply" && f.apply) return f.apply;
        if (key === "recover" && f.recover) return f.recover;
        const v = Reflect.get(target, key, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }),
  });
const opDetail = () =>
  (b.db.prepare("SELECT detail_json AS d FROM lifecycle_ops").get() as { d: string | null }).d;

const marker = () => b.reminders(b.list.id).filter((r) => r.completed);
const state = () =>
  (b.db.prepare("SELECT state FROM bindings WHERE id = 'b'").get() as { state: string }).state;
/** An effect started and not ended (a crash between its start and its outcome). */
const effecting = () => {
  b.db
    .prepare(
      `INSERT INTO intents (id, binding_id, task_id, installation_id, direction, kind, fields_json,
         basis_json, payload_json, operation_id, state, created_at)
       VALUES ('x1', 'b', 't-x1', 'i', 'to_apple', 'update', '[]', '{}', '{}', 'op', 'effecting', ?)`,
    )
    .run(new Date(T0).toISOString());
};
const intentState = () =>
  (b.db.prepare("SELECT state FROM intents WHERE id = 'x1'").get() as { state: string }).state;

describe("E-034.2: Remove from Reminders (A§6.3, B19)", () => {
  it("an effecting intent: wait, rejected{unresolved_work}; after ack the marker is retired and the intent is inert", async () => {
    const { proc, c, settle, ref } = await setup();
    await proc.idle();
    // The helper stops answering while an effect is in flight: it stays started.
    b.t.setStatus({ state: "unavailable", reason: "helper_crashed" });
    effecting();

    const r1 = c.ask("remove", {}, { generation: 0 });
    await settle();
    // The hold at once; the started effect is waited for, not decided before the deadline.
    expect(new Holds(b.db).has("b", "user_off")).toBe(true);
    expect(c.event(r1)).toMatchObject({ state: "executing" });
    now = T0 + REMOVE_WAIT_MS;
    await settle();
    const ev = c.event(r1) as { state: string; code?: string; detail?: string };
    expect(ev).toMatchObject({ state: "rejected", code: "unresolved_work" });
    expect(JSON.parse(ev.detail ?? "{}")).toMatchObject({ effecting: 1, prepared: 0 });
    expect(state()).toBe("active");
    expect(marker()).toHaveLength(1);

    b.t.setStatus({ state: "ok" });
    await settle();
    const r2 = c.ask("remove", { ack: true }, { generation: 0 });
    await settle();
    await settle();
    expect(c.event(r2)).toMatchObject({ state: "applied" });
    expect((c.event(r2) as { detail?: string }).detail).toBeUndefined();
    expect(state()).toBe("removed");
    // The marker retired (A§6.3 step 3): the fake deletes it.
    expect(marker()).toHaveLength(0);
    // A3: C.lifecycle names X at its generation.
    expect(c.port.state()?.lifecycle).toMatchObject({
      op: "remove",
      bindings: [{ binding: ref, generation: 0 }],
    });

    // Inert: kept, never sent again, not by a recovery either.
    const kept = intentState();
    expect(await b.e.run("x1")).toMatchObject({ kind: "skipped" });
    expect(await b.e.recoverAll()).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ kind: "applied" })]),
    );
    expect(intentState()).toBe(kept);
    expect(await proc.pass("b")).not.toMatchObject({ kind: "applied" });
    // A removed binding takes no new Remove.
    const r3 = c.ask("remove", { ack: true }, { generation: 0 });
    await settle();
    expect(c.event(r3)).not.toMatchObject({ state: "applied" });
  });

  it("the binding stays paused through the wait: resume-binding is rejected while Remove is open", async () => {
    const { proc, c, settle } = await setup();
    await proc.idle();
    b.t.setStatus({ state: "unavailable", reason: "helper_crashed" });
    effecting();
    const r1 = c.ask("remove", {}, { generation: 0 });
    await settle();
    expect(c.event(r1)).toMatchObject({ state: "executing" });
    const on = c.ask("resume-binding", {}, { generation: 0 });
    await settle();
    expect(c.event(on)).toMatchObject({ state: "rejected", code: "not_permitted" });
    expect(new Holds(b.db).has("b", "user_off")).toBe(true);
    now = T0 + REMOVE_WAIT_MS;
    await settle();
    expect(c.event(r1)).toMatchObject({ state: "rejected", code: "unresolved_work" });
  });

  it("the menu's Remove is answered at its outcome: the counts after the wait, the ack goes on", async () => {
    const { proc, cc, settle } = await setup();
    await proc.idle();
    b.t.setStatus({ state: "unavailable", reason: "helper_crashed" });
    effecting();
    let answered = false;
    const out = cc.remove("b", false).finally(() => {
      answered = true;
    });
    await settle();
    // Still waiting for the started effect: no answer yet.
    expect(answered).toBe(false);
    now = T0 + REMOVE_WAIT_MS;
    await settle();
    const r1 = await out;
    expect(r1).toMatchObject({ state: "rejected", code: "unresolved_work" });
    expect(JSON.parse(r1.detail ?? "{}")).toMatchObject({ effecting: 1 });

    b.t.setStatus({ state: "ok" });
    const r2 = cc.remove("b", true);
    for (let i = 0; i < 3; i++) await settle();
    expect(await r2).toEqual({ state: "applied" });
    expect(state()).toBe("removed");
  });

  it("a bootstrapping binding takes the same path; an unknown marker step needs the ack (E19)", async () => {
    const { c, settle, ref } = await setup();
    b.db.prepare("UPDATE bindings SET state = 'bootstrapping' WHERE id = 'b'").run();
    b.db
      .prepare(
        "INSERT INTO bootstrap_ops (binding_id, step, client_id, state) VALUES ('b', 'marker', 'm1', 'unknown_outcome')",
      )
      .run();

    const r1 = c.ask("remove", {}, { generation: 0 });
    await settle();
    const ev = c.event(r1) as { state: string; code?: string; detail?: string };
    expect(ev).toMatchObject({ state: "rejected", code: "unresolved_work" });
    expect(JSON.parse(ev.detail ?? "{}")).toMatchObject({ bootstrap: 1 });

    const r2 = c.ask("remove", { ack: true }, { generation: 0 });
    await settle();
    await settle();
    expect(c.event(r2)).toMatchObject({ state: "applied" });
    expect(state()).toBe("removed");
    expect(c.port.state()?.lifecycle).toMatchObject({ bindings: [{ binding: ref }] });
  });

  it("unbind without the helper's access: applied with markerRetired:false{reason}", async () => {
    const { c, settle, ref } = await setup((proc) => ({
      exclusive: (fn) => proc.exclusive(fn),
      writesChanged: () => proc.writesChanged(),
      // No TCC: the helper's status is not ok.
      transport: new Proxy(proc.transport, {
        get(target, key) {
          if (key === "status") return () => ({ state: "needs_human", reason: "tcc_denied" });
          const v = Reflect.get(target, key, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    }));

    const r1 = c.ask("remove", {}, { generation: 0 });
    await settle();
    await settle();
    const ev = c.event(r1) as { state: string; detail?: string };
    expect(ev.state).toBe("applied");
    expect(JSON.parse(ev.detail ?? "{}")).toEqual({
      markerRetired: false,
      reason: "transport_not_ok",
    });
    expect(state()).toBe("removed");
    // The marker stays when it could not be retired.
    expect(marker()).toHaveLength(1);
    expect(c.port.state()?.lifecycle).toMatchObject({ bindings: [{ binding: ref }] });
  });

  it("a lost retire answer is never resent: its persisted key is recovered, unknown is recorded (B19)", async () => {
    const keys: string[] = [];
    const recovered: string[] = [];
    const { c, settle } = await setup(
      faulty({
        apply: async (op) => {
          keys.push(op.opKey);
          // Recorded as sent before it went out.
          expect(JSON.parse(opDetail() ?? "{}")).toEqual({ sent: op.opKey });
          throw Object.assign(new Error("lost"), { name: "OutcomeUnknownError" });
        },
        recover: async (k) => {
          recovered.push(k);
          return { state: "unknown" };
        },
      }),
    );
    const r1 = c.ask("remove", {}, { generation: 0 });
    for (let i = 0; i < 3; i++) await settle();
    expect(keys).toEqual([`unbind:b:${r1}`]);
    expect(recovered).toEqual(keys);
    const ev = c.event(r1) as { state: string; detail?: string };
    expect(ev.state).toBe("applied");
    expect(JSON.parse(ev.detail ?? "{}")).toEqual({
      markerRetired: false,
      reason: "unknown_outcome",
      opKey: keys[0],
    });
    expect(state()).toBe("removed");
    expect(marker()).toHaveLength(1);
  });

  it("a restart after the retire was sent recovers the same key and sends nothing again", async () => {
    const keys: string[] = [];
    // The first process sends and never hears back (it dies with the call in flight).
    const { c, cc, settle, client, proc } = await setup(
      faulty({
        apply: (op) => {
          keys.push(op.opKey);
          return new Promise<never>(() => {});
        },
        unlocked: true,
      }),
    );
    const r1 = c.ask("remove", {}, { generation: 0 });
    await settle();
    expect(keys).toEqual([`unbind:b:${r1}`]);
    void cc.stop();
    const recovered: string[] = [];
    const next = client(
      faulty({
        apply: async (op) => {
          keys.push(op.opKey);
          throw new Error("resent");
        },
        recover: async (k) => {
          recovered.push(k);
          return { state: "done", result: {} };
        },
      })(proc),
    );
    for (let i = 0; i < 6; i++) {
      await next.tick();
      await new Promise((r) => setTimeout(r, 0));
      now += 1_000;
    }
    expect(keys).toHaveLength(1);
    expect(recovered).toEqual(keys);
    expect(c.event(r1)).toMatchObject({ state: "applied" });
    expect((c.event(r1) as { detail?: string }).detail).toBeUndefined();
    expect(state()).toBe("removed");
  });

  it("the menu's Remove ends once C shows the lifecycle, after the binding is removed", async () => {
    const { c, cc, settle, ref } = await setup();
    const out = cc.remove("b", false);
    await settle();
    await settle();
    expect(await out).toMatchObject({ state: expect.any(String) });
    expect(state()).toBe("removed");
    expect(c.port.state()?.lifecycle).toMatchObject({ bindings: [{ binding: ref }] });
    expect(
      b.db.prepare("SELECT phase, ended_at IS NOT NULL AS ended FROM lifecycle_ops").get(),
    ).toEqual({
      phase: "done",
      ended: 1,
    });
    expect(
      b.db.prepare("SELECT state, ended_at IS NOT NULL AS ended FROM control_exec").get(),
    ).toEqual({ state: "applied", ended: 1 });
  });
});
