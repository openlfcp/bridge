// The run process (D-010 PR 9b): start, the write gate (B16, §7.6), triggers with debounce, one
// pass at a time per binding, "bases" decisions recorded, holds and resume, stop. On a real
// section replica (offline SectionHost) and the fake account; the live server variant is
// run.live.test.ts.

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { receiptOf } from "@openlfcp/client";
import { toHex } from "@openlfcp/core";
import { deleteTask, principalRef, setDue, setTitle, unassign } from "@openlfcp/shared-objects";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppHost } from "../src/app/serve.js";
import { pairSectionOp, sectionInstallation } from "../src/control/pair-section.js";
import { retryHelperOp, tryAgain } from "../src/control/retry-helper.js";
import { snapshot } from "../src/db/acceptances.js";
import { setCertificationTest } from "../src/db/instance-flags.js";
import { STOP_FILE } from "../src/db/stop.js";
import { BridgeProcess, bumpControl, Holds } from "../src/index.js";
import { ConnectionBudget } from "../src/lfcp/budget.js";
import { deliver } from "../src/lfcp/delivery.js";
import { partlySynced } from "../src/needs-attention.js";
import { markerUrl } from "../src/ownership.js";
import { currentLfcp } from "../src/reconcile/handler.js";
import { sectionView } from "../src/reconcile/section-view.js";
import { runtimeInstallations } from "../src/run/machine.js";
import { RECHECK_MS } from "../src/run/process.js";
import { type Bridge, bridge } from "./support/bridge.js";

// pair-section's approval (E-033.2): the SDK's completePairing, when a test sets it.
const sdk = vi.hoisted(() => ({ completePairing: undefined as undefined | (() => unknown) }));
vi.mock("@openlfcp/client", async (actual) => {
  const real = await actual<typeof import("@openlfcp/client")>();
  return {
    ...real,
    completePairing: (...a: Parameters<typeof real.completePairing>) =>
      sdk.completePairing === undefined ? real.completePairing(...a) : sdk.completePairing(),
  };
});

const INSTANCE = "1b2d3f4a-0000-4000-8000-000000000001";
let b: Bridge;
let p: BridgeProcess | undefined;
afterEach(async () => {
  await p?.stop().catch(() => {});
  p = undefined;
  await b?.close();
});

/** A process on the harness's binding; the list carries this bridge's ownership marker. */
/** The writes-verified flag of the processes made below (§7.6). */
const verified = { now: false };
/** The installation ports of the last processOf. */
let ports: ConstructorParameters<typeof BridgeProcess>[0]["installations"][number];

function processOf(
  o: {
    verification?: boolean;
    state?: string;
    /** Overrides of the host port (a key → its value; undefined: the real host's). */
    host?: (key: PropertyKey, target: typeof b.host) => unknown;
    stopped?: () => boolean;
    shuttingDown?: () => boolean;
    onHoldsLifted?: ConstructorParameters<typeof BridgeProcess>[0]["onHoldsLifted"];
    stallsOf?: (binding: string) => number;
    controlEveryMs?: number;
    timers?: ConstructorParameters<typeof BridgeProcess>[0]["timers"];
    /** The installation is not open at the start: the test adds it (addInstallation). */
    later?: boolean;
  } = {},
) {
  b.db
    .prepare("UPDATE bindings SET verification = ?, state = ?")
    .run(o.verification === false ? 0 : 1, o.state ?? "active");
  b.person.create(b.list.id, "LFCP bridge · не удалять", {
    url: markerUrl(INSTANCE, toHex(b.R)),
    completed: true,
  });
  ports = {
    id: "i",
    // lfcp_live (§5.3): the offline host never is; LFCP counts as caught up here.
    host: new Proxy(b.host, {
      get(target, key) {
        if (key === "isLive") return () => true;
        const over = o.host?.(key, target);
        if (over !== undefined) return over;
        const v = Reflect.get(target, key, target);
        return typeof v === "function" ? v.bind(target) : v;
      },
    }),
    receipt: (r, op) => receiptOf(b.storage, r, op),
    access: { accessCheckedNow: () => true, offlineCommitAllowed: () => true },
    me: principalRef(b.root),
    createdBy: b.root,
  };
  p = new BridgeProcess({
    db: b.db,
    transport: b.t,
    installations: o.later === true ? [] : [ports],
    instanceId: INSTANCE,
    writesVerified: () => verified.now,
    stopped: o.stopped ?? (() => false),
    ...(o.shuttingDown === undefined ? {} : { shuttingDown: o.shuttingDown }),
    timeZone: "UTC",
    debounceMs: 5,
    maxDelayMs: 20,
    controlEveryMs: o.controlEveryMs ?? 60_000,
    ...(o.onHoldsLifted === undefined ? {} : { onHoldsLifted: o.onHoldsLifted }),
    ...(o.stallsOf === undefined ? {} : { stallsOf: o.stallsOf }),
    ...(o.timers === undefined ? {} : { timers: o.timers }),
  });
  return p;
}
const reminders = () => b.reminders(b.list.id).filter((r) => !r.completed);
/** No change notification undelivered and no pass scheduled or running. */
async function quiet(proc: BridgeProcess): Promise<void> {
  do {
    await b.store.settled();
    await proc.idle();
  } while (b.store.undelivered > 0);
}

const runsOf = (kind: string) =>
  (b.db.prepare("SELECT count(*) AS n FROM runs WHERE kind = ?").get(kind) as { n: number }).n;

describe("start and the write gate (B16, §7.6)", () => {
  it("an approved verification binding applies: the start's full pass projects the Task", async () => {
    b = await bridge();
    await b.task("Buy milk");
    await processOf().start();
    expect(reminders().map((r) => r.title)).toEqual(["Buy milk"]);
    expect(runsOf("apply")).toBe(1);
    expect(
      b.db.prepare("SELECT kind, ended_at FROM runs WHERE kind = 'process'").get(),
    ).toMatchObject({
      kind: "process",
      ended_at: null,
    });
  });

  it("a normal binding without writesVerified only dry-runs; with it, it applies", async () => {
    b = await bridge();
    await b.task("Buy milk");
    verified.now = false;
    const proc = processOf({ verification: false });
    await proc.start();
    expect(reminders()).toEqual([]);
    expect(runsOf("dry")).toBe(1);
    expect(runsOf("apply")).toBe(0);
    expect(await proc.pass("b")).toMatchObject({ kind: "dry", why: "gate" });
    verified.now = true;
    expect(await proc.pass("b")).toMatchObject({ kind: "applied" });
    expect(reminders().map((r) => r.title)).toEqual(["Buy milk"]);
    verified.now = false;
  });

  it("a binding of 0.5 waiting for its unbind is not applied at the start nor by a later pass (E-036)", async () => {
    b = await bridge();
    await b.task("Buy milk");
    b.db
      .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('legacy05.unbind', ?)")
      .run(JSON.stringify({ state: "pending", bindings: ["b"] }));
    const proc = processOf();
    await proc.start();
    expect(reminders()).toEqual([]);
    expect(runsOf("apply")).toBe(0);
    expect(await proc.pass("b")).toMatchObject({ kind: "dry", why: "gate" });
    b.db
      .prepare("UPDATE meta SET value = ? WHERE key = 'legacy05.unbind'")
      .run(JSON.stringify({ state: "notice", bindings: ["b"] }));
    expect(await proc.pass("b")).toMatchObject({ kind: "applied" });
  });

  describe("certification_test on a certified host (A§9.4, E23)", () => {
    /** One harness binding 'b', a verification one at the start; `ordinary` makes it ordinary beside a verification binding 'v' (another list, never passed). */
    async function started(flag: boolean) {
      b = await bridge();
      await b.task("Buy milk");
      verified.now = true;
      setCertificationTest(b.db, flag);
      const modes: string[] = [];
      (b.t as unknown as { setWriteMode: (m: string) => Promise<void> }).setWriteMode = async (
        m,
      ) => {
        modes.push(m);
      };
      const proc = processOf();
      await proc.start();
      const ordinary = () => {
        b.db
          .prepare(
            "INSERT INTO bindings (id, installation_id, resource_id, adapter, transport, target_ref, verification, state, approved_at, strict_until, created_at) SELECT 'v', installation_id, ?, adapter, transport, 'LV', 1, state, approved_at, strict_until, created_at FROM bindings WHERE id = 'b'",
          )
          .run("ab".repeat(32));
        b.db.prepare("UPDATE bindings SET verification = 0 WHERE id = 'b'").run();
      };
      return { proc, modes, ordinary };
    }

    it("flag on: mode verification, the verification binding writes, the ordinary one is gated", async () => {
      const { proc, modes, ordinary } = await started(true);
      expect(modes.at(-1)).toBe("verification");
      expect(await proc.pass("b")).toMatchObject({ kind: "applied" });
      ordinary();
      expect(await proc.pass("b")).toMatchObject({ kind: "dry", why: "gate" });
      verified.now = false;
    });

    it("flag off: mode verified and the ordinary binding writes", async () => {
      const { proc, modes, ordinary } = await started(false);
      expect(modes.at(-1)).toBe("verified");
      ordinary();
      expect(await proc.pass("b")).toMatchObject({ kind: "applied" });
      verified.now = false;
    });
  });

  it("pending_dry_run is never applied, even a verification binding", async () => {
    b = await bridge();
    await b.task("Buy milk");
    const proc = processOf({ state: "pending_dry_run" });
    await proc.start();
    expect(await proc.pass("b")).toMatchObject({ kind: "dry", why: "pending_dry_run" });
    expect(reminders()).toEqual([]);
  });

  it("the start seeds the bridge instance id of links from config.json (one b for markers and links)", async () => {
    b = await bridge();
    await b.task("Buy milk");
    await processOf().start();
    expect(reminders()[0]?.linkUrl).toContain(`&b=${INSTANCE.slice(0, 8)}`);
  });
});

