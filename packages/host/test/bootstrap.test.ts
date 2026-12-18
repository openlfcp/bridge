// Bootstrap and ownership (D-010 r4 §6.5, B16, B17) on the fake transport of the adapter.

import {
  FakePerson,
  FakeStore,
  FakeTransport,
  type FakeTransportOptions,
} from "@openlfcp/bridge-reminders/fake";
import { type ListRef, MemoryKV } from "@openlfcp/bridge-reminders/transport";
import { beforeEach, describe, expect, it } from "vitest";
import { Bootstrap, LIST_PREFIX, VERIFY_PREFIX } from "../src/bootstrap.js";
import { freeListName } from "../src/control/preview.js";
import { Runs } from "../src/executor/safe-mode.js";
import { Holds, Journal, openBridgeDatabase } from "../src/index.js";
import { markerUrl, OwnershipGuard, parseMarker } from "../src/ownership.js";

const ME = "inst-me";
const R = "lfcp1:resource-A";

async function rig(opts: FakeTransportOptions = {}) {
  const db = openBridgeDatabase(":memory:");
  db.prepare(
    "INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES ('i1', '/x', 'p', 'r', 'Mac', '2026-11-10T00:00:00Z')",
  ).run();
  const store = new FakeStore();
  const person = new FakePerson(store);
  const transport = new FakeTransport(store, opts);
  await transport.open({
    installationKey: "i1",
    state: new MemoryKV(),
    scope: { listTitlePrefixes: [LIST_PREFIX, VERIFY_PREFIX], listIds: [] },
  });
  let stopped = false;
  const journal = new Journal(db);
  const holds = new Holds(db);
  const boot = new Bootstrap({ db, journal, transport, instanceId: ME, stopped: () => stopped });
  return {
    db,
    store,
    person,
    transport,
    journal,
    holds,
    boot,
    stop: (v: boolean) => (stopped = v),
  };
}

const bindReq = { installationId: "i1", resourceId: R, section: "Work" };
const binding = (db: ReturnType<typeof openBridgeDatabase>, id: string) =>
  db.prepare("SELECT * FROM bindings WHERE id = ?").get(id) as Record<string, unknown>;
const listsTitled = (store: FakeStore, title: string) =>
  [...store.lists.values()].filter((l) => l.title === title);

describe("markers", () => {
  it("round-trip instance and resource", () => {
    const url = markerUrl("inst 1", "lfcp1:a#section:b");
    expect(url.startsWith("lfcp://bridge/")).toBe(true);
    expect(parseMarker(url)).toEqual({ instance: "inst 1", resource: "lfcp1:a#section:b" });
    expect(parseMarker("lfcp://task/x")).toBeUndefined();
  });
});

