// E-033.2: the `preview` op of a ControlClient over a profile-validating `C` in memory (A§6.1):
// `bindings/<X>` with state "preview" before any binding row, kept across a reopen of the store,
// and without Turn on on an uncertified OS (A§9.1). L2, through the run process's wiring against
// the reference server, is preview-op.live.test.ts.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LfcpTask } from "@openlfcp/bridge-reminders/adapter";
import { generateObjectId, type PrincipalId, type ResourceId, toBase64url } from "@openlfcp/core";
import { principalRef } from "@openlfcp/shared-objects";
import {
  type ServiceControlIntent,
  ServiceControlReplica,
  type ServiceControlSignerClass,
} from "@openlfcp/shared-objects/service-control";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { preview } from "../src/control/preview.js";
import {
  BINDING_WRITE_MS,
  type BridgeDatabase,
  ControlClient,
  type ControlPort,
  openBridgeDatabase,
  type PreviewSource,
  previewBindings,
  previewOp,
  SECTION_TITLE_MAX,
  sectionTitle,
  storedPreview,
  type TurnOnGate,
} from "../src/index.js";

const id = (n: number) => new Uint8Array(32).fill(n);
const A = id(1) as unknown as PrincipalId; // C's root
const B = id(2) as unknown as PrincipalId; // the bridge
const P = id(3) as unknown as PrincipalId; // a personal device of A
const C = id(4) as unknown as ResourceId;
const X = id(9); // the paired section
const XHEX = Buffer.from(X).toString("hex");
const XREF = toBase64url(X);
const T0 = Date.parse("2026-12-18T10:00:00Z");
const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;
const ME = "root-me";

/** `C` in memory: every change admitted by the profile as the server's clients would admit it. */
function replicaC() {
  const replica = ServiceControlReplica.empty({ resource: C, root: A, genesisSigner: A });
  const seq = new Map<string, number>();
  const write = (
    signer: PrincipalId,
    signerClass: ServiceControlSignerClass,
    intents: readonly ServiceControlIntent[],
  ) => {
    const k = toBase64url(signer as unknown as Uint8Array);
    const actorSeq = (seq.get(k) ?? 0) + 1;
    replica.write({ signer, signerClass, actorSeq }, intents);
    seq.set(k, actorSeq);
  };
  write(A, "root", [{ intent: "initialize", attemptId: "attempt-1", createdAt: iso(T0) }]);
  write(A, "root", [
    {
      intent: "approval.create",
      approval: {
        role: "base",
        resource: toBase64url(C as unknown as Uint8Array),
        principal: principalRef(B),
        certDigest: toBase64url(id(5)),
        certId: toBase64url(id(6)),
        generation: 0,
        origin: "attempt-1",
        at: iso(T0),
      },
    },
  ]);
  const rejected: string[] = [];
  const port: ControlPort = {
    state: () => replica.validate(),
    authorOf: (container, key) =>
      replica
        .creatorsOf(container, key)
        .find((c) => c.writerClass === "root" || c.writerClass === "personal")?.signer,
    commit: async (intents) => {
      try {
        write(B, "service-device", intents);
        return { kind: "acknowledged" };
      } catch (e) {
        rejected.push(String(e));
        return { kind: "rejected", reason: String(e) };
      }
    },
  };
  /** A personal device asks for a preview of `x`. */
  const ask = (x: string, args: Record<string, unknown> = {}) => {
    const rid = generateObjectId();
    write(P, "personal", [
      {
        intent: "request.create",
        rid,
        request: {
          op: "preview",
          binding: x,
          args,
          client: { app: "obsidian", protocol: 1 },
          at: iso(T0),
        },
      },
    ]);
    return rid;
  };
  return { port, ask, rejected };
}

const task = (tid: string, over: Partial<LfcpTask> = {}): LfcpTask => ({
  id: tid,
  lifecycle: "active",
  title: `Task ${tid}`,
  status: "todo",
  priority: "none",
  assignees: {},
  ...over,
});
const TASKS: readonly LfcpTask[] = [
  task("a", { assignees: { [ME]: true }, title: "Buy milk" }),
  task("b", { due: "2026-12-20", title: "Call the plumber" }),
  task("c", { title: "Someday" }),
  task("d", { assignees: { other: true }, title: "Their task" }),
  task("e", { assignees: { [ME]: true }, status: "done", title: "Done already" }),
  task("f", { title: "x".repeat(120), due: "2026-12-21" }),
];

