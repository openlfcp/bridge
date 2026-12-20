// E-034.2: the op `remove` of a ControlClient over a profile-validating `C` in memory, on the run
// process of a real section replica (offline) and the fake Reminders (A§6.3 «Remove from
// Reminders», B19, E19): the hold, the wait for started effects, rejected{unresolved_work} until
// the ack, unbind (the marker retired or markerRetired:false{reason}), the binding removed with its
// intents inert, and `C.lifecycle` naming it.

import type { ListRef } from "@openlfcp/bridge-reminders";
import { receiptOf } from "@openlfcp/client";
import { toBase64url, toHex } from "@openlfcp/core";
import { principalRef } from "@openlfcp/shared-objects";
import { afterEach, describe, expect, it } from "vitest";
import {
  BINDING_WRITE_MS,
  BridgeProcess,
  ControlClient,
  Holds,
  type InstallationPorts,
  Journal,
  type PreviewSource,
  pairSectionOp,
  previewBindings,
  previewOp,
  REMOVE_WAIT_MS,
  type RemoveProcess,
  removedLifecycle,
  removeOp,
  resumeBindingOp,
  storedPreview,
  type TurnOnGate,
  turnOnOp,
} from "../src/index.js";
import { ConnectionBudget } from "../src/lfcp/budget.js";
import { markerUrl } from "../src/ownership.js";
import { sectionView } from "../src/reconcile/section-view.js";
import { type Bridge, bridge } from "./support/bridge.js";
import { replicaC } from "./support/replica-c.js";