describe("bind", () => {
  it("creates a new list and the marker, then waits for a dry run", async () => {
    const { db, store, boot } = await rig();
    const r = await boot.bind(bindReq);
    expect(r).toMatchObject({ state: "pending_dry_run", title: "LFCP · Work" });
    if (r.state !== "pending_dry_run") return;
    const b = binding(db, r.bindingId);
    expect(b).toMatchObject({
      state: "pending_dry_run",
      bootstrap_step: "done",
      target_ref: r.list,
      verification: 0,
    });
    const marker = [...store.items.values()].find((i) => i.linkUrl === markerUrl(ME, R));
    expect(marker).toMatchObject({ completed: true, list: r.list });
    expect(JSON.parse(String(b.marker_ref))).toMatchObject({ id: marker?.id });
    expect(db.prepare("SELECT step, state FROM bootstrap_ops ORDER BY step").all()).toEqual([
      { step: "list", state: "done" },
      { step: "marker", state: "done" },
    ]);
  });

  it("never adopts an existing list by title: list_exists, nothing written (B17)", async () => {
    const { db, store, person, boot } = await rig();
    person.createList("LFCP · Work");
    const before = store.items.size;
    const r = await boot.bind(bindReq);
    expect(r).toMatchObject({ state: "refused", reason: "list_exists" });
    expect(binding(db, r.bindingId as string).state).toBe("removed");
    expect(listsTitled(store, "LFCP · Work")).toHaveLength(1);
    expect(store.items.size).toBe(before);
  });

  it("refuses when another bridge's marker for the section exists anywhere", async () => {
    const { store, person, boot } = await rig();
    const other = person.createList("LFCP · Work (old Mac)");
    person.create(other.id, "LFCP bridge · не удалять", {
      url: markerUrl("inst-other", R),
      completed: true,
    });
    const r = await boot.bind(bindReq);
    expect(r).toMatchObject({ state: "refused", reason: "foreign_bridge" });
    expect(listsTitled(store, "LFCP · Work")).toHaveLength(0);
  });

  it("refuses under STOP, without TCC access, and on an incomplete listing", async () => {
    const a = await rig();
    a.stop(true);
    expect(await a.boot.bind(bindReq)).toMatchObject({ state: "refused", reason: "stop" });
    const b = await rig();
    b.transport.setStatus({ state: "needs_human", reason: "tcc_denied" });
    expect(await b.boot.bind(bindReq)).toMatchObject({ state: "refused", reason: "transport" });
    const c = await rig();
    c.transport.faults.incompleteReads = true;
    expect(await c.boot.bind(bindReq)).toMatchObject({ state: "refused", reason: "incomplete" });
    for (const x of [a, b, c]) expect(x.store.lists.size).toBe(1); // only the default list
  });

  it("a foreign marker that appears after the list stops the marker step (checked before every effect)", async () => {
    const { store, person, transport, boot } = await rig();
    const original = transport.createList.bind(transport);
    transport.createList = async (op) => {
      const l = await original(op);
      const other = person.createList("Elsewhere");
      person.create(other.id, "marker", { url: markerUrl("inst-other", R), completed: true });
      return l;
    };
    const r = await boot.bind(bindReq);
    expect(r).toMatchObject({ state: "refused", reason: "foreign_bridge" });
    expect([...store.items.values()].some((i) => i.linkUrl === markerUrl(ME, R))).toBe(false);
  });

  it("an installation that is not active refuses the bootstrap", async () => {
    const { db, store, boot } = await rig();
    db.prepare("UPDATE installations SET status = 'frozen'").run();
    expect(await boot.bind(bindReq)).toMatchObject({ state: "refused" });
    expect(listsTitled(store, "LFCP · Work")).toHaveLength(0);
  });

  it("a verification binding gets an 'LFCP Verify · …' list", async () => {
    const { db, boot } = await rig();
    const r = await boot.bind({ ...bindReq, verification: true });
    expect(r).toMatchObject({ state: "pending_dry_run", title: "LFCP Verify · Work" });
    expect(binding(db, (r as { bindingId: string }).bindingId).verification).toBe(1);
  });

  it("creates the list under an explicit free name from the preview (A§6.1)", async () => {
    const { db, store, person, boot } = await rig();
    person.createList("LFCP · Work");
    const existing = [...store.lists.values()].map((l) => l.title);
    const listName = freeListName("Work", existing);
    expect(listName).toBe("LFCP · Work 2");
    const r = await boot.bind({ ...bindReq, listName });
    expect(r).toMatchObject({ state: "pending_dry_run", title: "LFCP · Work 2" });
    if (r.state !== "pending_dry_run") return;
    expect(binding(db, r.bindingId)).toMatchObject({
      target_title: "LFCP · Work 2",
      target_ref: r.list,
    });
    expect(listsTitled(store, "LFCP · Work")).toHaveLength(1);
    expect(listsTitled(store, "LFCP · Work 2")).toHaveLength(1);
  });

  it("accepts the free name the preview picks for a blank section title", async () => {
    const { boot } = await rig();
    const listName = freeListName("   ", []);
    expect(await boot.bind({ ...bindReq, section: "   ", listName })).toMatchObject({
      state: "pending_dry_run",
      title: "LFCP · Untitled",
    });
  });

  it("an explicit name outside the bridge's prefix is refused before anything is written", async () => {
    const { db, store, boot } = await rig();
    const lists = store.lists.size;
    for (const listName of ["Groceries", "LFCP · ", "LFCP Verify · Work"]) {
      expect(await boot.bind({ ...bindReq, listName })).toMatchObject({
        state: "refused",
        reason: "forbidden_list",
      });
    }
    expect(
      await boot.bind({ ...bindReq, verification: true, listName: "LFCP · Work" }),
    ).toMatchObject({ state: "refused", reason: "forbidden_list" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM bindings").get()).toEqual({ n: 0 });
    expect(store.lists.size).toBe(lists);
  });

  it("an explicit name that is taken is still never adopted (B17)", async () => {
    const { person, boot } = await rig();
    person.createList("LFCP · Work 2");
    expect(await boot.bind({ ...bindReq, listName: "LFCP · Work 2" })).toMatchObject({
      state: "refused",
      reason: "list_exists",
    });
  });

  it("a second bind of the same section is refused (already bound)", async () => {
    const { boot } = await rig();
    await boot.bind(bindReq);
    expect(await boot.bind(bindReq)).toMatchObject({ state: "refused", reason: "already_bound" });
  });
});

describe("unknown outcomes (B17, review PR 6 r2: never bypassed automatically)", () => {
  it("lost createList answer → unknown_outcome; a title match assigns nothing; the person picks by id", async () => {
    const { db, store, person, transport, boot } = await rig();
    transport.faults.loseNextResponse = 1;
    const r = await boot.bind(bindReq);
    expect(r).toMatchObject({ state: "unknown_outcome", step: "list" });
    if (r.state !== "unknown_outcome") return;
    expect(binding(db, r.bindingId)).toMatchObject({
      target_ref: null,
      marker_ref: null,
      state: "bootstrapping",
    });
    expect([...store.items.values()].some((i) => i.linkUrl?.startsWith("lfcp://bridge/"))).toBe(
      false,
    );
    // Meanwhile the person makes a list with the same title: two candidates, none assigned.
    const theirs = person.createList("LFCP · Work");
    const again = await boot.resume(r.bindingId);
    expect(again).toMatchObject({ state: "unknown_outcome", step: "list" });
    expect(again.state === "unknown_outcome" ? again.candidates : []).toHaveLength(2);
    // The person knows which one the bridge created.
    const created = listsTitled(store, "LFCP · Work").find((l) => l.id !== theirs.id);
    const done = await boot.resolveList(r.bindingId, created?.id as string);
    expect(done).toMatchObject({ state: "pending_dry_run", list: created?.id });
  });

  it("'none' while a list with the title exists is refused; after renaming, a new attempt with a new key", async () => {
    const { store, person, transport, boot } = await rig();
    transport.faults.loseNextResponse = 1;
    const r = await boot.bind(bindReq);
    const id = (r as { bindingId: string }).bindingId;
    expect(await boot.resolveList(id, "none")).toMatchObject({
      state: "refused",
      reason: "list_exists",
    });
    const leftover = listsTitled(store, "LFCP · Work")[0];
    person.renameList(leftover?.id as ListRef, "Old work");
    const done = await boot.resolveList(id, "none");
    expect(done).toMatchObject({ state: "pending_dry_run" });
    expect(listsTitled(store, "LFCP · Work")).toHaveLength(1);
  });

  it("lost marker answer: unknown stays unknown even when the marker is visible; a person decides (B19)", async () => {
    const { db, transport, boot } = await rig();
    // Two writes: createList (kept), marker_create (written, answer lost, recover says unknown).
    const original = transport.apply.bind(transport);
    let first = true;
    transport.apply = async (op) => {
      if (op.kind === "marker_create" && first) {
        first = false;
        transport.faults.loseNextResponse = 1;
      }
      return original(op);
    };
    transport.recover = async () => ({ state: "unknown" }) as never;
    const r = await boot.bind(bindReq);
    expect(r).toMatchObject({ state: "unknown_outcome", step: "marker" });
    const id = (r as { bindingId: string }).bindingId;
    expect(binding(db, id).marker_ref).toBeNull();
    // The visible marker is evidence for the person, not a result.
    const evidence = r.state === "unknown_outcome" ? (r.markers ?? []) : [];
    expect(evidence).toHaveLength(1);
    expect(await boot.resume(id)).toMatchObject({ state: "unknown_outcome", step: "marker" });
    // "none" while the marker exists would make a second one: refused.
    expect(await boot.resolveMarker(id, "none")).toMatchObject({
      state: "refused",
      reason: "marker_exists",
    });
    const done = await boot.resolveMarker(id, evidence[0]?.ref.id as string);
    expect(done).toMatchObject({ state: "pending_dry_run" });
    expect(binding(db, id).marker_ref).not.toBeNull();
  });

  it("lost marker answer, nothing written: 'none' makes a new attempt with a new key", async () => {
    const { db, store, transport, boot } = await rig();
    const original = transport.apply.bind(transport);
    let first = true;
    transport.apply = async (op) => {
      if (op.kind === "marker_create" && first) {
        first = false;
        throw new Error("connection lost");
      }
      return original(op);
    };
    const recover = transport.recover.bind(transport);
    transport.recover = async (k) =>
      k.endsWith(":marker:1") ? ({ state: "unknown" } as never) : recover(k);
    const r = await boot.bind(bindReq);
    expect(r).toMatchObject({ state: "unknown_outcome", step: "marker", markers: [] });
    const id = (r as { bindingId: string }).bindingId;
    expect(await boot.resolveMarker(id, "none")).toMatchObject({ state: "pending_dry_run" });
    const op = db
      .prepare("SELECT client_id FROM bootstrap_ops WHERE binding_id = ? AND step = 'marker'")
      .get(id) as { client_id: string };
    expect(op.client_id).toMatch(/:marker:2$/);
    expect([...store.items.values()].filter((i) => i.linkUrl === markerUrl(ME, R))).toHaveLength(1);
  });

  it("a new attempt replaces the unknown op atomically: a crash in between keeps the old row (review PR 9 P2-5)", async () => {
    const { db, store, person, transport, boot } = await rig();
    transport.faults.loseNextResponse = 1;
    transport.recover = async () => ({ state: "unknown" }) as never;
    const r = await boot.bind(bindReq);
    const id = (r as { bindingId: string }).bindingId;
    person.renameList(listsTitled(store, "LFCP · Work")[0]?.id as ListRef, "Old work");
    const row = () =>
      db
        .prepare(
          "SELECT client_id, state FROM bootstrap_ops WHERE binding_id = ? AND step = 'list'",
        )
        .get(id);
    const before = row();
    expect(before).toMatchObject({ state: "unknown_outcome" });
    // A crash inside the switch: after the old row is gone or the new one is in, before the end.
    db.exec(`CREATE TRIGGER crash_ops BEFORE INSERT ON bootstrap_ops BEGIN SELECT RAISE(ABORT, 'crash'); END;
             CREATE TRIGGER crash_step BEFORE UPDATE OF bootstrap_step ON bindings BEGIN SELECT RAISE(ABORT, 'crash'); END;`);
    await expect(boot.resolveList(id, "none")).rejects.toThrow("crash");
    expect(row()).toEqual(before);
    db.exec("DROP TRIGGER crash_ops; DROP TRIGGER crash_step;");
    // After the crash the person's decision still works, with a new key.
    expect(await boot.resolveList(id, "none")).toMatchObject({ state: "pending_dry_run" });
    expect((row() as { client_id: string }).client_id).toMatch(/:list:2$/);
  });

  it("the same holds for a new marker attempt", async () => {
    const { db, transport, boot } = await rig();
    const original = transport.apply.bind(transport);
    transport.apply = async (op) => {
      if (op.kind === "marker_create" && op.opKey.endsWith(":marker:1"))
        throw new Error("connection lost");
      return original(op);
    };
    const recover = transport.recover.bind(transport);
    transport.recover = async (k) =>
      k.endsWith(":marker:1") ? ({ state: "unknown" } as never) : recover(k);
    const id = ((await boot.bind(bindReq)) as { bindingId: string }).bindingId;
    const row = () =>
      db
        .prepare(
          "SELECT client_id, state FROM bootstrap_ops WHERE binding_id = ? AND step = 'marker'",
        )
        .get(id);
    const before = row();
    expect(before).toMatchObject({ state: "unknown_outcome" });
    db.exec(
      "CREATE TRIGGER crash_ops BEFORE INSERT ON bootstrap_ops BEGIN SELECT RAISE(ABORT, 'crash'); END;",
    );
    await expect(boot.resolveMarker(id, "none")).rejects.toThrow("crash");
    expect(row()).toEqual(before);
    db.exec("DROP TRIGGER crash_ops;");
    expect(await boot.resolveMarker(id, "none")).toMatchObject({ state: "pending_dry_run" });
    expect((row() as { client_id: string }).client_id).toMatch(/:marker:2$/);
  });

  it("resolveList refuses when the outcome is not unknown", async () => {
    const { boot } = await rig();
    const r = await boot.bind(bindReq);
    expect(await boot.resolveList((r as { bindingId: string }).bindingId, "none")).toMatchObject({
      reason: "not_unknown",
    });
  });
});

describe("permits() of PR 7 (review r3 P2-4, the strict reading)", () => {
  const safeMode = (db: ReturnType<typeof openBridgeDatabase>) => {
    const runs = new Runs(db);
    for (let i = 0; i < 3; i++) runs.start();
    expect(runs.safeMode()).toBeDefined();
  };

  it("Safe Mode stops the bootstrap", async () => {
    const { db, store, boot } = await rig();
    safeMode(db);
    expect(await boot.bind(bindReq)).toMatchObject({
      state: "refused",
      detail: expect.stringContaining("safe_mode"),
    });
    expect(listsTitled(store, "LFCP · Work")).toHaveLength(0);
  });

  it("unbind: STOP and Safe Mode refuse it; the binding and its marker stay", async () => {
    const x = await rig();
    const id = ((await x.boot.bind(bindReq)) as { bindingId: string }).bindingId;
    x.stop(true);
    expect(await x.boot.unbind(id)).toMatchObject({ retired: false, refused: ["stopped"] });
    expect(binding(x.db, id).state).toBe("pending_dry_run");
    x.stop(false);
    safeMode(x.db);
    expect(await x.boot.unbind(id)).toMatchObject({ retired: false, refused: ["safe_mode"] });
    expect([...x.store.items.values()].some((i) => i.linkUrl === markerUrl(ME, R))).toBe(true);
  });

  it("unbind ignores holds; without TCC it removes the binding but leaves the marker", async () => {
    const x = await rig();
    const id = ((await x.boot.bind(bindReq)) as { bindingId: string }).bindingId;
    x.holds.set(id, "ownership_lost");
    x.transport.setStatus({ state: "needs_human", reason: "tcc_denied" });
    expect(await x.boot.unbind(id)).toMatchObject({
      retired: false,
      denied: expect.arrayContaining(["transport_not_ok"]),
    });
    expect(binding(x.db, id).state).toBe("removed");
    expect([...x.store.items.values()].some((i) => i.linkUrl === markerUrl(ME, R))).toBe(true);
  });
});

describe("unbind", () => {
  it("a refused marker_retire is a partial unbind with its reason (review PR 9 r2 P2-1)", async () => {
    const { db, store, transport, boot } = await rig();
    const id = ((await boot.bind(bindReq)) as { bindingId: string }).bindingId;
    const modes: string[] = [];
    (transport as unknown as { setWriteMode: (m: string) => Promise<void> }).setWriteMode = async (
      m,
    ) => {
      modes.push(m);
    };
    transport.apply = async (op) => ({
      ok: false,
      opKey: op.opKey,
      code: "writes_disabled",
      retryable: false,
      message: "closed",
    });
    expect(await boot.unbind(id)).toEqual({ retired: false, failed: "writes_disabled" });
    expect(modes).toEqual(["bootstrap"]);
    expect(binding(db, id).state).toBe("removed");
    expect([...store.items.values()].some((i) => i.linkUrl === markerUrl(ME, R))).toBe(true);
  });

  it("retires only this bridge's marker; the list stays", async () => {
    const { db, store, boot } = await rig();
    const r = await boot.bind(bindReq);
    const id = (r as { bindingId: string }).bindingId;
    expect(await boot.unbind(id)).toEqual({ retired: true });
    expect(binding(db, id).state).toBe("removed");
    expect([...store.items.values()].some((i) => i.linkUrl === markerUrl(ME, R))).toBe(false);
    expect(listsTitled(store, "LFCP · Work")).toHaveLength(1);
  });
});

describe("ownership check (start, wake, every full pass)", () => {
  let x: Awaited<ReturnType<typeof rig>>;
  let id: string;
  let guard: OwnershipGuard;
  beforeEach(async () => {
    x = await rig();
    id = ((await x.boot.bind(bindReq)) as { bindingId: string }).bindingId;
    guard = new OwnershipGuard(x.db, x.holds, x.journal, x.transport, ME);
  });

  it("own marker, none foreign: checked; reset on wake", async () => {
    expect((await guard.checkAll()).get(id)).toEqual({ state: "ok" });
    expect(guard.isChecked(id)).toBe(true);
    guard.reset();
    expect(guard.isChecked(id)).toBe(false);
  });

  it("a foreign marker sets foreign_bridge; it lifts when that marker is gone", async () => {
    const other = x.person.createList("Elsewhere");
    const m = x.person.create(other.id, "marker", {
      url: markerUrl("inst-other", R),
      completed: true,
    });
    expect((await guard.checkAll()).get(id)).toMatchObject({ state: "foreign" });
    expect(x.holds.has(id, "foreign_bridge")).toBe(true);
    expect(guard.isChecked(id)).toBe(false);
    x.person.delete(m.ref);
    await guard.checkAll();
    expect(x.holds.has(id, "foreign_bridge")).toBe(false);
    expect(guard.isChecked(id)).toBe(true);
  });

  it("own marker gone: ownership_lost, never lifted or re-created automatically", async () => {
    const own = [...x.store.items.values()].find((i) => i.linkUrl === markerUrl(ME, R));
    x.person.delete({ id: own?.id as string });
    expect((await guard.checkAll()).get(id)).toEqual({ state: "lost" });
    expect(x.holds.has(id, "ownership_lost")).toBe(true);
    await guard.checkAll();
    expect(x.holds.has(id, "ownership_lost")).toBe(true);
    expect([...x.store.items.values()].some((i) => i.linkUrl === markerUrl(ME, R))).toBe(false);
    expect(guard.isChecked(id)).toBe(false);
  });

  it("an incomplete search checks nothing and sets nothing", async () => {
    x.transport.faults.incompleteReads = true;
    expect((await guard.checkAll()).get(id)).toEqual({ state: "incomplete" });
    expect(x.holds.of(id)).toEqual([]);
    expect(guard.isChecked(id)).toBe(false);
  });
});