let dir: string;
let file: string;
let db: BridgeDatabase;
let now: number;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lfcp-bridge-pv-"));
  file = join(dir, "bridge.sqlite");
  db = openBridgeDatabase(file);
  now = T0;
  db.prepare(
    "INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES ('base', 'b', 'p', 'r', 'l', 'x')",
  ).run();
  // pair-section recorded X's own installation (A§4.3).
  db.prepare(
    "INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES ('section-1', 's', 'p', 'r', 'l', 'x')",
  ).run();
  db.prepare("INSERT INTO meta (key, value) VALUES ('section.r0', ?)").run(
    JSON.stringify({ installation: "section-1", x: XHEX, operation: "op", ready: true }),
  );
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const source = (o: { live?: boolean; lists?: readonly string[] } = {}) => {
  const asked: string[] = [];
  const s: PreviewSource = {
    section: async (installation, x) => {
      asked.push(`${installation} ${x}`);
      return {
        view: { tasks: TASKS, unreadable: ["z"], live: o.live ?? true },
        title: "Work",
        me: ME,
      };
    },
    lists: async () => o.lists ?? ["LFCP · Work", "Groceries"],
  };
  return { s, asked };
};

const CERTIFIED: TurnOnGate = { writes: true, state: "certified" };
const client = (
  port: ControlPort,
  gate: { current: TurnOnGate },
  src: PreviewSource = source().s,
) => {
  let n = 0;
  return new ControlClient({
    db,
    installation: "base",
    port,
    ops: {
      preview: previewOp({
        db,
        installation: "base",
        source: src,
        shown: (ref) =>
          (port.state()?.bindings[ref] as { preview?: { id?: string } } | undefined)?.preview?.id,
        now: () => now,
        newId: () => `pv-${++n}`,
      }),
    },
    previews: () => previewBindings(db, "base", gate.current),
    service: () => ({
      instance: "bridge-l2",
      kind: "reminders",
      label: "Test Mac",
      platform: "macos",
      app: "0.6.0",
      artifactSliceId: "",
      macos: "15.0",
      cert: { state: gate.current.state, manifestSeq: 0, certTestMode: false },
      capacity: { sections: 1, max: 8, devicesFree: 7 },
    }),
    status: () => ({ state: "running" }),
    now: () => now,
  });
};
const settle = async (cc: ControlClient) => {
  for (let i = 0; i < 4; i++) {
    await cc.tick();
    await new Promise((r) => setTimeout(r, 0));
  }
};
const expected = () =>
  preview({
    id: "pv-1",
    now: T0,
    filter: "default",
    me: ME,
    tasks: TASKS,
    unreadable: ["z"],
    section: "Work",
    existingLists: ["LFCP · Work", "Groceries"],
  });

