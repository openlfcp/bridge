// The bindings of 0.5 at the first start of 0.6 (E-036, A§5.3, E17), L2 on the snapshot of a 0.5
// database (schema version 5): once TCC is granted their markers are retired and the bindings are
// removed; the lists and reminders stay; 0.5's installations are not revoked — a person does that
// in Obsidian.

import { FakePerson, FakeStore, FakeTransport } from "@openlfcp/bridge-reminders/fake";
import { MemoryKV } from "@openlfcp/bridge-reminders/transport";
import { describe, expect, it } from "vitest";
import { type Event, parseCommand } from "../src/app/ipc.js";
import { LegacyUnbind } from "../src/app/legacy-unbind.js";
import { LIST_PREFIX, VERIFY_PREFIX } from "../src/bootstrap.js";
import { MIGRATIONS, migrateTo, openBridgeDatabase, SCHEMA_VERSION } from "../src/db/database.js";
import { Journal } from "../src/db/journal.js";
import { markerUrl } from "../src/ownership.js";
import type { RunningProcess } from "../src/runtime.js";

const ME = "inst-me";
/** The last schema version 0.5 wrote. */
const V05 = 5;

async function snapshot05() {
  const store = new FakeStore();
  const person = new FakePerson(store);
  const transport = new FakeTransport(store);
  await transport.open({
    installationKey: "i1",
    state: new MemoryKV(),
    scope: { listTitlePrefixes: [LIST_PREFIX, VERIFY_PREFIX], listIds: [] },
  });
  const db = openBridgeDatabase(":memory:", { migrations: MIGRATIONS.slice(0, V05) });
  db.prepare(
    "INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES ('i1', '/x', 'p', 'r', 'Mac', '2026-10-01T00:00:00Z')",
  ).run();
  const bind = (id: string, title: string, state: string) => {
    const list = person.createList(title);
    const resource = `lfcp1:${id}`;
    if (state !== "removed")
      person.create(list.id, "LFCP bridge · не удалять", {
        url: markerUrl(ME, resource),
        completed: true,
      });
    person.create(list.id, `task in ${title}`, {});
    db.prepare(
      `INSERT INTO bindings (id, installation_id, resource_id, adapter, transport, target_ref,
         target_title, state, bootstrap_step, created_at)
       VALUES (?, 'i1', ?, 'apple-reminders', 'eventkit', ?, ?, ?, 'done', '2026-10-01T00:00:00Z')`,
    ).run(id, resource, list.id, title, state);
    return list.id;
  };
  bind("b-1", "LFCP · Home", "active");
  bind("b-2", "LFCP · Work", "pending_dry_run");
  bind("b-gone", "LFCP · Old", "removed");
  migrateTo(db, SCHEMA_VERSION);
  return { db, store, person, transport, bind };
}

function rig(x: Awaited<ReturnType<typeof snapshot05>>, o: { stopped?: () => boolean } = {}) {
  const events: Event[] = [];
  const legacy = new LegacyUnbind({
    db: x.db,
    journal: new Journal(x.db),
    instanceId: ME,
    stopped: o.stopped ?? (() => false),
    emit: (e) => events.push(e),
  });
  const process: RunningProcess = {
    stop: async () => {},
    transport: x.transport,
    exclusive: (fn) => fn(),
    writesChanged: async () => {},
  };
  return { legacy, events, process };
}

const bindings = (x: { db: ReturnType<typeof openBridgeDatabase> }) =>
  x.db.prepare("SELECT id, state FROM bindings ORDER BY id").all();
const markers = (x: { store: FakeStore }) =>
  [...x.store.items.values()].filter((i) => i.linkUrl?.startsWith("lfcp://bridge/"));
const titles = (x: { store: FakeStore }) => [...x.store.lists.values()].map((l) => l.title).sort();

