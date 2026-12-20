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
import { type ListInfo, type ListRef, localDate } from "@openlfcp/bridge-reminders";
import { FakePerson, FakeStore, FakeTransport } from "@openlfcp/bridge-reminders/fake";
import { type BatchStatus, receiptOf } from "@openlfcp/client";
import { dataUnitId, fromHex, generateObjectId, type ResourceId, toHex } from "@openlfcp/core";
import { createTask, type Task } from "@openlfcp/shared-objects";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { retryHelperOp } from "../src/control/retry-helper.js";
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
  SectionHost,
  transportStateKV,
} from "../src/index.js";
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
const person = () => new FakePerson(store);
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

describe("review: Try again settles a refusal only on its own resend (svc-17)", () => {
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
  const resolved = () => db.prepare("SELECT intent_id FROM intent_resolutions").all();

  it("older ACK while retry held", async () => {
    const task = await linked("A");
    person().edit(reminderRef(), { title: "B" });
    const i1 = (await sync()).prepared[0] as Intent;
    person().edit(reminderRef(), { title: "C" });
    const i2 = (await sync()).prepared[0] as Intent;
    await refuse(i2, task.id);
    // Try again whose pass is held: the SDK rolled the replica back to B, nothing was resent.
    const held = retryHelperOp({
      db,
      pass: async () => ({ kind: "held", holds: ["guard_count_drop"] }),
      resend: () => ({
        drop: (units) =>
          host.dropRejected(
            R,
            units.map((u) => dataUnitId(fromHex(u))),
          ),
        current: currentLfcp(() => host.replica(R)),
      }),
    });
    const effectIds = held.plan?.({} as never, "b", "answer") ?? [];
    await held.run({
      row: { binding: "b", effectIds } as never,
      entry: {} as never,
      effect: () => true,
    });
    expect(lfcpNow(task.id).title).toBe("B");
    // The late ACK of B is not the ACK of C's replacement.
    await accept(i1, task.id);
    expect(bindingStatus(db, "b")?.refused).toBe(1);
    expect(resolved()).toEqual([]);
    // The retry runs for real; only the ACK of its resend of C ends the refusal.
    let again: Awaited<ReturnType<typeof sync>> | undefined;
    const real = retryHelperOp({
      db,
      pass: async (_binding, before) => {
        before();
        again = await sync();
        return { kind: "applied" };
      },
      resend: () => ({
        drop: (units) =>
          host.dropRejected(
            R,
            units.map((u) => dataUnitId(fromHex(u))),
          ),
        current: currentLfcp(() => host.replica(R)),
      }),
    });
    const res = await real.run({
      row: { binding: "b", effectIds } as never,
      entry: {} as never,
      effect: () => true,
    });
    expect(res).toEqual({ state: "applied" });
    const resend = again?.prepared[0] as Intent;
    expect(resend.kind).toBe("update_task");
    expect(bindingStatus(db, "b")?.refused).toBe(1);
    await accept(resend, task.id);
    expect(bindingStatus(db, "b")?.refused).toBe(0);
    expect(resolved()).toEqual([{ intent_id: i2.id }]);
  });

  it("an ACK for another field leaves a held retry open", async () => {
    const task = await linked("A");
    person().edit(reminderRef(), { title: "B" });
    const i1 = (await sync()).prepared[0] as Intent;
    await refuse(i1, task.id);
    person().edit(reminderRef(), { dueDate: "2026-11-14" });
    const due = (await sync()).prepared[0] as Intent;
    expect(due.fields).toEqual(["due"]);
    const held = retryHelperOp({
      db,
      pass: async () => ({ kind: "held", holds: ["guard_count_drop"] }),
      resend: () => ({
        drop: (units) =>
          host.dropRejected(
            R,
            units.map((u) => dataUnitId(fromHex(u))),
          ),
        current: currentLfcp(() => host.replica(R)),
      }),
    });
    const effectIds = held.plan?.({} as never, "b", "answer") ?? [];
    await held.run({
      row: { binding: "b", effectIds } as never,
      entry: {} as never,
      effect: () => true,
    });
    await accept(due, task.id);
    expect(bindingStatus(db, "b")?.refused).toBe(1);
    expect(resolved()).toEqual([]);
  });
});
