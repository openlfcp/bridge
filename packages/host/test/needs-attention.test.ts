// Needs attention, [Try again] and Safe Mode's automatic try (A§7.2–7.3, E19, Q12; E-043/E-047).
// L0: the Try again limits (once per 15 minutes; the third failure within 24 hours raises
// needs-attention and stops the tries until support resolves it), the op `retry-helper`, Safe
// Mode's one automatic try after an hour and needs-attention `safe_mode` once it is spent. L2: each
// E19 code with its stop scope, on the harness's binding — import_ambiguous stops new imports only.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { receiptOf } from "@openlfcp/client";
import { setTitle } from "@openlfcp/shared-objects";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Bootstrap } from "../src/bootstrap.js";
import { retryHelperOp, tryAgain } from "../src/control/retry-helper.js";
import { ATTENTION_SCOPES, Attention, TRY_AGAIN_EVERY_MS, TryAgain } from "../src/db/attention.js";
import { type BridgeDatabase, openBridgeDatabase } from "../src/db/database.js";
import { Holds } from "../src/db/holds.js";
import { Journal } from "../src/db/journal.js";
import { Runs, SAFE_MODE_AUTO_MS } from "../src/executor/safe-mode.js";
import { deliver } from "../src/lfcp/delivery.js";
import {
  attentionCodes,
  needsAttention,
  partlySynced,
  shownState,
} from "../src/needs-attention.js";
import { currentLfcp } from "../src/reconcile/handler.js";
import { type Bridge, bridge } from "./support/bridge.js";

const T0 = Date.parse("2026-12-01T09:00:00.000Z");
const MIN = 60_000;