describe("0.5's bindings at the first start of 0.6", () => {
  it("the migration records exactly the live bindings of 0.5; a fresh database records nothing", async () => {
    const x = await snapshot05();
    expect(x.db.prepare("SELECT value FROM meta WHERE key = 'legacy05.unbind'").get()).toEqual({
      value: '{"state":"pending","bindings":["b-1","b-2"]}',
    });
    const fresh = openBridgeDatabase(":memory:");
    expect(fresh.prepare("SELECT value FROM meta WHERE key = 'legacy05.unbind'").get()).toBe(
      undefined,
    );
  });

  it("a 0.5 database with only removed bindings still gets the notice after TCC", async () => {
    const x = await snapshot05();
    const y = openBridgeDatabase(":memory:", { migrations: MIGRATIONS.slice(0, V05) });
    y.prepare(
      "INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES ('i1', '/x', 'p', 'r', 'Mac', '2026-10-01T00:00:00Z')",
    ).run();
    y.prepare(
      `INSERT INTO bindings (id, installation_id, resource_id, adapter, transport, target_ref,
         target_title, state, bootstrap_step, created_at)
       VALUES ('b-gone', 'i1', 'lfcp1:g', 'apple-reminders', 'eventkit', 'l', 'LFCP · Old', 'removed', 'done', '2026-10-01T00:00:00Z')`,
    ).run();
    migrateTo(y, SCHEMA_VERSION);
    expect(y.prepare("SELECT value FROM meta WHERE key = 'legacy05.unbind'").get()).toEqual({
      value: '{"state":"pending","bindings":[]}',
    });
    const events: Event[] = [];
    const legacy = new LegacyUnbind({
      db: y,
      journal: new Journal(y),
      instanceId: ME,
      stopped: () => false,
      emit: (e) => events.push(e),
    });
    await legacy.tick(rig(x).process);
    expect(events).toEqual([{ type: "legacy05", lists: 0 }]);
  });

  it("after TCC: markers retired, bindings removed, lists and reminders stay, installations untouched", async () => {
    const x = await snapshot05();
    const { legacy, events, process } = rig(x);
    const installations = x.db.prepare("SELECT * FROM installations").all();
    const items = x.store.items.size;
    const lists = titles(x);
    expect(markers(x)).toHaveLength(2);

    await legacy.tick(process);

    expect(markers(x)).toHaveLength(0);
    expect(bindings(x)).toEqual([
      { id: "b-1", state: "removed" },
      { id: "b-2", state: "removed" },
      { id: "b-gone", state: "removed" },
    ]);
    expect(titles(x)).toEqual(lists);
    expect(x.store.items.size).toBe(items - 2);
    expect([...x.store.items.values()].filter((i) => i.title.startsWith("task in "))).toHaveLength(
      3,
    );
    // No revoke: the installations are as 0.5 left them, active, with no approval of any kind.
    expect(x.db.prepare("SELECT * FROM installations").all()).toEqual(installations);
    expect(x.db.prepare("SELECT status FROM installations").all()).toEqual([{ status: "active" }]);
    expect(events).toEqual([{ type: "legacy05", lists: 2 }]);

    // Done once: nothing more happens, a restart shows the notice again until it is seen.
    await legacy.tick(process);
    expect(events).toHaveLength(1);
    legacy.resume();
    expect(events).toHaveLength(2);
    legacy.seen();
    expect(legacy.state).toBe("done");
    legacy.resume();
    expect(events).toHaveLength(2);
  });

  it("a binding of 0.6 made meanwhile is never unbound", async () => {
    const x = await snapshot05();
    x.bind("b-new", "LFCP · New", "active");
    const { legacy, process } = rig(x);
    await legacy.tick(process);
    expect(bindings(x).find((b) => (b as { id: string }).id === "b-new")).toEqual({
      id: "b-new",
      state: "active",
    });
    expect(markers(x)).toHaveLength(1);
  });

  it("nothing happens without TCC; under STOP the unbind waits for the next tick", async () => {
    const x = await snapshot05();
    let stop = true;
    const { legacy, events, process } = rig(x, { stopped: () => stop });
    x.transport.setStatus({ state: "needs_human", reason: "tcc_denied" });
    await legacy.tick(process);
    x.transport.setStatus({ state: "ok" });
    await legacy.tick(process);
    expect(legacy.state).toBe("pending");
    expect(markers(x)).toHaveLength(2);
    expect(events).toEqual([]);
    stop = false;
    await legacy.tick(process);
    expect(legacy.state).toBe("notice");
    expect(markers(x)).toHaveLength(0);
    expect(events).toEqual([{ type: "legacy05", lists: 2 }]);
  });

  it("legacyNoticeSeen is a command of the shell", () => {
    expect(parseCommand('{"v":1,"id":"1","cmd":"legacyNoticeSeen"}')).toEqual({
      ok: true,
      envelope: { id: "1", command: { cmd: "legacyNoticeSeen" } },
    });
  });
});
