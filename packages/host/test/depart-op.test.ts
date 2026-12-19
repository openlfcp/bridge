// E-035.1: the departure op (Uninstall / Disconnect from Obsidian, A§6.3) over a profile-validating
// `C` in memory, on the run process of a real section replica and the fake Reminders: Remove of
// every section with one confirmation, `C.lifecycle = {op: uninstall}`, «Remove anyway», the
// departure resumed from its lifecycle_ops row, Disconnect retiring the base installation.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { receiptOf } from "@openlfcp/client";
import { toBase64url, toHex } from "@openlfcp/core";
import { principalRef } from "@openlfcp/shared-objects";
import { afterEach, describe, expect, it } from "vitest";
import { AppHost } from "../src/app/serve.js";
import {
  type BridgeDatabase,
  BridgeProcess,
  ControlClient,
  Departure,
  type DepartureEvent,
  type InstallationPorts,
  Journal,
  openBridgeDatabase,
  type PreviewSource,
  previewBindings,
  previewOp,
  REMOVE_WAIT_MS,
  type RemoveProcess,
  removedLifecycle,
  removeOp,
  resumeBindingOp,
  type TurnOnGate,
  turnOnOp,
} from "../src/index.js";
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
async function setup(
  stub?: (proc: BridgeProcess) => RemoveProcess,
  // A restarted host: the same persisted database reopened and the same world, new instances.
  again?: { db: BridgeDatabase; c: ReturnType<typeof replicaC> },
  // The server's side of `C`: a write applied locally that the server answers late.
  server?: { late: boolean },
) {
  if (again === undefined) {
    b = await bridge();
    now = T0;
    b.person.create(b.list.id, "LFCP bridge · do not delete", {
      url: markerUrl(INSTANCE, toHex(b.R)),
      completed: true,
    });
  }
  const db = again?.db ?? b.db;
  const proc = new BridgeProcess({
    db,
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
  const c = again?.c ?? replicaC(T0, ref);
  // `C` unreadable (the plugin away, the server down): its state is not read, nothing is shown.
  const down = { on: false };
  const port = {
    ...c.port,
    state: () => (down.on ? undefined : c.port.state()),
    ...(server === undefined
      ? {}
      : {
          commit: async (...args: Parameters<typeof c.port.commit>) => {
            await c.port.commit(...args);
            await new Promise((r) => setTimeout(r, 100));
            return { kind: "queued" as const };
          },
          settled: async () => ({
            kind: server.late ? ("queued" as const) : ("acknowledged" as const),
          }),
        }),
  };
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
      db: db,
      installation: "i",
      port,
      lifecycle: () => removedLifecycle(db, "i", now),
      previews: () => previewBindings(db, "i", CERTIFIED),
      ops: {
        preview: previewOp({
          db: db,
          installation: "i",
          source,
          shown: (r) => c.shown(r).preview,
          now: () => now,
        }),
        "turn-on": turnOnOp({
          db: db,
          journal: new Journal(db),
          installation: "i",
          source,
          gate: () => CERTIFIED,
          shown: (r) => c.shown(r),
          process: () => proc,
          instanceId: INSTANCE,
          now: () => now,
        }),
        "resume-binding": resumeBindingOp({
          db: db,
          journal: new Journal(db),
          shown: () => "on",
        }),
        remove: removeOp({
          db: db,
          journal: new Journal(db),
          process: () => process,
          instanceId: INSTANCE,
          published: (r, generation) =>
            (
              (
                port.state()?.lifecycle as {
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
  return { proc, c, cc, settle, ref, client, down, db };
}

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

const dep = (
  cc: ControlClient,
  o: {
    published?: (at: string) => boolean;
    db?: BridgeDatabase;
    stop?: () => void;
    remove?: (id: string, ack: boolean) => ReturnType<ControlClient["remove"]>;
  } = {},
) => {
  const told: DepartureEvent[] = [];
  const stops: number[] = [];
  const d = new Departure({
    db: o.db ?? b.db,
    journal: new Journal(o.db ?? b.db),
    remove: o.remove ?? ((id, ack) => cc.remove(id, ack)),
    published:
      o.published ??
      ((at) => {
        const l = cc.lifecycleShown();
        return l?.op === "uninstall" && l.at === at && cc.lifecycleAcked(at);
      }),
    stop: () => {
      o.stop?.();
      stops.push(1);
    },
    now: () => now,
    pollMs: 5,
  });
  d.onDeparture((e) => void told.push(e));
  return { d, told, stops };
};
const row = () =>
  b.db
    .prepare(
      "SELECT op, phase, ended_at AS ended, detail_json AS detail FROM lifecycle_ops WHERE binding_id IS NULL",
    )
    .get() as { op: string; phase: string; ended: string | null; detail: string | null };
/** Ticks `C` and the clock until `done` holds. */
async function until(settle: () => Promise<void>, done: () => boolean) {
  for (let i = 0; i < 60 && !done(); i++) {
    await settle();
    await new Promise((r) => setTimeout(r, 10));
  }
  expect(done()).toBe(true);
}

describe("E-035.1: the departure op (A§6.3)", () => {
  it("Uninstall with the plugin away: Remove of every section, the lifecycle record stays in C", async () => {
    const { proc, c, cc, settle, ref } = await setup();
    await proc.idle();
    const { d, told, stops } = dep(cc);
    expect(d.depart("uninstall", {})).toMatchObject({ state: "removing", op: "uninstall" });
    await until(settle, () => told.at(-1)?.state === "done");
    expect(told.map((e) => e.state)).toEqual(["removing", "lifecycle", "done"]);
    expect(state()).toBe("removed");
    // The record a plugin that opens later revokes by (A§5.3): the op, the sections, the time.
    expect(c.port.state()?.lifecycle).toMatchObject({
      op: "uninstall",
      bindings: [{ binding: ref, generation: 0 }],
    });
    expect(row()).toMatchObject({ op: "uninstall", phase: "done" });
    expect(row().ended).not.toBeNull();
    expect(stops).toHaveLength(1);
    // It stays: another write of C (a later tick) does not take it away.
    await settle();
    expect(c.port.state()?.lifecycle).toMatchObject({ op: "uninstall" });
    await d.stop();
  });

  it("no STOP while the server has not accepted the record, though C already shows it", async () => {
    const server = { late: true };
    const { proc, cc, settle } = await setup(undefined, undefined, server);
    await proc.idle();
    const { d, told, stops } = dep(cc);
    d.depart("uninstall", {});
    await until(settle, () => told.at(-1)?.state === "lifecycle");
    for (let i = 0; i < 5; i++) await settle();
    expect(cc.lifecycleShown()).toMatchObject({ op: "uninstall" });
    expect(stops).toEqual([]);
    expect(row()).toMatchObject({ phase: "lifecycle", ended: null });
    server.late = false;
    await until(settle, () => told.at(-1)?.state === "done");
    expect(stops).toHaveLength(1);
    await d.stop();
  });

  it("names the uninstall in C also with no bindings", async () => {
    await setup();
    b.db.prepare("UPDATE bindings SET state = 'removed'").run();
    const at = new Date(T0).toISOString();
    b.db
      .prepare(
        `INSERT INTO lifecycle_ops (id, op, binding_id, phase, started_at, updated_at)
         VALUES ('d', 'uninstall', NULL, 'lifecycle', ?, ?)`,
      )
      .run(at, at);
    expect(removedLifecycle(b.db, "i", T0)).toEqual({
      op: "uninstall",
      bindings: [],
      at: "2026-12-18T10:00:00Z",
    });
  });

  it("unresolved work of the sections needs one confirmation, summed; nothing starts without it", async () => {
    const { proc, cc, settle } = await setup();
    await proc.idle();
    effecting();
    const { d, told } = dep(cc);
    const r = d.depart("disconnect", {});
    expect(r).toMatchObject({ state: "rejected", code: "unresolved_work" });
    expect(JSON.parse(r.detail ?? "{}")).toMatchObject({ effecting: 1 });
    expect(b.db.prepare("SELECT count(*) AS n FROM lifecycle_ops").get()).toEqual({ n: 0 });
    expect(state()).toBe("active");
    expect(told).toEqual([]);
    // With the ack it goes on (Remove's wait for the started effect ends at its deadline).
    expect(d.depart("disconnect", { ack: true })).toMatchObject({ state: "removing" });
    now = T0 + REMOVE_WAIT_MS;
    await until(settle, () => told.at(-1)?.state === "done");
    expect(state()).toBe("removed");
    await d.stop();
  });

  it("Remove anyway: it stops waiting for C", async () => {
    const { proc, cc, settle } = await setup();
    await proc.idle();
    const { d, told } = dep(cc, { published: () => false });
    d.depart("uninstall", {});
    await until(settle, () => told.at(-1)?.state === "lifecycle");
    expect(row().phase).toBe("lifecycle");
    // The other departure is refused while this one is open; the same one with anyway ends it.
    expect(d.depart("disconnect", {})).toMatchObject({ state: "rejected", code: "not_permitted" });
    expect(d.depart("uninstall", { anyway: true })).toMatchObject({ state: "lifecycle" });
    await until(settle, () => told.at(-1)?.state === "done");
    expect(JSON.parse(row().detail ?? "{}")).toMatchObject({ anyway: true });
    await d.stop();
  });

  it("a host killed mid-departure: a fresh host resumes it from the row and tells the shell", async () => {
    const { proc, c, cc, db: first } = await setup();
    await proc.idle();
    const gone = dep(cc);
    gone.d.depart("uninstall", {});
    // Killed: the instances of the host end (its process is dropped), the database file and the world stay.
    await gone.d.stop();
    await cc.stop();
    expect(row()).toMatchObject({ op: "uninstall", ended: null });
    const reopened = openBridgeDatabase(first.name);
    const home = mkdtempSync(join(tmpdir(), "lfcp-depart-"));
    const events: { type: string; op?: string; state?: string }[] = [];
    let fresh: Awaited<ReturnType<typeof setup>> | undefined;
    let revived: ReturnType<typeof dep> | undefined;
    const host = new AppHost({
      home,
      version: "0.6.0-test",
      pid: 1,
      exit: () => {},
      sections: () => [],
      write: (l) => events.push(JSON.parse(l)),
      log: () => {},
      // The normal startup: new instances over the reopened database; the departure resumes.
      start: async () => {
        fresh = await setup(undefined, { db: reopened, c });
        p = fresh.proc;
        await fresh.proc.idle();
        const r = dep(fresh.cc, { db: reopened });
        revived = r;
        r.d.resume();
        return {
          depart: (op, a) => r.d.depart(op, a),
          onDeparture: (l) => r.d.onDeparture(l),
          stop: async () => {
            await r.d.stop();
            await fresh?.cc.stop();
          },
        };
      },
    });
    await host.begin();
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    const states = () => events.filter((e) => e.type === "departure").map((e) => e.state);
    expect(events.find((e) => e.type === "departure")).toMatchObject({ op: "uninstall" });
    await until(
      () => fresh?.settle() ?? Promise.resolve(),
      () => states().at(-1) === "done",
    );
    expect(
      (reopened.prepare("SELECT state FROM bindings WHERE id = 'b'").get() as { state: string })
        .state,
    ).toBe("removed");
    expect(c.port.state()?.lifecycle).toMatchObject({ op: "uninstall" });
    expect(
      reopened.prepare("SELECT phase FROM lifecycle_ops WHERE binding_id IS NULL").get(),
    ).toEqual({ phase: "done" });
    expect(revived?.stops).toHaveLength(1);
    await revived?.d.stop();
    await fresh?.cc.stop();
    reopened.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("work that came after the admission needs the confirmation: nothing is removed without it", async () => {
    const { proc, cc, settle } = await setup();
    await proc.idle();
    let late = true;
    const { d, told } = dep(cc, {
      remove: (id, ack) => {
        // Work that arrives after the admission, before this section's Remove looks at it.
        if (late) effecting();
        late = false;
        return cc.remove(id, ack);
      },
    });
    expect(d.depart("disconnect", {})).toMatchObject({ state: "removing" });
    now = T0 + REMOVE_WAIT_MS;
    await until(settle, () => told.at(-1)?.state === "unresolved");
    expect(told.at(-1)).toMatchObject({ counts: { effecting: 1 } });
    expect(state()).not.toBe("removed");
    expect(d.depart("disconnect", { ack: true })).toMatchObject({ state: "removing" });
    now += REMOVE_WAIT_MS;
    await until(settle, () => told.at(-1)?.state === "done");
    expect(state()).toBe("removed");
    await d.stop();
  });

  it("Remove anyway does not wait for an unreadable C once the binding is unbound", async () => {
    const { proc, cc, settle, down } = await setup();
    await proc.idle();
    down.on = true;
    const { d, told } = dep(cc, { published: () => false });
    d.depart("uninstall", {});
    await until(settle, () => state() === "removed");
    expect(told.at(-1)?.state).toBe("removing");
    d.depart("uninstall", { anyway: true });
    await until(settle, () => told.at(-1)?.state === "done");
    await d.stop();
  });

  it("an unreadable C does not stall Remove: its deadline and unbind run, anyway ends the wait", async () => {
    const { proc, cc, settle, down } = await setup();
    await proc.idle();
    effecting();
    down.on = true;
    const { d, told } = dep(cc, { published: () => false });
    d.depart("uninstall", { ack: true });
    await settle();
    now = T0 + REMOVE_WAIT_MS;
    await until(settle, () => state() === "removed");
    d.depart("uninstall", { anyway: true });
    await until(settle, () => told.at(-1)?.state === "done");
    await d.stop();
  });

  it("tells each section's outcome: a marker that could not be retired, also after a restart", async () => {
    const { proc, cc, settle } = await setup((pr) => ({
      exclusive: (fn) => pr.exclusive(fn),
      writesChanged: () => pr.writesChanged(),
      // No TCC: the helper's status is not ok, so the marker stays in its list.
      transport: new Proxy(pr.transport, {
        get(target, key) {
          if (key === "status") return () => ({ state: "needs_human", reason: "tcc_denied" });
          const v = Reflect.get(target, key, target);
          return typeof v === "function" ? v.bind(target) : v;
        },
      }),
    }));
    await proc.idle();
    b.db.prepare("UPDATE bindings SET target_title = 'LFCP · Home' WHERE id = 'b'").run();
    // `C` never shows the record: the departure waits in `lifecycle`.
    const first = dep(cc, { published: () => false });
    first.d.depart("uninstall", {});
    await until(settle, () => first.told.at(-1)?.state === "lifecycle");
    const outcome = [
      { binding: "b", listTitle: "LFCP · Home", markerRetired: false, reason: "transport_not_ok" },
    ];
    expect(first.told.at(-1)).toMatchObject({ state: "lifecycle", sections: outcome });
    await first.d.stop();
    // A restarted host (new instance, same database) tells it again before anything is deleted.
    const second = dep(cc, { published: () => true });
    second.d.resume();
    expect(second.told[0]).toMatchObject({ state: "lifecycle", sections: outcome });
    await until(settle, () => second.told.at(-1)?.state === "done");
    expect(second.told.at(-1)).toMatchObject({ state: "done", sections: outcome });
    expect(second.stops).toHaveLength(1);
    await second.d.stop();
    // After done the summary is told again by a restarted host, until the data is deleted.
    const third = dep(cc, { published: () => true });
    third.d.resume();
    expect(third.told).toHaveLength(1);
    expect(third.told[0]).toMatchObject({ state: "done", sections: outcome });
    await third.d.stop();
    // A section removed before the departure is not part of its summary.
    b.db
      .prepare("UPDATE lifecycle_ops SET detail_json = '{\"members\":[]}' WHERE binding_id IS NULL")
      .run();
    const fourth = dep(cc, { published: () => true });
    fourth.d.resume();
    expect(fourth.told[0]).toMatchObject({ state: "done", sections: [] });
    await fourth.d.stop();
    // A restart between the binding's removal and its Remove row's outcome: unknown, not omitted.
    b.db
      .prepare(
        'UPDATE lifecycle_ops SET detail_json = \'{"members":["b"]}\' WHERE binding_id IS NULL',
      )
      .run();
    b.db
      .prepare(
        "UPDATE lifecycle_ops SET phase = 'unbinding', detail_json = NULL WHERE binding_id = 'b' AND op = 'remove'",
      )
      .run();
    const fifth = dep(cc, { published: () => true });
    fifth.d.resume();
    expect(fifth.told[0]).toMatchObject({
      state: "done",
      sections: [
        { binding: "b", listTitle: "LFCP · Home", markerRetired: false, reason: "unknown" },
      ],
    });
    await fifth.d.stop();
  });

  it("a binding no C takes keeps the departure in removing", async () => {
    const { proc, cc, settle } = await setup();
    await proc.idle();
    const { d, told, stops } = dep(cc, {
      remove: async () => ({ state: "rejected", code: "unknown_binding" }),
    });
    d.depart("uninstall", {});
    for (let i = 0; i < 5; i++) await settle();
    expect(told.map((e) => e.state)).toEqual(["removing"]);
    expect(JSON.parse(row().detail ?? "{}")).toMatchObject({ blocked: ["b"] });
    expect(stops).toEqual([]);
    await d.stop();
  });

  it("a cancelled Remove whose row stayed open does not stop the departure", async () => {
    const { proc, cc, settle } = await setup();
    await proc.idle();
    // A request cancelled after its admission, before its first effect (a crash): the row is open.
    b.db
      .prepare(
        `INSERT INTO control_exec (id, kind, op, binding_id, generation, author, state, received_at, ended_at)
         VALUES ('r1', 'request', 'remove', 'b', 0, 'menu', 'cancelled', ?, ?)`,
      )
      .run(new Date(T0).toISOString(), new Date(T0).toISOString());
    b.db
      .prepare(
        `INSERT INTO lifecycle_ops (id, op, binding_id, generation, request_id, phase, started_at, updated_at)
         VALUES ('r1', 'remove', 'b', 0, 'r1', 'waiting', ?, ?)`,
      )
      .run(new Date(T0).toISOString(), new Date(T0).toISOString());
    const { d, told } = dep(cc);
    d.depart("disconnect", { ack: true });
    await until(settle, () => told.at(-1)?.state === "done");
    expect(state()).toBe("removed");
    await d.stop();
  });

  it("uninstall stays open until STOP is written; a failed write is tried again", async () => {
    const { proc, cc, settle } = await setup();
    await proc.idle();
    let fail = true;
    const { d, told, stops } = dep(cc, {
      stop: () => {
        if (fail) throw new Error("disk full");
      },
    });
    d.depart("uninstall", {});
    await until(settle, () => told.at(-1)?.state === "lifecycle");
    for (let i = 0; i < 3; i++) await settle();
    expect(row()).toMatchObject({ phase: "lifecycle", ended: null });
    expect(told.at(-1)?.state).toBe("lifecycle");
    expect(stops).toEqual([]);
    fail = false;
    await until(settle, () => told.at(-1)?.state === "done");
    expect(row().ended).not.toBeNull();
    expect(stops).toHaveLength(1);
    await d.stop();
  });

  it("Disconnect retires the base installation and writes no STOP", async () => {
    const { proc, cc, settle } = await setup();
    await proc.idle();
    b.db
      .prepare(
        "INSERT INTO meta (key, value) VALUES ('connect.base', 'i'), ('connect.base.c', 'x')",
      )
      .run();
    const { d, told, stops } = dep(cc);
    d.depart("disconnect", {});
    await until(settle, () => told.at(-1)?.state === "done");
    expect(
      b.db.prepare("SELECT count(*) AS n FROM meta WHERE key LIKE 'connect.base%'").get(),
    ).toEqual({ n: 0 });
    expect(b.db.prepare("SELECT status FROM installations WHERE id = 'i'").get()).toEqual({
      status: "retired",
    });
    expect(stops).toEqual([]);
    expect(row()).toMatchObject({ op: "disconnect", phase: "done" });
    // A finished Disconnect leaves nothing for a new connection's C to carry.
    expect(removedLifecycle(b.db, "i", now)).toMatchObject({ op: "remove" });
    await d.stop();
  });
});
