// Apple → LFCP (D-010 §11 PR 10): fields from Reminders into the section
// through commitGuarded, the finalize formulas (§5.6, R2-1: the A→B→C test),
// B12 / B13 / B14, the status table on real data, the atomic basis check
// (§5.8) and the generation rule of a late rejection (§5.9).
//
// A pass plans (Pass.dryRun); the test runs its intents on the executor (the
// fake Apple transport, an offline SectionHost as the LFCP test port) — the
// way apply will once PR 9 opens it.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AppleItem, type ListInfo, type ListRef, localDate } from "@openlfcp/bridge-reminders";
import { FakePerson, FakeStore, FakeTransport } from "@openlfcp/bridge-reminders/fake";
import { type BatchStatus, receiptOf } from "@openlfcp/client";
import { dataUnitId, fromHex, generateObjectId, type ResourceId, toHex } from "@openlfcp/core";
import { createTask, setTitle, type Task } from "@openlfcp/shared-objects";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type BridgeDatabase,
  bindingStatus,
  bridgeHandler,
  currentLfcp,
  deliver,
  Executor,
  type Intent,
  offlineTestPort,
  openBridgeDatabase,
  Pass,
  retryRejected,
  SectionHost,
  transportStateKV,
} from "../src/index.js";
import { retryHelperOp } from "../src/run/retry-op.js";
import { installation, memory, offline, ownedSection } from "./support/lfcp.js";

const me = installation();
const root = me.signer.descriptor.principalId;
const TZ = "UTC";

