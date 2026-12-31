// T§3 mixed versions, the bridge's rows of A§3.5a (E-067): a "v1+" writer (unknown fields, `op`,
// `questions.kind`, `needsAttention.code`), a plugin "N+1" (a simulated writer: another
// `requests[].client`, a command and fields this bridge has never seen) against the bridge 0.6, and
// a `C` whose profile is newer than known. "Simulated" means a fixture of the writer in the test,
// not a build. The workflow mixed-versions.yml runs the files named mixed-versions*.test.ts; its
// `green` output switches on automatic updates in the package.
//
// The harness is control-client.test.ts's: a fake `C` applying the intents the client writes.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serviceControlRosterName } from "@openlfcp/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppHost } from "../src/app/serve.js";
import {
  BINDING_WRITE_MS,
  type BridgeDatabase,
  ControlClient,
  type ControlPort,
  Holds,
  isNewerControlProfile,
  type OpHandler,
  openBridgeDatabase,
  pickControl,
  UPDATE_BRIDGE_REASON,
} from "../src/index.js";
import { fakeC } from "./support/fake-c.js";

const R1 = "11".repeat(32);
const REF1 = Buffer.from(R1, "hex").toString("base64url");
const T0 = Date.parse("2026-11-19T10:00:00Z");

let dir: string;
let db: BridgeDatabase;
let now: number;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lfcp-bridge-mixed-"));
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

const client = (port: ControlPort, ops: Record<string, OpHandler> = {}) =>
  new ControlClient({
    db,
    installation: "i1",
    port,
    ops,
    service: () => ({ instance: "x", kind: "reminders" }),
    status: () => ({ state: "running" }),
    now: () => now,
  });
/** A request as the current plugin writes it. */
const request = (op: string, extra: object = {}) => ({
  op,
  binding: REF1,
  generation: 0,
  args: {},
  client: { app: "0.8.0", protocol: { v: 1 } },
  at: "2026-11-19T09:59:00Z",
  ...extra,
});
const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;

