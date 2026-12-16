// L0 of E-032: the pair-section op's admission — at most 8 sections, turned-off ones counted,
// only Remove frees one (A§5.2, E11) —, the cancel dropping an unapproved D_X, and the
// ControlClient's side: pair-section's steps request-ready → ready → applied, and a 429 backed off
// with full jitter (5 s…5 min) and never before the connection budget's own backoff.

import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PrincipalId } from "@openlfcp/core";
import type {
  ServiceControlIntent,
  ServiceControlRequest,
  ServiceControlValidation,
} from "@openlfcp/shared-objects/service-control";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type BridgeDatabase,
  ControlClient,
  ControlExec,
  type ControlPort,
  type OpHandler,
  openBridgeDatabase,
  pairSectionOp,
  sectionsTaken,
} from "../src/index.js";
import { ConnectionBudget } from "../src/lfcp/budget.js";

const T0 = Date.parse("2026-11-19T10:00:00Z");
const root = new Uint8Array(32).fill(7) as unknown as PrincipalId;
const hex = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const ref = (h: string) => Buffer.from(h, "hex").toString("base64url");
const LINK = "lfcp://pair?x#secret";

let dir: string;
let db: BridgeDatabase;
let now: number;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lfcp-bridge-ps-"));
  db = openBridgeDatabase(join(dir, "bridge.sqlite"));
  now = T0;
  db.prepare(
    "INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES ('base', 'b', 'p', 'r', 'l', 'x')",
  ).run();
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const bind = (n: number, state = "active") =>
  db
    .prepare(
      "INSERT INTO bindings (id, installation_id, resource_id, adapter, transport, state, created_at) VALUES (?, 'base', ?, 'apple-reminders', 'eventkit', ?, 'x')",
    )
    .run(`b${n}-${state}`, hex(n), state);
const pairing = (rid: string, n: number, installation = `section-${n}`) =>
  db
    .prepare("INSERT INTO meta (key, value) VALUES (?, ?)")
    .run(`section.${rid}`, JSON.stringify({ installation, x: hex(n) }));
const request = (n: number, link: unknown = LINK): ServiceControlRequest => ({
  op: "pair-section",
  binding: ref(hex(n)),
  args: { link },
  client: { app: "obsidian", protocol: 1 },
  at: "2026-11-19T09:59:00Z",
});
const op = () =>
  pairSectionOp({
    db,
    installation: "base",
    installations: join(dir, "installations"),
    budget: new ConnectionBudget(),
    write: async () => {},
    written: () => false,
  });

describe("pair-section admission (A§5.2)", () => {
  it("the 9th section is capacity: turned-off bindings and pairings under way count, removed ones do not", () => {
    for (let n = 1; n <= 6; n++) bind(n);
    // Turned off (a paused binding keeps its row): still a section of this bridge.
    bind(7, "pending_dry_run");
    bind(20, "removed");
    pairing("r8", 8);
    expect(sectionsTaken(db).size).toBe(8);
    expect(op().check?.(request(9), undefined)).toEqual({ state: "rejected", code: "capacity" });
    // A section already among the 8 takes no new slot.
    expect(op().check?.(request(8), undefined)).toBeUndefined();
    // Remove: the binding gone, the section's installation revoked — the slot is free.
    db.prepare("UPDATE bindings SET state = 'removed' WHERE id = 'b1-active'").run();
    expect(op().check?.(request(9), undefined)).toBeUndefined();
    db.prepare(
      "INSERT INTO installations (id, dir, principal, root, label, created_at, status) VALUES ('section-8', 'd', 'p', 'r', 'l', 'x', 'revoked')",
    ).run();
    expect(sectionsTaken(db).size).toBe(6);
  });

  it("a request without a pairing link or section is not permitted", () => {
    expect(op().check?.(request(1, 5), undefined)).toEqual({
      state: "rejected",
      code: "not_permitted",
    });
    expect(op().check?.(request(1, "https://x"), undefined)).toMatchObject({
      code: "not_permitted",
    });
    expect(op().check?.({ ...request(1), binding: "%%" }, undefined)).toMatchObject({
      code: "not_permitted",
    });
  });

  it("a cancel before the consume drops the unapproved D_X: its directory and journal", () => {
    pairing("r1", 1);
    const d = join(dir, "installations", "section-1");
    mkdirSync(d, { recursive: true });
    const p = op();
    const exec = new ControlExec(db, { dropUnapprovedDevice: (row) => p.drop(row.id) });
    exec.admit({
      kind: "request",
      id: "r1",
      op: "pair-section",
      binding: ref(hex(1)),
      author: "root",
    });
    expect(exec.beforeEffect("r1", false)).toBe("go");
    exec.advance("r1", "request-ready");
    expect(exec.cancel("r1")).toBe("cancelled");
    expect(existsSync(d)).toBe(false);
    expect(db.prepare("SELECT 1 FROM meta WHERE key = 'section.r1'").get()).toBeUndefined();
  });
});

