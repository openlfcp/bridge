// L0 of E-030c: the ControlClient over a fake `C` — admission through control_exec before any
// effect, events forward only, the cancel table reaching the effect, service/status/bindings with
// the heartbeat on every unit and alone every 3 idle hours (E28), the per-binding write limit, the
// 7-day cleanup keeping control_exec.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PrincipalId } from "@openlfcp/core";
import type {
  ServiceControlIntent,
  ServiceControlValidation,
} from "@openlfcp/shared-objects/service-control";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BINDING_WRITE_MS,
  type BridgeDatabase,
  ControlClient,
  type ControlPort,
  HEARTBEAT_MS,
  Holds,
  type OpHandler,
  openBridgeDatabase,
} from "../src/index.js";

const R1 = "11".repeat(32);
const REF1 = Buffer.from(R1, "hex").toString("base64url");
const R2 = "22".repeat(32);
const REF2 = Buffer.from(R2, "hex").toString("base64url");
const T0 = Date.parse("2026-11-19T10:00:00Z");
const root = new Uint8Array(32).fill(7) as unknown as PrincipalId;

type Rec = Record<string, Record<string, unknown>>;
interface FakeState {
  requests: Rec;
  answers: Rec;
  cancels: Rec;
  events: Rec;
  questions: Rec;
  bindings: Rec;
  approvals: Rec;
  pairing: Rec;
  service?: Record<string, unknown>;
  status?: Record<string, unknown>;
}
const merge = (a: object | undefined, b: object) =>
  Object.fromEntries(Object.entries({ ...a, ...b }).filter(([, v]) => v !== null));
/** A `C` that applies the intents the client writes, as the profile would. */
function fakeC() {
  const s: FakeState = {
    requests: {},
    answers: {},
    cancels: {},
    events: {},
    questions: {},
    bindings: {},
    approvals: {},
    pairing: {},
  };
  const commits: ServiceControlIntent[][] = [];
  const port: ControlPort = {
    state: () => s as unknown as ServiceControlValidation,
    authorOf: (c, k) => (s[c][k] === undefined ? undefined : root),
    commit: async (intents) => {
      commits.push([...intents]);
      for (const i of intents)
        if (i.intent === "service.put") s.service = merge(s.service, i.fields);
        else if (i.intent === "status.put") s.status = merge(s.status, i.fields);
        else if (i.intent === "binding.put")
          s.bindings[i.binding] = merge(s.bindings[i.binding], i.fields);
        else if (i.intent === "event.put") {
          const { intent: _, id, ...e } = i;
          s.events[id] = e;
        } else if (i.intent === "question.resolve")
          (s.questions[i.qid] as Record<string, unknown>).resolved = i.resolved;
        else if (i.intent === "delete")
          delete (s as unknown as Record<string, Rec>)[i.container]?.[i.key];
      return { kind: "acknowledged" };
    },
  };
  return { s, port, commits };
}

let dir: string;
let db: BridgeDatabase;
let now: number;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lfcp-bridge-cc-"));
  db = openBridgeDatabase(join(dir, "bridge.sqlite"));
  now = T0;
  db.prepare(
    "INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES ('i1', 'i', 'p', 'r', 'l', 'x')",
  ).run();
  db.prepare(
    "INSERT INTO bindings (id, installation_id, resource_id, adapter, transport, state, created_at) VALUES ('b1', 'i1', ?, 'apple-reminders', 'eventkit', 'active', 'x')",
  ).run(R1);
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const client = (port: ControlPort, ops: Record<string, OpHandler> = {}, installation = "i1") =>
  new ControlClient({
    db,
    installation,
    port,
    ops,
    service: () => ({ instance: "x", kind: "reminders" }),
    status: () => ({ state: "running" }),
    now: () => now,
  });
const request = (op: string, extra: object = {}) => ({
  op,
  binding: REF1,
  generation: 0,
  args: {},
  client: "c",
  at: "2026-11-19T09:59:00Z",
  ...extra,
});

