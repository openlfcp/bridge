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
import { principalDescriptor } from "@openlfcp/wire";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type BridgeDatabase,
  ControlClient,
  ControlExec,
  type ControlPort,
  type OpHandler,
  openBridgeDatabase,
  pairSectionOp,
  sectionInstallation,
  sectionsTaken,
} from "../src/index.js";
import { ConnectionBudget } from "../src/lfcp/budget.js";

const sdk = vi.hoisted(() => ({ completePairing: vi.fn() }));
vi.mock("@openlfcp/client", async (actual) => ({
  ...(await actual<typeof import("@openlfcp/client")>()),
  completePairing: sdk.completePairing,
}));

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
const op = (o: Partial<Parameters<typeof pairSectionOp>[0]> = {}) =>
  pairSectionOp({
    db,
    installation: "base",
    installations: join(dir, "installations"),
    budget: new ConnectionBudget(),
    write: async () => {},
    written: () => false,
    published: () => undefined,
    ...o,
  });
/** A D_X that opens without a network (the SDK's flows are not reached, or mocked). */
const fakeNode = async () =>
  ({
    close: () => {},
    flow: {},
    installation: { signer: { descriptor: { principalId: new Uint8Array(32) } } },
  }) as never;
/** Runs the op for `rid` on X = hex(n), its row in `state`. */
const runAt = (p: ReturnType<typeof op>, rid: string, n: number, state: string) =>
  p.run({
    row: { id: rid, state } as never,
    entry: request(n),
    effect: () => true,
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
    // A section already among the 8 takes no new slot (a bound one; a paired one is E11's).
    expect(op().check?.(request(1), undefined)).toBeUndefined();
    // Remove: the binding gone, the section's installation revoked — the slot is free.
    db.prepare("UPDATE bindings SET state = 'removed' WHERE id = 'b1-active'").run();
    expect(op().check?.(request(9), undefined)).toBeUndefined();
    db.prepare(
      "INSERT INTO installations (id, dir, principal, root, label, created_at, status) VALUES ('section-8', 'd', 'p', 'r', 'l', 'x', 'revoked')",
    ).run();
    expect(sectionsTaken(db).size).toBe(6);
  });

  it("E11: a section with its Principal (paired, or under way) gets no second one", async () => {
    pairing("r1", 1);
    expect(op().check?.(request(1), undefined)).toEqual({
      state: "rejected",
      code: "not_permitted",
    });
    db.prepare(
      "INSERT INTO installations (id, dir, principal, root, label, created_at, status) VALUES ('section-1', 'd', 'p', 'r', 'l', 'x', 'frozen')",
    ).run();
    expect(op().check?.(request(1), undefined)).toMatchObject({ code: "not_permitted" });
    // Admitted anyway (two rows at once): its run makes no D_X.
    expect(await runAt(op({ open: fakeNode }), "r2", 1, "executing")).toEqual({
      state: "failed",
      code: "not_permitted",
    });
    expect(db.prepare("SELECT 1 FROM meta WHERE key = 'section.r2'").get()).toBeUndefined();
    // Removed (its installation revoked): X may be paired again.
    db.prepare("UPDATE installations SET status = 'revoked' WHERE id = 'section-1'").run();
    expect(op().check?.(request(1), undefined)).toBeUndefined();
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
  it("a cancel once the pairing is recorded, before ready: no cancel, the journal stays (A§4.4)", async () => {
    const x = hex(1);
    db.prepare("INSERT INTO meta (key, value) VALUES ('section.r1', ?)").run(
      JSON.stringify({ installation: "section-1", x, operation: "op-1" }),
    );
    sdk.completePairing.mockResolvedValue({
      kind: "approved",
      certificate: {},
      candidates: [{ resource: Buffer.from(x, "hex"), status: "ready" }],
    });
    let cancelled: string | undefined;
    const p = op({
      open: fakeNode,
      written: () => true,
      published: () => "request-ready",
      // The cancel comes while the running process opens the recorded installation.
      opened: async () => {
        cancelled = exec.cancel("r1");
      },
    });
    const exec = new ControlExec(db, { dropUnapprovedDevice: (row) => p.drop(row.id) });
    exec.admit({ kind: "request", id: "r1", op: "pair-section", binding: ref(x), author: "root" });
    exec.advance("r1", "request-ready");
    const row = exec.get("r1");
    if (row === undefined) throw new Error("no control_exec row");
    const out = await p.run({
      row,
      entry: request(1),
      effect: () => exec.beforeEffect(row.id, false) === "go",
    });
    sdk.completePairing.mockReset();
    expect(out).toEqual({ step: "ready" });
    expect(cancelled).toBe("noncancellable");
    expect(exec.get("r1")?.state).toBe("request-ready");
    expect(sectionInstallation(db, x)).toBe("section-1");
    exec.advance("r1", "ready");
  });
});

