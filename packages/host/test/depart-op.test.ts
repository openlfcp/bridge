// E-035.1: the departure op (Uninstall / Disconnect from Obsidian, A§6.3) over a profile-validating
// `C` in memory, on the run process of a real section replica and the fake Reminders: Remove of
// every section with one confirmation, `C.lifecycle = {op: uninstall}`, «Remove anyway», the
// departure resumed from its lifecycle_ops row, Disconnect retiring the base installation.

import { receiptOf } from "@openlfcp/client";
import { toBase64url, toHex } from "@openlfcp/core";
import { principalRef } from "@openlfcp/shared-objects";
import { afterEach, describe, expect, it } from "vitest";
import {
  BridgeProcess,
  ControlClient,
  Departure,
  type DepartureEvent,
  type InstallationPorts,
  Journal,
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

const dep = (cc: ControlClient, o: { published?: (at: string) => boolean } = {}) => {
  const told: DepartureEvent[] = [];
  const stops: number[] = [];
  const d = new Departure({
    db: b.db,
    journal: new Journal(b.db),
    remove: (id, ack) => cc.remove(id, ack),
    published:
      o.published ??
      ((at) => {
        const l = cc.lifecycleShown();
        return l?.op === "uninstall" && l.at === at;
      }),
    stop: () => void stops.push(1),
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

  it("a host killed mid-departure resumes it from its row and tells the shell", async () => {
    const { proc, c, cc, settle } = await setup();
    await proc.idle();
    const first = dep(cc);
    first.d.depart("uninstall", {});
    // Killed: its driver ends, the row stays open.
    void first.d.stop();
    expect(row()).toMatchObject({ op: "uninstall", ended: null });
    const second = dep(cc);
    second.d.resume();
    expect(second.told[0]).toMatchObject({ op: "uninstall" });
    expect(["removing", "lifecycle"]).toContain(second.told[0]?.state);
    await until(settle, () => second.told.at(-1)?.state === "done");
    expect(state()).toBe("removed");
    expect(c.port.state()?.lifecycle).toMatchObject({ op: "uninstall" });
    expect(row().phase).toBe("done");
    await second.d.stop();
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