describe('mixed versions: a "v1+" writer against the bridge 0.6 (A§3.5a)', () => {
  it("an unknown field in a request, its args and its client is ignored; the known op runs once", async () => {
    const c = fakeC();
    const seen: unknown[] = [];
    const v1plus = request("check", {
      futureTopLevel: { a: 1 },
      args: { futureArg: "x" },
      client: { app: "9.1.0", protocol: { v: 2, ops: ["check"] }, futureClient: true },
    });
    c.s.requests.r1 = v1plus;
    const ops = {
      check: {
        run: async ({ effect }: { effect: () => boolean }) => {
          seen.push(effect());
          return { state: "applied" as const };
        },
      },
    };
    await client(c.port, ops).tick();
    await client(c.port, ops).tick();
    expect(seen).toEqual([true]);
    expect(c.s.events.r1).toMatchObject({ state: "applied" });
    // The writer's record is the writer's: the bridge never rewrites it.
    expect(c.s.requests.r1).toEqual(v1plus);
  });

  it("an unknown op: rejected{unsupported_op}, no handler runs, no effect on the binding", async () => {
    const c = fakeC();
    let runs = 0;
    const run = async () => {
      runs++;
      return { state: "applied" as const };
    };
    c.s.requests.u1 = request("teleport-tasks", { args: { to: "mars" }, futureField: 1 });
    c.s.requests.u2 = request("check");
    const intents = () => count("SELECT count(*) AS n FROM intents");
    const gens = () => db.prepare("SELECT generation FROM bindings WHERE id = 'b1'").get();
    const [i0, g0] = [intents(), gens()];
    const checkOp = { check: { run } };
    const cc = client(c.port, checkOp);
    await cc.tick();
    await cc.stop();
    await client(c.port, checkOp).tick();
    expect(c.s.events.u1).toMatchObject({ state: "rejected", code: "unsupported_op" });
    // The other request of the same writer is not harmed by it.
    expect(c.s.events.u2).toMatchObject({ state: "applied" });
    expect(runs).toBe(1);
    expect([intents(), gens()]).toEqual([i0, g0]);
    // The refusal is final and remembered: it is not run on a later tick.
    await client(c.port, { "teleport-tasks": { run } }).tick();
    expect(runs).toBe(1);
    expect(c.s.events.u1).toMatchObject({ state: "rejected", code: "unsupported_op" });
  });

  it("a question of an unknown kind with unknown fields stays in `C` untouched; an answer to it is refused", async () => {
    const c = fakeC();
    const q = {
      binding: REF1,
      generation: 0,
      kind: "future_kind",
      anomalyId: "a",
      snapshotHash: "h",
      items: [],
      counts: {},
      options: ["x"],
      at: "2026-11-19T09:00:00Z",
      futureField: { deep: [1, 2] },
    };
    c.s.questions.q1 = q;
    c.s.answers.a1 = { qid: "q1", snapshotHash: "h", choice: "x", at: "2026-11-19T09:59:00Z" };
    await client(c.port).tick();
    expect(c.s.questions.q1).toEqual(q);
    expect(c.s.events.a1).toMatchObject({ state: "rejected" });
    expect(count("SELECT count(*) AS n FROM intents")).toBe(0);
  });

  it("an event of a code the bridge does not know is not rewritten", async () => {
    const c = fakeC();
    const ev = { state: "rejected", code: "future_code", at: "2026-11-19T09:00:00Z", more: 1 };
    c.s.events.other = ev;
    await client(c.port).tick();
    expect(c.s.events.other).toEqual(ev);
  });

  it("unknown fields of a binding and of needsAttention are kept while the bridge writes its own", async () => {
    const c = fakeC();
    const cc = client(c.port);
    await cc.tick();
    c.s.bindings[REF1] = {
      ...c.s.bindings[REF1],
      futureBindingField: "keep",
      needsAttention: { code: "future_code", futureDetail: 1 },
    };
    db.prepare("UPDATE bindings SET target_title = 'Renamed' WHERE id = 'b1'").run();
    now += BINDING_WRITE_MS;
    await cc.tick();
    expect(c.s.bindings[REF1]).toMatchObject({
      list: "Renamed",
      futureBindingField: "keep",
      needsAttention: { code: "future_code", futureDetail: 1 },
    });
    // The bridge's own needs-attention code replaces the one it did not write, and goes away.
    new Holds(db).set("b1", "foreign_bridge");
    now += BINDING_WRITE_MS;
    await cc.tick();
    expect(c.s.bindings[REF1]).toMatchObject({
      futureBindingField: "keep",
      needsAttention: { code: "foreign_bridge" },
    });
  });

  it("service: unknown fields and an unknown protocol member survive the bridge's updates", async () => {
    const c = fakeC();
    c.s.service = {
      futureService: { a: 1 },
      protocol: { v: 1, ops: [], questionKinds: ["future_kind"], futureMember: true },
    };
    await client(c.port, { check: { run: async () => ({ state: "applied" }) } }).tick();
    expect(c.s.service).toMatchObject({
      futureService: { a: 1 },
      protocol: { v: 1, ops: ["check"], futureMember: true },
    });
  });
});