describe("pair-section after a restart (A§3.3)", () => {
  const journal = (rid: string, extra: object) =>
    db
      .prepare("INSERT INTO meta (key, value) VALUES (?, ?)")
      .run(
        `section.${rid}`,
        JSON.stringify({ installation: "section-1", x: hex(1), operation: "op-1", ...extra }),
      );

  it("pairing/<rid> written, the row not moved: request-ready is taken and published first", async () => {
    journal("r1", {});
    const events: Record<string, string> = {};
    const p = op({ open: fakeNode, written: () => true, published: (rid) => events[rid] });
    expect(await runAt(p, "r1", 1, "executing")).toEqual({ step: "request-ready" });
    expect(await runAt(p, "r1", 1, "request-ready")).toEqual({ wait: true });
    expect(sdk.completePairing).not.toHaveBeenCalled();
  });

  it("the installation recorded, the row not moved: ready is taken and published before applied", async () => {
    journal("r1", { ready: true });
    const events: Record<string, string> = { r1: "request-ready" };
    const p = op({ published: (rid) => events[rid] });
    expect(await runAt(p, "r1", 1, "executing")).toEqual({ step: "ready" });
    expect(await runAt(p, "r1", 1, "request-ready")).toEqual({ step: "ready" });
    expect(await runAt(p, "r1", 1, "ready")).toEqual({ wait: true });
    events.r1 = "ready";
    expect(await runAt(p, "r1", 1, "ready")).toEqual({ state: "applied" });
  });

  it("the installation recorded: the running process opens it once D_X's storage is closed", async () => {
    journal("r1", {});
    sdk.completePairing.mockResolvedValue({
      kind: "approved",
      certificate: {},
      candidates: [{ resource: Buffer.from(hex(1), "hex"), status: "ready" }],
    });
    const seen: string[] = [];
    const p = op({
      open: async () =>
        ({ ...((await fakeNode()) as object), close: () => seen.push("closed") }) as never,
      written: () => true,
      published: () => "request-ready",
      opened: async (id) => {
        seen.push(`opened ${id}`);
        expect(sectionInstallation(db, hex(1))).toBe(id);
      },
    });
    expect(sectionInstallation(db, hex(1))).toBeUndefined();
    expect(await runAt(p, "r1", 1, "request-ready")).toEqual({ step: "ready" });
    expect(seen).toEqual(["closed", "opened section-1"]);
    sdk.completePairing.mockReset();
  });

  it("an open that fails does not fail the pairing; the row's next run opens it again", async () => {
    journal("r1", { ready: true });
    db.prepare(
      "INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES ('section-1', 'd', 'p', 'r', 'l', 'x')",
    ).run();
    const tries: string[] = [];
    const p = op({
      published: () => "request-ready",
      opened: async (id) => {
        tries.push(id);
        if (tries.length === 1) throw new Error("no storage");
      },
    });
    expect(await runAt(p, "r1", 1, "request-ready")).toEqual({ step: "ready" });
    expect(await runAt(p, "r1", 1, "ready")).toEqual({ wait: true });
    expect(tries).toEqual(["section-1", "section-1"]);
    expect(sectionInstallation(db, hex(1))).toBe("section-1");
    // Revoked (Remove): no installation of X any more.
    db.prepare("UPDATE installations SET status = 'revoked' WHERE id = 'section-1'").run();
    expect(sectionInstallation(db, hex(1))).toBeUndefined();
  });

  it("after the consume, a 429 on D_X's connection is server_429 (ControlClient's backoff)", async () => {
    journal("r1", {});
    sdk.completePairing.mockResolvedValue({ kind: "approved", certificate: null, candidates: [] });
    const budget = new ConnectionBudget();
    const p = op({
      open: fakeNode,
      budget,
      written: () => true,
      published: () => "request-ready",
    });
    // Not approved through yet, no 429: the row waits.
    expect(await runAt(p, "r1", 1, "request-ready")).toEqual({ wait: true });
    budget.rateLimited();
    expect(await runAt(p, "r1", 1, "request-ready")).toEqual({ repeat: "server_429" });
    sdk.completePairing.mockReset();
  });
});