describe("an installation opened while the process runs (E-033.2)", () => {
  it("is subscribed and passed at once, without a restart; a second open is a no-op", async () => {
    b = await bridge();
    const task = await b.task("Buy milk");
    const proc = processOf({ later: true });
    await proc.start();
    expect(reminders()).toEqual([]);
    expect(proc.installation("i")).toBeUndefined();

    expect(await proc.addInstallation(ports)).toBe(true);
    expect(proc.installation("i")).toBe(ports);
    await quiet(proc);
    expect(reminders().map((r) => r.title)).toEqual(["Buy milk"]);
    expect(await proc.addInstallation(ports)).toBe(false);

    // Its triggers are subscribed: an edit in Apple reaches LFCP, one in LFCP reaches Apple.
    const r = reminders()[0];
    if (r === undefined) throw new Error("no reminder");
    b.person.edit(r.ref, { title: "Buy oat milk" });
    await new Promise((x) => setTimeout(x, 40));
    await quiet(proc);
    expect(b.now(task.id).title).toBe("Buy oat milk");
    await b.edit(setTitle(b.now(task.id), "Buy bread"));
    proc.schedule("b");
    await new Promise((x) => setTimeout(x, 20));
    await quiet(proc);
    expect(reminders()[0]?.title).toBe("Buy bread");
  });

  it("a section pair-section records is opened by the running process, without a restart", async () => {
    b = await bridge();
    await b.task("Buy milk");
    const proc = processOf({ later: true });
    await proc.start();
    const x = toHex(b.R);
    // pair-section's journal: D_X asked for X (requestPairing done), the approval comes now.
    b.db
      .prepare("INSERT INTO meta (key, value) VALUES ('section.r1', ?)")
      .run(JSON.stringify({ installation: "section-1", x, operation: "op-1" }));
    sdk.completePairing = async () => ({
      kind: "approved",
      certificate: {},
      candidates: [{ resource: b.R, status: "ready" }],
    });
    const closed: string[] = [];
    // The machine's handoff (runMachine): the recorded installation's storage, opened by id.
    const runtime = runtimeInstallations({
      process: () => proc,
      open: async (id) => ({
        ...(sectionInstallation(b.db, x) === id ? { ports: { ...ports, id } } : {}),
        close: () => closed.push(id),
      }),
    });
    const dir = mkdtempSync(join(tmpdir(), "lfcp-bridge-rt-"));
    try {
      const pair = pairSectionOp({
        db: b.db,
        installation: "i",
        installations: dir,
        budget: new ConnectionBudget(),
        write: async () => {},
        written: () => true,
        published: () => "request-ready",
        open: async () =>
          ({
            close: () => {},
            flow: {},
            installation: { signer: { descriptor: { principalId: new Uint8Array(32) } } },
          }) as never,
        opened: runtime.open,
      });
      expect(proc.installation("section-1")).toBeUndefined();
      const out = await pair.run({
        row: { id: "r1", state: "request-ready" } as never,
        entry: {
          op: "pair-section",
          binding: Buffer.from(b.R).toString("base64url"),
          args: { link: "lfcp://pair?x#secret" },
          client: { app: "obsidian", protocol: 1 },
          at: "2026-11-19T09:59:00Z",
        },
        effect: () => true,
      });
      expect(out).toEqual({ step: "ready" });
      // The same running process holds it now: its section reads through it (the preview's).
      const inst = proc.installation("section-1");
      expect(inst?.id).toBe("section-1");
      if (inst === undefined) throw new Error("not opened");
      expect(sectionView(inst.host, b.R)?.tasks.map((t) => t.title)).toEqual(["Buy milk"]);
      // A second run of the row (a restart of the row, not of the process) opens it once.
      expect(
        await pair.run({
          row: { id: "r1", state: "ready" } as never,
          entry: {
            op: "pair-section",
            binding: Buffer.from(b.R).toString("base64url"),
            args: {},
          } as never,
          effect: () => true,
        }),
      ).toEqual({ wait: true });
      expect(proc.installation("section-1")).toBe(inst);
      expect(closed).toEqual([]);
    } finally {
      sdk.completePairing = undefined;
      await runtime.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a failed open of its sections leaves it unregistered: the storage is closed, a retry reopens it", async () => {
    b = await bridge();
    await b.task("Buy milk");
    let fail = true;
    // The failed attempt's host (the harness's one is shared with the retry): its stop is counted.
    let stopped = 0;
    const proc = processOf({
      later: true,
      // The harness's section is open already: while failing, it reads as not open yet.
      host: (key, target) =>
        key === "isOpen"
          ? (R: Parameters<typeof target.isOpen>[0]) => !fail && target.isOpen(R)
          : key === "open"
            ? async (R: Parameters<typeof target.open>[0]) => {
                if (fail) throw new Error("open failed");
                return target.open(R);
              }
            : key === "stop" && fail
              ? async () => {
                  stopped += 1;
                }
              : undefined,
    });
    await proc.start();
    const closed: string[] = [];
    const runtime = runtimeInstallations({
      process: () => proc,
      open: async (id) => ({ ports, close: () => closed.push(id) }),
    });
    try {
      await expect(runtime.open("i")).rejects.toThrow(/open failed/);
      expect(closed).toEqual(["i"]);
      expect(stopped).toBe(1);
      expect(proc.installation("i")).toBeUndefined();
      fail = false;
      await runtime.open("i");
      expect(proc.installation("i")).toBe(ports);
      await quiet(proc);
      expect(reminders().map((r) => r.title)).toEqual(["Buy milk"]);
      expect(closed).toEqual(["i"]);
    } finally {
      await runtime.close();
    }
  });

  it("is refused once the process is stopping", async () => {
    b = await bridge();
    const proc = processOf({ later: true });
    await proc.start();
    await proc.stop();
    await expect(proc.addInstallation(ports)).rejects.toThrow(/stopping/);
  });
});

describe("triggers, one pass at a time, decisions", () => {
  it("an edit in Apple → the change hint → a debounced pass → LFCP", async () => {
    b = await bridge();
    const task = await b.task("Buy milk");
    const proc = processOf();
    await proc.start();
    const r = reminders()[0];
    if (r === undefined) throw new Error("no reminder");
    b.person.edit(r.ref, { title: "Buy oat milk" });
    b.person.edit(r.ref, { title: "Buy oat milk, 2" });
    await new Promise((x) => setTimeout(x, 40));
    await proc.idle();
    expect(b.now(task.id).title).toBe("Buy oat milk, 2");
  });

  it("an edit in LFCP → a pass (remote nodes are scheduled; here asked directly) → the reminder", async () => {
    b = await bridge();
    const task = await b.task("Buy milk");
    const proc = processOf();
    await proc.start();
    await b.edit(setTitle(b.now(task.id), "Buy bread"));
    proc.schedule("b");
    await new Promise((x) => setTimeout(x, 20));
    await proc.idle();
    expect(reminders()[0]?.title).toBe("Buy bread");
  });

  it("one pass at a time per binding; one asked during it runs once more after", async () => {
    b = await bridge();
    await b.task("Buy milk");
    const proc = processOf();
    await proc.start();
    // The start's own writes to Reminders notify the transport asynchronously (like
    // EKEventStoreChanged), and the process schedules a pass for each hint. Counted from here
    // without waiting, a hint delivered late (a loaded machine) added a third pass. Quiet first:
    // every notification delivered, every pass it scheduled done.
    await quiet(proc);
    let inFlight = 0;
    let most = 0;
    const snapshot = b.t.snapshot.bind(b.t);
    b.t.snapshot = async (l) => {
      inFlight++;
      most = Math.max(most, inFlight);
      await new Promise((x) => setTimeout(x, 10));
      inFlight--;
      return snapshot(l);
    };
    const before = runsOf("apply");
    await Promise.all([proc.pass("b"), proc.pass("b"), proc.pass("b")]);
    await proc.idle();
    expect(most).toBe(1);
    expect(runsOf("apply") - before).toBe(2);
  });

  it("the 'bases' decisions of an applied pass are recorded (a first link that agrees)", async () => {
    b = await bridge();
    const task = await b.task("Same");
    const proc = processOf();
    await proc.start();
    // Linked; drop the bases (a first link again), the sides are equal.
    b.db.prepare("DELETE FROM bases").run();
    const r = await proc.pass("b");
    expect(r).toMatchObject({ kind: "applied", recorded: 4 });
    const rows = b.db
      .prepare("SELECT field, intent_id FROM bases WHERE task_id = ? ORDER BY field")
      .all(task.id);
    expect(rows).toEqual([
      { field: "due", intent_id: null },
      { field: "priority", intent_id: null },
      { field: "status", intent_id: null },
      { field: "title", intent_id: null },
    ]);
    expect(await proc.pass("b")).toMatchObject({ kind: "applied", recorded: 0, outcomes: [] });
  });
});

describe("a support command is serialized with the passes (A§7.3, E-006)", () => {
  it("it starts after the pass in flight; a pass asked during it starts after it", async () => {
    b = await bridge();
    await b.task("Buy milk");
    const proc = processOf();
    await proc.start();
    await quiet(proc);
    const order: string[] = [];
    const inFlight = proc.pass("b").then(() => order.push("pass before"));
    let asked: Promise<unknown> | undefined;
    await proc.exclusive(async () => {
      order.push("command in");
      asked = proc.pass("b").then(() => order.push("pass during"));
      await new Promise((r) => setTimeout(r, 30));
      order.push("command out");
    });
    await Promise.all([inFlight, asked]);
    expect(order).toEqual(["pass before", "command in", "command out", "pass during"]);
    // Two commands one after the other: the second waits for the first.
    const both: string[] = [];
    await Promise.all([
      proc.exclusive(async () => {
        await new Promise((r) => setTimeout(r, 20));
        both.push("first");
      }),
      proc.exclusive(async () => void both.push("second")),
    ]);
    expect(both).toEqual(["first", "second"]);
  });

  it("a pass asked before the command enters waits for it and is not waited for (review #35-1)", async () => {
    b = await bridge();
    await b.task("Buy milk");
    const proc = processOf();
    await proc.start();
    await quiet(proc);
    const order: string[] = [];
    // No await in between: the pass is asked after the gate closed, before the command entered.
    const command = proc.exclusive(async () => void order.push("command"));
    const pass = proc.pass("b").then(() => order.push("pass"));
    await Promise.all([command, pass]);
    expect(order).toEqual(["command", "pass"]);
  });

  it("stop waits for a command in flight, also one that fails; none starts after (review #35-2)", async () => {
    b = await bridge();
    await b.task("Buy milk");
    const proc = processOf();
    await proc.start();
    await quiet(proc);
    let fail!: (e: Error) => void;
    let entered!: () => void;
    const inside = new Promise<void>((r) => {
      entered = r;
    });
    const command = proc.exclusive(
      () =>
        new Promise<void>((_, reject) => {
          entered();
          fail = reject;
        }),
    );
    await inside;
    let stopped = false;
    const stopping = proc.stop().then(() => {
      stopped = true;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(stopped).toBe(false);
    fail(new Error("refused"));
    await expect(command).rejects.toThrow("refused");
    await stopping;
    expect(stopped).toBe(true);
    await expect(proc.exclusive(async () => 1)).rejects.toThrow("stopping");
    p = undefined;
  });
});

describe("Reminders not answering (E-006c: helper_unavailable through support.sock)", () => {
  it("a pass is skipped, never a rejection; Reminders back runs it by itself", async () => {
    b = await bridge();
    const task = await b.task("Buy milk");
    const proc = processOf();
    await proc.start();
    await quiet(proc);
    b.t.setStatus({ state: "unavailable", reason: "helper_crashed" });
    await b.edit(setTitle(b.now(task.id), "Buy bread"));
    expect(await proc.pass("b")).toEqual({ kind: "skipped", reason: "transport_not_ready" });
    expect(reminders()[0]?.title).toBe("Buy milk");
    // access_changed schedules the pass; nobody asks for it here.
    b.t.setStatus({ state: "ok" });
    for (let i = 0; i < 300 && reminders()[0]?.title !== "Buy bread"; i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(reminders()[0]?.title).toBe("Buy bread");
  });
});

describe("holds, resume, stop", () => {
  it("helper_stall (hang analysis G1): the binding's pass reads nothing until the hold is accepted", async () => {
    b = await bridge();
    await b.task("Buy milk");
    const proc = processOf();
    await proc.start();
    new Holds(b.db).set("b", "helper_stall", { op: "items.snapshot", list: "L", stalls: 2 });
    const snapshot = b.t.snapshot.bind(b.t);
    let reads = 0;
    b.t.snapshot = async (list) => {
      reads++;
      return snapshot(list);
    };
    expect(await proc.pass("b")).toEqual({ kind: "skipped", reason: "helper_stall" });
    expect(reads).toBe(0);
    new Holds(b.db).accept("b", "helper_stall");
    expect(await proc.pass("b")).toMatchObject({ kind: "applied" });
    expect(reads).toBeGreaterThan(0);
  });

  it("a mass unlink holds the pass until the hold is lifted; then it applies", async () => {
    b = await bridge({ filter: "mine" });
    const tasks = [];
    for (let k = 0; k < 4; k++) tasks.push(await b.task(`T${k}`));
    const proc = processOf();
    await proc.start();
    for (const t of tasks) await b.edit(unassign(b.now(t.id), b.root));
    expect(await proc.pass("b")).toMatchObject({ kind: "held", holds: ["guard_mass_unlink"] });
    expect(b.link((tasks[0] as { id: string }).id)?.state).toBe("linked");
    // resume --accept: the hold lifted and this anomaly accepted.
    new Holds(b.db).accept("b", "guard_mass_unlink");
    expect(await proc.pass("b")).toMatchObject({ kind: "applied" });
    expect(b.link((tasks[0] as { id: string }).id)?.state).toBe("out_of_filter");
    expect(reminders()).toHaveLength(4);
  });

  it("an accepted anomaly is the new baseline: the passes after it are not held again by it", async () => {
    b = await bridge({ filter: "mine" });
    const tasks = [];
    for (let k = 0; k < 4; k++) tasks.push(await b.task(`T${k}`));
    const proc = processOf();
    await proc.start();
    for (const t of tasks) await b.edit(unassign(b.now(t.id), b.root));
    const held = await proc.pass("b");
    expect(held).toMatchObject({ kind: "held" });
    const holds = new Holds(b.db);
    for (const h of holds.of("b")) holds.accept("b", h.reason);
    expect(await proc.pass("b")).toMatchObject({ kind: "applied" });
    // The accepted pass's four unlinks (journaled as accepted) and its count drop are the baseline.
    expect(await proc.pass("b")).toMatchObject({ kind: "applied" });
    expect(holds.of("b")).toEqual([]);
    expect(await proc.pass("b")).toMatchObject({ kind: "applied" });
  });

  it("stop: no pass after it, the process run is closed", async () => {
    b = await bridge();
    const proc = processOf();
    await proc.start();
    await proc.stop("signal");
    p = undefined;
    expect(await proc.pass("b")).toEqual({ kind: "skipped", reason: "stopping" });
    expect(b.db.prepare("SELECT outcome FROM runs WHERE kind = 'process'").get()).toEqual({
      outcome: "signal",
    });
  });
});

// ------------------------------------------------------------------ review PR 9b

const linkOf = (task: string) =>
  b.db.prepare("SELECT state FROM links WHERE task_id = ?").get(task) as
    | { state: string }
    | undefined;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const marker = () =>
  b.reminders(b.list.id).find((r) => r.completed && r.linkUrl?.startsWith("lfcp://bridge/"));

describe("review PR 9b", () => {
  it("#23 ownership on every pass: own marker gone → ownership_lost, nothing written", async () => {
    b = await bridge();
    const task = await b.task("A");
    const proc = processOf();
    await proc.start();
    b.person.delete((marker() as { ref: { id: string } }).ref);
    await b.edit(setTitle(b.now(task.id), "B"));
    expect(await proc.pass("b")).toMatchObject({ kind: "held", holds: ["ownership_lost"] });
    expect(reminders()[0]?.title).toBe("A");
  });

  it("#23 a foreign marker of the section in another list → foreign_bridge; once it is gone, writes go on", async () => {
    b = await bridge();
    const task = await b.task("A");
    const proc = processOf();
    await proc.start();
    const other = b.person.createList("Other");
    const foreign = b.person.create(other.id, "LFCP bridge · не удалять", {
      url: markerUrl("ffffffff-0000-4000-8000-000000000000", toHex(b.R)),
      completed: true,
    });
    await b.edit(setTitle(b.now(task.id), "B"));
    expect(await proc.pass("b")).toMatchObject({ kind: "held", holds: ["foreign_bridge"] });
    expect(reminders()[0]?.title).toBe("A");
    b.person.delete(foreign.ref);
    expect(await proc.pass("b")).toMatchObject({ kind: "applied" });
    expect(reminders()[0]?.title).toBe("B");
  });

  it("#23 an incomplete marker search leaves ownership unchecked: the executor writes nothing", async () => {
    b = await bridge();
    const task = await b.task("A");
    const proc = processOf();
    await proc.start();
    const find = b.t.find.bind(b.t);
    b.t.find = async (q, sc) => ({
      ...(await find(q, sc)),
      complete: !("urlPrefix" in q),
    });
    await b.edit(setTitle(b.now(task.id), "B"));
    await proc.pass("b");
    expect(reminders()[0]?.title).toBe("A");
    b.t.find = find;
    await proc.pass("b");
    expect(reminders()[0]?.title).toBe("B");
  });

  it("#25 a batch status during the start and one during the stop reach delivery", async () => {
    b = await bridge();
    const at = new Date().toISOString();
    for (const id of ["I1", "I2"])
      b.db
        .prepare(
          `INSERT INTO intents (id, binding_id, task_id, installation_id, direction, kind, fields_json, basis_json,
             payload_json, operation_id, state, created_at) VALUES (?, 'b', 'T', 'i', 'to_lfcp', 'update_task', '[]', '{}', '{}', ?, 'finalized', ?)`,
        )
        .run(id, `brg1:${id}`, at);
    const listeners: ((r: unknown, s: unknown) => void)[] = [];
    const status = (id: string) => ({
      operationId: `brg1:${id}`,
      status: "accepted",
      unitIds: [new Uint8Array(32).fill(1)],
      acceptedUnitIds: [new Uint8Array(32).fill(1)],
      affectedNodeIds: [],
    });
    const proc = processOf({
      host: (key, target) => {
        if (key === "onBatch")
          return (l: (r: unknown, s: unknown) => void) => {
            listeners.push(l);
            return () => listeners.splice(listeners.indexOf(l), 1);
          };
        if (key === "start")
          return () => {
            target.start();
            for (const l of [...listeners]) l(b.R, status("I1"));
          };
        if (key === "stop")
          return async () => {
            for (const l of [...listeners]) l(b.R, status("I2"));
            await target.stop();
          };
        return undefined;
      },
    });
    await proc.start();
    const batch = (id: string) =>
      (
        b.db.prepare("SELECT batch_status FROM intents WHERE id = ?").get(id) as {
          batch_status: string | null;
        }
      ).batch_status;
    expect(batch("I1")).toBe("accepted");
    await proc.stop();
    p = undefined;
    expect(batch("I2")).toBe("accepted");
  });

  it("#26 a section that fails to stop (checkpoint) makes stop reject and the run failed", async () => {
    b = await bridge();
    const proc = processOf({
      host: (key, target) =>
        key === "stop"
          ? async () => {
              await target.stop();
              throw new Error("checkpoint failed");
            }
          : undefined,
    });
    await proc.start();
    await expect(proc.stop("signal")).rejects.toThrow(/did not stop cleanly/);
    p = undefined;
    expect(b.db.prepare("SELECT outcome FROM runs WHERE kind = 'process'").get()).toEqual({
      outcome: "failed: checkpoint failed",
    });
  });

  it("#27 an answer lost while running is recovered by the next pass, not only at the next start", async () => {
    b = await bridge();
    const task = await b.task("A");
    const proc = processOf();
    await proc.start();
    b.t.faults.loseNextResponse = 1;
    await b.edit(setTitle(b.now(task.id), "B"));
    expect(await proc.pass("b")).toMatchObject({ outcomes: [{ kind: "lost" }] });
    const state = () =>
      (
        b.db
          .prepare("SELECT state FROM intents WHERE kind = 'update' ORDER BY id DESC LIMIT 1")
          .get() as { state: string }
      ).state;
    expect(state()).toBe("effecting");
    await proc.pass("b");
    // The fake's stage is "sent": unknown → quarantine (B19), no second send.
    expect(state()).toBe("quarantined");
  });

  it("#28 STOP lifted from another process, no data change: the process wakes and the effect runs", async () => {
    b = await bridge();
    const task = await b.task("A");
    const stop = { on: false };
    // No change hint from the account: only the control state may wake the process here.
    b.t.onChange = () => () => {};
    const proc = processOf({ stopped: () => stop.on, controlEveryMs: 10 });
    await proc.start();
    stop.on = true;
    await b.edit(setTitle(b.now(task.id), "B"));
    await proc.pass("b");
    expect(reminders()[0]?.title).toBe("A");
    // `lfcp-bridge resume` in another process: STOP gone and the command counted.
    stop.on = false;
    bumpControl(b.db);
    await sleep(60);
    await proc.idle();
    expect(reminders()[0]?.title).toBe("B");
  });

  it("#28 resume --accept wakes the pass; a lifted helper_unavailable reaches the supervisor hook", async () => {
    b = await bridge({ filter: "mine" });
    const tasks = [];
    for (let k = 0; k < 4; k++) tasks.push(await b.task(`T${k}`));
    const lifted: string[] = [];
    const proc = processOf({ controlEveryMs: 10, onHoldsLifted: (r) => lifted.push(...r) });
    await proc.start();
    for (const t of tasks) await b.edit(unassign(b.now(t.id), b.root));
    expect(await proc.pass("b")).toMatchObject({ kind: "held" });
    await sleep(40);
    const holds = new Holds(b.db);
    for (const h of holds.of("b")) holds.accept("b", h.reason);
    await sleep(60);
    await proc.idle();
    expect(linkOf((tasks[0] as { id: string }).id)?.state).toBe("out_of_filter");
    holds.set("b", "helper_unavailable");
    await sleep(40);
    holds.lift("b", "helper_unavailable");
    await sleep(60);
    await proc.idle();
    expect(lifted).toContain("helper_unavailable");
  });

  it("a Try again between two looks at the control state still reaches the supervisor hook", async () => {
    b = await bridge();
    const lifted: string[] = [];
    // No look at the control state comes within the test: only the try's own delivery counts.
    const proc = processOf({ onHoldsLifted: (r) => lifted.push(...r) });
    await proc.start();
    new Holds(b.db).set("b", "helper_unavailable");
    expect(tryAgain(b.db, "b")).toEqual({ kind: "tried" });
    proc.holdLifted("helper_unavailable");
    await proc.idle();
    expect(lifted).toEqual(["helper_unavailable"]);
    expect(new Holds(b.db).has("b", "helper_unavailable")).toBe(false);
  });

  it("a Try again names its binding to the hook: only that list's stalls are forgotten", async () => {
    b = await bridge();
    const lifts: { binding: string; reason: string }[] = [];
    const proc = processOf({ onHoldsLifted: (_r, l) => lifts.push(...l) });
    await proc.start();
    new Holds(b.db).set("b", "helper_stall");
    expect(tryAgain(b.db, "b")).toEqual({ kind: "tried" });
    proc.holdLifted("helper_stall", "b");
    await proc.idle();
    expect(lifts).toEqual([{ binding: "b", reason: "helper_stall" }]);
  });

  it("a Try again is handled once: the next look at the control state passes no more", async () => {
    b = await bridge();
    new Holds(b.db).set("b", "helper_stall");
    const proc = processOf({ controlEveryMs: 50 });
    await proc.start();
    await quiet(proc);
    expect(tryAgain(b.db, "b")).toEqual({ kind: "tried" });
    proc.holdLifted("helper_stall");
    await proc.idle();
    // A pass after this one would time out on the ownership lookup.
    const find = b.t.find.bind(b.t);
    let reads = 0;
    b.t.find = async () => {
      reads++;
      throw new Error("eventkit_timeout");
    };
    try {
      await sleep(150);
      await proc.idle();
    } finally {
      b.t.find = find;
    }
    expect(reads).toBe(0);
  });

  it("a Try again delivers with it a hold support lifted since the last look at the control state", async () => {
    b = await bridge();
    const lifted: string[] = [];
    const holds = new Holds(b.db);
    holds.set("b", "helper_unavailable");
    holds.set("b", "helper_stall");
    // No look at the control state comes within the test.
    const proc = processOf({ onHoldsLifted: (r) => lifted.push(...r) });
    await proc.start();
    holds.accept("b", "helper_unavailable");
    expect(tryAgain(b.db, "b")).toEqual({ kind: "tried" });
    proc.holdLifted("helper_stall");
    await proc.idle();
    expect(lifted.sort()).toEqual(["helper_stall", "helper_unavailable"]);
  });

  it("a Try again whose pass fails in the background is journaled, not left unhandled", async () => {
    b = await bridge();
    const proc = processOf({});
    await proc.start();
    new Holds(b.db).set("b", "helper_stall");
    expect(tryAgain(b.db, "b")).toEqual({ kind: "tried" });
    // The helper stalls again: the ownership lookup of the try's pass times out.
    const find = b.t.find.bind(b.t);
    b.t.find = async () => {
      throw new Error("timed out");
    };
    proc.holdLifted("helper_stall");
    await proc.idle();
    await sleep(0);
    b.t.find = find;
    const failed = b.db
      .prepare("SELECT count(*) AS n FROM journal WHERE key = 'pass.failed'")
      .get() as {
      n: number;
    };
    expect(failed.n).toBe(1);
  });

  it("a Try again's follow-up pass queued behind one in flight fails in the journal, not unhandled", async () => {
    b = await bridge();
    const proc = processOf({});
    await proc.start();
    let reads = 0;
    let finish: () => void = () => {};
    const blocked = new Promise<void>((r) => {
      finish = r;
    });
    const find = b.t.find.bind(b.t);
    b.t.find = async (...args: Parameters<typeof find>) => {
      reads++;
      if (reads > 1) throw new Error("timed out");
      await blocked;
      return find(...args);
    };
    // A pass in flight past the helper_stall gate; the hold is set, then a Try again lifts it.
    const inFlight = proc.pass("b");
    new Holds(b.db).set("b", "helper_stall");
    expect(tryAgain(b.db, "b")).toEqual({ kind: "tried" });
    proc.holdLifted("helper_stall");
    finish();
    await inFlight;
    await proc.idle();
    await sleep(0);
    b.t.find = find;
    expect(reads).toBe(2);
    const failed = b.db
      .prepare("SELECT count(*) AS n FROM journal WHERE key = 'pass.failed'")
      .get() as { n: number };
    expect(failed.n).toBe(1);
  });

  it("a Try again of helper_stall recovers only with a pass whose effects did not stall either", async () => {
    b = await bridge();
    let stalls = 0;
    const proc = processOf({ stallsOf: () => stalls });
    await proc.start();
    new Holds(b.db).set("b", "helper_stall");
    expect(tryAgain(b.db, "b")).toEqual({ kind: "tried" });
    const recovered = () =>
      (
        b.db.prepare("SELECT recovered_at FROM try_again WHERE reason = 'helper_stall'").get() as {
          recovered_at: string | null;
        }
      ).recovered_at;
    // The plan reads the list; items.create then stalls on it.
    await b.task("Buy milk");
    const apply = b.t.apply.bind(b.t);
    b.t.apply = async (...a: Parameters<typeof apply>) => {
      stalls++;
      return apply(...a);
    };
    expect(await proc.pass("b")).toMatchObject({ kind: "applied" });
    expect(recovered()).toBeNull();
    b.t.apply = apply;
    expect(await proc.pass("b")).toMatchObject({ kind: "applied" });
    expect(recovered()).not.toBeNull();
  });
});

describe("a partly-synced Try again (A§7.2)", () => {
  /**
   * A title edit in Apple the server refused: one partly-synced field. `keepOptimistic`: the
   * replica keeps the refused value (the client's terminal NACK), else it shows LFCP's again.
   * `complete`: the refused edit completes the reminder instead. `lfcpTitle`: a newer LFCP edit
   * the replica shows by the time the rejection is reported.
   */
  async function refusedTitle(keepOptimistic = false, complete = false, lfcpTitle?: string) {
    b = await bridge();
    const task = await b.task("Original title");
    await b.sync();
    const reminder = b.reminders().find((r) => r.title === "Original title");
    if (reminder === undefined) throw new Error("no reminder");
    b.person.edit(reminder.ref, complete ? { completed: true } : { title: "From Apple" });
    const [refused] = (await b.sync()).prepared;
    if (refused === undefined) throw new Error("no intent");
    const receipt = await receiptOf(b.storage, b.R, refused.operationId);
    if (receipt === undefined) throw new Error("no receipt");
    if (lfcpTitle !== undefined) await b.edit(setTitle(b.now(task.id), lfcpTitle));
    else if (!keepOptimistic) await b.edit(setTitle(b.now(task.id), "Original title"));
    deliver(
      b.db,
      {
        operationId: refused.operationId,
        status: "rejected",
        unitIds: receipt.unitIds,
        acceptedUnitIds: [],
        affectedNodeIds: [],
        rejection: { code: "AUTHORIZATION_FAILED", unitIds: receipt.unitIds },
      } as never,
      { current: currentLfcp(() => b.host.replica(b.R)) },
    );
    expect(partlySynced(b.db, "b")).toBe(1);
    const proc = processOf();
    await proc.start();
    await quiet(proc);
    const op = retryHelperOp({
      db: b.db,
      // The newer-edit case sends again on the rolled-back replica (the resend port).
      ...(lfcpTitle === undefined
        ? {}
        : {
            resend: () => ({
              drop: async () => {},
              current: currentLfcp(() => b.host.replica(b.R)),
            }),
          }),
      pass: (x, before) => proc.passInBackground(x, before),
    });
    const tryAgainNow = () =>
      op.run({ row: { binding: "b" } as never, entry: {} as never, effect: () => true });
    return { task, proc, tryAgainNow };
  }

  it("Reminders not answering: the refused change stays partly-synced until a pass sends it", async () => {
    const { task, proc, tryAgainNow } = await refusedTitle();
    b.t.setStatus({ state: "unavailable", reason: "helper_crashed" });
    // The pass is skipped: the request stays open and is run again (C's repeatable code).
    expect(await tryAgainNow()).toEqual({ repeat: "helper_unavailable" });
    await proc.idle();
    expect(partlySynced(b.db, "b")).toBe(1);
    // Reminders back: the pass it runs reconsiders the refused change and sends it.
    b.t.setStatus({ state: "ok" });
    for (let i = 0; i < 300 && partlySynced(b.db, "b") > 0; i++) await sleep(10);
    await quiet(proc);
    expect(partlySynced(b.db, "b")).toBe(0);
    expect(b.now(task.id).title).toBe("From Apple");
  });

  it("a Try again whose pass is skipped starts no effect: a later cancel still stops it", async () => {
    const { proc } = await refusedTitle();
    const op = retryHelperOp({ db: b.db, pass: (x, before) => proc.passInBackground(x, before) });
    let asked = 0;
    const run = (go: boolean) =>
      op.run({
        row: { binding: "b" } as never,
        entry: {} as never,
        effect: () => {
          asked++;
          return go;
        },
      });
    b.t.setStatus({ state: "unavailable", reason: "helper_crashed" });
    // A§3.3: the skipped pass reopened nothing, so no effect was marked started.
    expect(await run(true)).toEqual({ repeat: "helper_unavailable" });
    expect(asked).toBe(0);
    await proc.idle();
    // Cancelled meanwhile: the next pass reads Reminders, asks before reopening, and stops.
    b.t.setStatus({ state: "ok" });
    expect(await run(false)).toEqual({ state: "stale", code: "stale_generation" });
    expect(asked).toBe(1);
    await quiet(proc);
    expect(partlySynced(b.db, "b")).toBe(1);
  });

  it("a list snapshot that fails leaves the change partly-synced for the next pass", async () => {
    const { task, proc, tryAgainNow } = await refusedTitle();
    const snapshot = b.t.snapshot.bind(b.t);
    b.t.snapshot = async () => {
      throw new Error("eventkit_timeout");
    };
    expect(await tryAgainNow()).toEqual({ repeat: "helper_unavailable" });
    await proc.idle();
    b.t.snapshot = snapshot;
    expect(partlySynced(b.db, "b")).toBe(1);
    // The next pass reads the list: the refused change is reconsidered and sent.
    await proc.pass("b");
    await quiet(proc);
    expect(partlySynced(b.db, "b")).toBe(0);
    expect(b.now(task.id).title).toBe("From Apple");
  });

  it("a Try again whose pass never read the list stays open: run again (as after a restart), it applies", async () => {
    const { task, proc } = await refusedTitle();
    const run = (pass: (x: string, before: () => void) => unknown) =>
      retryHelperOp({ db: b.db, pass }).run({
        row: { binding: "b" } as never,
        entry: {} as never,
        effect: () => true,
      });
    // The host stops before any pass read the list: the work held in memory is gone. The request
    // is not final, so control_exec keeps it executing and recovery runs it again.
    expect(await run(async () => ({ kind: "applied" }))).toEqual({ repeat: "helper_unavailable" });
    expect(partlySynced(b.db, "b")).toBe(1);
    expect(await run((x, before) => proc.passInBackground(x, before))).toEqual({
      state: "applied",
    });
    await quiet(proc);
    expect(partlySynced(b.db, "b")).toBe(0);
    expect(b.now(task.id).title).toBe("From Apple");
  });

  it("a dry pass leaves the refused change partly-synced and its base with the refused intent", async () => {
    const { task, proc, tryAgainNow } = await refusedTitle();
    b.db.prepare("UPDATE bindings SET verification = 0").run();
    const owner = () =>
      b.db
        .prepare(
          "SELECT intent_id FROM bases WHERE binding_id = 'b' AND task_id = ? AND field = 'title'",
        )
        .get(task.id);
    const refusedOwner = owner();
    expect(refusedOwner).toMatchObject({ intent_id: expect.any(String) });
    const dry = runsOf("dry");
    expect(await tryAgainNow()).toEqual({ repeat: "helper_unavailable" });
    await proc.idle();
    expect(runsOf("dry")).toBe(dry + 1);
    expect(owner()).toEqual(refusedOwner);
    expect(b.now(task.id).title).toBe("Original title");
    expect(partlySynced(b.db, "b")).toBe(1);
  });

  it("an incomplete list read leaves the refused change partly-synced", async () => {
    const { task, proc, tryAgainNow } = await refusedTitle();
    const snapshot = b.t.snapshot.bind(b.t);
    b.t.snapshot = async (...a: Parameters<typeof snapshot>) => ({
      ...(await snapshot(...a)),
      complete: false,
      items: [],
    });
    expect(await tryAgainNow()).toEqual({ state: "applied" });
    await proc.idle();
    b.t.snapshot = snapshot;
    expect(b.now(task.id).title).toBe("Original title");
    expect(partlySynced(b.db, "b")).toBe(1);
  });

  it("a pass a new guard holds leaves the refused change partly-synced", async () => {
    const { task, proc, tryAgainNow } = await refusedTitle();
    const snapshot = b.t.snapshot.bind(b.t);
    b.t.snapshot = async (...a: Parameters<typeof snapshot>) => {
      const current = await snapshot(...a);
      return { ...current, items: current.items.filter((i) => i.title !== "From Apple") };
    };
    b.db
      .prepare(
        "UPDATE runs SET stats_json = json_set(stats_json, '$.linkedApple', 100) WHERE kind = 'apply'",
      )
      .run();
    expect(await tryAgainNow()).toEqual({ state: "applied" });
    await proc.idle();
    b.t.snapshot = snapshot;
    expect(new Holds(b.db).has("b", "guard_count_drop")).toBe(true);
    expect(b.now(task.id).title).toBe("Original title");
    expect(partlySynced(b.db, "b")).toBe(1);
  });

  it("a newer LFCP edit made before the rejection wins over the refused change (B14)", async () => {
    const { task, proc, tryAgainNow } = await refusedTitle(false, false, "New LFCP title");
    expect(await tryAgainNow()).toEqual({ state: "applied" });
    await quiet(proc);
    expect(b.now(task.id).title).toBe("New LFCP title");
    expect(b.reminders().map((r) => r.title)).toContain("New LFCP title");
    expect(partlySynced(b.db, "b")).toBe(0);
  });

  it("a refused import the replica still shows is sent again", async () => {
    b = await bridge();
    await b.sync();
    b.person.create(b.list.id, "From Apple");
    const [refused] = (await b.sync()).prepared;
    if (refused === undefined || refused.kind !== "create_task") throw new Error("no import");
    const receipt = await receiptOf(b.storage, b.R, refused.operationId);
    if (receipt === undefined) throw new Error("no receipt");
    deliver(
      b.db,
      {
        operationId: refused.operationId,
        status: "rejected",
        unitIds: receipt.unitIds,
        acceptedUnitIds: [],
        affectedNodeIds: [],
        rejection: { code: "AUTHORIZATION_FAILED", unitIds: receipt.unitIds },
      } as never,
      { current: currentLfcp(() => b.host.replica(b.R)) },
    );
    expect(partlySynced(b.db, "b")).toBe(1);
    const proc = processOf();
    await proc.start();
    await quiet(proc);
    const op = retryHelperOp({ db: b.db, pass: (x, before) => proc.passInBackground(x, before) });
    expect(
      await op.run({ row: { binding: "b" } as never, entry: {} as never, effect: () => true }),
    ).toEqual({ state: "applied" });
    await quiet(proc);
    expect(
      b.db.prepare("SELECT kind, state FROM intents WHERE direction = 'to_lfcp' ORDER BY id").all(),
    ).toEqual([
      { kind: "create_task", state: "refused" },
      { kind: "update_task", state: "finalized" },
    ]);
    expect(partlySynced(b.db, "b")).toBe(0);
    expect(b.db.prepare("SELECT resolution FROM intent_resolutions").all()).toEqual([
      { resolution: "retried" },
    ]);
  });

  it("a refused change the replica still shows is sent again", async () => {
    const { task, proc, tryAgainNow } = await refusedTitle(true);
    expect(b.now(task.id).title).toBe("From Apple");
    const writes = () =>
      b.db
        .prepare("SELECT state, batch_status FROM intents WHERE kind = 'update_task' ORDER BY id")
        .all();
    expect(writes()).toEqual([{ state: "refused", batch_status: "rejected" }]);
    expect(await tryAgainNow()).toEqual({ state: "applied" });
    await quiet(proc);
    expect(writes()).toEqual([
      { state: "refused", batch_status: "rejected" },
      { state: "finalized", batch_status: expect.not.stringMatching(/^(noop|rejected)$/) },
    ]);
    expect(partlySynced(b.db, "b")).toBe(0);
    expect(b.db.prepare("SELECT resolution FROM intent_resolutions").all()).toEqual([
      { resolution: "retried" },
    ]);
  });

  it("a refused completion the replica still shows is sent again", async () => {
    const { task, proc, tryAgainNow } = await refusedTitle(true, true);
    expect(b.now(task.id).status).toBe("done");
    const writes = () =>
      b.db
        .prepare("SELECT state, batch_status FROM intents WHERE kind = 'update_task' ORDER BY id")
        .all();
    expect(writes()).toEqual([{ state: "refused", batch_status: "rejected" }]);
    expect(await tryAgainNow()).toEqual({ state: "applied" });
    await quiet(proc);
    expect(writes()).toEqual([
      { state: "refused", batch_status: "rejected" },
      { state: "finalized", batch_status: expect.not.stringMatching(/^(noop|rejected)$/) },
    ]);
    expect(partlySynced(b.db, "b")).toBe(0);
    expect(b.now(task.id).status).toBe("done");
  });

  it("a pass a standing hold stops leaves the refused change partly-synced for the pass after it", async () => {
    const { task, proc, tryAgainNow } = await refusedTitle();
    new Holds(b.db).set("b", "guard_backlog");
    expect(await tryAgainNow()).toEqual({ repeat: "helper_unavailable" });
    await proc.idle();
    await quiet(proc);
    expect(b.now(task.id).title).toBe("Original title");
    expect(partlySynced(b.db, "b")).toBe(1);
    // The hold gone: the next pass reconsiders the refused change and sends it.
    new Holds(b.db).lift("b", "guard_backlog");
    await proc.pass("b");
    await quiet(proc);
    expect(partlySynced(b.db, "b")).toBe(0);
    expect(b.now(task.id).title).toBe("From Apple");
  });

  it("a Try again during a list read waits for a read that starts after it", async () => {
    const { task, proc, tryAgainNow } = await refusedTitle();
    const reminder = b.reminders().find((r) => r.title === "From Apple");
    if (reminder === undefined) throw new Error("no reminder");
    const snapshot = b.t.snapshot.bind(b.t);
    let captured = () => {};
    const read = new Promise<void>((r) => (captured = r));
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let reads = 0;
    // The first read captures the Apple edit, then waits; every later read times out.
    b.t.snapshot = async (...a: Parameters<typeof snapshot>) => {
      if (++reads !== 1) throw new Error("eventkit_timeout");
      const stale = await snapshot(...a);
      captured();
      await gate;
      return stale;
    };
    const inFlight = proc.pass("b");
    await read;
    let asked: ReturnType<typeof tryAgainNow> | undefined;
    try {
      // The person reverts the edit in Reminders, then asks to try again; the op waits for the
      // binding's pass, which waits for the read in flight.
      b.person.edit(reminder.ref, { title: "Original title" });
      asked = tryAgainNow();
    } finally {
      release();
    }
    expect(await asked).toEqual({ repeat: "helper_unavailable" });
    await inFlight;
    await quiet(proc);
    b.t.snapshot = snapshot;
    expect(reads).toBeGreaterThan(1);
    expect(b.now(task.id).title).toBe("Original title");
    expect(partlySynced(b.db, "b")).toBe(1);
  });

  it("an ownership lookup that times out is journaled, not unhandled; the change stays partly-synced", async () => {
    const { proc, tryAgainNow } = await refusedTitle();
    const find = b.t.find.bind(b.t);
    b.t.find = async () => {
      throw new Error("eventkit_timeout");
    };
    expect(await tryAgainNow()).toEqual({ repeat: "helper_unavailable" });
    await proc.idle();
    await sleep(0);
    b.t.find = find;
    const failed = b.db
      .prepare("SELECT count(*) AS n FROM journal WHERE key = 'pass.failed'")
      .get() as { n: number };
    expect(failed.n).toBe(1);
    expect(partlySynced(b.db, "b")).toBe(1);
  });
});

describe("review PR 9b r2", () => {
  /** The next apply dies before anything is sent: the intent stays effecting, the transport says not_started. */
  const loseBeforeSend = () => {
    const apply = b.t.apply.bind(b.t);
    b.t.apply = async () => {
      b.t.apply = apply;
      throw new Error("helper gone before sending");
    };
  };
  const latestUpdate = () =>
    b.db
      .prepare(
        "SELECT state, state_reason FROM intents WHERE kind = 'update' ORDER BY id DESC LIMIT 1",
      )
      .get() as { state: string; state_reason: string | null };

  it("#31 not_started after the Task left the filter: not resent before the link is up to date — superseded", async () => {
    b = await bridge({ filter: "mine" });
    const task = await b.task("A");
    const proc = processOf();
    await proc.start();
    await b.edit(setTitle(b.now(task.id), "B"));
    loseBeforeSend();
    expect(await proc.pass("b")).toMatchObject({ outcomes: [{ kind: "lost" }] });
    expect(latestUpdate().state).toBe("effecting");
    await b.edit(unassign(b.now(task.id), b.root));
    await proc.pass("b");
    expect(linkOf(task.id)?.state).toBe("out_of_filter");
    expect(latestUpdate()).toEqual({ state: "superseded", state_reason: "link_out_of_filter" });
    expect(reminders()[0]?.title).toBe("A");
  });

  it("#31 …the Task deleted: superseded (task_gone), the reminder as it was", async () => {
    b = await bridge();
    const task = await b.task("A");
    const proc = processOf();
    await proc.start();
    await b.edit(setTitle(b.now(task.id), "B"));
    loseBeforeSend();
    await proc.pass("b");
    await b.edit(deleteTask(b.now(task.id)));
    await proc.pass("b");
    expect(latestUpdate()).toEqual({ state: "superseded", state_reason: "link_task_gone" });
    expect(reminders()[0]?.title).toBe("A");
  });

  it("#31 …a recurrence put on the reminder: the due update is superseded (status_locked)", async () => {
    b = await bridge();
    const task = await b.task("A", { due: "2026-11-12" });
    const proc = processOf();
    await proc.start();
    await b.edit(setDue(b.now(task.id), "2026-11-20"));
    loseBeforeSend();
    await proc.pass("b");
    b.person.edit(reminders()[0]?.ref as { id: string }, { recurrence: true });
    await proc.pass("b");
    expect(latestUpdate()).toEqual({ state: "superseded", state_reason: "status_locked" });
    expect(reminders()[0]?.due?.date).toBe("2026-11-12");
  });

  it("#31 a pass settles only its own binding's open intents", async () => {
    b = await bridge();
    await b.task("A");
    const proc = processOf();
    await proc.start();
    const at = new Date().toISOString();
    const other = b.person.createList("LFCP · Other");
    b.db
      .prepare(
        `INSERT INTO bindings (id, installation_id, resource_id, adapter, transport, target_ref, state, created_at)
         VALUES ('c', 'i', ?, 'apple-reminders', 'fake', ?, 'removed', ?)`,
      )
      .run("dd".repeat(32), other.id, at);
    b.db
      .prepare(
        `INSERT INTO intents (id, binding_id, task_id, installation_id, direction, kind, fields_json, basis_json,
           payload_json, operation_id, state, attempts, created_at) VALUES ('X', 'c', 'T', 'i', 'to_apple', 'update', '["title"]', '{}', '{}', 'brg1:X', 'effecting', 1, ?)`,
      )
      .run(at);
    await proc.pass("b");
    expect(b.db.prepare("SELECT state FROM intents WHERE id = 'X'").get()).toEqual({
      state: "effecting",
    });
  });

  it("#32 an old count-drop acceptance does not make a later dry run the baseline: the guard stays", async () => {
    b = await bridge();
    await b.task("A");
    await b.sync();
    await b.sync();
    const long = new Date(Date.now() - 3 * 3600_000).toISOString();
    const later = new Date().toISOString();
    b.db
      .prepare("INSERT INTO meta (key, value) VALUES ('hold_accepted_at:b:guard_count_drop', ?)")
      .run(long);
    b.db
      .prepare(
        "INSERT INTO runs (id, kind, binding_id, started_at, ended_at, outcome, stats_json) VALUES ('base', 'apply', 'b', ?, ?, 'planned', ?)",
      )
      .run(later, later, JSON.stringify({ linkedApple: 10, linkedLfcp: 10, guards: [] }));
    await sleep(5);
    const first = await b.pass.dryRun("b");
    const second = await b.pass.dryRun("b");
    if (first.kind !== "planned" || second.kind !== "planned") throw new Error("not planned");
    expect(first.guards).toContain("guard_count_drop");
    expect(second.guards).toContain("guard_count_drop");
  });
});

describe("review PR 9b r3 #31: a pass sends only its own binding's queue", () => {
  /** A second active binding 'c' on another section, read from another harness's replica. */
  async function twoBindings(stopped: { on: boolean }) {
    b = await bridge({ filter: "mine" });
    const other = await bridge();
    b.t.onChange = () => () => {};
    const list = b.person.createList("LFCP · Other");
    b.db
      .prepare(
        "INSERT INTO bindings (id, installation_id, resource_id, adapter, transport, target_ref, state, created_at) VALUES ('c', 'i', ?, 'apple-reminders', 'fake', ?, 'active', ?)",
      )
      .run(toHex(other.R), list.id, new Date().toISOString());
    b.person.create(list.id, "marker", {
      url: markerUrl(INSTANCE, toHex(other.R)),
      completed: true,
    });
    const task = await b.task("A");
    const proc = processOf({
      stopped: () => stopped.on,
      host: (key, target) => {
        if (key === "isOpen") return () => true;
        if (key === "replica")
          return (r: typeof b.R) =>
            toHex(r) === toHex(other.R) ? other.host.replica(r) : target.replica(r);
        return undefined;
      },
    });
    return { other, task, proc };
  }

  it("the reviewer's case: b's prepared update (held by STOP) is not sent by c's pass after b's Task left the filter", async () => {
    const stopped = { on: false };
    const { other, task, proc } = await twoBindings(stopped);
    try {
      await proc.start();
      stopped.on = true;
      await b.edit(setTitle(b.now(task.id), "B"));
      await proc.pass("b");
      expect(b.db.prepare("SELECT state FROM intents WHERE kind = 'update'").get()).toEqual({
        state: "prepared",
      });
      await b.edit(unassign(b.now(task.id), b.root));
      stopped.on = false;
      await proc.pass("c");
      expect(reminders()[0]?.title).toBe("A");
      // b's own pass brings its link up to date first: the update is superseded, nothing written.
      await proc.pass("b");
      expect(linkOf(task.id)?.state).toBe("out_of_filter");
      expect(
        b.db.prepare("SELECT state, state_reason FROM intents WHERE kind = 'update'").get(),
      ).toEqual({
        state: "superseded",
        state_reason: "link_out_of_filter",
      });
      expect(reminders()[0]?.title).toBe("A");
    } finally {
      await other.close();
    }
  });

  it("…and with b's and c's passes in parallel, b's update waits for b's own transitions", async () => {
    const stopped = { on: false };
    const { other, task, proc } = await twoBindings(stopped);
    try {
      await proc.start();
      stopped.on = true;
      await b.edit(setTitle(b.now(task.id), "B"));
      await proc.pass("b");
      await b.edit(unassign(b.now(task.id), b.root));
      stopped.on = false;
      // c's pass reaches its sending first: b's snapshot is held back until c is done.
      const snapshot = b.t.snapshot.bind(b.t);
      let release = () => {};
      const cDone = new Promise<void>((r) => {
        release = r;
      });
      b.t.snapshot = async (l) => {
        if (l === b.list.id) await cDone;
        return snapshot(l);
      };
      const passB = proc.pass("b");
      await proc.pass("c");
      release();
      await passB;
      expect(reminders()[0]?.title).toBe("A");
      expect(
        b.db.prepare("SELECT state, state_reason FROM intents WHERE kind = 'update'").get(),
      ).toEqual({
        state: "superseded",
        state_reason: "link_out_of_filter",
      });
    } finally {
      await other.close();
    }
  });

  it("…and a not_started retry of b (after a lost answer) is not sent by c's pass either", async () => {
    const stopped = { on: false };
    const { other, task, proc } = await twoBindings(stopped);
    try {
      await proc.start();
      await b.edit(setTitle(b.now(task.id), "B"));
      const apply = b.t.apply.bind(b.t);
      b.t.apply = async () => {
        b.t.apply = apply;
        throw new Error("helper gone before sending");
      };
      await proc.pass("b");
      await b.edit(unassign(b.now(task.id), b.root));
      // b's settle (from its next start or pass) would make it prepared again; here: put it back as settle does.
      b.db
        .prepare(
          "UPDATE intents SET state = 'prepared' WHERE kind = 'update' AND state = 'effecting'",
        )
        .run();
      await proc.pass("c");
      expect(reminders()[0]?.title).toBe("A");
    } finally {
      await other.close();
    }
  });
});

describe("stop: no new effect inside the pass in flight (A§6.3, shutdown{update})", () => {
  it("the first effect of a pass with two changes finishes; the second is not sent", async () => {
    b = await bridge();
    const proc = processOf();
    await proc.start();
    await quiet(proc);
    await b.task("One");
    await b.task("Two");
    let release!: () => void;
    const held = new Promise<void>((r) => {
      release = r;
    });
    let started!: () => void;
    const first = new Promise<void>((r) => {
      started = r;
    });
    const apply = b.t.apply.bind(b.t);
    let calls = 0;
    b.t.apply = async (op) => {
      calls++;
      if (calls === 1) {
        started();
        await held;
      }
      return apply(op);
    };
    const pass = proc.pass("b");
    await first;
    // No STOP file: the process's own stop is the only thing that holds the second effect.
    const stopping = proc.stop("shutdown: update");
    release();
    await pass;
    await stopping;
    expect(calls).toBe(1);
    expect(reminders().length).toBe(1);
    const states = (
      b.db.prepare("SELECT state FROM intents ORDER BY created_at").all() as { state: string }[]
    ).map((r) => r.state);
    // The second stays prepared, for the recovery of the next start (§5.7).
    expect(states).toContain("prepared");
  });
});

describe("shutdown{update} under the app during the start (A§6.3): the signal reaches the executor", () => {
  for (const where of [
    "between two effects of the first pass",
    "before BridgeProcess.start()",
  ] as const)
    it(`${where}: no effect starts after the shutdown`, async () => {
      b = await bridge();
      await b.task("One");
      await b.task("Two");
      const home = mkdtempSync(join(tmpdir(), "lfcp-app-start-"));
      let calls = 0;
      let release: (() => void) | undefined;
      let reached!: () => void;
      const atShutdownPoint = new Promise<void>((r) => {
        reached = r;
      });
      const apply = b.t.apply.bind(b.t);
      b.t.apply = async (op) => {
        calls++;
        if (where === "between two effects of the first pass" && calls === 1) {
          reached();
          await new Promise<void>((r) => {
            release = r;
          });
        }
        return apply(op);
      };
      let openStart: (() => void) | undefined;
      const startGate =
        where === "before BridgeProcess.start()"
          ? new Promise<void>((r) => {
              openStart = r;
              reached();
            })
          : Promise.resolve();
      const events: { type: string; id?: string; ok?: boolean; state?: string }[] = [];
      const exits: number[] = [];
      const host = new AppHost({
        home,
        version: "t",
        pid: 1,
        exit: (c) => void exits.push(c),
        // As machineProcess: the signal goes to the BridgeProcess; stop() only after the start.
        start: async (shuttingDown) => {
          await startGate;
          const proc = processOf({ shuttingDown });
          await proc.start();
          return { stop: (r) => proc.stop(r) };
        },
        sections: () => [],
        write: (l) => events.push(JSON.parse(l)),
        log: () => {},
      });
      const begun = host.begin();
      await atShutdownPoint;
      host.input(`${JSON.stringify({ v: 1, id: "s", cmd: "shutdown", reason: "update" })}\n`);
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      expect(events.find((e) => e.type === "reply")).toMatchObject({ id: "s", ok: true });
      expect(events.filter((e) => e.type === "status").map((e) => e.state)).toContain("stopping");
      release?.();
      openStart?.();
      await begun;
      expect(await host.ended).toBe("update");
      const states = (
        b.db.prepare("SELECT state FROM intents ORDER BY rowid").all() as { state: string }[]
      ).map((r) => r.state);
      if (where === "between two effects of the first pass") {
        expect(calls).toBe(1);
        expect(states.filter((x) => x === "prepared")).toHaveLength(1);
      } else {
        expect(calls).toBe(0);
        expect(states).toEqual(["prepared", "prepared"]);
      }
      expect(exits).toEqual([]);
      expect(existsSync(join(home, STOP_FILE))).toBe(false);
      p = undefined; // stopped by the host
      rmSync(home, { recursive: true, force: true });
    });
});

describe("background passes that reject (svc-16)", () => {
  /** Runs `trigger` with every pass rejecting; no unhandled rejection, pass.failed journaled. */
  async function rejects(
    trigger: (proc: BridgeProcess) => void | Promise<void>,
    intervals?: (() => void)[],
    opts: { host?: NonNullable<Parameters<typeof processOf>[0]>["host"]; real?: boolean } = {},
  ) {
    b = await bridge();
    await b.task("Buy milk");
    const timers = intervals
      ? {
          setTimeout: (fn: () => void, ms: number) => setTimeout(fn, ms),
          clearTimeout: (h: unknown) => clearTimeout(h as NodeJS.Timeout),
          setInterval: (fn: () => void) => {
            intervals.push(fn);
            return intervals.length;
          },
          clearInterval: () => {},
        }
      : undefined;
    const proc = processOf({
      ...(timers === undefined ? {} : { timers }),
      ...(opts.host === undefined ? {} : { host: opts.host }),
    });
    await proc.start();
    await quiet(proc);
    const seen: unknown[] = [];
    const onUnhandled = (e: unknown) => seen.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      const stalled = () =>
        Promise.reject(Object.assign(new Error("stalled"), { code: "eventkit_timeout" }));
      // real: the pass itself runs and its ownership lookup (the transport's find) rejects.
      if (opts.real === true) b.t.find = stalled;
      else proc.pass = stalled;
      await trigger(proc);
      await new Promise((x) => setTimeout(x, 60));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(seen).toEqual([]);
    const n = (
      b.db.prepare("SELECT count(*) AS n FROM journal WHERE key = 'pass.failed'").get() as {
        n: number;
      }
    ).n;
    expect(n).toBeGreaterThan(0);
  }

  it("the debounced trigger", () => rejects((proc) => proc.schedule("b")));
  it("wake", () => rejects(() => b.t.emitSystem("wake")));
  it("the full-pass interval", async () => {
    const intervals: (() => void)[] = [];
    await rejects(() => intervals[0]?.(), intervals);
  });
  it("a resource rebuild", async () => {
    let rebuilt: ((e: { resource: typeof b.R }) => void) | undefined;
    await rejects(() => rebuilt?.({ resource: b.R }), undefined, {
      host: (key: PropertyKey) =>
        key === "onRebuilt"
          ? (l: typeof rebuilt) => {
              rebuilt = l;
              return () => {};
            }
          : undefined,
    });
    expect(rebuilt).toBeDefined();
  });
  it("a queued rerun", async () => {
    await rejects(
      (proc) => {
        void proc.pass("b").catch(() => {});
        void proc.pass("b").catch(() => {});
      },
      undefined,
      { real: true },
    );
  });
  it("a control change", async () => {
    const intervals: (() => void)[] = [];
    await rejects(() => {
      bumpControl(b.db);
      intervals[1]?.();
    }, intervals);
  });
  it("a count drop's recheck", async () => {
    const rechecks: (() => void)[] = [];
    b = await bridge();
    await b.task("Buy milk");
    const proc = processOf({
      timers: {
        setTimeout: (fn: () => void, ms: number) => {
          if (ms !== RECHECK_MS) return setTimeout(fn, ms);
          rechecks.push(fn);
          return rechecks.length;
        },
        clearTimeout: (h: unknown) => clearTimeout(h as NodeJS.Timeout),
        setInterval: () => 0,
        clearInterval: () => {},
      },
    });
    await proc.start();
    await quiet(proc);
    // A held count drop: its pass schedules the recheck.
    new Holds(b.db).set("b", "guard_count_drop", {
      anomaly: snapshot("b", "guard_count_drop", "opaque"),
    });
    expect(await proc.pass("b")).toMatchObject({ kind: "held" });
    expect(rechecks).toHaveLength(1);
    const seen: unknown[] = [];
    const onUnhandled = (e: unknown) => seen.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      // The recheck's ownership lookup times out on a stalled helper.
      b.t.find = () =>
        Promise.reject(Object.assign(new Error("stalled"), { code: "eventkit_timeout" }));
      rechecks[0]?.();
      await new Promise((x) => setTimeout(x, 60));
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
    expect(seen).toEqual([]);
    expect(b.db.prepare("SELECT binding_id FROM journal WHERE key = 'pass.failed'").all()).toEqual([
      { binding_id: "b" },
    ]);
  });
});