describe("L0: [Try again] (A§7.2)", () => {
  let dir: string;
  let db: BridgeDatabase;
  let t: number;
  const now = () => t;
  const holds = () => new Holds(db, now);
  beforeEach(() => {
    t = T0;
    dir = mkdtempSync(join(tmpdir(), "lfcp-attention-"));
    db = openBridgeDatabase(join(dir, "bridge.sqlite"));
    const iso = new Date(T0).toISOString();
    db.prepare(
      "INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES ('i', 'd', 'p', 'r', 'l', ?)",
    ).run(iso);
    for (const b of ["b", "c"])
      db.prepare(
        `INSERT INTO bindings (id, installation_id, resource_id, adapter, transport, target_ref, filter_mode, state,
           created_at) VALUES (?, 'i', ?, 'apple-reminders', 'fake', ?, 'all', 'active', ?)`,
      ).run(b, `r${b}`, `list-${b}`, iso);
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("nothing held: nothing to try", () => {
    expect(tryAgain(db, "b", now)).toEqual({ kind: "not_held" });
    expect(db.prepare("SELECT count(*) AS n FROM try_again").get()).toEqual({ n: 0 });
  });

  it("once per 15 minutes; the try lifts the hold", () => {
    holds().set("b", "helper_stall");
    expect(tryAgain(db, "b", now)).toEqual({ kind: "tried" });
    expect(holds().has("b", "helper_stall")).toBe(false);
    holds().set("b", "helper_stall"); // it got stuck again: the try failed
    t += 14 * MIN;
    expect(tryAgain(db, "b", now)).toEqual({
      kind: "too_soon",
      at: new Date(T0 + TRY_AGAIN_EVERY_MS).toISOString(),
    });
    expect(holds().has("b", "helper_stall")).toBe(true);
    t += MIN;
    expect(tryAgain(db, "b", now)).toEqual({ kind: "tried" });
    expect(new Journal(db).list().filter((e) => e.key === "helper.try_again")).toHaveLength(2);
  });

  it("three failures within 24 hours: needs-attention, no more tries until support resolves it", () => {
    for (let k = 0; k < 3; k++) {
      holds().set("b", "helper_stall");
      expect(tryAgain(db, "b", now)).toEqual({ kind: "tried" });
      t += 20 * MIN;
    }
    expect(needsAttention(db, "b")).toBeUndefined(); // two failed so far, the third is pending
    holds().set("b", "helper_stall");
    expect(new Attention(db).raised("b")).toEqual(["helper_stall"]);
    expect(needsAttention(db, "b")).toEqual({ code: "helper_stall", scope: "binding" });
    expect(shownState(db, "b", "active")).toBe("needs-attention");
    const raised = new Journal(db).list().find((e) => e.key === "attention.raised");
    expect(raised?.level).toBe("error");
    t += 24 * 60 * MIN;
    expect(tryAgain(db, "b", now)).toEqual({ kind: "needs_attention" });
    expect(holds().has("b", "helper_stall")).toBe(true);
    // Support: resume --accept helper_stall. The tries are the person's again.
    holds().accept("b", "helper_stall");
    expect(needsAttention(db, "b")).toBeUndefined();
    holds().set("b", "helper_stall");
    expect(tryAgain(db, "b", now)).toEqual({ kind: "tried" });
  });

  it("failures older than 24 hours do not count", () => {
    for (let k = 0; k < 3; k++) {
      holds().set("b", "helper_stall");
      tryAgain(db, "b", now);
      t += 13 * 60 * MIN;
    }
    holds().set("b", "helper_stall");
    expect(new Attention(db).raised("b")).toEqual([]);
  });

  it("helper_unavailable: one helper — a try from any binding lifts every hold and counts once for all", () => {
    holds().set("b", "helper_unavailable");
    holds().set("c", "helper_unavailable");
    expect(tryAgain(db, "b", now)).toEqual({ kind: "tried" });
    expect(holds().has("b", "helper_unavailable")).toBe(false);
    expect(holds().has("c", "helper_unavailable")).toBe(false);
    // The helper fails again: another binding cannot restart it within the 15 minutes.
    holds().set("b", "helper_unavailable");
    holds().set("c", "helper_unavailable");
    t += MIN;
    expect(tryAgain(db, "c", now)).toEqual({
      kind: "too_soon",
      at: new Date(T0 + TRY_AGAIN_EVERY_MS).toISOString(),
    });
    // Three failures, taken from either binding: both need attention, neither tries again.
    for (const from of ["c", "b"]) {
      t += TRY_AGAIN_EVERY_MS;
      expect(tryAgain(db, from, now)).toEqual({ kind: "tried" });
      holds().set("b", "helper_unavailable");
      holds().set("c", "helper_unavailable");
    }
    expect(new Attention(db).raised("b")).toEqual(["helper_unavailable"]);
    expect(new Attention(db).raised("c")).toEqual(["helper_unavailable"]);
    t += TRY_AGAIN_EVERY_MS;
    expect(tryAgain(db, "c", now)).toEqual({ kind: "needs_attention" });
    // helper_unavailable goes before helper_stall.
    holds().accept("b", "helper_unavailable");
    holds().set("b", "helper_stall");
    holds().set("b", "helper_unavailable");
    tryAgain(db, "b", now);
    expect(
      holds()
        .of("b")
        .map((h) => h.reason),
    ).toEqual(["helper_stall"]);
  });

  it("a try the helper answered after is no failure, whatever comes later", () => {
    for (let k = 0; k < 3; k++) {
      holds().set("b", "helper_stall");
      expect(tryAgain(db, "b", now)).toEqual({ kind: "tried" });
      new TryAgain(db, now).recovered("b", "helper_stall"); // the list was read
      t += 20 * MIN;
    }
    holds().set("b", "helper_stall"); // an outage of its own, hours later
    expect(new Attention(db).raised("b")).toEqual([]);
    expect(
      db.prepare("SELECT count(*) AS n FROM try_again WHERE failed_at IS NOT NULL").get(),
    ).toEqual({ n: 0 });
  });

  it("a Try again whose helper does not start: the hold is back and the try counted, the next one retries", async () => {
    const { helperReconnector } = await import("../src/run/machine.js");
    holds().set("b", "helper_unavailable");
    const hold = () => holds().set("b", "helper_unavailable");
    let starts = 0;
    const r = helperReconnector({
      supervisor: {
        resume: async () => {
          starts++;
          throw new Error("launch failed");
        },
      },
      reopen: async () => {},
      resumed: () => new TryAgain(db, now).recovered("b", "helper_unavailable"),
      resumeFailed: hold,
    });
    expect(tryAgain(db, "b", now)).toEqual({ kind: "tried" });
    await r.resume();
    expect(holds().has("b", "helper_unavailable")).toBe(true);
    expect(
      db.prepare("SELECT count(*) AS n FROM try_again WHERE failed_at IS NOT NULL").get(),
    ).toEqual({ n: 1 });
    t += TRY_AGAIN_EVERY_MS;
    expect(tryAgain(db, "b", now)).toEqual({ kind: "tried" });
    await r.resume();
    expect(starts).toBe(2);
    t += TRY_AGAIN_EVERY_MS;
    tryAgain(db, "b", now);
    await r.resume();
    expect(new Attention(db).raised("b")).toEqual(["helper_unavailable"]);
  });

  it("a Try again whose helper starts but fails its hello: the hold is back and the try counted", async () => {
    const { helperReconnector } = await import("../src/run/machine.js");
    holds().set("b", "helper_unavailable");
    const r = helperReconnector({
      supervisor: { resume: async () => {} },
      reopen: async () => {
        throw new Error("hello timed out");
      },
      resumed: () => new TryAgain(db, now).recovered("b", "helper_unavailable"),
      resumeFailed: () => holds().set("b", "helper_unavailable"),
    });
    expect(tryAgain(db, "b", now)).toEqual({ kind: "tried" });
    await r.resume();
    expect(holds().has("b", "helper_unavailable")).toBe(true);
    expect(db.prepare("SELECT recovered_at FROM try_again").get()).toEqual({ recovered_at: null });
    expect(
      db.prepare("SELECT count(*) AS n FROM try_again WHERE failed_at IS NOT NULL").get(),
    ).toEqual({ n: 1 });
  });

  it("the helper's failure shows on the binding as a version-1 state with [Try again]", () => {
    holds().set("b", "helper_stall");
    holds().set("c", "helper_unavailable");
    // SERVICE-CONTROL-PROFILE-01 §11: partly-synced, whose action is retry-helper.
    expect(shownState(db, "b", "active")).toBe("partly-synced");
    expect(shownState(db, "c", "active")).toBe("partly-synced");
    expect(needsAttention(db, "b")).toBeUndefined();
  });

  it("the op retry-helper: binding and generation required; applied when tried or nothing held, rejected too soon", async () => {
    const passes: string[] = [];
    const lifted: string[] = [];
    const op = retryHelperOp({
      db,
      now,
      pass: (x) => passes.push(x),
      lifted: (r) => lifted.push(r),
    });
    const run = (effect: boolean) =>
      op.run({
        row: { binding: "b" } as never,
        entry: {} as never,
        effect: () => effect,
      });
    const refused = { state: "rejected", code: "not_permitted" };
    expect(op.check?.({ generation: 1 } as never, undefined)).toEqual(refused);
    expect(op.check?.({} as never, "b")).toEqual(refused);
    expect(op.check?.({ generation: 1 } as never, "b")).toBeUndefined();
    expect(await run(true)).toEqual({ state: "applied" });
    expect(passes).toEqual([]);
    holds().set("b", "helper_stall");
    // Cancelled since its admission (A§3.3).
    expect(await run(false)).toEqual({ state: "stale", code: "stale_generation" });
    expect(holds().has("b", "helper_stall")).toBe(true);
    expect(await run(true)).toEqual({ state: "applied" });
    holds().set("b", "helper_stall");
    expect(await run(true)).toEqual({ state: "rejected", code: "not_permitted" });
    expect(passes).toEqual([]);
    // Only the try that lifted the hold is delivered to the run process.
    expect(lifted).toEqual(["helper_stall"]);
  });

  it("partly-synced: a change to LFCP refused, blocked or without evidence while it owns a field; [Try again] passes", async () => {
    const intent = (id: string, state: string, batch: string | null, task = "t") =>
      db
        .prepare(
          `INSERT INTO intents (id, binding_id, task_id, direction, kind, fields_json, basis_json, state,
             installation_id, payload_json, operation_id, batch_status, created_at)
           VALUES (?, 'b', ?, 'to_lfcp', 'update_task', '["title"]', '{}', ?, 'i', '{}', ?, ?, ?)`,
        )
        .run(id, task, state, `op-${id}`, batch, new Date(t).toISOString());
    /** The field's base, last finalized by `id`. */
    const base = (id: string, task = "t") =>
      db
        .prepare(
          `INSERT INTO bases (binding_id, task_id, field, intent_id, updated_at) VALUES ('b', ?, 'title', ?, ?)
             ON CONFLICT (binding_id, task_id, field) DO UPDATE SET intent_id = excluded.intent_id`,
        )
        .run(task, id, new Date(t).toISOString());
    intent("1", "finalized", "accepted");
    base("1");
    expect(partlySynced(db, "b")).toBe(0);
    expect(shownState(db, "b", "active")).toBe("active");
    intent("2", "refused", "rejected");
    base("2");
    intent("3", "finalized", "evidence-unavailable", "u");
    base("3", "u");
    intent("4", "finalized", "blocked", "v");
    base("4", "v");
    expect(partlySynced(db, "b")).toBe(3);
    expect(shownState(db, "b", "active")).toBe("partly-synced");
    // A newer change finalized the refused one's field: the refusal is only recorded.
    intent("5", "finalized", "accepted");
    base("5");
    expect(partlySynced(db, "b")).toBe(2);
    // [Try again] on it: a new pass of the binding.
    const passes: string[] = [];
    // An applying pass that reads the list runs `before` (the refused changes reopened).
    const op = retryHelperOp({
      db,
      now,
      pass: (x, before) => {
        passes.push(x);
        before();
      },
    });
    expect(
      await op.run({ row: { binding: "b" } as never, entry: {} as never, effect: () => true }),
    ).toEqual({ state: "applied" });
    expect(passes).toEqual(["b"]);
    // needs-attention wins over partly-synced.
    new Attention(db).raise("b", "list_missing");
    expect(shownState(db, "b", "active")).toBe("needs-attention");
  });
});

describe("L0: Safe Mode's automatic try (Q12)", () => {
  let dir: string;
  let db: BridgeDatabase;
  let t: number;
  const runs = () => new Runs(db, () => t, 1);
  /** Two crashed runs a minute apart: Safe Mode. */
  const crashTwice = () => {
    runs().start();
    t += MIN;
    runs().start();
    t += MIN;
    return runs().start().safeMode;
  };
  beforeEach(() => {
    t = T0;
    dir = mkdtempSync(join(tmpdir(), "lfcp-safe-mode-"));
    db = openBridgeDatabase(join(dir, "bridge.sqlite"));
  });
  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("exactly one try an hour after; Safe Mode again → needs-attention, no new try", () => {
    expect(crashTwice()).toBeDefined();
    expect(attentionCodes(db, "b")).toEqual([]); // before the try: "we'll try once more"
    t += SAFE_MODE_AUTO_MS - 1;
    expect(runs().autoExit()).toBe(false);
    t += 1;
    expect(runs().autoExit()).toBe(true);
    expect(runs().safeMode()).toBeUndefined();
    expect(runs().autoExit()).toBe(false);
    const off = new Journal(db).list().filter((e) => e.key === "safe_mode.off");
    expect(off.map((e) => e.params)).toEqual([{ by: "auto" }]);
    // It crashes again: Safe Mode, the try spent.
    t += 10 * MIN;
    const again = crashTwice();
    expect(again?.autoTried).toBe(new Date(T0 + 2 * MIN + SAFE_MODE_AUTO_MS).toISOString());
    t += 10 * SAFE_MODE_AUTO_MS;
    expect(runs().autoExit()).toBe(false);
    expect(runs().safeMode()).toBeDefined();
    expect(needsAttention(db, "b")).toEqual({ code: "safe_mode", scope: "bridge" });
    expect(needsAttention(db, "any")).toEqual({ code: "safe_mode", scope: "bridge" });
    // A person's reset: Safe Mode off and the try theirs again.
    expect(runs().safeModeOff()).toBe(true);
    expect(needsAttention(db, "b")).toBeUndefined();
    t += 10 * MIN;
    crashTwice();
    t += SAFE_MODE_AUTO_MS;
    expect(runs().autoExit()).toBe(true);
  });
});

describe("L2: each E19 code with its stop scope (A§7.3)", () => {
  let b: Bridge;
  afterEach(async () => {
    await b?.close();
  });

  it("the scope of every code", () => {
    expect(ATTENTION_SCOPES).toEqual({
      unknown_outcome: "items",
      ambiguous_match: "items",
      shared_item: "items",
      import_ambiguous: "imports",
      foreign_bridge: "binding",
      ownership_lost: "binding",
      migration: "binding",
      "bootstrap.list.unknown": "binding",
      "bootstrap.marker.unknown": "binding",
      list_missing: "binding",
      helper_unavailable: "binding",
      helper_stall: "binding",
      safe_mode: "bridge",
    });
  });

  it("import_ambiguous stops new imports only: a Task's change still reaches its reminder", async () => {
    b = await bridge();
    const task = await b.task("Buy milk");
    await b.sync();
    await b.sync();
    // R2-9 (4): a pending import whose reminder vanished.
    const r = b.person.create(b.list.id, "First");
    const plan = await b.pass.dryRun("b");
    if (plan.kind !== "planned") throw new Error(plan.kind);
    b.e.prepare("b", { intents: plan.plan.intents, unlinks: 0 });
    b.person.delete(r.ref);
    b.person.create(b.list.id, "Second");
    await b.edit(setTitle(b.now(task.id), "Buy bread"));
    const s = await b.sync();
    expect(s.plan.holds).toEqual(["import_ambiguous"]);
    expect(needsAttention(b.db, "b")).toEqual({ code: "import_ambiguous", scope: "imports" });
    expect(s.prepared.map((i) => i.kind)).toEqual(["update"]);
    expect(s.outcomes).toEqual([{ kind: "finalized" }]);
    expect(b.reminders().map((x) => x.title)).toContain("Buy bread");
    expect(b.order()).toEqual([task.id]); // "Second" waits
  });

  /** The titles in the list of binding b, sorted. */
  const titles = () =>
    b
      .reminders(b.list.id)
      .map((r) => r.title)
      .sort();

  /** The second binding `c` with a Task synced to its reminder: the Task. */
  const secondSynced = async () => {
    const c = b.second;
    if (c === undefined) throw new Error("no second binding");
    const task = await c.task("Call Ann");
    await c.sync();
    expect(b.reminders(c.list.id).map((r) => r.title)).toEqual(["Call Ann"]);
    return task;
  };
  /** Binding c goes on: a change to its Task reaches its reminder, and c shows no attention. */
  const secondStillSyncs = async (task: { id: string }) => {
    const c = b.second;
    if (c === undefined) throw new Error("no second binding");
    expect(needsAttention(b.db, "c")).toBeUndefined();
    await c.edit(setTitle(c.now(task.id), "Call Ann back"));
    expect((await c.sync()).outcomes).toEqual([{ kind: "finalized" }]);
    expect(b.reminders(c.list.id).map((r) => r.title)).toEqual(["Call Ann back"]);
  };

  it("a binding-wide code stops the binding; another binding goes on; the widest code is shown", async () => {
    b = await bridge({ second: true });
    const task = await b.task("Buy milk");
    await b.sync();
    await b.sync();
    const other = await secondSynced();
    new Holds(b.db).set("b", "import_ambiguous");
    new Holds(b.db).set("b", "foreign_bridge");
    expect(attentionCodes(b.db, "b")).toEqual(["foreign_bridge", "import_ambiguous"]);
    expect(needsAttention(b.db, "b")).toEqual({ code: "foreign_bridge", scope: "binding" });
    await b.edit(setTitle(b.now(task.id), "Buy bread"));
    const s = await b.sync();
    expect(s.prepared).toEqual([]);
    expect(titles()).toEqual(["Buy milk"]);
    await secondStillSyncs(other);
  });

  it("an unknown outcome stops its item only, as unknown_outcome", async () => {
    b = await bridge();
    const milk = await b.task("Buy milk");
    const tea = await b.task("Buy tea");
    await b.sync();
    b.t.faults.loseNextResponse = 1;
    await b.edit(setTitle(b.now(milk.id), "Buy bread"));
    expect((await b.sync()).outcomes).toEqual([{ kind: "lost" }]);
    await b.e.settle("b");
    expect(needsAttention(b.db, "b")).toEqual({ code: "unknown_outcome", scope: "items" });
    await b.edit(setTitle(b.now(milk.id), "Buy cheese"));
    await b.edit(setTitle(b.now(tea.id), "Buy coffee"));
    await b.sync();
    expect(titles()).toContain("Buy coffee");
    expect(titles()).not.toContain("Buy cheese");
  });

  it("shared_item stops the two items sharing a reminder only", async () => {
    b = await bridge();
    const milk = await b.task("Buy milk");
    const tea = await b.task("Buy tea");
    const jam = await b.task("Buy jam");
    await b.sync();
    // Tea's link claims milk's reminder: one reminder, two links.
    b.db
      .prepare(
        `UPDATE links SET (rem_url, rem_external_id, rem_id_cache) =
           (SELECT rem_url, rem_external_id, rem_id_cache FROM links WHERE task_id = ?) WHERE task_id = ?`,
      )
      .run(milk.id, tea.id);
    await b.sync();
    expect(b.link(milk.id)?.state).toBe("quarantine");
    expect(b.link(tea.id)?.state).toBe("quarantine");
    expect(needsAttention(b.db, "b")).toEqual({ code: "shared_item", scope: "items" });
    await b.edit(setTitle(b.now(milk.id), "Buy cheese"));
    await b.edit(setTitle(b.now(jam.id), "Buy honey"));
    await b.sync();
    expect(titles()).toContain("Buy honey");
    expect(titles()).not.toContain("Buy cheese");
  });

  it("ambiguous_match stops the duplicated item only: another Task of the binding still syncs", async () => {
    b = await bridge();
    const gift = await b.task("Gift");
    const tea = await b.task("Buy tea");
    await b.sync();
    const r = b.reminders(b.list.id).find((x) => x.title === "Gift");
    if (r === undefined) throw new Error("no reminder Gift");
    b.person.create(b.list.id, "Gift (copy)", { url: r.linkUrl as string });
    await b.sync();
    expect(b.link(gift.id)).toMatchObject({ state: "quarantine", state_reason: "ambiguous_match" });
    expect(needsAttention(b.db, "b")).toEqual({ code: "ambiguous_match", scope: "items" });
    await b.edit(setTitle(b.now(gift.id), "Gift for Ann"));
    await b.edit(setTitle(b.now(tea.id), "Buy coffee"));
    const s = await b.sync();
    expect(s.prepared.map((i) => [i.taskId, i.fields])).toEqual([[tea.id, ["title"]]]);
    expect(titles()).toEqual(["Buy coffee", "Gift", "Gift (copy)"]);
    expect(b.link(tea.id)?.state).toBe("linked");
  });

  for (const step of ["list", "marker"] as const)
    it(`bootstrap.${step}.unknown: a lost ${step} answer stops that binding only; the other goes on`, async () => {
      b = await bridge();
      const task = await b.task("Buy milk");
      await b.sync();
      const boot = new Bootstrap({
        db: b.db,
        journal: new Journal(b.db),
        transport: b.t,
        instanceId: "inst-me",
        stopped: () => false,
      });
      // The step's write is made, its answer lost; recovery cannot tell (B17, B19).
      const apply = b.t.apply.bind(b.t);
      const createList = b.t.createList.bind(b.t);
      if (step === "list")
        b.t.createList = async (op) => {
          b.t.faults.loseNextResponse = 1;
          return createList(op);
        };
      else
        b.t.apply = async (op) => {
          if (op.kind === "marker_create") b.t.faults.loseNextResponse = 1;
          return apply(op);
        };
      b.t.recover = async () => ({ state: "unknown" }) as never;
      const r = await boot.bind({
        installationId: "i",
        resourceId: "lfcp1:resource-new",
        section: "Work",
      });
      b.t.apply = apply;
      b.t.createList = createList;
      expect(r).toMatchObject({ state: "unknown_outcome", step });
      const id = (r as { bindingId: string }).bindingId;
      expect(attentionCodes(b.db, id)).toEqual([`bootstrap.${step}.unknown`]);
      expect(needsAttention(b.db, id)).toEqual({
        code: `bootstrap.${step}.unknown`,
        scope: "binding",
      });
      // Binding-wide: no pass of the new binding, and resuming does not bypass the unknown step.
      expect(await b.pass.dryRun(id)).toMatchObject({ kind: "refused", reason: "binding_state" });
      expect(await boot.resume(id)).toMatchObject({ state: "unknown_outcome", step });
      // Not bridge-wide: the bound binding b still syncs.
      expect(needsAttention(b.db, "b")).toBeUndefined();
      await b.edit(setTitle(b.now(task.id), "Buy bread"));
      expect((await b.sync()).outcomes).toEqual([{ kind: "finalized" }]);
      expect(titles()).toEqual(["Buy bread"]);
    });

  it("ownership_lost and migration are binding-wide holds: nothing of the binding syncs, another binding does", async () => {
    for (const reason of ["ownership_lost", "migration"] as const) {
      b = await bridge({ second: true });
      const task = await b.task("Buy milk");
      await b.sync();
      const other = await secondSynced();
      new Holds(b.db).set("b", reason);
      expect(needsAttention(b.db, "b")).toEqual({ code: reason, scope: "binding" });
      await b.edit(setTitle(b.now(task.id), "Buy bread"));
      b.person.create(b.list.id, "Call Bob");
      const s = await b.sync();
      expect(s.prepared).toEqual([]);
      expect(titles()).toEqual(["Buy milk", "Call Bob"]);
      expect(b.order()).toEqual([task.id]);
      await secondStillSyncs(other);
      await b.close();
    }
  });

  it("list_missing: a list gone from Reminders raises it and stops the binding's passes, not another's", async () => {
    b = await bridge({ second: true });
    await b.task("Buy milk");
    await b.sync();
    const other = await secondSynced();
    b.person.deleteList(b.list.id as never);
    expect(await b.pass.dryRun("b")).toMatchObject({ kind: "refused", reason: "list_missing" });
    expect(needsAttention(b.db, "b")).toEqual({ code: "list_missing", scope: "binding" });
    expect(new Journal(b.db).list().map((e) => e.key)).toContain("attention.list_missing");
    await b.task("Buy tea");
    expect(await b.pass.dryRun("b")).toMatchObject({ kind: "refused", reason: "list_missing" });
    await secondStillSyncs(other);
    // Support (Remove from Reminders) clears it.
    expect(new Attention(b.db).clear("b", "list_missing")).toBe(true);
    expect(needsAttention(b.db, "b")).toBeUndefined();
  });

  it("safe_mode stops the whole bridge: every binding", async () => {
    b = await bridge({ second: true });
    const task = await b.task("Buy milk");
    await b.sync();
    const other = await secondSynced();
    const c = b.second;
    if (c === undefined) throw new Error("no second binding");
    let t = Date.now();
    const runs = () => new Runs(b.db, () => t, 1);
    for (let k = 0; k < 3; k++) {
      runs().start();
      t += MIN;
    }
    t += SAFE_MODE_AUTO_MS;
    expect(runs().autoExit()).toBe(true);
    runs().start();
    t += MIN;
    runs().start();
    expect(needsAttention(b.db, "b")).toEqual({ code: "safe_mode", scope: "bridge" });
    expect(needsAttention(b.db, "c")).toEqual({ code: "safe_mode", scope: "bridge" });
    const e = b.executor(undefined, { safeMode: () => runs().safeMode() !== undefined });
    await b.edit(setTitle(b.now(task.id), "Buy bread"));
    await c.edit(setTitle(c.now(other.id), "Call Ann back"));
    for (const id of ["b", "c"]) {
      const plan = await b.pass.dryRun(id);
      if (plan.kind !== "planned") throw new Error(plan.kind);
      const applied = await b.links.apply(id, plan.plan, { executor: e, guards: plan.guards });
      if (applied.kind === "held") throw new Error("held");
      expect(applied.prepared).not.toEqual([]);
      for (const i of applied.prepared) await e.run(i.id);
    }
    expect(titles()).toEqual(["Buy milk"]);
    expect(b.reminders(c.list.id).map((r) => r.title)).toEqual(["Call Ann"]);
  });

  it("TryAgain on the harness's binding", async () => {
    b = await bridge();
    new Holds(b.db).set("b", "helper_unavailable");
    expect(new TryAgain(b.db).attempt("b", "helper_unavailable")).toEqual({ kind: "tried" });
  });

  it("partly-synced [Try again] sends the refused change again (generation rule), other conflicts stay", async () => {
    b = await bridge();
    const task = await b.task("Original title");
    await b.sync();
    const reminder = b.reminders().find((r) => r.title === "Original title");
    if (reminder === undefined) throw new Error("no reminder");
    b.person.edit(reminder.ref, { title: "From Apple" });
    const [refused] = (await b.sync()).prepared;
    if (refused === undefined) throw new Error("no intent");
    const receipt = await receiptOf(b.storage, b.R, refused.operationId);
    if (receipt === undefined) throw new Error("no receipt");
    // The server refuses it: the replica holds the server's title again.
    await b.edit(setTitle(b.now(task.id), "Original title"));
    expect(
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
      ),
    ).toBe("refused");
    expect(partlySynced(b.db, "b")).toBe(1);
    // A conflict that still protects its field (an unknown outcome) is not the retry's.
    b.db
      .prepare(
        `INSERT INTO conflicts (id, binding_id, task_id, field, kind, created_at)
           VALUES ('keep', 'b', ?, 'due', 'unknown_outcome', ?)`,
      )
      .run(task.id, new Date().toISOString());
    // Without a [Try again] the refused field stays held.
    const before = await b.pass.dryRun("b");
    if (before.kind !== "planned") throw new Error(before.kind);
    expect(before.plan.decisions.find((d) => d.field === "title")?.decision).toBe("held");
    let retried: ReturnType<typeof b.sync> | undefined;
    const op = retryHelperOp({
      db: b.db,
      pass: (_, before) => {
        before();
        retried = b.sync();
      },
    });
    expect(
      await op.run({ row: { binding: "b" } as never, entry: {} as never, effect: () => true }),
    ).toEqual({ state: "applied" });
    const s = await retried;
    expect(s?.plan.decisions.find((d) => d.field === "title")?.decision).not.toBe("held");
    expect(s?.prepared.map((i) => [i.direction, i.fields])).toEqual([["to_lfcp", ["title"]]]);
    expect(b.now(task.id).title).toBe("From Apple");
    expect(partlySynced(b.db, "b")).toBe(0);
    expect(b.db.prepare("SELECT id FROM conflicts WHERE resolved_at IS NULL").all()).toEqual([
      { id: "keep" },
    ]);
  });
});