/** A `C` holding one request; it applies the events the client writes. */
function fakeC() {
  const s = {
    requests: {} as Record<string, unknown>,
    answers: {},
    cancels: {} as Record<string, unknown>,
    events: {} as Record<string, Record<string, unknown>>,
    written: [] as string[],
    intents: [] as string[],
    questions: {},
    bindings: {},
    approvals: {},
    pairing: {},
  };
  const port: ControlPort = {
    state: () => s as unknown as ServiceControlValidation,
    authorOf: () => root,
    commit: async (intents: readonly ServiceControlIntent[]) => {
      for (const i of intents) s.intents.push(i.intent);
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

  it("two sections in one tick: the slot is taken at admission, the 9th is rejected{capacity}", async () => {
    for (let n = 1; n <= 7; n++) bind(n);
    const c = fakeC();
    c.s.requests.r8 = request(8);
    c.s.requests.r9 = request(9);
    const p = op();
    const cc = client(c.port, { ...p, run: async () => ({ wait: true }) });
    await cc.tick();
    await settle();
    await cc.stop();
    expect(c.s.events.r9).toMatchObject({ state: "rejected", code: "capacity" });
    expect(c.s.events.r8?.state).not.toBe("rejected");
    expect(sectionsTaken(db).size).toBe(8);
    expect(db.prepare("SELECT 1 FROM meta WHERE key = 'section.r9'").get()).toBeUndefined();
  });

  it("a cancel seen by the tick writing pairing/<rid>: no pairing.create, the journal stays dropped", async () => {
    const c = fakeC();
    c.s.requests.r1 = request(1);
    let cc: ControlClient | undefined;
    const p = op({
      // D_X with a descriptor pairing/<rid> can carry.
      open: async () =>
        ({
          close: () => {},
          flow: {},
          installation: {
            signer: { descriptor: principalDescriptor(new Uint8Array(32), new Uint8Array(32)) },
          },
        }) as never,
      newId: () => "section-1",
      write: (i) => (cc as ControlClient).write(i),
    });
    const errors: unknown[] = [];
    let out: unknown;
    cc = client(
      c.port,
      {
        check: (e, b) => p.check?.(e, b),
        plan(entry, binding, rid) {
          const ids = p.plan?.(entry, binding, rid) ?? [];
          // requestPairing done: the operation is journaled, pairing/<rid> comes next.
          const v = JSON.parse(
            (
              db.prepare("SELECT value FROM meta WHERE key = ?").get(`section.${rid}`) as {
                value: string;
              }
            ).value,
          );
          db.prepare("UPDATE meta SET value = ? WHERE key = ?").run(
            JSON.stringify({ ...v, operation: "op-1" }),
            `section.${rid}`,
          );
          return ids;
        },
        run: async (x) => {
          out = await p.run({
            ...x,
            effect: () => {
              const go = x.effect();
              c.s.cancels.r1 = {};
              return go;
            },
          });
          return out as never;
        },
      },
      {
        exec: new ControlExec(db, { dropUnapprovedDevice: (row) => p.drop(row.id) }),
        onError: (e: unknown) => errors.push(e),
      },
    );
    await cc.tick();
    await settle();
    await cc.stop();
    expect(out).toEqual({ wait: true });
    expect(errors).toEqual([]);
    expect(c.s.intents).not.toContain("pairing.create");
    expect(c.s.events.r1).toMatchObject({ state: "cancelled" });
    expect(db.prepare("SELECT 1 FROM meta WHERE key = 'section.r1'").get()).toBeUndefined();
    expect(sectionsTaken(db).size).toBe(0);
    expect(existsSync(join(dir, "installations", "section-1"))).toBe(false);
  });
});