/** A `C` holding one request; it applies the events the client writes. */
function fakeC() {
  const s = {
    requests: {} as Record<string, unknown>,
    answers: {},
    cancels: {},
    events: {} as Record<string, Record<string, unknown>>,
    written: [] as string[],
    questions: {},
    bindings: {},
    approvals: {},
    pairing: {},
  };
  const port: ControlPort = {
    state: () => s as unknown as ServiceControlValidation,
    authorOf: () => root,
    commit: async (intents: readonly ServiceControlIntent[]) => {
      for (const i of intents)
        if (i.intent === "event.put") {
          const { intent: _, id, ...e } = i;
          s.events[id] = e;
          s.written.push(i.state);
        }
      return { kind: "acknowledged" };
    },
  };
  return { s, port };
}

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};
const client = (port: ControlPort, h: OpHandler, extra: object = {}) =>
  new ControlClient({
    db,
    installation: "base",
    port,
    ops: { "pair-section": h },
    service: () => ({ instance: "x", kind: "reminders" }),
    status: () => ({ state: "running" }),
    now: () => now,
    ...extra,
  });

describe("ControlClient and pair-section", () => {
  it("steps request-ready → ready → applied", async () => {
    const c = fakeC();
    c.s.requests.r = request(1);
    const outs = [
      { step: "request-ready" },
      { wait: true },
      { step: "ready" },
      { state: "applied" },
    ];
    let runs = 0;
    const cc = client(c.port, {
      run: async ({ effect }) => {
        effect();
        return outs[runs++] as never;
      },
    });
    // A step runs the row again at once; a wait, at the next tick.
    for (let i = 0; i < 3; i++) {
      await cc.tick();
      await settle();
    }
    await cc.stop();
    expect(runs).toBe(4);
    expect(c.s.written).toEqual(["executing", "request-ready", "ready", "applied"]);
  });

  it("server_429: full jitter 5 s…5 min growing with the 429s, never before the budget's backoff", async () => {
    const c = fakeC();
    c.s.requests.r = request(1);
    const budget = new ConnectionBudget({ now: () => now, random: () => 0 });
    let runs = 0;
    const cc = client(
      c.port,
      {
        run: async ({ effect }) => {
          effect();
          runs++;
          return { repeat: "server_429" };
        },
      },
      { budget, random: () => 1 },
    );
    const runAt = async (wait: number) => {
      const before = runs;
      now += wait - 1;
      await cc.tick();
      await settle();
      expect(runs).toBe(before);
      now += 1;
      await cc.tick();
      await settle();
      expect(runs).toBe(before + 1);
    };
    await cc.tick();
    await settle();
    expect(runs).toBe(1);
    expect(c.s.events.r).toMatchObject({ state: "executing", code: "server_429" });
    // The 1st 429 in a row: up to 10 s; the 2nd: 20 s; … capped at 5 min.
    await runAt(10_000);
    await runAt(20_000);
    await runAt(40_000);
    await runAt(80_000);
    await runAt(160_000);
    await runAt(300_000);
    await runAt(300_000);
    // The budget's own backoff (a 429 on another connection, Retry-After 15 min) is longer: the
    // row waits for it.
    budget.rateLimited(900_000);
    await runAt(300_000);
    await runAt(600_000);
    await cc.stop();
  });
});