describe("mixed versions: a plugin N+1 against the bridge 0.6 (A§3.5a)", () => {
  it("the bridge advertises only the ops it runs; the N+1 command is not among them", async () => {
    const c = fakeC();
    await client(c.port, { check: { run: async () => ({ state: "applied" }) } }).tick();
    const protocol = (c.s.service as { protocol: { v: number; ops: string[] } }).protocol;
    expect(protocol.v).toBe(1);
    expect(protocol.ops).toEqual(["check"]);
    expect(protocol.ops).not.toContain("set-schedule");
  });

  it("a new command with new fields is refused with the code the plugin explains; its known commands run", async () => {
    const c = fakeC();
    const nPlus1 = { app: "0.9.0", protocol: { v: 1, ops: ["check", "set-schedule"] } };
    c.s.requests.n1 = request("set-schedule", {
      client: nPlus1,
      args: { every: "15m", futureOpt: true },
    });
    c.s.requests.n2 = request("check", { client: nPlus1, args: { deep: true } });
    const ops = { check: { run: async () => ({ state: "applied" as const }) } };
    const cc = client(c.port, ops);
    await cc.tick();
    await cc.stop();
    await client(c.port, ops).tick();
    expect(c.s.events.n1).toMatchObject({ state: "rejected", code: "unsupported_op" });
    expect(c.s.events.n2).toMatchObject({ state: "applied" });
  });

  it("a cancel for a request of the unknown op changes nothing but ends it cancelled or rejected", async () => {
    const c = fakeC();
    c.s.requests.n3 = request("set-schedule");
    c.s.cancels.n3 = { reason: "user", at: "2026-11-19T09:59:30Z", futureField: 1 };
    await client(c.port).tick();
    expect(["cancelled", "rejected"]).toContain(c.s.events.n3?.state);
    expect(count("SELECT count(*) AS n FROM intents")).toBe(0);
  });
});

describe("mixed versions: a profile newer than known (A§3.5a)", () => {
  const url = "wss://x.example/lfcp";
  const entry = (profile: string, extra: object = {}) => ({
    resource: profile,
    profile,
    ready: true,
    url,
    ...extra,
  });

  it("only a higher version of the same family is newer", () => {
    expect(isNewerControlProfile("org.openlfcp.service-control.v2")).toBe(true);
    expect(isNewerControlProfile("org.openlfcp.service-control.v10")).toBe(true);
    expect(isNewerControlProfile("org.openlfcp.service-control.v1")).toBe(false);
    expect(isNewerControlProfile("org.openlfcp.service-control.v0")).toBe(false);
    expect(isNewerControlProfile("org.openlfcp.shared-sections.v2")).toBe(false);
    expect(isNewerControlProfile("org.openlfcp.service-control.v2-beta")).toBe(false);
  });

  it("the bridge opens no newer `C`: it has no client for it, so no request runs", () => {
    expect(pickControl([entry("org.openlfcp.service-control.v2")], url)).toEqual({ newer: true });
  });

  it("a known `C` beside a newer one is still opened, and the update is still asked", () => {
    const known = entry("org.openlfcp.service-control.v1");
    expect(pickControl([entry("org.openlfcp.service-control.v2"), known], url)).toEqual({
      resource: known.resource,
      newer: true,
    });
  });

  it("the roster name of an old plugin (… (needs Shared Tasks 0.8)) does not hide or change `C`", () => {
    const name = serviceControlRosterName("MacBook Air");
    expect(name).toBe("Reminders bridge · MacBook Air (needs Shared Tasks 0.8)");
    const named = entry("org.openlfcp.service-control.v1", { name });
    expect(pickControl([named], url)).toEqual({ resource: named.resource, newer: false });
  });

  it("a newer `C` on another coordinator does not count", () => {
    expect(
      pickControl([entry("org.openlfcp.service-control.v2", { url: "wss://other/" })], url),
    ).toEqual({ newer: false });
  });

  it("the menu is told: the host status stays running and carries reason update_bridge", async () => {
    const lines: string[] = [];
    const host = new AppHost({
      home: dir,
      version: "0.6.1-test",
      pid: 1,
      start: async () => ({ stop: async () => {}, updateRequired: () => true }),
      sections: () => [],
      write: (l) => lines.push(l),
      log: () => {},
    });
    await host.begin();
    const statuses = lines.map((l) => JSON.parse(l)).filter((e) => e.type === "status");
    expect(statuses.at(-1)).toMatchObject({ state: "running", reason: UPDATE_BRIDGE_REASON });
    expect(UPDATE_BRIDGE_REASON).toBe("update_bridge");
  });
});