describe("E-033.2: preview publishes bindings/<X> before any binding row (A§6.1)", () => {
  it("state preview with planHash, counts, examples and labels; C admits it", async () => {
    const c = replicaC();
    const src = source();
    const cc = client(c.port, { current: CERTIFIED }, src.s);
    const rid = c.ask(XREF);
    await settle(cc);
    await cc.stop();

    expect(c.rejected).toEqual([]);
    expect(c.port.state()?.events[rid]).toMatchObject({ state: "applied" });
    expect(src.asked).toEqual([`section-1 ${XHEX}`]);
    expect(db.prepare("SELECT count(*) AS n FROM bindings").get()).toEqual({ n: 0 });
    const p = expected();
    expect(p.counts).toEqual({
      included: 3,
      excluded: 4,
      byReason: { assigned_to_others: 1, done: 1, unassigned_no_due: 1, unreadable: 1 },
    });
    const entry = c.port.state()?.bindings[XREF] as Record<string, unknown>;
    expect(entry).toMatchObject({
      state: "preview",
      generation: 0,
      list: "LFCP · Work 2",
      filter: "default",
      pending: { toApple: 0, toLfcp: 0 },
      refused: 0,
      unconfirmed: 0,
      preview: {
        id: "pv-1",
        planHash: p.planHash,
        filter: "default",
        list: "LFCP · Work 2",
        items: ["Buy milk", "Call the plumber", `${"x".repeat(79)}…`],
        counts: {
          included: 3,
          excluded: 4,
          assigned_to_others: 1,
          done: 1,
          unassigned_no_due: 1,
          unreadable: 1,
          cancelled: 0,
          deleted: 0,
        },
        filterLabel: "Assigned to me, plus unassigned tasks with a due date",
        excluded: [
          { reason: "done", title: "Done already" },
          { reason: "unassigned_no_due", title: "Someday" },
        ],
        createdAt: iso(T0),
        turnOn: true,
        blocked: "",
      },
    });
    const pv = entry.preview as { labels: Record<string, string> };
    expect(pv.labels.done).toBeTypeOf("string");
  });

  it("the preview survives a restart: a new host over the same store republishes it", async () => {
    const before = replicaC();
    const cc = client(before.port, { current: CERTIFIED });
    before.ask(XREF);
    await settle(cc);
    await cc.stop();
    const published = before.port.state()?.bindings[XREF];
    expect(published).toMatchObject({ state: "preview" });

    // The process restarts: the store reopened, nothing kept in memory, `C` read afresh.
    db.close();
    db = openBridgeDatabase(file);
    expect(storedPreview(db, XHEX)?.preview.planHash).toBe(expected().planHash);
    const after = replicaC();
    now = T0 + 5 * 60_000;
    const again = client(after.port, { current: CERTIFIED }, source({ live: false }).s);
    await settle(again);
    await again.stop();
    expect(after.rejected).toEqual([]);
    expect(after.port.state()?.bindings[XREF]).toEqual(published);
  });

  it("a section not paired, an unknown filter or a section already bound is rejected{not_permitted}", async () => {
    const c = replicaC();
    const cc = client(c.port, { current: CERTIFIED });
    const unpaired = c.ask(toBase64url(id(8)));
    const badFilter = c.ask(XREF, { filter: "everything" });
    await settle(cc);
    db.prepare(
      "INSERT INTO bindings (id, installation_id, resource_id, adapter, transport, state, created_at) VALUES ('b1', 'section-1', ?, 'apple-reminders', 'eventkit', 'active', 'x')",
    ).run(XHEX);
    const bound = c.ask(XREF);
    await settle(cc);
    await cc.stop();
    for (const rid of [unpaired, badFilter, bound])
      expect(c.port.state()?.events[rid]).toMatchObject({
        state: "rejected",
        code: "not_permitted",
      });
    expect(storedPreview(db, XHEX)).toBeUndefined();
  });

  it("after Remove the preview carries the next generation, not 0 (A§6.3 reconnect)", async () => {
    // X was bound twice before and removed each time; the old section installation is revoked.
    for (const [bid, g] of [
      ["b0", 0],
      ["b1", 1],
    ] as const)
      db.prepare(
        `INSERT INTO bindings (id, installation_id, resource_id, adapter, transport, state, generation,
           created_at) VALUES (?, 'section-1', ?, 'apple-reminders', 'eventkit', 'removed', ?, 'x')`,
      ).run(bid, XHEX, g);
    const c = replicaC();
    const cc = client(c.port, { current: CERTIFIED });
    const rid = c.ask(XREF);
    await settle(cc);
    await cc.stop();
    expect(c.rejected).toEqual([]);
    expect(c.port.state()?.events[rid]).toMatchObject({ state: "applied" });
    expect(c.port.state()?.bindings[XREF]).toMatchObject({ state: "preview", generation: 2 });
  });

  it("a section not caught up, or Reminders lists not readable, runs the row again", async () => {
    const c = replicaC();
    let live = false;
    let lists: readonly string[] | undefined;
    const src: PreviewSource = {
      section: async () => ({
        view: { tasks: TASKS, unreadable: [], live },
        title: "Work",
        me: ME,
      }),
      lists: async () => lists,
    };
    const cc = client(c.port, { current: CERTIFIED }, src);
    const rid = c.ask(XREF);
    await settle(cc);
    expect(c.port.state()?.events[rid]).toMatchObject({ state: "executing" });
    live = true;
    now += 6 * 60_000;
    await settle(cc);
    expect(c.port.state()?.events[rid]).toMatchObject({ state: "executing" });
    lists = [];
    now += 6 * 60_000;
    await settle(cc);
    await cc.stop();
    expect(c.port.state()?.events[rid]).toMatchObject({ state: "applied" });
    expect(c.port.state()?.bindings[XREF]).toMatchObject({ state: "preview", list: "LFCP · Work" });
  });
});

describe("E-033.2: an uncertified OS (A§9.1)", () => {
  it("the preview is published without Turn on; once certified, Turn on is offered", async () => {
    const c = replicaC();
    const gate = { current: { writes: false, state: "uncertified" } as TurnOnGate };
    const cc = client(c.port, gate);
    const rid = c.ask(XREF);
    await settle(cc);
    expect(c.rejected).toEqual([]);
    expect(c.port.state()?.events[rid]).toMatchObject({ state: "applied" });
    expect(c.port.state()?.bindings[XREF]).toMatchObject({
      state: "preview",
      preview: { planHash: expected().planHash, turnOn: false, blocked: "uncertified" },
    });

    gate.current = CERTIFIED;
    now += BINDING_WRITE_MS;
    await settle(cc);
    await cc.stop();
    expect(c.port.state()?.bindings[XREF]).toMatchObject({
      state: "preview",
      preview: { planHash: expected().planHash, turnOn: true, blocked: "" },
    });
  });
});