describe("ControlClient", () => {
  it("admits a request once and runs it; the event goes received → executing → applied", async () => {
    const c = fakeC();
    let runs = 0;
    c.s.requests.r1 = request("check");
    const cc = client(c.port, {
      check: {
        run: async ({ effect }) => {
          runs++;
          expect(effect()).toBe(true);
          return { state: "applied" };
        },
      },
    });
    await cc.tick();
    await cc.stop();
    await client(c.port, { check: { run: async () => ({ state: "applied" }) } }).tick();
    expect(runs).toBe(1);
    expect(c.s.events.r1).toMatchObject({ state: "applied" });
    expect(c.s.service).toMatchObject({ protocol: { v: 1, ops: ["check"] } });
  });

  it("refuses an op without a handler, a request for another generation, an unauthored one", async () => {
    const c = fakeC();
    c.s.requests.a = request("pause");
    c.s.requests.b = request("check", { generation: 3 });
    const cc = client(c.port, { check: { run: async () => ({ state: "applied" }) } });
    const authorOf = c.port.authorOf;
    c.port.authorOf = (k, id) => (id === "u" ? undefined : authorOf(k, id));
    c.s.requests.u = request("check");
    await cc.tick();
    expect(c.s.events.a).toMatchObject({ state: "rejected", code: "unsupported_op" });
    expect(c.s.events.b).toMatchObject({ state: "stale", code: "stale_generation" });
    expect(c.s.events.u).toBeUndefined();
  });

  it("a cancel seen with its request: cancelled, nothing runs", async () => {
    const c = fakeC();
    let runs = 0;
    c.s.requests.r = request("check");
    c.s.cancels.r = { at: "x" };
    await client(c.port, {
      check: {
        run: async () => {
          runs++;
          return { state: "applied" };
        },
      },
    }).tick();
    expect(runs).toBe(0);
    expect(c.s.events.r).toMatchObject({ state: "cancelled" });
  });

  it("a cancel before the first effect stops it; after it, the request ends with lateCancel", async () => {
    for (const late of [false, true]) {
      const c = fakeC();
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const id = late ? "late" : "early";
      c.s.requests[id] = request("check");
      const cc = client(c.port, {
        check: {
          run: async ({ effect }) => {
            if (late) expect(effect()).toBe(true);
            await gate;
            return effect() ? { state: "applied" } : { state: "failed", code: "x" };
          },
        },
      });
      await cc.tick();
      c.s.cancels[id] = { at: "x" };
      await cc.tick();
      release();
      await cc.stop();
      await client(c.port).tick();
      expect(c.s.events[id]).toMatchObject(
        late ? { state: "applied", detail: "lateCancel" } : { state: "cancelled" },
      );
    }
  });

  it("an answer to a question asked otherwise is rejected{snapshot_changed}", async () => {
    const c = fakeC();
    c.s.questions.q = { binding: REF1, generation: 0, snapshotHash: "h1" };
    c.s.answers.a = { qid: "q", snapshotHash: "h2", choice: "x", at: "x" };
    await client(c.port).tick();
    expect(c.s.events.a).toMatchObject({ state: "rejected", code: "snapshot_changed" });
  });

  it("status: idle, one unit of status and progress every 3 hours; a binding's lifecycle at once, at most once a minute", async () => {
    const c = fakeC();
    const cc = client(c.port);
    await cc.tick();
    expect(c.s.status).toMatchObject({ state: "running", heartbeatAt: "2026-11-19T10:00:00Z" });
    expect(c.s.bindings[REF1]).toMatchObject({ state: "on", generation: 0, filter: "default" });
    const n = c.commits.length;
    // Ticks all through the 3 idle hours: nothing, no heartbeat every 30 minutes (E28).
    for (let t = 0; t < HEARTBEAT_MS; t += 5 * 60_000) {
      now = T0 + Math.min(t, HEARTBEAT_MS - 1000);
      await cc.tick();
    }
    expect(c.commits.length).toBe(n);
    now = T0 + HEARTBEAT_MS;
    await cc.tick();
    expect(c.commits.slice(n)).toEqual([
      [{ intent: "status.put", fields: { heartbeatAt: "2026-11-19T13:00:00Z" } }],
    ]);
    const rename = (t: string) =>
      db.prepare("UPDATE bindings SET target_title = ? WHERE id = 'b1'").run(t);
    rename("One");
    now += 60_000;
    await cc.tick();
    // At once, only the field that changed, and the heartbeat with it.
    expect(c.commits.at(-1)).toEqual([
      { intent: "binding.put", binding: REF1, fields: { list: "One" } },
      { intent: "status.put", fields: { heartbeatAt: "2026-11-19T13:01:00Z" } },
    ]);
    rename("Two");
    now += BINDING_WRITE_MS - 1000;
    await cc.tick();
    expect(c.s.bindings[REF1]).toMatchObject({ list: "One" });
    now += 1000;
    await cc.tick();
    expect(c.commits.at(-1)).toEqual([
      { intent: "binding.put", binding: REF1, fields: { list: "Two" } },
      { intent: "status.put", fields: { heartbeatAt: "2026-11-19T13:02:00Z" } },
    ]);
  });

  it("no idle unit while the host wrote another within 3 hours; one after 3 idle hours", async () => {
    const c = fakeC();
    const cc = client(c.port);
    await cc.tick();
    expect(c.s.status).toMatchObject({ heartbeatAt: "2026-11-19T10:00:00Z" });
    const rename = (t: string) =>
      db.prepare("UPDATE bindings SET target_title = ? WHERE id = 'b1'").run(t);
    now = T0 + 60 * 60_000;
    rename("One");
    await cc.tick();
    expect(c.s.status).toMatchObject({ heartbeatAt: "2026-11-19T11:00:00Z" });
    // 3 hours after the first unit, but 2 after the last: nothing.
    const n = c.commits.length;
    now = T0 + HEARTBEAT_MS;
    await cc.tick();
    now = T0 + 60 * 60_000 + HEARTBEAT_MS - 1000;
    await cc.tick();
    expect(c.commits.length).toBe(n);
    // 3 idle hours after the last unit: the heartbeat, alone.
    now += 1000;
    await cc.tick();
    expect(c.commits.slice(n)).toEqual([
      [{ intent: "status.put", fields: { heartbeatAt: "2026-11-19T14:00:00Z" } }],
    ]);
    // Idle again: the next one 3 hours later.
    now += HEARTBEAT_MS - 1000;
    await cc.tick();
    expect(c.commits.length).toBe(n + 1);
    now += 1000;
    await cc.tick();
    expect(c.s.status).toMatchObject({ heartbeatAt: "2026-11-19T17:00:00Z" });
    expect(c.commits.length).toBe(n + 2);
  });

  it("a restart remembers the host's last unit: no idle unit before 3 idle hours", async () => {
    const c = fakeC();
    const before = client(c.port);
    await before.tick();
    now = T0 + 60 * 60_000;
    db.prepare("UPDATE bindings SET target_title = 'One' WHERE id = 'b1'").run();
    await before.tick();
    await before.stop();
    const n = c.commits.length;
    // A new client 2 hours after the last unit: nothing.
    now = T0 + HEARTBEAT_MS;
    const after = client(c.port);
    await after.tick();
    expect(c.commits.length).toBe(n);
    // 3 idle hours after the last unit: the heartbeat, alone.
    now = T0 + 60 * 60_000 + HEARTBEAT_MS;
    await after.tick();
    expect(c.commits.slice(n)).toEqual([
      [{ intent: "status.put", fields: { heartbeatAt: "2026-11-19T14:00:00Z" } }],
    ]);
    await after.stop();
  });

  it("a brief reconnecting seen while an earlier write holds the queue is still published", async () => {
    const c = fakeC();
    let state = "running";
    const cc = new ControlClient({
      db,
      installation: "i1",
      port: c.port,
      service: () => ({ instance: "x", kind: "reminders" }),
      status: () => ({ state }),
      now: () => now,
    });
    await cc.tick();
    // A write to C in flight; the helper restarts and is back before it ends.
    const commit = c.port.commit;
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    c.port.commit = async (intents, id) => {
      await held;
      c.port.commit = commit;
      return commit(intents, id);
    };
    db.prepare("UPDATE bindings SET target_title = 'One' WHERE id = 'b1'").run();
    const first = cc.tick();
    state = "reconnecting";
    const restart = cc.tick();
    state = "running";
    release();
    await first;
    await restart;
    await cc.tick();
    const states = c.commits
      .flat()
      .flatMap((i) => (i.intent === "status.put" && "state" in i.fields ? [i.fields.state] : []));
    expect(states).toEqual(["running", "reconnecting", "running"]);
    expect(c.s.status).toMatchObject({ state: "running" });
  });

  it("one tick writes one unit: status, heartbeat, a binding's transition and events together", async () => {
    const c = fakeC();
    let state = "running";
    const cc = new ControlClient({
      db,
      installation: "i1",
      port: c.port,
      ops: { check: { run: async () => ({ state: "applied" }) } },
      service: () => ({ instance: "x", kind: "reminders" }),
      status: () => ({ state }),
      now: () => now,
    });
    await cc.tick();
    expect(c.commits).toHaveLength(1);
    expect(c.commits[0]?.map((i) => i.intent)).toEqual([
      "service.put",
      "binding.put",
      "status.put",
    ]);
    // 10 minutes later, in one tick: a status change, a binding's transition, a stale request's
    // event, and the heartbeat with them though the host is not idle (E28).
    now += 10 * 60_000;
    state = "paused";
    db.prepare("UPDATE bindings SET target_title = 'One' WHERE id = 'b1'").run();
    // For an older generation: stale at admission, its events in this tick.
    c.s.requests.r = request("check", { generation: 5 });
    await cc.tick();
    expect(c.commits).toHaveLength(2);
    expect(c.commits[1]).toEqual([
      {
        intent: "event.put",
        id: "r",
        state: "stale",
        code: "stale_generation",
        at: "2026-11-19T10:10:00Z",
      },
      { intent: "binding.put", binding: REF1, fields: { list: "One" } },
      {
        intent: "status.put",
        fields: {
          state: "paused",
          since: "2026-11-19T10:10:00Z",
          heartbeatAt: "2026-11-19T10:10:00Z",
        },
      },
    ]);
  });

  it("every unit carries the heartbeat and the bindings' check; alone they wait for 3 idle hours", async () => {
    const c = fakeC();
    const cc = client(c.port, {
      check: {
        run: async ({ effect }) => (effect() ? { state: "applied" } : { repeat: "network" }),
      },
    });
    await cc.tick();
    const n = c.commits.length;
    const check = (at: string) =>
      db.prepare("UPDATE bindings SET last_complete_check_at = ? WHERE id = 'b1'").run(at);
    check("2026-11-19T10:05:00.123Z");
    now += 10 * 60_000;
    await cc.tick();
    expect(c.commits.length).toBe(n);
    // A request's events: the check and the heartbeat go with them, in no unit of their own.
    c.s.requests.r = request("check");
    await cc.tick();
    await cc.tick();
    expect(c.s.events.r).toMatchObject({ state: "applied" });
    expect(c.s.bindings[REF1]).toMatchObject({ lastCompleteCheckAt: "2026-11-19T10:05:00Z" });
    const units = c.commits.slice(n);
    expect(units.length).toBeGreaterThan(1);
    // Every unit writes a heartbeat later than the one `C` holds, even within the same second.
    const beats = units.map((u) => {
      expect(u.some((i) => i.intent === "event.put")).toBe(true);
      const hb = u.find((i) => i.intent === "status.put") as unknown as {
        fields: { heartbeatAt: string };
      };
      return Date.parse(hb.fields.heartbeatAt);
    });
    expect(beats[0]).toBe(Date.parse("2026-11-19T10:10:00Z"));
    for (let k = 1; k < beats.length; k++) expect(beats[k]).toBeGreaterThan(beats[k - 1] as number);
    expect(c.s.status?.heartbeatAt).toBe(new Date(beats.at(-1) as number).toISOString());
    expect(units[0]).toContainEqual({
      intent: "binding.put",
      binding: REF1,
      fields: { lastCompleteCheckAt: "2026-11-19T10:05:00Z" },
    });
    // Nothing else to write: the check waits for 3 idle hours after the last unit.
    const m = c.commits.length;
    check("2026-11-19T10:15:00.000Z");
    now = T0 + 10 * 60_000 + HEARTBEAT_MS - 1000;
    await cc.tick();
    expect(c.commits.length).toBe(m);
    now += 1000;
    await cc.tick();
    expect(c.commits.slice(m)).toEqual([
      [
        {
          intent: "binding.put",
          binding: REF1,
          fields: { lastCompleteCheckAt: "2026-11-19T10:15:00Z" },
        },
        { intent: "status.put", fields: { heartbeatAt: "2026-11-19T13:10:00Z" } },
      ],
    ]);
  });

  it("a binding within its write limit: its check rides on the unit, its transition waits the minute", async () => {
    const c = fakeC();
    const cc = client(c.port, { check: { run: async () => ({ state: "applied" }) } });
    await cc.tick();
    db.prepare("UPDATE bindings SET target_title = 'One' WHERE id = 'b1'").run();
    now += 10 * 60_000;
    await cc.tick();
    // 10 s later: a new list name (a transition) and a check; a request writes its events.
    now += 10_000;
    db.prepare(
      "UPDATE bindings SET target_title = 'Two', last_complete_check_at = '2026-11-19T10:10:05Z' WHERE id = 'b1'",
    ).run();
    const n = c.commits.length;
    c.s.requests.r = request("check");
    await cc.tick();
    expect(c.commits[n]).toContainEqual({
      intent: "binding.put",
      binding: REF1,
      fields: { lastCompleteCheckAt: "2026-11-19T10:10:05Z" },
    });
    expect(c.commits[n]).toContainEqual({
      intent: "status.put",
      fields: { heartbeatAt: "2026-11-19T10:10:10Z" },
    });
    expect(c.s.bindings[REF1]).toMatchObject({ list: "One" });
    // The minute is up: the transition, at once, with the heartbeat.
    now = T0 + 11 * 60_000;
    await cc.tick();
    expect(c.s.bindings[REF1]).toMatchObject({ list: "Two" });
    expect(c.commits.at(-1)).toContainEqual({
      intent: "binding.put",
      binding: REF1,
      fields: { list: "Two" },
    });
    expect(c.s.status).toMatchObject({ heartbeatAt: "2026-11-19T10:11:00Z" });
  });

  it("the cleanup's units carry the heartbeat; idle, the first takes status and progress", async () => {
    const c = fakeC();
    const ops = { check: { run: async () => ({ state: "applied" as const }) } };
    c.s.requests.r = request("check");
    c.s.requests.s = request("check");
    const cc = client(c.port, ops);
    await cc.tick();
    await cc.tick();
    expect(c.s.events.s).toMatchObject({ state: "applied" });
    await cc.stop();
    // 8 days on, within 3 hours of the last unit as far as the host knows: the cleanup alone.
    db.prepare("UPDATE meta SET value = ? WHERE key = 'control_wrote_at:i1'").run(
      String(T0 + 8 * 24 * 3600_000 - 60_000),
    );
    db.prepare("UPDATE bindings SET last_complete_check_at = ? WHERE id = 'b1'").run(
      "2026-11-27T09:00:00Z",
    );
    now = T0 + 8 * 24 * 3600_000;
    const n = c.commits.length;
    await client(c.port, ops).tick();
    const units = c.commits.slice(n);
    expect(units).toHaveLength(2);
    // `C` stores no write of the value it holds: the second unit in the same second gets a later one.
    const beats = ["2026-11-27T10:00:00Z", "2026-11-27T10:00:00.001Z"];
    units.forEach((u, k) => {
      expect(u.some((i) => i.intent === "delete")).toBe(true);
      expect(u).toContainEqual({ intent: "status.put", fields: { heartbeatAt: beats[k] } });
    });
    expect(units[0]).toContainEqual({
      intent: "binding.put",
      binding: REF1,
      fields: { lastCompleteCheckAt: "2026-11-27T09:00:00Z" },
    });
    expect(c.s.requests).toEqual({});
  });

  it("a check completed while a cleanup unit is in flight rides on the next cleanup unit", async () => {
    const c = fakeC();
    const ops = { check: { run: async () => ({ state: "applied" as const }) } };
    c.s.requests.r = request("check");
    c.s.requests.s = request("check");
    const cc = client(c.port, ops);
    await cc.tick();
    await cc.tick();
    await cc.stop();
    db.prepare("UPDATE meta SET value = ? WHERE key = 'control_wrote_at:i1'").run(
      String(T0 + 8 * 24 * 3600_000 - 60_000),
    );
    now = T0 + 8 * 24 * 3600_000;
    const commit = c.port.commit;
    const n = c.commits.length;
    let first = true;
    const port: ControlPort = {
      ...c.port,
      commit: async (intents, op) => {
        const r = await commit(intents, op);
        if (first)
          db.prepare("UPDATE bindings SET last_complete_check_at = ? WHERE id = 'b1'").run(
            "2026-11-27T10:00:00Z",
          );
        first = false;
        return r;
      },
    };
    await client(port, ops).tick();
    const units = c.commits.slice(n);
    expect(units).toHaveLength(2);
    expect(units[1]).toContainEqual({
      intent: "binding.put",
      binding: REF1,
      fields: { lastCompleteCheckAt: "2026-11-27T10:00:00Z" },
    });
    expect(c.s.bindings[REF1]).toMatchObject({ lastCompleteCheckAt: "2026-11-27T10:00:00Z" });
  });

  it("a later cleanup unit waits for the next synchronised tick, with heartbeat and progress", async () => {
    const c = fakeC();
    const ops = { check: { run: async () => ({ state: "applied" as const }) } };
    c.s.requests.r = request("check");
    c.s.requests.s = request("check");
    const cc = client(c.port, ops);
    await cc.tick();
    await cc.tick();
    await cc.stop();
    db.prepare("UPDATE meta SET value = ? WHERE key = 'control_wrote_at:i1'").run(
      String(T0 + 8 * 24 * 3600_000 - 60_000),
    );
    now = T0 + 8 * 24 * 3600_000;
    const commit = c.port.commit;
    const n = c.commits.length;
    let synced = true;
    const port: ControlPort = {
      ...c.port,
      state: () => (synced ? c.port.state() : undefined),
      commit: async (intents, op) => {
        const r = await commit(intents, op);
        // A check completes and `C` loses synchronisation while the first unit is in flight.
        db.prepare("UPDATE bindings SET last_complete_check_at = ? WHERE id = 'b1'").run(
          "2026-11-27T10:00:00Z",
        );
        synced = false;
        return r;
      },
    };
    const cc2 = client(port, ops);
    await cc2.tick();
    expect(c.commits.slice(n)).toHaveLength(1);
    expect(c.s.requests).toHaveProperty("s");
    // Synchronised again, in the same second: the remaining deletions, with a later heartbeat.
    synced = true;
    await cc2.tick();
    const units = c.commits.slice(n);
    expect(units).toHaveLength(2);
    expect(units[1]?.some((i) => i.intent === "delete")).toBe(true);
    expect(units[1]).toContainEqual({
      intent: "binding.put",
      binding: REF1,
      fields: { lastCompleteCheckAt: "2026-11-27T10:00:00Z" },
    });
    expect(units[1]).toContainEqual({
      intent: "status.put",
      fields: { heartbeatAt: "2026-11-27T10:00:00.001Z" },
    });
    expect(c.s.requests).toEqual({});
  });

  it("write(): the given intents in the tick's unit, with the heartbeat", async () => {
    const c = fakeC();
    const cc = client(c.port);
    await cc.tick();
    now += 10 * 60_000;
    const n = c.commits.length;
    await cc.write([{ intent: "binding.put", binding: REF1, fields: { list: "Preview" } }]);
    expect(c.commits.slice(n)).toEqual([
      [
        { intent: "binding.put", binding: REF1, fields: { list: "Preview" } },
        { intent: "status.put", fields: { heartbeatAt: "2026-11-19T10:10:00Z" } },
      ],
    ]);
    await cc.stop();
    await expect(cc.write([])).rejects.toThrow(/stopped/);
  });

  it("cleans what is final for 7 days; control_exec stays, so the id is not run again", async () => {
    const c = fakeC();
    let runs = 0;
    const ops = {
      check: {
        run: async () => {
          runs++;
          return { state: "applied" as const };
        },
      },
    };
    const req = request("check");
    c.s.requests.r = req;
    const cc = client(c.port, ops);
    await cc.tick();
    await cc.stop();
    now += 8 * 24 * 3600_000;
    await client(c.port, ops).tick();
    expect(c.s.requests.r).toBeUndefined();
    expect(c.s.events.r).toBeUndefined();
    c.s.requests.r = req;
    await client(c.port, ops).tick();
    expect(runs).toBe(1);
    expect(db.prepare("SELECT state FROM control_exec WHERE id = 'r'").get()).toEqual({
      state: "applied",
    });
  });

  it("publishes and resolves only the bindings of its own root", async () => {
    db.prepare(
      "INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES ('i2', 'j', 'p', 'r2', 'l', 'x')",
    ).run();
    db.prepare(
      "INSERT INTO bindings (id, installation_id, resource_id, adapter, transport, target_ref, target_title, state, created_at) VALUES ('b2', 'i2', ?, 'apple-reminders', 'eventkit', 't2', 'Private', 'active', 'x')",
    ).run(R2);
    const c = fakeC();
    const seen: (string | null)[] = [];
    c.s.requests.r = request("check", { binding: REF2 });
    await client(c.port, {
      check: {
        run: async ({ row }) => {
          seen.push(row.binding);
          return { state: "applied" };
        },
      },
    }).tick();
    expect(Object.keys(c.s.bindings)).toEqual([REF1]);
    expect(seen).not.toContain("b2");
    const d = fakeC();
    await client(d.port, {}, "i2").tick();
    expect(Object.keys(d.s.bindings)).toEqual([REF2]);
    expect(d.s.bindings[REF2]).toMatchObject({ list: "Private" });
  });

  it("a repeatable outcome keeps the row executing and runs it again only after a backoff", async () => {
    const c = fakeC();
    let runs = 0;
    c.s.requests.r = request("check");
    const cc = client(c.port, {
      check: {
        run: async ({ effect }) => {
          runs++;
          effect();
          return runs < 3 ? { repeat: "helper_unavailable" } : { state: "applied" };
        },
      },
    });
    const settle = async () => {
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    };
    await cc.tick();
    await settle();
    expect(runs).toBe(1);
    expect(c.s.events.r).toMatchObject({ state: "executing", code: "helper_unavailable" });
    now += 4999;
    await cc.tick();
    expect(runs).toBe(1);
    now += 1;
    await cc.tick();
    await settle();
    expect(runs).toBe(2);
    now += 9999;
    await cc.tick();
    expect(runs).toBe(2);
    now += 1;
    await cc.tick();
    await cc.stop();
    await client(c.port).tick();
    expect(runs).toBe(3);
    expect(c.s.events.r).toMatchObject({ state: "applied" });
  });

  it("a repeatable outcome before the first effect shows executing{code}; a cancel still stops it", async () => {
    const c = fakeC();
    let runs = 0;
    c.s.requests.r = request("check");
    const cc = client(c.port, {
      check: {
        run: async () => {
          runs++;
          return { repeat: "helper_unavailable" };
        },
      },
    });
    const settle = async () => {
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    };
    await cc.tick();
    await settle();
    expect(runs).toBe(1);
    expect(c.s.events.r).toMatchObject({ state: "executing", code: "helper_unavailable" });
    c.s.cancels.r = { at: "x" };
    now += 5000;
    await cc.tick();
    await settle();
    await cc.stop();
    expect(runs).toBe(1);
    expect(c.s.events.r).toMatchObject({ state: "cancelled" });
  });

  it("publishes and resolves a binding owned by a section installation under C's root", async () => {
    // A§4.1: C belongs to the base installation; A§4.3: the section X has its own installation.
    db.prepare(
      "INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES ('base', 'k', 'p0', 'r', 'l', 'x')",
    ).run();
    const c = fakeC();
    const seen: (string | null)[] = [];
    c.s.requests.r = request("check");
    const cc = client(
      c.port,
      {
        check: {
          run: async ({ row }) => {
            seen.push(row.binding);
            return { state: "applied" };
          },
        },
      },
      "base",
    );
    await cc.tick();
    await cc.stop();
    expect(Object.keys(c.s.bindings)).toEqual([REF1]);
    expect(seen).toEqual(["b1"]);
    expect(c.s.events.r).toMatchObject({ state: "applied" });
  });

  it("needs-attention (A§7.2–7.3, E-043): its code and state published, both gone once it is resolved", async () => {
    const c = fakeC();
    const cc = client(c.port);
    await cc.tick();
    expect(c.s.bindings[REF1]).toMatchObject({ state: "on" });
    expect(c.s.bindings[REF1]).not.toHaveProperty("needsAttention");
    const puts = () => c.commits.flat().filter((i) => i.intent === "binding.put");
    const before = puts().length;
    new Holds(db).set("b1", "foreign_bridge");
    now += BINDING_WRITE_MS;
    await cc.tick();
    expect(c.s.bindings[REF1]).toMatchObject({
      state: "needs-attention",
      needsAttention: { code: "foreign_bridge" },
    });
    new Holds(db).lift("b1", "foreign_bridge");
    now += BINDING_WRITE_MS;
    await cc.tick();
    expect(puts().at(-1)).toMatchObject({ fields: { state: "on", needsAttention: null } });
    expect(c.s.bindings[REF1]).toMatchObject({ state: "on" });
    expect(c.s.bindings[REF1]).not.toHaveProperty("needsAttention");
    // No null written for a field `C` does not hold.
    now += BINDING_WRITE_MS;
    await cc.tick();
    expect(puts()).toHaveLength(before + 2);
  });

  it("an open lifecycle op's phase is on bindings[X].lifecycle, and gone when the op ends (A§6.3)", async () => {
    const c = fakeC();
    const cc = client(c.port);
    await cc.tick();
    expect(c.s.bindings[REF1]).not.toHaveProperty("lifecycle");
    const puts = () => c.commits.flat().filter((i) => i.intent === "binding.put");
    const before = puts().length;
    const at = new Date(now).toISOString();
    db.prepare(
      "INSERT INTO lifecycle_ops (id, op, binding_id, generation, phase, started_at, updated_at) VALUES ('l1', 'remove', 'b1', 0, 'waiting', ?, ?)",
    ).run(at, at);
    now += BINDING_WRITE_MS;
    await cc.tick();
    expect(c.s.bindings[REF1]).toMatchObject({ lifecycle: { op: "remove", phase: "waiting" } });
    db.prepare("UPDATE lifecycle_ops SET phase = 'unbinding' WHERE id = 'l1'").run();
    now += BINDING_WRITE_MS;
    await cc.tick();
    expect(c.s.bindings[REF1]).toMatchObject({ lifecycle: { op: "remove", phase: "unbinding" } });
    db.prepare("UPDATE lifecycle_ops SET ended_at = ? WHERE id = 'l1'").run(at);
    now += BINDING_WRITE_MS;
    await cc.tick();
    expect(puts().at(-1)).toMatchObject({ fields: { lifecycle: null } });
    expect(c.s.bindings[REF1]).not.toHaveProperty("lifecycle");
    // No null written for a field `C` does not hold.
    now += BINDING_WRITE_MS;
    await cc.tick();
    expect(puts()).toHaveLength(before + 3);
  });

  it("keeps the unknown fields of a binding's nested maps; no write when nothing known changed", async () => {
    const c = fakeC();
    const cc = client(c.port);
    await cc.tick();
    const pending = c.s.bindings[REF1]?.pending as Record<string, unknown>;
    c.s.bindings[REF1] = { ...c.s.bindings[REF1], pending: { ...pending, futureCounter: 9 } };
    const puts = () => c.commits.flat().filter((i) => i.intent === "binding.put").length;
    const before = puts();
    now += BINDING_WRITE_MS;
    await cc.tick();
    expect(puts()).toBe(before);
    db.prepare("UPDATE bindings SET target_title = 'Renamed' WHERE id = 'b1'").run();
    now += BINDING_WRITE_MS;
    await cc.tick();
    expect(puts()).toBe(before + 1);
    expect(c.s.bindings[REF1]).toMatchObject({
      list: "Renamed",
      pending: { ...pending, futureCounter: 9 },
    });
  });

  it("keeps the unknown fields of service's nested maps while it updates the known ones", async () => {
    const c = fakeC();
    c.s.service = {
      instance: "old",
      kind: "reminders",
      cert: { level: "a", futureCert: "keep" },
      protocol: { v: 1, ops: [], questionKinds: [], futureOption: "keep" },
    };
    const cc = new ControlClient({
      db,
      installation: "i1",
      port: c.port,
      ops: { check: { run: async () => ({ state: "applied" }) } },
      service: () => ({ instance: "x", kind: "reminders", cert: { level: "b" } }),
      status: () => ({ state: "running" }),
      now: () => now,
    });
    await cc.tick();
    expect(c.s.service).toEqual({
      instance: "x",
      kind: "reminders",
      cert: { level: "b", futureCert: "keep" },
      protocol: { v: 1, ops: ["check"], questionKinds: [], futureOption: "keep" },
    });
    const writes = c.commits.flat().filter((i) => i.intent === "service.put").length;
    await cc.tick();
    expect(c.commits.flat().filter((i) => i.intent === "service.put").length).toBe(writes);
  });

  it("cleans a superseded question and its answers 7 days after it was seen; control_exec stays", async () => {
    const c = fakeC();
    c.s.questions.q = { binding: REF1, generation: 0, snapshotHash: "h", superseded: { by: "q2" } };
    c.s.answers.a = { qid: "q", snapshotHash: "h", choice: "x", at: "2026-11-19T10:00:00Z" };
    await client(c.port).tick();
    expect(c.s.events.a).toMatchObject({ state: "rejected", code: "snapshot_changed" });
    now += 6 * 24 * 3600_000;
    await client(c.port).tick();
    expect(c.s.questions.q).toBeDefined();
    now += 2 * 24 * 3600_000;
    await client(c.port).tick();
    expect(c.s.questions.q).toBeUndefined();
    expect(c.s.answers.a).toBeUndefined();
    expect(c.s.events.a).toBeUndefined();
    expect(db.prepare("SELECT state FROM control_exec WHERE id = 'a'").get()).toEqual({
      state: "rejected",
    });
    await client(c.port).tick();
    expect(
      db.prepare("SELECT count(*) AS n FROM meta WHERE key LIKE 'control_superseded:%'").get(),
    ).toEqual({ n: 0 });
  });
});