let dir: string;
let db: BridgeDatabase;
let store: FakeStore;
let list: ListInfo;
let host: SectionHost;
let R: ResourceId;
let storage: ReturnType<typeof memory>["storage"];
let t: FakeTransport;
let e: Executor;
let pass: Pass;
let S: string;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "lfcp-bridge-a2l-"));
  db = openBridgeDatabase(join(dir, "bridge.sqlite"));
  store = new FakeStore();
  store.today = () => localDate("2026-11-10");
  list = new FakePerson(store).createList("LFCP · Inbox");
  const m = memory();
  storage = m.storage;
  const URL = "ws://127.0.0.1:9/v1/ws";
  ({ R } = await ownedSection(me, m.storage, m.secrets, URL));
  host = new SectionHost({ url: URL, installation: me, ...m, webSocket: offline });
  await host.open(R);
  S = generateObjectId();
  await host.commitGuarded({
    resource: R,
    intents: [{ intent: "section.create", sectionId: S, title: "Inbox", createdBy: root }],
    operationId: "setup",
    check: () => true,
  });
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES ('i', 'd', 'p', 'r', 'l', ?)",
  ).run(now);
  db.prepare(
    `INSERT INTO bindings (id, installation_id, resource_id, adapter, transport, target_ref, filter_mode, state, created_at)
     VALUES ('b', 'i', ?, 'apple-reminders', 'fake', ?, 'all', 'active', ?)`,
  ).run(toHex(R), list.id, now);
  t = new FakeTransport(store);
  await t.open({
    installationKey: "i",
    state: transportStateKV(db, "fake", "i"),
    scope: { listTitlePrefixes: ["LFCP · "], listIds: [list.id as ListRef] },
  });
  e = new Executor({
    db,
    transport: t,
    lfcp: offlineTestPort({
      commitGuarded: (c: Parameters<SectionHost["commitGuarded"]>[0]) => host.commitGuarded(c),
      receipt: (r: ResourceId, op: string) => receiptOf(storage, r, op),
    }),
    gates: {
      stopped: () => false,
      safeMode: () => false,
      ownershipChecked: () => true,
      accessCheckedNow: () => true,
      offlineCommitAllowed: () => true,
      connected: () => false,
    },
    handler: bridgeHandler({ timeZone: TZ }),
    effects: { enabled: true },
  });
  pass = new Pass({ db, transport: t, lfcp: host, me: async () => undefined, timeZone: TZ });
});
afterEach(async () => {
  await host.stop();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A Task in the section (LFCP side). */
async function lfcpTask(title: string, over: Partial<Parameters<typeof createTask>[0]> = {}) {
  const task = createTask({ title, createdBy: root, ...over }).task;
  await host.commitGuarded({
    resource: R,
    intents: [
      {
        intent: "task.create_in_section",
        task,
        parent: S,
        after: null,
      },
    ],
    operationId: `create-${task.id}`,
    check: () => true,
  });
  return task;
}
const lfcpNow = (id: string): Task => host.replica(R)?.task(id)?.task as Task;
/** An LFCP-side edit (another device's, here a local commit). */
async function lfcpEdit(change: { intent: unknown }) {
  await host.commitGuarded({
    resource: R,
    intents: [change.intent],
    operationId: `edit-${generateObjectId()}`,
    check: () => true,
  });
}
const reminder = (): AppleItem => {
  const it = [...store.items.values()].find((x) => x.list === list.id);
  if (it === undefined) throw new Error("no reminder");
  return {
    ...it,
    ref: { id: it.id, ...(it.externalId ? { externalId: it.externalId } : {}) },
  } as unknown as AppleItem;
};
const person = () => new FakePerson(store);
/** The stored reminder of the list, to set what a person sets that FakePerson has no edit for. */
const stored = () => store.items.get(reminderRef().id) as { priority: number };
const reminderRef = () => {
  const it = [...store.items.values()].find((x) => x.list === list.id) as { id: string };
  return { id: it.id };
};

/** One pass: plan, then run every planned intent. */
async function sync() {
  const r = await pass.dryRun("b");
  if (r.kind !== "planned") throw new Error(`${r.kind}: ${"reason" in r ? r.reason : ""}`);
  const prepared = e.prepare("b", { intents: r.plan.intents, unlinks: 0 }) ?? [];
  const outcomes = [];
  for (const i of prepared) outcomes.push(await e.run(i.id));
  return { plan: r.plan, prepared, outcomes };
}
const base = (task: string, field: string) =>
  db
    .prepare(
      "SELECT lfcp_proj_json, apple_proj_json, intent_id FROM bases WHERE task_id = ? AND field = ?",
    )
    .get(task, field) as
    | { lfcp_proj_json: string; apple_proj_json: string; intent_id: string }
    | undefined;
const j = (v: unknown) => JSON.stringify(v);

/** A Task projected and linked: the first pass creates the reminder, finalize links it. */
async function linked(title = "A", over: Partial<Parameters<typeof createTask>[0]> = {}) {
  const task = await lfcpTask(title, over);
  const first = await sync();
  expect(first.outcomes).toEqual([{ kind: "finalized" }]);
  expect(db.prepare("SELECT state FROM links WHERE task_id = ?").get(task.id)).toEqual({
    state: "linked",
  });
  return task;
}

describe("A → B → C (R2-1): finalize between edits", () => {
  it("Apple edits twice: two set_title commits, no conflict, the bases follow each finalize", async () => {
    const task = await linked("A");
    expect(base(task.id, "title")).toMatchObject({
      lfcp_proj_json: j("A"),
      apple_proj_json: j("A"),
    });
    // 1. Apple → B.
    person().edit(reminderRef(), { title: "B" });
    const b = await sync();
    expect(b.prepared.map((i) => [i.direction, i.kind])).toEqual([["to_lfcp", "update_task"]]);
    expect(b.outcomes).toEqual([{ kind: "finalized" }]);
    // 2. finalize: LFCP base B (from the stored intents), Apple base B (captured at plan).
    expect(base(task.id, "title")).toMatchObject({
      lfcp_proj_json: j("B"),
      apple_proj_json: j("B"),
      intent_id: (b.prepared[0] as Intent).id,
    });
    expect(lfcpNow(task.id).title).toBe("B");
    // 3. Apple → C: dA (C ≠ B), ¬dL (B = B) → set_title(C); no conflict.
    person().edit(reminderRef(), { title: "C" });
    const c = await sync();
    expect(c.plan.decisions.filter((d) => d.taskId === task.id)).toEqual([
      expect.objectContaining({ field: "title", decision: "write_lfcp" }),
    ]);
    expect(c.plan.conflicts).toEqual([]);
    expect(c.outcomes).toEqual([{ kind: "finalized" }]);
    expect(lfcpNow(task.id).title).toBe("C");
    expect(base(task.id, "title")).toMatchObject({
      lfcp_proj_json: j("C"),
      apple_proj_json: j("C"),
    });
    // Nothing left to do.
    expect((await sync()).plan.intents).toEqual([]);
  });
});

describe("fields Apple → LFCP", () => {
  it("B12: a time on the due stays personal; a new date goes as the date only", async () => {
    const task = await linked("A", { due: "2026-11-12" });
    person().edit(reminderRef(), { dueTime: "18:30", tz: "Europe/Moscow" });
    expect((await sync()).plan.intents).toEqual([]);
    person().edit(reminderRef(), { dueDate: "2026-11-14" });
    expect((await sync()).outcomes).toEqual([{ kind: "finalized" }]);
    expect(lfcpNow(task.id).due).toBe("2026-11-14");
    expect(reminder().due?.time).toBe("18:30");
  });

  it("B13: a priority in the same bucket is no write; a new bucket keeps highest from the shadow", async () => {
    const task = await linked("A", { priority: "highest" });
    expect(reminder().priority).toBe(1);
    stored().priority = 3;
    expect((await sync()).plan.intents).toEqual([]);
    stored().priority = 9;
    await sync();
    expect(lfcpNow(task.id).priority).toBe("low");
    stored().priority = 1;
    await sync();
    // The shadow is now "low": back to the high bucket is "high".
    expect(lfcpNow(task.id).priority).toBe("high");
  });

  it("B14: both sides changed the title — LFCP wins, Apple's value goes to the journal", async () => {
    const task = await linked("A");
    await lfcpEdit(setTitle(lfcpNow(task.id), "From LFCP"));
    person().edit(reminderRef(), { title: "From Apple" });
    const r = await sync();
    expect(r.prepared.map((i) => i.direction)).toEqual(["to_apple"]);
    expect(reminder().title).toBe("From LFCP");
    expect(lfcpNow(task.id).title).toBe("From LFCP");
    expect(
      db.prepare("SELECT key, params_json FROM journal WHERE key = 'field.apple_overruled'").all(),
    ).toEqual([
      {
        key: "field.apple_overruled",
        params_json: expect.stringContaining('"apple":"\\"From Apple\\""'),
      },
    ]);
  });

  it("status: completed in Apple → complete with its date (row 7); reopened → reopen (row 8)", async () => {
    const task = await linked("A");
    const it = store.items.get(reminderRef().id) as { completed: boolean; completionDate?: string };
    it.completed = true;
    it.completionDate = "2026-11-09T12:00:00.000Z";
    const done = await sync();
    expect(done.plan.decisions.find((d) => d.field === "status")?.row).toBe("7");
    expect(lfcpNow(task.id)).toMatchObject({ status: "done", completion_date: "2026-11-09" });
    expect(base(task.id, "status")).toMatchObject({
      lfcp_proj_json: j({ closed: true, date: "2026-11-09" }),
      apple_proj_json: j({ closed: true, date: "2026-11-09" }),
    });
    it.completed = false;
    delete it.completionDate;
    const open = await sync();
    expect(open.plan.decisions.find((d) => d.field === "status")?.row).toBe("8");
    expect(lfcpNow(task.id).status).toBe("todo");
  });

  it("status: a cancelled Task stays cancelled when Apple's date moves (row 10, B14)", async () => {
    const task = await linked("A");
    await lfcpEdit({ intent: { intent: "task.cancel", id: task.id } });
    const closed = await sync();
    expect(closed.plan.decisions.find((d) => d.field === "status")?.row).toBe("3");
    const it = store.items.get(reminderRef().id) as { completionDate?: string };
    it.completionDate = "2026-11-01T08:00:00.000Z";
    const moved = await sync();
    expect(moved.plan.decisions.find((d) => d.field === "status")?.row).toBe("10");
    expect(moved.plan.intents).toEqual([]);
    expect(lfcpNow(task.id).status).toBe("cancelled");
  });

  it("§5.8: LFCP changed between the plan and the commit → superseded, nothing written", async () => {
    const task = await linked("A");
    person().edit(reminderRef(), { title: "B" });
    const r = await pass.dryRun("b");
    if (r.kind !== "planned") throw new Error(r.kind);
    const [i] = e.prepare("b", { intents: r.plan.intents, unlinks: 0 }) ?? [];
    await lfcpEdit(setTitle(lfcpNow(task.id), "Meanwhile in LFCP"));
    expect(await e.run((i as Intent).id)).toEqual({ kind: "superseded", reason: "basis_changed" });
    expect(lfcpNow(task.id).title).toBe("Meanwhile in LFCP");
    expect(await receiptOf(storage, R, (i as Intent).operationId)).toBeUndefined();
  });
});

describe("generation (§5.9, r3 P2-3)", () => {
  it("a late rejection of I1 after I2 finalized the same field keeps I2's base, no conflict", async () => {
    const task = await linked("A");
    person().edit(reminderRef(), { title: "B" });
    const i1 = (await sync()).prepared[0] as Intent;
    person().edit(reminderRef(), { title: "C" });
    const i2 = (await sync()).prepared[0] as Intent;
    expect(base(task.id, "title")).toMatchObject({ intent_id: i2.id, lfcp_proj_json: j("C") });
    const receipt = await receiptOf(storage, R, i1.operationId);
    if (receipt === undefined) throw new Error("no receipt for I1");
    const rejected: BatchStatus = {
      operationId: i1.operationId,
      status: "rejected",
      unitIds: receipt.unitIds,
      acceptedUnitIds: [],
      affectedNodeIds: [task.id],
      rejection: { code: "AUTHORIZATION_FAILED", unitIds: receipt.unitIds },
    } as BatchStatus;
    expect(deliver(db, rejected, { current: currentLfcp(() => host.replica(R)) })).toBe("refused");
    expect(base(task.id, "title")).toMatchObject({
      intent_id: i2.id,
      lfcp_proj_json: j("C"),
      apple_proj_json: j("C"),
    });
    expect(db.prepare("SELECT count(*) AS n FROM conflicts").get()).toEqual({ n: 0 });
  });

  it("…while a rejection of the intent that finalized the field gives lfcp_rejected with the replica's value", async () => {
    const task = await linked("A");
    person().edit(reminderRef(), { title: "B" });
    const i1 = (await sync()).prepared[0] as Intent;
    const receipt = await receiptOf(storage, R, i1.operationId);
    if (receipt === undefined) throw new Error("no receipt");
    const rejected = {
      operationId: i1.operationId,
      status: "rejected",
      unitIds: receipt.unitIds,
      acceptedUnitIds: [],
      affectedNodeIds: [task.id],
      rejection: { code: "AUTHORIZATION_FAILED", unitIds: receipt.unitIds },
    } as BatchStatus;
    expect(deliver(db, rejected, { current: currentLfcp(() => host.replica(R)) })).toBe("refused");
    expect(db.prepare("SELECT field, kind FROM conflicts").all()).toEqual([
      { field: "title", kind: "lfcp_rejected" },
    ]);
  });
});

describe("Try again on a partly-synced binding (A§7.2)", () => {
  async function rejectedTitle() {
    const task = await linked("A");
    person().edit(reminderRef(), { title: "B" });
    const i1 = (await sync()).prepared[0] as Intent;
    const receipt = await receiptOf(storage, R, i1.operationId);
    if (receipt === undefined) throw new Error("no receipt");
    const rejected = {
      operationId: i1.operationId,
      status: "rejected",
      unitIds: receipt.unitIds,
      acceptedUnitIds: [],
      affectedNodeIds: [task.id],
      rejection: { code: "AUTHORIZATION_FAILED", unitIds: receipt.unitIds },
    } as BatchStatus;
    expect(deliver(db, rejected, { current: currentLfcp(() => host.replica(R)) })).toBe("refused");
    return { task, i1 };
  }

  it("rejection, reminder edited again, retry: one new to_lfcp intent; without retry the field stays held", async () => {
    const { task, i1 } = await rejectedTitle();
    person().edit(reminderRef(), { title: "C" });
    expect((await sync()).prepared).toEqual([]);
    // The request path: the op handler resolves the conflict and runs the binding's pass.
    let again: Awaited<ReturnType<typeof sync>> | undefined;
    const op = retryHelperOp(db, async () => {
      again = await sync();
      return { kind: "applied" };
    });
    expect(op.check?.({} as never, "b")).toBeUndefined();
    expect(op.check?.({} as never, "nope")).toEqual({ state: "rejected", code: "unknown_binding" });
    const effectIds = op.plan?.({} as never, "b", "answer") ?? [];
    expect(effectIds).toHaveLength(1);
    expect(
      await op.run({
        row: { binding: "b", effectIds } as never,
        entry: {} as never,
        effect: () => true,
      }),
    ).toEqual({
      state: "applied",
    });
    expect(db.prepare("SELECT kind, resolution FROM conflicts").all()).toEqual([
      { kind: "lfcp_rejected", resolution: "try_again" },
    ]);
    if (again === undefined) throw new Error("no pass");
    expect(again.prepared.map((i) => [i.direction, i.kind])).toEqual([["to_lfcp", "update_task"]]);
    expect((again.prepared[0] as Intent).id).not.toBe(i1.id);
    expect(again.outcomes).toEqual([{ kind: "finalized" }]);
    expect(lfcpNow(task.id).title).toBe("C");
  });

  it("a request covers the failures of its admission only; a denied effect changes nothing", async () => {
    const { task } = await rejectedTitle();
    let passes = 0;
    const op = retryHelperOp(db, async () => {
      passes++;
      return { kind: "applied" };
    });
    const effectIds = op.plan?.({} as never, "b", "answer") ?? [];
    // A newer failure arrives after admission: not covered by this request.
    db.prepare(
      `INSERT INTO conflicts (id, binding_id, task_id, field, kind, intent_id, created_at)
       VALUES ('newer', 'b', ?, 'notes', 'lfcp_rejected', 'N', '2026-11-10T00:00:00.000Z')`,
    ).run(task.id);
    db.prepare(
      `INSERT INTO bases (binding_id, task_id, field, lfcp_proj_json, apple_proj_json, intent_id, updated_at)
       VALUES ('b', ?, 'notes', 'null', 'null', 'N', '2026-11-10T00:00:00.000Z')
       ON CONFLICT (binding_id, task_id, field) DO UPDATE SET intent_id = 'N'`,
    ).run(task.id);
    const row = { binding: "b", effectIds } as never;
    expect(await op.run({ row, entry: {} as never, effect: () => false })).toMatchObject({
      state: "stale",
    });
    expect(passes).toBe(0);
    expect(
      db.prepare("SELECT count(*) AS n FROM conflicts WHERE resolved_at IS NULL").get(),
    ).toEqual({ n: 2 });
    await op.run({ row, entry: {} as never, effect: () => true });
    await op.run({ row, entry: {} as never, effect: () => true });
    expect(db.prepare("SELECT id FROM conflicts WHERE resolved_at IS NULL").all()).toEqual([
      { id: "newer" },
    ]);
  });

  it("Try again clears the refused intent from the binding status; an unrelated refusal still counts", async () => {
    const { task, i1 } = await rejectedTitle();
    db.prepare(
      `INSERT INTO intents (id, binding_id, task_id, installation_id, direction, kind, fields_json,
         basis_json, payload_json, operation_id, state, state_reason, created_at)
       SELECT 'OTHER', binding_id, 'other-task', installation_id, direction, kind, '[]', '{}', '{}',
              'brg1:OTHER', 'refused', 'lfcp_rejected', created_at FROM intents WHERE id = ?`,
    ).run(i1.id);
    expect(bindingStatus(db, "b")?.refused).toBe(2);
    person().edit(reminderRef(), { title: "C" });
    let again: Awaited<ReturnType<typeof sync>> | undefined;
    const op = retryHelperOp(db, async () => {
      again = await sync();
    });
    const effectIds = op.plan?.({} as never, "b", "answer") ?? [];
    await op.run({
      row: { binding: "b", effectIds } as never,
      entry: {} as never,
      effect: () => true,
    });
    // The resend is not delivered yet: the item stays partly-synced (both refusals count).
    expect(db.prepare("SELECT intent_id, resolution FROM intent_resolutions").all()).toEqual([]);
    expect(bindingStatus(db, "b")?.refused).toBe(2);
    // The replacement's accepted receipt reaches delivery; only the unrelated refusal counts.
    const replacement = (
      again ??
      (() => {
        throw new Error("no pass");
      })()
    ).prepared[0] as Intent;
    const receipt = await receiptOf(storage, R, replacement.operationId);
    if (receipt === undefined) throw new Error("no receipt");
    deliver(
      db,
      {
        operationId: replacement.operationId,
        status: "accepted",
        unitIds: receipt.unitIds,
        acceptedUnitIds: receipt.unitIds,
        affectedNodeIds: [task.id],
      } as BatchStatus,
      { current: currentLfcp(() => host.replica(R)) },
    );
    expect(db.prepare("SELECT intent_id, resolution FROM intent_resolutions").all()).toEqual([
      { intent_id: i1.id, resolution: "try_again" },
    ]);
    expect(bindingStatus(db, "b")?.refused).toBe(1);
    db.prepare("DELETE FROM intents WHERE id = 'OTHER'").run();
    expect(bindingStatus(db, "b")?.refused).toBe(0);
    // The evidence stays; the replacement is delivered.
    expect(
      db.prepare("SELECT state, state_reason, batch_status FROM intents WHERE id = ?").get(i1.id),
    ).toEqual({ state: "refused", state_reason: "lfcp_rejected", batch_status: "rejected" });
    expect(lfcpNow(task.id).title).toBe("C");
    expect(bindingStatus(db, "b")?.pending.toLfcp).toBe(0);
  });

  it("a held pass keeps the refusal open", async () => {
    await rejectedTitle();
    const before = bindingStatus(db, "b")?.refused;
    const op = retryHelperOp(db, async () => ({ kind: "held", holds: ["guard_count_drop"] }));
    const effectIds = op.plan?.({} as never, "b", "answer") ?? [];
    expect(
      await op.run({
        row: { binding: "b", effectIds } as never,
        entry: {} as never,
        effect: () => true,
      }),
    ).toEqual({ repeat: "helper_unavailable" });
    expect(bindingStatus(db, "b")?.refused).toBe(before);
  });

  it("a resend provider without a port changes nothing and asks again later", async () => {
    await rejectedTitle();
    const op = retryHelperOp(
      db,
      async () => ({ kind: "applied" }),
      () => undefined,
    );
    const effectIds = op.plan?.({} as never, "b", "answer") ?? [];
    expect(
      await op.run({
        row: { binding: "b", effectIds } as never,
        entry: {} as never,
        effect: () => true,
      }),
    ).toEqual({ repeat: "helper_unavailable" });
    expect(op.plan?.({} as never, "b", "answer")).toEqual(effectIds);
  });

  it("a pass that was skipped keeps the request open", async () => {
    await rejectedTitle();
    const op = retryHelperOp(db, async () => ({ kind: "skipped", reason: "transport_not_ready" }));
    expect(
      await op.run({
        row: { binding: "b", effectIds: [] } as never,
        entry: {} as never,
        effect: () => true,
      }),
    ).toEqual({ repeat: "helper_unavailable" });
  });

  it("a late report of the same rejected batch does not hold the retried field again", async () => {
    const { task, i1 } = await rejectedTitle();
    expect(retryRejected(db, "b")).toBe(1);
    const receipt = await receiptOf(storage, R, i1.operationId);
    if (receipt === undefined) throw new Error("no receipt");
    const late = {
      operationId: i1.operationId,
      status: "rejected",
      unitIds: receipt.unitIds,
      acceptedUnitIds: [receipt.unitIds[0]],
      affectedNodeIds: [task.id],
      rejection: { code: "AUTHORIZATION_FAILED", unitIds: [] },
    } as BatchStatus;
    deliver(db, late, { current: currentLfcp(() => host.replica(R)) });
    expect(
      db.prepare("SELECT count(*) AS n FROM conflicts WHERE resolved_at IS NULL").get(),
    ).toEqual({
      n: 0,
    });
  });

  it("keeps unrelated conflicts and fields of a later generation held", async () => {
    const { task } = await rejectedTitle();
    const ins = db.prepare(
      `INSERT INTO conflicts (id, binding_id, task_id, field, kind, intent_id, created_at)
       VALUES (?, 'b', ?, ?, ?, ?, '2026-11-10T00:00:00.000Z')`,
    );
    ins.run("other", task.id, "due", "unknown_outcome", "X");
    // A rejection whose field a newer intent finalized since: not this generation.
    ins.run("later", task.id, "notes", "lfcp_partial", "OLD");
    db.prepare(
      `INSERT INTO bases (binding_id, task_id, field, lfcp_proj_json, apple_proj_json, intent_id, updated_at)
       VALUES ('b', ?, 'notes', 'null', 'null', 'NEWER', '2026-11-10T00:00:00.000Z')
       ON CONFLICT (binding_id, task_id, field) DO UPDATE SET intent_id = 'NEWER'`,
    ).run(task.id);
    expect(retryRejected(db, "b")).toBe(1);
    expect(
      db.prepare("SELECT id FROM conflicts WHERE resolved_at IS NULL ORDER BY id").all(),
    ).toEqual([{ id: "later" }, { id: "other" }]);
  });
});

describe("Try again resends a refused change deliverably (svc-17)", () => {
  /** A terminal NACK of the intent's whole batch: its outbound items blocked, the status delivered. */
  async function refuse(i: Intent, task: string) {
    const receipt = await receiptOf(storage, R, i.operationId);
    if (receipt === undefined) throw new Error("no receipt");
    const blocked = await storage.commit(
      receipt.unitIds.map((unitId) => ({
        op: "update-outbound" as const,
        itemId: unitId as never,
        blocked: { reason: "rejected" as const, detail: "AUTHORIZATION_FAILED" },
      })),
    );
    expect(blocked.ok).toBe(true);
    const status = {
      operationId: i.operationId,
      status: "rejected",
      unitIds: receipt.unitIds,
      acceptedUnitIds: [],
      affectedNodeIds: [task],
      rejection: { code: "AUTHORIZATION_FAILED", unitIds: receipt.unitIds },
    } as BatchStatus;
    expect(deliver(db, status, { current: currentLfcp(() => host.replica(R)) })).toBe("refused");
  }
  async function accept(i: Intent, task: string) {
    const receipt = await receiptOf(storage, R, i.operationId);
    if (receipt === undefined) throw new Error("no receipt");
    deliver(
      db,
      {
        operationId: i.operationId,
        status: "accepted",
        unitIds: receipt.unitIds,
        acceptedUnitIds: receipt.unitIds,
        affectedNodeIds: [task],
      } as BatchStatus,
      { current: currentLfcp(() => host.replica(R)) },
    );
  }
  /** Try again as the request path runs it: drop, bases on the server's state, then a pass. */
  async function tryAgain() {
    const seen: { replica?: Task | undefined; again?: Awaited<ReturnType<typeof sync>> } = {};
    const op = retryHelperOp(
      db,
      async () => {
        seen.again = await sync();
        return { kind: "applied" };
      },
      () => ({
        drop: (units) =>
          host.dropRejected(
            R,
            units.map((u) => dataUnitId(fromHex(u))),
          ),
        current: currentLfcp(() => host.replica(R)),
      }),
    );
    const effectIds = op.plan?.({} as never, "b", "answer") ?? [];
    expect(effectIds.length).toBeGreaterThan(0);
    const res = await op.run({
      row: { binding: "b", effectIds } as never,
      entry: {} as never,
      effect: () => true,
    });
    expect(res).toEqual({ state: "applied" });
    return seen.again as Awaited<ReturnType<typeof sync>>;
  }
  const resolved = () => db.prepare("SELECT intent_id FROM intent_resolutions").all();

  it("an update: dropped from the replica, resent on the server's basis, partly-synced until delivered", async () => {
    const task = await linked("A");
    person().edit(reminderRef(), { title: "B" });
    const i1 = (await sync()).prepared[0] as Intent;
    expect(lfcpNow(task.id).title).toBe("B");
    await refuse(i1, task.id);
    // No new edit: the resend is still planned, from the person's value against the server's.
    const again = await tryAgain();
    expect(again.prepared.map((i) => [i.direction, i.kind])).toEqual([["to_lfcp", "update_task"]]);
    const resend = again.prepared[0] as Intent;
    expect((resend.basis as { pL: Record<string, unknown> }).pL.title).toBe("A");
    expect(lfcpNow(task.id).title).toBe("B");
    expect(bindingStatus(db, "b")?.refused).toBe(1);
    expect(resolved()).toEqual([]);
    await accept(resend, task.id);
    expect(bindingStatus(db, "b")?.refused).toBe(0);
    expect(resolved()).toEqual([{ intent_id: i1.id }]);
    expect(base(task.id, "title")).toMatchObject({
      lfcp_proj_json: j("B"),
      apple_proj_json: j("B"),
    });
  });

  it("a completion: the refused status is resent on the server's basis", async () => {
    const task = await linked("A");
    person().edit(reminderRef(), { completed: true });
    const i1 = (await sync()).prepared[0] as Intent;
    expect(lfcpNow(task.id).status).toBe("done");
    await refuse(i1, task.id);
    const again = await tryAgain();
    expect(again.prepared.map((i) => [i.direction, i.kind])).toEqual([["to_lfcp", "update_task"]]);
    expect(lfcpNow(task.id).status).toBe("done");
    expect(bindingStatus(db, "b")?.refused).toBe(1);
    await accept(again.prepared[0] as Intent, task.id);
    expect(bindingStatus(db, "b")?.refused).toBe(0);
  });

  it("an older change's ACK does not end a refusal whose resend is held", async () => {
    const task = await linked("A");
    person().edit(reminderRef(), { title: "B" });
    const i1 = (await sync()).prepared[0] as Intent;
    person().edit(reminderRef(), { title: "C" });
    const i2 = (await sync()).prepared[0] as Intent;
    await refuse(i2, task.id);
    const held = retryHelperOp(
      db,
      async () => ({ kind: "held", holds: ["guard_count_drop"] }),
      () => ({
        drop: (units) =>
          host.dropRejected(
            R,
            units.map((u) => dataUnitId(fromHex(u))),
          ),
        current: currentLfcp(() => host.replica(R)),
      }),
    );
    const effectIds = held.plan?.({} as never, "b", "answer") ?? [];
    await held.run({
      row: { binding: "b", effectIds } as never,
      entry: {} as never,
      effect: () => true,
    });
    expect(lfcpNow(task.id).title).toBe("B");
    await accept(i1, task.id);
    expect(bindingStatus(db, "b")?.refused).toBe(1);
    expect(resolved()).toEqual([]);
  });

  it("Try again that plans nothing (the person's value is the server's) ends the refusal", async () => {
    const task = await linked("A");
    person().edit(reminderRef(), { title: "B" });
    const i1 = (await sync()).prepared[0] as Intent;
    await refuse(i1, task.id);
    person().edit(reminderRef(), { title: "A" });
    const again = await tryAgain();
    expect(again.prepared).toEqual([]);
    expect(bindingStatus(db, "b")?.refused).toBe(0);
  });
});

describe("review PR 10", () => {
  it("#11 a cleared due is null in the Apple base; the person setting the old date again goes to LFCP", async () => {
    const task = await linked("A", { due: "2026-11-12" });
    await lfcpEdit({ intent: { intent: "task.clear_due", id: task.id } });
    await sync();
    expect(reminder().due).toBeUndefined();
    expect(base(task.id, "due")).toMatchObject({ lfcp_proj_json: "null", apple_proj_json: "null" });
    person().edit(reminderRef(), { dueDate: "2026-11-12" });
    const r = await sync();
    expect(r.prepared.map((i) => i.direction)).toEqual(["to_lfcp"]);
    expect(lfcpNow(task.id).due).toBe("2026-11-12");
  });

  it("the to_lfcp Apple base is the plan's: complete without Apple's date keeps LFCP's hidden date, bases differ", async () => {
    const task = await linked("A");
    await lfcpEdit({
      intent: { intent: "task.complete", id: task.id, completionDate: "2026-11-01" },
    });
    await lfcpEdit({ intent: { intent: "task.set_status", id: task.id, status: "todo" } });
    const it = store.items.get(reminderRef().id) as { completed: boolean; completionDate?: string };
    it.completed = true;
    delete it.completionDate;
    const r = await sync();
    expect(r.plan.decisions.find((d) => d.field === "status")?.row).toBe("7");
    expect(lfcpNow(task.id)).toMatchObject({ status: "done", completion_date: "2026-11-01" });
    expect(base(task.id, "status")).toMatchObject({
      lfcp_proj_json: j({ closed: true, date: "2026-11-01" }),
      apple_proj_json: j({ closed: true, date: null }),
    });
  });

  it("#13 the hidden completion date a dateless complete keeps changed before stage → superseded, nothing written", async () => {
    const task = await linked("A");
    await lfcpEdit({
      intent: { intent: "task.complete", id: task.id, completionDate: "2026-11-01" },
    });
    await lfcpEdit({ intent: { intent: "task.set_status", id: task.id, status: "todo" } });
    const it = store.items.get(reminderRef().id) as { completed: boolean; completionDate?: string };
    it.completed = true;
    delete it.completionDate;
    const r = await pass.dryRun("b");
    if (r.kind !== "planned") throw new Error(r.kind);
    const [i] = e.prepare("b", { intents: r.plan.intents, unlinks: 0 }) ?? [];
    await lfcpEdit({
      intent: { intent: "task.complete", id: task.id, completionDate: "2026-11-02" },
    });
    await lfcpEdit({ intent: { intent: "task.set_status", id: task.id, status: "todo" } });
    expect(await e.run((i as Intent).id)).toEqual({ kind: "superseded", reason: "basis_changed" });
    expect(lfcpNow(task.id)).toMatchObject({ status: "todo", completion_date: "2026-11-02" });
    expect(await receiptOf(storage, R, (i as Intent).operationId)).toBeUndefined();
  });
});