const INSTANCE = "1b2d3f4a-0000-4000-8000-000000000342";
const CERTIFIED: TurnOnGate = { writes: true, state: "certified" };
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
    // "i2": the section's new installation after a reconnect (pair-section, A§4.3), same host.
    installations: ["i", "i2"].map(
      (id): InstallationPorts => ({
        id,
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
      }),
    ),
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
  // The section as preview and Turn on read it (a reconnect after Remove, A§6.3).
  const source: PreviewSource = {
    section: async () => {
      const view = sectionView(b.host, b.R);
      return view === undefined
        ? undefined
        : { view: { ...view, live: true }, title: "Inbox", me: principalRef(b.root) };
    },
    lists: async () => (await b.t.lists()).lists.map((l) => l.title),
  };
  const client = (process: RemoveProcess) =>
    new ControlClient({
      db: b.db,
      installation: "i",
      port: c.port,
      lifecycle: () => removedLifecycle(b.db, "i", now),
      previews: () => previewBindings(b.db, "i", CERTIFIED),
      ops: {
        preview: previewOp({
          db: b.db,
          installation: "i",
          source,
          shown: (r) => c.shown(r).preview,
          now: () => now,
        }),
        "turn-on": turnOnOp({
          db: b.db,
          journal: new Journal(b.db),
          installation: "i",
          source,
          gate: () => CERTIFIED,
          shown: (r) => c.shown(r),
          process: () => proc,
          instanceId: INSTANCE,
          now: () => now,
        }),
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

  it("Remove → reconnect: a new binding at generation + 1, a new installation and list; old intents never run", async () => {
    const { proc, c, cc, settle, ref } = await setup();
    await proc.idle();
    await b.task("Buy milk");
    // X's original pairing (A§4.3): installation "i", recorded and active.
    b.db
      .prepare("INSERT INTO meta (key, value) VALUES ('section.r0', ?)")
      .run(JSON.stringify({ installation: "i", x: toHex(b.R), operation: "op1", ready: true }));
    const pair = pairSectionOp({
      db: b.db,
      installation: "i",
      installations: "/nonexistent",
      budget: new ConnectionBudget(),
      write: async () => {},
      written: () => false,
      published: () => undefined,
      newId: () => "i2",
    });
    const pairing = {
      op: "pair-section",
      binding: ref,
      args: { link: "lfcp://pair" },
      client: { app: "obsidian", protocol: 1 },
      at: new Date(T0).toISOString(),
    } as never;
    // E11: one Principal per section while the binding is on.
    expect(pair.check?.(pairing, undefined)).toEqual({ state: "rejected", code: "not_permitted" });
    // Work of the old binding the person confirms leaving behind.
    b.db
      .prepare(
        `INSERT INTO intents (id, binding_id, task_id, installation_id, direction, kind, fields_json,
           basis_json, payload_json, operation_id, state, created_at)
         VALUES ('x1', 'b', 't-x1', 'i', 'to_apple', 'update', '[]', '{}', '{}', 'op', 'prepared', ?)`,
      )
      .run(new Date(T0).toISOString());
    const removed = c.ask("remove", { ack: true }, { generation: 0 });
    await settle();
    await settle();
    expect(c.event(removed)).toMatchObject({ state: "applied" });
    expect(state()).toBe("removed");
    expect(marker()).toHaveLength(0);

    // Remove ended the original pairing: a new one for X is admitted and takes its slot; the
    // pairing then records X's new installation (A§4.3; the server's flow is not run here).
    expect(pair.check?.(pairing, undefined)).toBeUndefined();
    expect(pair.plan?.(pairing, undefined, "r1")).toEqual([]);
    expect(
      JSON.parse(
        (b.db.prepare("SELECT value FROM meta WHERE key = 'section.r1'").get() as { value: string })
          .value,
      ),
    ).toEqual({ installation: "i2", x: toHex(b.R) });
    b.db
      .prepare(
        "INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES ('i2', 'd2', 'p2', 'r', 'l', ?)",
      )
      .run(new Date(now).toISOString());
    b.db
      .prepare("UPDATE meta SET value = ? WHERE key = 'section.r1'")
      .run(JSON.stringify({ installation: "i2", x: toHex(b.R), operation: "op2", ready: true }));
    // A second pairing for X is not made (E11).
    expect(pair.check?.(pairing, undefined)).toEqual({ state: "rejected", code: "not_permitted" });
    const until = async (ok: () => boolean, what: string) => {
      for (let i = 0; i < 20 && !ok(); i++) {
        now += BINDING_WRITE_MS;
        await cc.tick();
        await new Promise((r) => setTimeout(r, 0));
        await proc.idle();
      }
      if (!ok()) throw new Error(`no ${what}`);
    };

    // The preview names the generation Turn on will give, not 0 (the one the plugin revoked).
    const pv = c.ask("preview");
    await until(() => c.event(pv)?.state === "applied", "preview");
    expect(c.entry()).toMatchObject({ state: "preview", generation: 1, list: "LFCP · Inbox 2" });
    const kept = storedPreview(b.db, toHex(b.R))?.preview;
    const on = c.ask("turn-on", { previewId: kept?.id, planHash: kept?.planHash });
    await until(() => c.event(on)?.state === "applied", "turn-on applied");
    await proc.idle();

    // A new binding: its own id, generation + 1, the new installation, a new list (the old one's
    // marker is retired, B17); C shows it at that generation.
    const fresh = b.db
      .prepare("SELECT * FROM bindings WHERE resource_id = ? AND state <> 'removed'")
      .get(toHex(b.R)) as Record<string, unknown>;
    expect(fresh).toMatchObject({ state: "active", generation: 1, installation_id: "i2" });
    expect(fresh.id).not.toBe("b");
    expect(fresh.target_ref).not.toBe(b.list.id);
    expect(fresh.target_title).toBe("LFCP · Inbox 2");
    expect(c.entry()).toMatchObject({ state: "on", generation: 1, list: "LFCP · Inbox 2" });
    expect(b.db.prepare("SELECT state, generation FROM bindings WHERE id = 'b'").get()).toEqual({
      state: "removed",
      generation: 0,
    });
    expect(c.port.state()?.lifecycle).toMatchObject({
      bindings: [{ binding: ref, generation: 0 }],
    });
    // The new binding's first pass filled the new list; the old list got nothing.
    expect(b.reminders(fresh.target_ref as ListRef).map((r) => r.title)).toContain("Buy milk");
    expect(b.reminders(b.list.id).map((r) => r.title)).not.toContain("Buy milk");

    // Nothing carries over (all keyed by binding_id): the old intent stays the old binding's, and
    // is never executed — not by the new binding's passes, a recovery, or a direct run.
    expect(
      b.db.prepare("SELECT binding_id AS b, state FROM intents WHERE id = 'x1'").get(),
    ).toEqual({ b: "b", state: "prepared" });
    await proc.pass(fresh.id as string);
    expect(await b.e.recoverAll()).toEqual(
      expect.not.arrayContaining([expect.objectContaining({ kind: "applied" })]),
    );
    expect(await b.e.run("x1")).toMatchObject({ kind: "skipped" });
    expect(intentState()).toBe("prepared");
  });
});