describe("E-033.2: the preview C shows is the one applied (§4 SC7)", () => {
  it("a long section title and long example titles stay within the entry's 4 KiB", async () => {
    const c = replicaC();
    const wide = "😀".repeat(200);
    const tasks = [1, 2, 3, 4, 5, 6].map((n) =>
      task(`t${n}`, { title: `${n}${wide}`, due: "2026-12-20", assignees: { [ME]: true } }),
    );
    const done = [1, 2].map((n) => task(`d${n}`, { title: `${n}${wide}`, status: "done" }));
    const src: PreviewSource = {
      section: async () => ({
        view: { tasks: [...tasks, ...done], unreadable: [], live: true },
        title: `Work ${"é".repeat(2_500)}`,
        me: ME,
      }),
      lists: async () => [],
    };
    const cc = client(c.port, { current: CERTIFIED }, src);
    const rid = c.ask(XREF);
    await settle(cc);
    await cc.stop();
    expect(c.rejected).toEqual([]);
    expect(c.port.state()?.events[rid]).toMatchObject({ state: "applied" });
    const kept = storedPreview(db, XHEX)?.preview;
    expect(kept?.list).toBe(`LFCP · ${sectionTitle(`Work ${"é".repeat(2_500)}`)}`);
    expect([...sectionTitle(`Work ${"é".repeat(2_500)}`)]).toHaveLength(SECTION_TITLE_MAX);
    expect(c.port.state()?.bindings[XREF]).toMatchObject({
      state: "preview",
      list: kept?.list,
      preview: { list: kept?.list, planHash: kept?.planHash },
    });
  });

  it("a second preview is applied only once C shows it, after the binding's write limit", async () => {
    const c = replicaC();
    const cc = client(c.port, { current: CERTIFIED });
    c.ask(XREF);
    await settle(cc);
    now += 10_000;
    const second = c.ask(XREF, { filter: "mine" });
    await settle(cc);
    expect(c.port.state()?.events[second]).toMatchObject({ state: "executing" });
    expect(c.port.state()?.bindings[XREF]).toMatchObject({ filter: "default" });
    now += BINDING_WRITE_MS;
    await settle(cc);
    await cc.stop();
    expect(c.rejected).toEqual([]);
    expect(c.port.state()?.events[second]).toMatchObject({ state: "applied" });
    expect(c.port.state()?.bindings[XREF]).toMatchObject({
      filter: "mine",
      preview: { id: storedPreview(db, XHEX)?.preview.id, filter: "mine" },
    });
  });

  it("a preview replaced before C showed it is stale", async () => {
    const c = replicaC();
    const cc = client(c.port, { current: CERTIFIED });
    c.ask(XREF);
    await settle(cc);
    now += 10_000;
    const second = c.ask(XREF, { filter: "mine" });
    await settle(cc);
    const third = c.ask(XREF, { filter: "all" });
    await settle(cc);
    now += BINDING_WRITE_MS;
    await settle(cc);
    await cc.stop();
    expect(c.port.state()?.events[second]).toMatchObject({
      state: "stale",
      code: "stale_generation",
    });
    expect(c.port.state()?.events[third]).toMatchObject({ state: "applied" });
    expect(c.port.state()?.bindings[XREF]).toMatchObject({ filter: "all" });
  });

  it("a withdrawn certification hides Turn on with the cert C shows, within the write limit", async () => {
    const c = replicaC();
    const gate = { current: CERTIFIED };
    const cc = client(c.port, gate);
    c.ask(XREF);
    await settle(cc);
    expect(c.port.state()?.bindings[XREF]).toMatchObject({ preview: { turnOn: true } });
    gate.current = { writes: false, state: "uncertified" };
    now += 10_000;
    await settle(cc);
    await cc.stop();
    expect(c.rejected).toEqual([]);
    expect(c.port.state()?.service?.cert).toMatchObject({ state: "uncertified" });
    expect(c.port.state()?.bindings[XREF]).toMatchObject({
      state: "preview",
      preview: { turnOn: false, blocked: "uncertified" },
    });
  });
});
