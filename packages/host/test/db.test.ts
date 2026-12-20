// bridge.sqlite (D-010 §3): migrations up from nothing and from the previous
// version, down, a failing migration, a newer schema; the constraints of the
// schema; holds as a set; the journal; STOP.

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { certificationTest, setCertificationTest } from "../src/db/instance-flags.js";
import {
  type BridgeDatabase,
  Holds,
  Journal,
  MIGRATIONS,
  type Migration,
  migrateTo,
  openBridgeDatabase,
  resume,
  SCHEMA_VERSION,
  SchemaTooNewError,
  schemaVersion,
  stop,
  stopState,
} from "../src/index.js";

let dir: string;
const open: BridgeDatabase[] = [];
const db = (options?: Parameters<typeof openBridgeDatabase>[1], name = "bridge.sqlite") => {
  const d = openBridgeDatabase(join(dir, name), options);
  open.push(d);
  return d;
};
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lfcp-bridge-db-"));
});
afterEach(() => {
  for (const d of open.splice(0)) if (d.open) d.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The schema objects, without SQLite's own (sqlite_sequence, autoindexes). */
const schema = (d: BridgeDatabase) =>
  (
    d
      .prepare(
        "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name",
      )
      .all() as { type: string; name: string; sql: string }[]
  ).map((r) => `${r.type} ${r.name}: ${r.sql.replace(/\s+/g, " ")}`);
const tables = (d: BridgeDatabase) =>
  (
    d
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      )
      .all() as { name: string }[]
  ).map((r) => r.name);

const V1_TABLES = ["binding_holds", "bindings", "installations", "journal", "meta", "runs"];
const V2_TABLES = [
  "apple_personal",
  "bases",
  "bootstrap_ops",
  "conflicts",
  "intents",
  "links",
  "migrations",
  "transport_state",
];
const LATER_TABLES = [
  "migration_details",
  "intent_resolutions",
  "acceptances",
  "authorizations",
  "decisions",
  "ignored_imports",
  "decision_items",
  "artifact_manifest",
  "certification_manifest",
  "control_exec",
  "needs_attention",
  "try_again",
  "lifecycle_ops",
  "instance_flags",
];

const now = "2026-11-10T00:00:00.000Z";
function seedV1(d: BridgeDatabase) {
  d.prepare(
    "INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES ('i1', 'installations/i1', 'p', 'r', 'Reminders bridge', ?)",
  ).run(now);
  d.prepare(
    "INSERT INTO bindings (id, installation_id, resource_id, adapter, transport, state, created_at) VALUES ('b1', 'i1', 'R1', 'apple-reminders', 'eventkit', 'bootstrapping', ?)",
  ).run(now);
  new Holds(d).set("b1", "ownership_lost", { why: "no marker" });
  // The journal as the schema version has it (version 3 changes its columns).
  if (schemaVersion(d) < 3)
    d.prepare(
      "INSERT INTO journal (at, level, kind, binding_id, message) VALUES (?, 'info', 'binding.created', 'b1', 'Inbox bound')",
    ).run(now);
  else
    new Journal(d).append("info", "binding.created", {
      bindingId: "b1",
      params: { text: "Inbox bound" },
    });
  d.prepare("INSERT INTO meta (key, value) VALUES ('bridge_instance', 'abc')").run();
}

describe("bridge.sqlite migrations", () => {
  it("up from nothing: every table of §3, at SCHEMA_VERSION, WAL, FULL sync, foreign keys", () => {
    const d = db();
    expect(SCHEMA_VERSION).toBe(MIGRATIONS.length);
    expect(schemaVersion(d)).toBe(SCHEMA_VERSION);
    expect(tables(d)).toEqual([...V1_TABLES, ...V2_TABLES, ...LATER_TABLES].sort());
    expect(d.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(d.pragma("synchronous", { simple: true })).toBe(2);
    expect(d.pragma("foreign_keys", { simple: true })).toBe(1);
  });

  it("up from every earlier version keeps the data and ends in the schema of a fresh database", () => {
    const fresh = schema(db({}, "fresh.sqlite"));
    for (let from = 0; from < SCHEMA_VERSION; from++) {
      const name = `from-${from}.sqlite`;
      const old = db({ migrate: false }, name);
      migrateTo(old, from);
      if (from >= 1) seedV1(old);
      old.close();
      const d = db({}, name);
      expect([from, schemaVersion(d)]).toEqual([from, SCHEMA_VERSION]);
      expect(schema(d)).toEqual(fresh);
      if (from >= 1) {
        expect(new Holds(d).of("b1").map((h) => h.reason)).toEqual(["ownership_lost"]);
        expect(new Journal(d).list().map((e) => [e.key, e.text])).toEqual([
          ["binding.created", "Inbox bound"],
        ]);
      }
    }
    // Opens and migrates one file database per schema version; exceeds 5 s on a loaded machine.
  }, 30_000);

  it("down to the previous version keeps its data; down to 0 empties; up again is the same schema", () => {
    const d = db();
    const latest = schema(d);
    seedV1(d);
    expect(migrateTo(d, 1)).toEqual(
      Array.from({ length: SCHEMA_VERSION - 1 }, (_, i) => SCHEMA_VERSION - 1 - i),
    );
    expect(tables(d)).toEqual(V1_TABLES);
    expect(new Holds(d).of("b1")).toHaveLength(1);
    expect(migrateTo(d, 0)).toEqual([0]);
    expect(tables(d)).toEqual([]);
    expect(migrateTo(d, SCHEMA_VERSION)).toEqual(MIGRATIONS.map((m) => m.version));
    expect(schema(d)).toEqual(latest);
  });

  it("every down drops exactly what its up created", () => {
    const d = db({ migrate: false });
    for (const m of MIGRATIONS) {
      const before = schema(d);
      migrateTo(d, m.version);
      migrateTo(d, m.version - 1);
      expect([m.name, schema(d)]).toEqual([m.name, before]);
      migrateTo(d, m.version);
    }
  });

  it("a failing migration leaves the last complete version, nothing of itself", () => {
    const bad: Migration = {
      version: MIGRATIONS.length + 1,
      name: "broken",
      up: ["CREATE TABLE half_done (a TEXT) STRICT", "THIS IS NOT SQL"],
      down: ["DROP TABLE half_done"],
    };
    db();
    open.pop()?.close();
    expect(() => db({ migrations: [...MIGRATIONS, bad] })).toThrow();
    const d = db();
    expect(schemaVersion(d)).toBe(SCHEMA_VERSION);
    expect(tables(d)).not.toContain("half_done");
  });

  it("refuses a database of a newer bridge without touching it", () => {
    const d = db();
    d.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
    d.close();
    expect(() => db()).toThrow(SchemaTooNewError);
    const raw = db({ migrate: false, migrations: [] }, "other.sqlite");
    expect(schemaVersion(raw)).toBe(0);
    expect(() => migrateTo(raw, SCHEMA_VERSION + 1)).toThrow(RangeError);
  });
});

describe("the schema's rules (§3)", () => {
  const binding = (
    d: BridgeDatabase,
    id: string,
    resource: string,
    list: string,
    state = "active",
  ) =>
    d
      .prepare(
        "INSERT INTO bindings (id, installation_id, resource_id, adapter, transport, target_ref, state, created_at) VALUES (?, 'i1', ?, 'apple-reminders', 'eventkit', ?, ?, ?)",
      )
      .run(id, resource, list, state, now);

  it("one live binding per section and per list; a removed one does not count", () => {
    const d = db();
    seedV1(d);
    d.prepare("DELETE FROM binding_holds").run();
    d.prepare("DELETE FROM bindings").run();
    binding(d, "b1", "R1", "L1");
    expect(() => binding(d, "b2", "R1", "L2")).toThrow(/UNIQUE/);
    expect(() => binding(d, "b3", "R2", "L1")).toThrow(/UNIQUE/);
    d.prepare("UPDATE bindings SET state = 'removed' WHERE id = 'b1'").run();
    binding(d, "b4", "R1", "L1");
  });

  it("one open intent per (binding, Task, direction); states and directions are checked", () => {
    const d = db();
    seedV1(d);
    const intent = (id: string, state: string, direction = "to_apple") =>
      d
        .prepare(
          "INSERT INTO intents (id, binding_id, task_id, installation_id, direction, kind, fields_json, basis_json, payload_json, operation_id, state, created_at) VALUES (?, 'b1', 'T1', 'i1', ?, 'update', '[]', '{}', '{}', ?, ?, ?)",
        )
        .run(id, direction, `brg1:${id}`, state, now);
    intent("a", "prepared");
    expect(() => intent("b", "effecting")).toThrow(/UNIQUE/);
    intent("c", "prepared", "to_lfcp");
    intent("d", "finalized");
    expect(() => intent("e", "lost")).toThrow(/CHECK/);
    expect(() => intent("f", "finalized", "sideways")).toThrow(/CHECK/);
  });

  it("a binding needs its installation (foreign keys are on)", () => {
    const d = db();
    expect(() =>
      d
        .prepare(
          "INSERT INTO bindings (id, installation_id, resource_id, adapter, transport, state, created_at) VALUES ('b', 'nobody', 'R', 'apple-reminders', 'fake', 'active', ?)",
        )
        .run(now),
    ).toThrow(/FOREIGN KEY/);
  });
});

describe("holds", () => {
  it("are a set per binding: setting again keeps since, lifting is per reason", () => {
    const d = db();
    seedV1(d);
    let t = Date.parse("2026-11-10T10:00:00Z");
    const holds = new Holds(d, () => t);
    expect(holds.set("b1", "foreign_bridge")).toBe(true);
    t += 60_000;
    expect(holds.set("b1", "foreign_bridge", { marker: "x" })).toBe(false);
    expect(holds.of("b1").find((h) => h.reason === "foreign_bridge")).toEqual({
      reason: "foreign_bridge",
      since: "2026-11-10T10:00:00.000Z",
      detail: { marker: "x" },
    });
    expect(holds.of("b1").map((h) => h.reason)).toEqual(["foreign_bridge", "ownership_lost"]);
    expect(holds.blocked("b1")).toBe(true);
    expect(holds.lift("b1", "foreign_bridge")).toBe(true);
    expect(holds.lift("b1", "foreign_bridge")).toBe(false);
    expect(holds.has("b1", "ownership_lost")).toBe(true);
    expect(() => holds.set("b1", "whatever" as never)).toThrow(RangeError);
  });
});

describe("the journal", () => {
  it("appends in order; filters by binding, level and position; the newest page, oldest first", () => {
    const d = db();
    seedV1(d);
    const j = new Journal(d, () => Date.parse("2026-11-10T11:00:00Z"), "run-1");
    const a = j.append("debug", "pass.start");
    j.append("warn", "alarm.old_day", {
      bindingId: "b1",
      taskId: "T1",
      params: { date: "2026-11-12" },
    });
    j.append("error", "transport.down");
    expect(j.list().map((e) => e.key)).toEqual([
      "binding.created",
      "pass.start",
      "alarm.old_day",
      "transport.down",
    ]);
    expect(j.list({ bindingId: "b1" }).map((e) => e.key)).toEqual([
      "binding.created",
      "alarm.old_day",
    ]);
    expect(j.list({ minLevel: "warn" }).map((e) => e.level)).toEqual(["warn", "error"]);
    expect(j.list({ afterId: a }).map((e) => e.key)).toEqual(["alarm.old_day", "transport.down"]);
    expect(j.list({ limit: 2 }).map((e) => e.key)).toEqual(["alarm.old_day", "transport.down"]);
    expect(j.list({ minLevel: "warn" })[0]).toMatchObject({
      ts: "2026-11-10T11:00:00.000Z",
      bindingId: "b1",
      taskId: "T1",
      params: { date: "2026-11-12", run: "run-1" },
      // No text for the key: the key itself.
      text: "alarm.old_day",
    });
    expect(() => j.append("loud" as never, "x")).toThrow(RangeError);
  });
});

describe("STOP", () => {
  it("is a file: set with a reason, read, removed; a hand-made or empty file is STOP too", () => {
    expect(stopState(dir)).toBeUndefined();
    expect(resume(dir)).toBe(false);
    const s = stop(dir, "guard_count_drop on Inbox", () => Date.parse("2026-11-10T12:00:00Z"));
    expect(stopState(dir)).toEqual(s);
    expect(JSON.parse(readFileSync(join(dir, "STOP"), "utf8"))).toEqual({
      at: "2026-11-10T12:00:00.000Z",
      reason: "guard_count_drop on Inbox",
    });
    expect(resume(dir)).toBe(true);
    expect(existsSync(join(dir, "STOP"))).toBe(false);
    writeFileSync(join(dir, "STOP"), "");
    expect(stopState(dir)).toEqual({});
    writeFileSync(join(dir, "STOP"), "going on holiday\n");
    expect(stopState(dir)).toEqual({ reason: "going on holiday" });
  });

  it("fails closed: a STOP that cannot be read still stops", () => {
    // A directory named STOP cannot be read as a file.
    mkdirSync(join(dir, "STOP"));
    expect(stopState(dir)?.reason).toMatch(/unreadable/);
  });
});

// Review PR 2 (r2).
describe("review PR 2: r4 states, holds, version check, journal pages, STOP durability", () => {
  it("bootstrap_ops keeps unknown_outcome across a reopen (B17, §6.5); N8 has no quiescent phase (r4)", () => {
    const d = db();
    seedV1(d);
    d.prepare(
      "INSERT INTO bootstrap_ops (binding_id, step, client_id, state) VALUES ('b1', 'list', 'op-1', 'unknown_outcome')",
    ).run();
    d.close();
    const again = db();
    expect(
      again
        .prepare("SELECT state FROM bootstrap_ops WHERE binding_id = 'b1' AND step = 'list'")
        .get(),
    ).toEqual({ state: "unknown_outcome" });
    const phase = (p: string) =>
      again
        .prepare(
          "INSERT INTO migrations (id, from_installation, phase, created_at, updated_at) VALUES (?, 'i1', ?, ?, ?)",
        )
        .run(`m-${p}`, p, now, now);
    phase("freezing");
    expect(() => phase("quiescent")).toThrow(/CHECK/);
  });

  it("the migration hold exists, and blocked() has no exceptions (§7.1 r4)", () => {
    const d = db();
    seedV1(d);
    const holds = new Holds(d);
    holds.lift("b1", "ownership_lost");
    expect(holds.blocked("b1")).toBe(false);
    expect(holds.set("b1", "migration", { migration: "m1" })).toBe(true);
    expect(holds.blocked("b1")).toBe(true);
    expect(holds.blocked.length).toBe(1);
  });

  it("a database of a newer bridge is refused before anything writes it: same bytes, same journal mode", async () => {
    const path = join(dir, "newer.sqlite");
    const Database = (await import("better-sqlite3")).default;
    const raw = new Database(path);
    raw.pragma("journal_mode = DELETE");
    raw.exec("CREATE TABLE t (a) ; INSERT INTO t VALUES (1)");
    raw.pragma(`user_version = ${SCHEMA_VERSION + 1}`);
    raw.close();
    const before = readFileSync(path);
    expect(() => openBridgeDatabase(path)).toThrow(SchemaTooNewError);
    expect(readFileSync(path).equals(before)).toBe(true);
    expect(existsSync(`${path}-wal`)).toBe(false);
    const check = new Database(path, { readonly: true });
    expect(check.pragma("journal_mode", { simple: true })).toBe("delete");
    check.close();
  });

  it("afterId pages forward from the cursor: nothing is skipped past the limit", () => {
    const d = db();
    const j = new Journal(d);
    for (let i = 0; i < 105; i++) j.append("info", "tick", { params: { n: i } });
    expect(j.list({ afterId: 0 }).map((e) => e.id)).toEqual(
      Array.from({ length: 100 }, (_, i) => i + 1),
    );
    const seen: number[] = [];
    let cursor = 0;
    for (;;) {
      const page = j.list({ afterId: cursor, limit: 40 });
      if (page.length === 0) break;
      seen.push(...page.map((e) => e.id));
      cursor = page.at(-1)?.id ?? cursor;
    }
    expect(seen).toEqual(Array.from({ length: 105 }, (_, i) => i + 1));
    // Without a cursor: the newest page (the start of `log`), oldest first.
    expect(j.list({ limit: 3 }).map((e) => e.id)).toEqual([103, 104, 105]);
  });

  it("stop and resume make the directory durable after the rename and after the unlink", () => {
    const seen: [string, boolean][] = [];
    const sync = { directorySync: (d: string) => seen.push(["sync", existsSync(join(d, "STOP"))]) };
    stop(dir, "test", Date.now, sync);
    expect(seen).toEqual([["sync", true]]);
    expect(resume(dir, sync)).toBe(true);
    expect(seen).toEqual([
      ["sync", true],
      ["sync", false],
    ]);
    expect(resume(dir, sync)).toBe(false);
    expect(seen).toHaveLength(2);
  });
});

// Version 3: runs and journal as D-010 r2 §3 defines them.
describe("migration 3: runs and journal of r2", () => {
  it("keeps the data of version 2 both ways; texts come from the message key", () => {
    const d = db({ migrate: false });
    migrateTo(d, 2);
    seedV1(d);
    d.prepare(
      "INSERT INTO journal (at, level, kind, binding_id, run_id, message, data_json) VALUES (?, 'warn', 'safe_mode.on', NULL, 'r0', 'old text', '{\"runs\":2}')",
    ).run(now);
    d.prepare(
      "INSERT INTO runs (id, pid, started_at, ended_at, end_reason) VALUES ('r0', 42, ?, ?, 'crashed')",
    ).run(now, now);
    migrateTo(d, 3);
    expect(d.prepare("SELECT id, kind, outcome, stats_json FROM runs").all()).toEqual([
      { id: "r0", kind: "process", outcome: "crashed", stats_json: '{"pid":42}' },
    ]);
    const entries = new Journal(d).list();
    expect(entries.map((e) => [e.key, e.text, e.params])).toEqual([
      ["binding.created", "Inbox bound", { text: "Inbox bound", data: null, run: null }],
      // A key with a text: the text of the key, the old one kept in params.
      [
        "safe_mode.on",
        "Safe Mode: the bridge crashed twice at start",
        { text: "old text", data: { runs: 2 }, run: "r0" },
      ],
    ]);
    // A pass run of version 3: a dry run with its plan.
    d.prepare(
      "INSERT INTO runs (id, kind, binding_id, started_at, plan_json) VALUES ('p1', 'dry', 'b1', ?, '[]')",
    ).run(now);
    expect(() =>
      d.prepare("INSERT INTO runs (id, kind, started_at) VALUES ('p2', 'sideways', ?)").run(now),
    ).toThrow(/CHECK/);
    // Back to 2: the process runs and the journal as they were; pass runs have no place there.
    migrateTo(d, 2);
    expect(d.prepare("SELECT id, pid, end_reason FROM runs").all()).toEqual([
      { id: "r0", pid: 42, end_reason: "crashed" },
    ]);
    expect(
      d.prepare("SELECT kind, message, run_id, data_json FROM journal ORDER BY id").all(),
    ).toEqual([
      { kind: "binding.created", message: "Inbox bound", run_id: null, data_json: null },
      { kind: "safe_mode.on", message: "old text", run_id: "r0", data_json: '{"runs":2}' },
    ]);
  });
});

describe("migration 6: acceptances (A§7.1, E18; E-040)", () => {
  it("forward drops the waiting 0.5 tokens with a journal entry, keeps the baselines; back drops the table", () => {
    const d = db({ migrate: false });
    migrateTo(d, 5);
    seedV1(d);
    const put = d.prepare("INSERT INTO meta (key, value) VALUES (?, ?)");
    put.run("hold_accepted:b1:guard_mass_unlink", now);
    put.run("hold_accepted:b:x:guard_mass_import", now);
    put.run("hold_accepted_at:b1:guard_mass_unlink", now);
    migrateTo(d, 6);
    // The seeded 0.5 bindings are recorded for the unbind of the first 0.6 start (E-036).
    expect(d.prepare("SELECT key FROM meta ORDER BY key").all()).toEqual([
      { key: "bridge_instance" },
      { key: "hold_accepted_at:b1:guard_mass_unlink" },
      { key: "legacy05.unbind" },
    ]);
    const dropped = new Journal(d)
      .list()
      .filter((e) => e.key === "hold.acceptance_dropped")
      .map((e) => [e.level, e.bindingId, e.params]);
    expect(dropped).toEqual([
      ["warn", "b1", { reason: "guard_mass_unlink", acceptedAt: now }],
      ["warn", "b:x", { reason: "guard_mass_import", acceptedAt: now }],
    ]);
    // The hold the 0.5 token lifted stays lifted; the other hold is untouched.
    expect(new Holds(d).of("b1").map((h) => h.reason)).toEqual(["ownership_lost"]);
    d.prepare(
      `INSERT INTO acceptances (id, binding_id, reason, anomaly_id, kind, items_json, effect_set_hash,
         bases_json, state, accepted_at) VALUES ('a1', 'b1', 'guard_mass_unlink', 'n1', 'set', '[]', 'h', '{}', 'pending', ?)`,
    ).run(now);
    expect(() =>
      d
        .prepare(
          `INSERT INTO acceptances (id, binding_id, reason, anomaly_id, kind, items_json, effect_set_hash,
             bases_json, state, accepted_at) VALUES ('a2', 'b1', 'r', 'n2', 'set', '[]', 'h', '{}', 'maybe', ?)`,
        )
        .run(now),
    ).toThrow(/CHECK/);
    // Back to 5: no acceptances table, the rest as it was.
    migrateTo(d, 5);
    expect(tables(d)).not.toContain("acceptances");
    expect(new Holds(d).of("b1").map((h) => h.reason)).toEqual(["ownership_lost"]);
    migrateTo(d, 6);
    expect(d.prepare("SELECT count(*) AS n FROM acceptances").get()).toEqual({ n: 0 });
  });
});

describe("migration 7: authorizations, decisions, ignored imports (A§7.1–7.2; E-041)", () => {
  it("forward creates the three tables with their checks; back drops them, the rest as it was", () => {
    const d = db({ migrate: false });
    migrateTo(d, 6);
    seedV1(d);
    migrateTo(d, 7);
    d.prepare(
      `INSERT INTO authorizations (id, binding_id, reason, anomaly_id, kind, effects_json, effect_set_hash,
         state, authorized_at) VALUES ('z1', 'b1', 'guard_mass_status', 'n1', 'inverse', '[]', 'h', 'pending', ?)`,
    ).run(now);
    d.prepare(
      `INSERT INTO decisions (id, binding_id, anomaly_id, authorization_id, kind, task_ids_json, state,
         decided_at) VALUES ('d1', 'b1', 'n1', 'z1', 'prefer_lfcp_status', '[]', 'pending', ?)`,
    ).run(now);
    d.prepare(
      "INSERT INTO ignored_imports (binding_id, key, anomaly_id, ignored_at) VALUES ('b1', 'ext:E1', 'n2', ?)",
    ).run(now);
    const bad = (sql: string) => expect(() => d.prepare(sql).run(now)).toThrow(/CHECK|FOREIGN KEY/);
    bad(`INSERT INTO authorizations (id, binding_id, reason, anomaly_id, kind, effects_json, effect_set_hash,
           state, authorized_at) VALUES ('z2', 'b1', 'r', 'n', 'count', '[]', 'h', 'pending', ?)`);
    bad(`INSERT INTO decisions (id, binding_id, anomaly_id, kind, task_ids_json, state, decided_at)
           VALUES ('d2', 'b1', 'n', 'delete', '[]', 'pending', ?)`);
    bad(`INSERT INTO decisions (id, binding_id, anomaly_id, authorization_id, kind, task_ids_json, state,
           decided_at) VALUES ('d3', 'b1', 'n', 'nope', 'recreate', '[]', 'pending', ?)`);
    bad(
      "INSERT INTO ignored_imports (binding_id, key, anomaly_id, ignored_at) VALUES ('nope', 'id:1', 'n', ?)",
    );
    // Back to 6: none of the three, the hold and the acceptances table as they were.
    migrateTo(d, 6);
    for (const t of ["authorizations", "decisions", "ignored_imports"])
      expect(tables(d)).not.toContain(t);
    expect(tables(d)).toContain("acceptances");
    expect(new Holds(d).of("b1").map((h) => h.reason)).toEqual(["ownership_lost"]);
    migrateTo(d, 7);
    expect(d.prepare("SELECT count(*) AS n FROM decisions").get()).toEqual({ n: 0 });
  });
});

describe("migration 8: decision items (A§7.2; E-041b)", () => {
  it("forward creates the table with its checks; back drops it, the decisions as they were", () => {
    const d = db({ migrate: false });
    migrateTo(d, 7);
    seedV1(d);
    d.prepare(
      `INSERT INTO decisions (id, binding_id, anomaly_id, kind, task_ids_json, state, decided_at)
         VALUES ('d1', 'b1', 'n1', 'prefer_lfcp_status', '["t1"]', 'pending', ?)`,
    ).run(now);
    migrateTo(d, 8);
    d.prepare(
      "INSERT INTO decision_items (decision_id, task_id, state) VALUES ('d1', 't1', 'active')",
    ).run();
    expect(() =>
      d
        .prepare(
          "INSERT INTO decision_items (decision_id, task_id, state) VALUES ('d1', 't2', 'maybe')",
        )
        .run(),
    ).toThrow(/CHECK/);
    expect(() =>
      d
        .prepare(
          "INSERT INTO decision_items (decision_id, task_id, state) VALUES ('nope', 't1', 'active')",
        )
        .run(),
    ).toThrow(/FOREIGN KEY/);
    migrateTo(d, 7);
    expect(tables(d)).not.toContain("decision_items");
    expect(d.prepare("SELECT state FROM decisions").all()).toEqual([{ state: "pending" }]);
    migrateTo(d, 8);
    expect(d.prepare("SELECT count(*) AS n FROM decision_items").get()).toEqual({ n: 0 });
  });
});

describe("migration 9: the manifest cache (A§9.1–9.2; E-051)", () => {
  it("forward creates both tables with their checks; back drops them, nothing else", () => {
    const d = db({ migrate: false });
    migrateTo(d, 8);
    seedV1(d);
    migrateTo(d, 9);
    d.prepare(
      "INSERT INTO artifact_manifest (manifest_sha256, text, stored_at) VALUES ('a', '{}', ?)",
    ).run(now);
    d.prepare(
      "INSERT INTO certification_manifest (id, seq, text, stored_at) VALUES (1, 3, '{}', ?)",
    ).run(now);
    expect(() =>
      d
        .prepare(
          "INSERT INTO certification_manifest (id, seq, text, stored_at) VALUES (2, 4, '{}', ?)",
        )
        .run(now),
    ).toThrow(/CHECK/);
    expect(() =>
      d.prepare("UPDATE certification_manifest SET seq = -1 WHERE id = 1").run(),
    ).toThrow(/CHECK/);
    migrateTo(d, 8);
    expect(tables(d)).not.toContain("artifact_manifest");
    expect(tables(d)).not.toContain("certification_manifest");
    expect(new Holds(d).of("b1").map((h) => h.reason)).toEqual(["ownership_lost"]);
    migrateTo(d, 9);
    expect(d.prepare("SELECT count(*) AS n FROM certification_manifest").get()).toEqual({ n: 0 });
  });
});

describe("migration 10: control_exec, binding generation and last complete check (A§3.4–3.5; E-030)", () => {
  it("forward adds the table and the two columns, keeps the bindings; back drops them; again is a no-op", () => {
    const d = db({ migrate: false });
    migrateTo(d, 9);
    seedV1(d);
    const before = schema(d);
    expect(migrateTo(d, 10)).toEqual([10]);
    expect(migrateTo(d, 10)).toEqual([]);
    expect(d.prepare("SELECT generation, last_complete_check_at FROM bindings").get()).toEqual({
      generation: 0,
      last_complete_check_at: null,
    });
    d.prepare(
      `INSERT INTO control_exec (id, kind, op, binding_id, generation, author, state, received_at)
         VALUES ('r1', 'request', 'check', 'b1', 0, 'root', 'accepted', ?)`,
    ).run(now);
    const bad = (sql: string) => expect(() => d.prepare(sql).run(now)).toThrow(/CHECK|UNIQUE/);
    bad(`INSERT INTO control_exec (id, kind, author, state, received_at)
           VALUES ('r2', 'event', 'root', 'accepted', ?)`);
    bad(`INSERT INTO control_exec (id, kind, author, state, received_at)
           VALUES ('r3', 'request', 'root', 'received', ?)`);
    bad(`INSERT INTO control_exec (id, kind, author, state, received_at)
           VALUES ('r1', 'request', 'root', 'accepted', ?)`);
    d.prepare("UPDATE bindings SET generation = 3, last_complete_check_at = ?").run(now);
    expect(migrateTo(d, 9)).toEqual([9]);
    expect(tables(d)).not.toContain("control_exec");
    expect(schema(d)).toEqual(before);
    expect(d.prepare("SELECT id, state FROM bindings").all()).toEqual([
      { id: "b1", state: "bootstrapping" },
    ]);
    expect(new Holds(d).of("b1").map((h) => h.reason)).toEqual(["ownership_lost"]);
    migrateTo(d, 10);
    expect(d.prepare("SELECT generation FROM bindings").get()).toEqual({ generation: 0 });
    expect(d.prepare("SELECT count(*) AS n FROM control_exec").get()).toEqual({ n: 0 });
  });
});

describe("migration 11: needs_attention and the Try again counter (A§7.2–7.3; E-043)", () => {
  it("forward creates both tables with their checks; back drops them, the holds as they were", () => {
    const d = db({ migrate: false });
    migrateTo(d, 10);
    seedV1(d);
    const before = schema(d);
    expect(migrateTo(d, 11)).toEqual([11]);
    expect(migrateTo(d, 11)).toEqual([]);
    d.prepare(
      "INSERT INTO needs_attention (binding_id, code, scope, since) VALUES ('b1', 'helper_unavailable', 'binding', ?)",
    ).run(now);
    d.prepare(
      "INSERT INTO try_again (binding_id, reason, at, failed_at) VALUES ('b1', 'helper_stall', ?, ?)",
    ).run(now, now);
    const bad = (sql: string) => expect(() => d.prepare(sql).run(now)).toThrow(/CHECK|UNIQUE/);
    bad(
      "INSERT INTO needs_attention (binding_id, code, scope, since) VALUES ('b1', 'x', 'all', ?)",
    );
    bad(
      "INSERT INTO needs_attention (binding_id, code, scope, since) VALUES ('b1', 'helper_unavailable', 'binding', ?)",
    );
    bad("INSERT INTO try_again (binding_id, reason, at) VALUES ('b1', 'guard_backlog', ?)");
    expect(migrateTo(d, 10)).toEqual([10]);
    expect(tables(d)).not.toContain("needs_attention");
    expect(tables(d)).not.toContain("try_again");
    expect(schema(d)).toEqual(before);
    expect(new Holds(d).of("b1").map((h) => h.reason)).toEqual(["ownership_lost"]);
    migrateTo(d, 11);
    expect(d.prepare("SELECT count(*) AS n FROM needs_attention").get()).toEqual({ n: 0 });
    expect(d.prepare("SELECT count(*) AS n FROM try_again").get()).toEqual({ n: 0 });
  });
});

describe("migration 12: lifecycle_ops, control_exec.detail and the hold user_off (A§6.3; E-034)", () => {
  const cols = (d: BridgeDatabase, t: string) =>
    (d.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
  it("forward creates the table, its one open op per binding and the detail; back drops them, user_off stays", () => {
    const d = db({ migrate: false });
    migrateTo(d, 11);
    seedV1(d);
    const before = schema(d);
    expect(migrateTo(d, 12)).toEqual([12]);
    expect(migrateTo(d, 12)).toEqual([]);
    expect(cols(d, "control_exec")).toContain("detail");
    new Holds(d).set("b1", "user_off");
    const op = (id: string, binding: string | null, o = "remove") =>
      d
        .prepare(
          "INSERT INTO lifecycle_ops (id, op, binding_id, generation, phase, started_at, updated_at) VALUES (?, ?, ?, 0, 'waiting', ?, ?)",
        )
        .run(id, o, binding, now, now);
    op("l1", "b1");
    // The bridge's own steps of an Uninstall have no binding; there may be more than one.
    op("l2", null, "uninstall");
    op("l3", null, "uninstall");
    expect(() => op("l4", "b1")).toThrow(/UNIQUE/);
    expect(() => op("l5", "nope")).toThrow(/FOREIGN KEY/);
    // A Turn off keeps its phase beside Remove and Uninstall; an unknown op does not.
    op("l6", null, "turn-off");
    expect(() => op("l8", null, "pause")).toThrow(/CHECK/);
    d.prepare("UPDATE lifecycle_ops SET ended_at = ? WHERE id = 'l1'").run(now);
    op("l7", "b1");
    expect(migrateTo(d, 11)).toEqual([11]);
    expect(tables(d)).not.toContain("lifecycle_ops");
    expect(cols(d, "control_exec")).not.toContain("detail");
    expect(schema(d)).toEqual(before);
    // An older bridge keeps the binding turned off: no effect runs under any hold.
    expect(new Holds(d).of("b1").map((h) => h.reason)).toEqual(["ownership_lost", "user_off"]);
    expect(new Holds(d).blocked("b1")).toBe(true);
    migrateTo(d, 12);
    expect(d.prepare("SELECT count(*) AS n FROM lifecycle_ops").get()).toEqual({ n: 0 });
  });
});

describe("migration 13: certification_test (A§9.4; E-050)", () => {
  it("forward creates the flags table with its checks; back drops it, the rest as it was", () => {
    const d = db({ migrate: false });
    migrateTo(d, 12);
    seedV1(d);
    migrateTo(d, 13);
    expect(certificationTest(d)).toBe(false);
    setCertificationTest(d, true);
    expect(certificationTest(d)).toBe(true);
    setCertificationTest(d, false);
    expect(certificationTest(d)).toBe(false);
    expect(() =>
      d.prepare("INSERT INTO instance_flags (name, value) VALUES ('other', 1)").run(),
    ).toThrow(/CHECK/);
    expect(() =>
      d.prepare("INSERT INTO instance_flags (name, value) VALUES ('certification_test', 2)").run(),
    ).toThrow(/CHECK|constraint/);
    setCertificationTest(d, true);
    migrateTo(d, 12);
    expect(tables(d)).not.toContain("instance_flags");
    expect(new Holds(d).of("b1").map((h) => h.reason)).toEqual(["ownership_lost"]);
    migrateTo(d, 13);
    expect(certificationTest(d)).toBe(false);
  });
});
