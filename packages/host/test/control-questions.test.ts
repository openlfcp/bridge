// L2, E-042: the questions of the holds in `C` (A§7.2) and their answers — from `C` and from the
// menu (IPC) — through one control_exec path (A§3.4); "Resolved by itself" (superseded `vanished`).

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PrincipalId } from "@openlfcp/core";
import { principalRef } from "@openlfcp/shared-objects";
import type {
  ServiceControlIntent,
  ServiceControlValidation,
} from "@openlfcp/shared-objects/service-control";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AppHost } from "../src/app/serve.js";
import { retryHelperOp } from "../src/control/retry-helper.js";
import { snapshot } from "../src/db/acceptances.js";
import {
  type BridgeDatabase,
  ControlClient,
  type ControlClientOptions,
  ControlExec,
  type ControlPort,
  Holds,
  MENU_AUTHOR,
  openBridgeDatabase,
  QUESTION_KINDS,
  Questions,
} from "../src/index.js";
import { markWake } from "../src/run/process.js";

const R1 = "11".repeat(32);
const REF1 = Buffer.from(R1, "hex").toString("base64url");
const root = new Uint8Array(32).fill(7) as unknown as PrincipalId;
type Rec = Record<string, Record<string, unknown>>;

/** A `C` that applies the intents the client writes, questions included. */
function fakeC() {
  const s = {
    requests: {} as Rec,
    answers: {} as Rec,
    cancels: {} as Rec,
    events: {} as Rec,
    questions: {} as Rec,
    bindings: {} as Rec,
    approvals: {} as Rec,
    pairing: {} as Rec,
    service: {} as Record<string, unknown>,
    status: {} as Record<string, unknown>,
  };
  const port: ControlPort = {
    state: () => s as unknown as ServiceControlValidation,
    authorOf: (c, k) => (s[c][k] === undefined ? undefined : root),
    commit: async (intents: readonly ServiceControlIntent[]) => {
      for (const i of intents)
        if (i.intent === "service.put") Object.assign(s.service, i.fields);
        else if (i.intent === "event.put") {
          const { intent: _, id, ...e } = i;
          s.events[id] = e;
        } else if (i.intent === "question.create") s.questions[i.qid] = { ...i.question };
        else if (i.intent === "question.resolve")
          (s.questions[i.qid] as Record<string, unknown>).resolved = i.resolved;
        else if (i.intent === "question.supersede")
          (s.questions[i.qid] as Record<string, unknown>).superseded = { by: i.by };
      return { kind: "acknowledged" };
    },
  };
  return { s, port };
}

let dir: string;
let db: BridgeDatabase;
let holds: Holds;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lfcp-bridge-cq-"));
  db = openBridgeDatabase(join(dir, "bridge.sqlite"));
  holds = new Holds(db);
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

/** guard_mass_unlink of two reminders deleted in Reminders: accept or recreate. */
const holdUnlink = () => {
  const items = ["t1", "t2"].map((taskId) => ({
    taskId,
    field: "link",
    direction: "apple",
    cause: "deleted_in_apple",
    before: "linked",
  }));
  const anomaly = snapshot("b1", "guard_mass_unlink", "set", items);
  holds.set("b1", "guard_mass_unlink", { unlinks: 2, anomaly });
  return anomaly;
};
const asked = (c: ReturnType<typeof fakeC>) => {
  const [entry] = Object.entries(c.s.questions).filter(([, q]) => !q.superseded);
  if (entry === undefined) throw new Error("no question");
  return { qid: entry[0], q: entry[1] as { snapshotHash: string } & Record<string, unknown> };
};
const setup = async (onQuestion?: ControlClientOptions["onQuestion"]) => {
  const c = fakeC();
  const cc = new ControlClient({
    db,
    installation: "i1",
    port: c.port,
    questions: new Questions(db),
    ...(onQuestion === undefined ? {} : { onQuestion }),
    service: () => ({ instance: "x" }),
    status: () => ({ state: "running" }),
  });
  holdUnlink();
  await cc.tick();
  return { c, cc, ...asked(c) };
};
/** The next pass takes the accepted anomaly as it stood (A§7.1): its acceptances consumed. */
const consume = (outcome: "consumed" | "vanished" = "consumed") =>
  db
    .prepare(
      "UPDATE acceptances SET state = ?, outcome = ?, ended_at = 'x' WHERE state = 'pending'",
    )
    .run(outcome === "consumed" ? "consumed" : "void", outcome);
/** A tick, the runs it started, and the tick they ask for. */
const settle = async (cc: ControlClient) => {
  await cc.tick();
  await new Promise((r) => setTimeout(r, 0));
  await cc.tick();
};

describe("E-042: questions in C, answers through control_exec", () => {
  it("a hold is asked once in C.questions, its kinds in service.protocol", async () => {
    const { c, cc, q } = await setup();
    expect(q).toMatchObject({
      binding: REF1,
      generation: 0,
      kind: "unlink-deleted",
      counts: { deleted_in_apple: 2 },
      options: ["accept", "recreate"],
    });
    await cc.tick();
    expect(Object.keys(c.s.questions)).toHaveLength(1);
    expect((c.s.service.protocol as { questionKinds: string[] }).questionKinds).toEqual([
      ...QUESTION_KINDS,
    ]);
  });

  it("the answer in C and the same answer from the menu take the one control_exec path", async () => {
    // From C: admitted, the acceptance written with it, the question resolved.
    const one = await setup();
    one.c.s.answers.a1 = {
      qid: one.qid,
      snapshotHash: one.q.snapshotHash,
      choice: "accept",
      at: "2026-12-04T10:00:00Z",
    };
    await settle(one.cc);
    const exec = new ControlExec(db);
    const fromC = exec.get("a1");
    // Not final while its acceptance waits for the next pass (A§3.4, profile §10).
    expect(fromC).toMatchObject({ kind: "answer", state: "executing", choice: "accept" });
    expect(fromC?.author).toBe(principalRef(root));
    expect(one.c.s.events.a1).toMatchObject({ state: "executing" });
    expect(holds.has("b1", "guard_mass_unlink")).toBe(false);
    expect(db.prepare("SELECT answer_id, state FROM acceptances").all() as unknown[]).toEqual([
      { answer_id: "a1", state: "pending" },
    ]);
    // Resolved once the pass consumed the acceptance (its outcome, A§7.1).
    expect(one.c.s.questions[one.qid]?.resolved).toBeUndefined();
    consume();
    await settle(one.cc);
    expect(exec.get("a1")?.state).toBe("applied");
    expect(one.c.s.events.a1).toMatchObject({ state: "applied" });
    expect(one.c.s.questions[one.qid]?.resolved).toMatchObject({
      answerId: "a1",
      choice: "accept",
    });

    // The same anomaly asked again, answered from the menu: the same admission and handler.
    const two = await setup();
    expect(two.qid).not.toBe(one.qid);
    expect(await two.cc.answer(two.qid, "accept")).toEqual({ state: "executing" });
    consume();
    await settle(two.cc);
    const fromMenu = exec.answerTo(two.qid);
    expect(fromMenu).toMatchObject({ kind: "answer", state: "applied", author: MENU_AUTHOR });
    expect(two.c.s.questions[two.qid]?.resolved).toMatchObject({
      answerId: fromMenu?.id,
      choice: "accept",
    });
    expect(db.prepare("SELECT answer_id FROM acceptances ORDER BY id").all() as unknown[]).toEqual([
      { answer_id: "a1" },
      { answer_id: fromMenu?.id },
    ]);

    // A later answer in C to the question the menu answered: the first accepted wins.
    two.c.s.answers.a2 = {
      qid: two.qid,
      snapshotHash: two.q.snapshotHash,
      choice: "accept",
      at: "2026-12-04T10:01:00Z",
    };
    await settle(two.cc);
    expect(two.c.s.events.a2).toMatchObject({ state: "rejected", code: "already_answered" });
  });

  it("the inverse button from the menu: the authorization and the decision with the answer", async () => {
    const { cc, qid } = await setup();
    expect(await cc.answer(qid, "recreate")).toEqual({ state: "executing" });
    const row = new ControlExec(db).answerTo(qid);
    expect(db.prepare("SELECT kind FROM decisions").all()).toEqual([{ kind: "recreate" }]);
    expect(db.prepare("SELECT answer_id FROM authorizations").all()).toEqual([
      { answer_id: row?.id },
    ]);
    expect(row?.effectIds).toHaveLength(2);
  });

  it("a choice the question does not offer: rejected{not_permitted}, the hold stays", async () => {
    const { cc, qid } = await setup();
    expect(await cc.answer(qid, "suppress")).toEqual({ state: "rejected", code: "not_permitted" });
    expect(holds.has("b1", "guard_mass_unlink")).toBe(true);
  });

  it("the anomaly went away: Resolved by itself (superseded vanished); an answer after it is refused", async () => {
    const { c, cc, qid, q } = await setup();
    holds.lift("b1", "guard_mass_unlink");
    await cc.tick();
    expect(c.s.questions[qid]?.superseded).toEqual({ by: "vanished" });
    expect(await cc.answer(qid, "accept")).toEqual({
      state: "rejected",
      code: "snapshot_changed",
    });
    c.s.answers.a3 = { qid, snapshotHash: q.snapshotHash, choice: "accept", at: "x" };
    await settle(cc);
    expect(c.s.events.a3).toMatchObject({ state: "rejected", code: "snapshot_changed" });
  });

  it("a count drop asked, then a wake: its question stays open until the count comes back", async () => {
    const c = fakeC();
    const cc = new ControlClient({
      db,
      installation: "i1",
      port: c.port,
      questions: new Questions(db),
      service: () => ({ instance: "x" }),
      status: () => ({ state: "running" }),
    });
    holds.set("b1", "guard_count_drop", {
      lfcp: 2,
      lfcpBefore: 10,
      anomaly: snapshot("b1", "guard_count_drop", "opaque"),
    });
    holds.recheck("b1", "guard_count_drop");
    await cc.tick();
    const { qid } = asked(c);
    // The wake hides the question until a recheck after it (A§7.2); the hold stands.
    await new Promise((r) => setTimeout(r, 5));
    markWake(db, Date.now());
    expect(new Questions(db).of("b1")).toEqual([]);
    await cc.tick();
    expect(c.s.questions[qid]?.superseded).toBeUndefined();
    expect(c.s.questions[qid]?.resolved).toBeUndefined();
    // The recheck after the wake confirms the same drop: the same question, not a new one.
    await new Promise((r) => setTimeout(r, 5));
    holds.recheck("b1", "guard_count_drop");
    await cc.tick();
    expect(Object.keys(c.s.questions)).toEqual([qid]);
    expect(c.s.questions[qid]?.superseded).toBeUndefined();
    // The count came back: the hold is lifted, "Resolved by itself".
    holds.lift("b1", "guard_count_drop");
    await cc.tick();
    expect(c.s.questions[qid]?.superseded).toEqual({ by: "vanished" });
  });

  it("a count drop asked, then a wake: its open question takes an answer, from C and the menu", async () => {
    const drop = async () => {
      const c = fakeC();
      const cc = new ControlClient({
        db,
        installation: "i1",
        port: c.port,
        questions: new Questions(db),
        service: () => ({ instance: "x" }),
        status: () => ({ state: "running" }),
      });
      holds.set("b1", "guard_count_drop", {
        lfcp: 2,
        lfcpBefore: 10,
        anomaly: snapshot("b1", "guard_count_drop", "opaque"),
      });
      holds.recheck("b1", "guard_count_drop");
      await cc.tick();
      const a = asked(c);
      await new Promise((r) => setTimeout(r, 5));
      markWake(db, Date.now());
      await cc.tick();
      expect(new Questions(db).of("b1")).toEqual([]);
      expect(c.s.questions[a.qid]?.superseded).toBeUndefined();
      return { c, cc, ...a };
    };
    // A§3.4: the answer names the snapshot of the question still asked — admitted.
    const one = await drop();
    one.c.s.answers.a1 = {
      qid: one.qid,
      snapshotHash: one.q.snapshotHash,
      choice: "accept",
      at: "x",
    };
    await settle(one.cc);
    expect(one.c.s.events.a1).toMatchObject({ state: "executing" });
    expect(holds.of("b1")).toEqual([]);
    const two = await drop();
    expect(await two.cc.answer(two.qid, "accept")).toEqual({ state: "executing" });
    expect(holds.of("b1")).toEqual([]);
  });

  it("the anomaly changed: the question is superseded by the new one", async () => {
    const { c, cc, qid } = await setup();
    holdUnlink();
    await cc.tick();
    const next = asked(c).qid;
    expect(next).not.toBe(qid);
    expect(c.s.questions[qid]?.superseded).toEqual({ by: next });
  });

  it("an answered count drop changed below the threshold: superseded by its new question once asked", async () => {
    const c = fakeC();
    const cc = new ControlClient({
      db,
      installation: "i1",
      port: c.port,
      questions: new Questions(db),
      service: () => ({ instance: "x" }),
      status: () => ({ state: "running" }),
    });
    const drop = (taskIds: string[]) =>
      snapshot(
        "b1",
        "guard_count_drop",
        "set",
        taskIds.map((taskId) => ({
          taskId,
          field: "linked",
          direction: "lfcp",
          cause: "count_drop",
          before: "linked",
        })),
      );
    holds.set("b1", "guard_count_drop", { lfcp: 4, lfcpBefore: 10, anomaly: drop(["t1", "t2"]) });
    holds.recheck("b1", "guard_count_drop");
    await cc.tick();
    const { qid } = asked(c);
    expect(await cc.answer(qid, "accept")).toEqual({ state: "executing" });
    // The next pass sees another set, below the threshold (Limits.admit): void{changed}, held
    // again; the new question waits for its recheck — the old one stays open meanwhile.
    db.prepare("UPDATE acceptances SET state = 'void', outcome = 'changed', ended_at = 'x'").run();
    holds.set("b1", "guard_count_drop", { anomaly: drop(["t3"]) });
    await settle(cc);
    // Its answer did not take effect: failed{snapshot_changed}, not applied.
    expect(new ControlExec(db).answerTo(qid)).toMatchObject({
      state: "failed",
      code: "snapshot_changed",
    });
    expect(Object.keys(c.s.questions)).toEqual([qid]);
    expect(c.s.questions[qid]?.superseded).toBeUndefined();
    holds.recheck("b1", "guard_count_drop");
    await cc.tick();
    const next = Object.keys(c.s.questions).find((k) => k !== qid);
    expect(next).toBeDefined();
    expect(c.s.questions[qid]?.superseded).toEqual({ by: next });
  });

  it("a count drop asked on the LFCP side, rechecked on the Apple side: the old question is refused, then superseded", async () => {
    const c = fakeC();
    const cc = new ControlClient({
      db,
      installation: "i1",
      port: c.port,
      questions: new Questions(db),
      service: () => ({ instance: "x" }),
      status: () => ({ state: "running" }),
    });
    holds.set("b1", "guard_count_drop", {
      lfcp: 4,
      lfcpBefore: 10,
      apple: 4,
      appleBefore: 10,
      anomaly: snapshot("b1", "guard_count_drop", "opaque"),
    });
    holds.recheck("b1", "guard_count_drop");
    await cc.tick();
    const { qid, q } = asked(c);
    expect(q.kind).toBe("count-drop-lfcp");
    // The recheck sees the Tasks back, the reminders still gone: the same anomaly, the Apple side.
    holds.recheck("b1", "guard_count_drop", { apple: 4, appleBefore: 10 });
    expect(await cc.answer(qid, "accept")).toEqual({
      state: "rejected",
      code: "snapshot_changed",
    });
    c.s.answers.a1 = { qid, snapshotHash: q.snapshotHash, choice: "accept", at: "x" };
    await settle(cc);
    expect(c.s.events.a1).toMatchObject({ state: "rejected", code: "snapshot_changed" });
    expect(holds.has("b1", "guard_count_drop")).toBe(true);
    // Not confirmed on the Apple side yet (3 rechecks): the old question stays open meanwhile.
    expect(Object.keys(c.s.questions)).toEqual([qid]);
    expect(c.s.questions[qid]?.superseded).toBeUndefined();
    holds.recheck("b1", "guard_count_drop", { apple: 4, appleBefore: 10 });
    await cc.tick();
    const next = Object.keys(c.s.questions).find((k) => k !== qid);
    expect(next).toBeDefined();
    expect(c.s.questions[next ?? ""]).toMatchObject({
      kind: "count-drop-apple",
      counts: { apple: 4, appleBefore: 10 },
    });
    expect(c.s.questions[qid]?.superseded).toEqual({ by: next });
    expect(await cc.answer(next ?? "", "accept")).toEqual({ state: "executing" });
  });

  it("a count drop whose confirming read changed its set: the published question is refused, then replaced", async () => {
    const c = fakeC();
    const cc = new ControlClient({
      db,
      installation: "i1",
      port: c.port,
      questions: new Questions(db),
      service: () => ({ instance: "x" }),
      status: () => ({ state: "running" }),
    });
    const drop = (taskIds: string[]) =>
      snapshot(
        "b1",
        "guard_count_drop",
        "set",
        taskIds.map((taskId) => ({
          taskId,
          field: "linked",
          direction: "lfcp",
          cause: "count_drop",
          before: "linked",
        })),
      );
    const first = drop(["t1", "t2", "t3"]);
    holds.set("b1", "guard_count_drop", { lfcp: 4, lfcpBefore: 10, anomaly: first });
    holds.recheck("b1", "guard_count_drop");
    await cc.tick();
    const { qid, q } = asked(c);
    expect(q.snapshotHash).toBe(first.effectSetHash);
    // The next confirming read sees t1 back: the confirmed set is t2, t3 — the same anomaly.
    const confirmed = drop(["t2", "t3"]);
    holds.recheck("b1", "guard_count_drop", undefined, confirmed);
    const held = holds.of("b1")[0]?.detail as { anomaly: { anomalyId: string; items: unknown[] } };
    expect(held.anomaly).toMatchObject({
      anomalyId: first.anomalyId,
      effectSetHash: confirmed.effectSetHash,
    });
    expect(held.anomaly.items).toHaveLength(2);
    // An answer to the question of the first read does not accept the confirmed set.
    c.s.answers.a1 = { qid, snapshotHash: q.snapshotHash, choice: "accept", at: "x" };
    await settle(cc);
    expect(c.s.events.a1).toMatchObject({ state: "rejected", code: "snapshot_changed" });
    expect(holds.has("b1", "guard_count_drop")).toBe(true);
    // Replaced by a question of the confirmed set, which an answer accepts.
    const next = Object.keys(c.s.questions).find((k) => k !== qid);
    expect(next).toBeDefined();
    expect(c.s.questions[next ?? ""]).toMatchObject({
      anomalyId: first.anomalyId,
      snapshotHash: confirmed.effectSetHash,
    });
    expect(c.s.questions[qid]?.superseded).toEqual({ by: next });
    expect(await cc.answer(next ?? "", "accept")).toEqual({ state: "executing" });
    expect(db.prepare("SELECT effect_set_hash AS h FROM acceptances").all()).toEqual([
      { h: confirmed.effectSetHash },
    ]);
  });

  it("a Restore answer: its question is resolved once the decision's writes are done, not at the authorization's consumption", async () => {
    const { c, cc, qid } = await setup();
    expect(await cc.answer(qid, "recreate")).toEqual({ state: "executing" });
    // The preparation consumed the authorization; the replacement reminders are not written yet.
    db.prepare(
      "UPDATE authorizations SET state = 'consumed', outcome = 'consumed', ended_at = 'x'",
    ).run();
    await settle(cc);
    expect(c.s.questions[qid]?.resolved).toBeUndefined();
    expect(c.s.questions[qid]?.superseded).toBeUndefined();
    expect(new ControlExec(db).answerTo(qid)?.state).toBe("executing");
    db.prepare("UPDATE decisions SET state = 'done', ended_at = 'x'").run();
    await settle(cc);
    expect(new ControlExec(db).answerTo(qid)?.state).toBe("applied");
    expect(c.s.questions[qid]?.resolved).toMatchObject({ choice: "recreate" });
  });

  it("a Restore answer: a decision item changed before its write is published incomplete, not resolved or vanished", async () => {
    const { c, cc, qid } = await setup();
    expect(await cc.answer(qid, "recreate")).toEqual({ state: "executing" });
    db.prepare(
      "UPDATE authorizations SET state = 'consumed', outcome = 'consumed', ended_at = 'x'",
    ).run();
    // A later change of the person's left one item unrestored; the decision ended anyway.
    db.prepare(
      "UPDATE decision_items SET state = 'changed', ended_at = 'x' WHERE task_id = (SELECT MIN(task_id) FROM decision_items)",
    ).run();
    db.prepare(
      "UPDATE decision_items SET state = 'done', ended_at = 'x' WHERE state = 'active'",
    ).run();
    db.prepare("UPDATE decisions SET state = 'done', ended_at = 'x'").run();
    await settle(cc);
    const row = new ControlExec(db).answerTo(qid);
    expect(row).toMatchObject({ state: "failed", code: "snapshot_changed" });
    expect(c.s.questions[qid]?.resolved).toBeUndefined();
    expect(c.s.questions[qid]?.superseded).toEqual({ by: "answered" });
  });

  it("the menu's IPC answer, Obsidian closed: the shell's answer command reaches the same admission, applied in C", async () => {
    const events: Record<string, unknown>[] = [];
    let tell: ((e: unknown) => void) | undefined;
    const { c, cc, qid } = await setup((e) => tell?.(e));
    const home = join(dir, "home");
    mkdirSync(home);
    const host = new AppHost({
      home,
      version: "0.6.0-test",
      pid: 1,
      exit: () => {},
      start: async () => ({
        stop: async () => {},
        answer: (q, choice) => cc.answer(q, choice),
        onQuestion: (l) => {
          tell = l as (e: unknown) => void;
          return () => {};
        },
      }),
      sections: () => [],
      write: (l) => events.push(JSON.parse(l)),
      log: () => {},
    });
    await host.begin();
    const send = async (cmd: Record<string, unknown>) => {
      host.input(`${JSON.stringify({ v: 1, ...cmd })}\n`);
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    };
    await send({ id: "1", cmd: "answer", questionId: qid, choice: "accept" });
    await send({ id: "2", cmd: "answer", questionId: qid, choice: "accept" });
    consume();
    await settle(cc);
    expect(events.filter((e) => e.type === "reply")).toEqual([
      { v: 1, type: "reply", id: "1", ok: true, result: { state: "executing" } },
      {
        v: 1,
        type: "reply",
        id: "2",
        ok: false,
        error: { code: "failed", detail: "already_answered" },
      },
    ]);
    const row = new ControlExec(db).answerTo(qid);
    expect(row).toMatchObject({ author: MENU_AUTHOR, state: "applied" });
    // No plugin client wrote anything: the answer is the host's, never an entry of C.answers.
    expect(c.s.answers).toEqual({});
    expect(c.s.questions[qid]?.resolved).toEqual({
      answerId: row?.id,
      choice: "accept",
      at: expect.any(String),
    });
    // The shell hears the question gone.
    expect(events.filter((e) => e.type === "question")).toEqual([
      {
        v: 1,
        type: "question",
        questionId: qid,
        bindingId: "b1",
        kind: "unlink-deleted",
        counts: { deleted_in_apple: 2 },
        items: [],
        options: ["accept", "recreate"],
        resolved: true,
      },
    ]);
  });

  it("the menu's IPC retry: [Try again] lifts helper_unavailable through control_exec, within TryAgain's limits", async () => {
    const events: Record<string, unknown>[] = [];
    const c = fakeC();
    const cc = new ControlClient({
      db,
      installation: "i1",
      port: c.port,
      questions: new Questions(db),
      ops: { "retry-helper": retryHelperOp({ db }) },
      service: () => ({ instance: "x" }),
      status: () => ({ state: "running" }),
    });
    holds.set("b1", "helper_unavailable");
    await cc.tick();
    const home = join(dir, "home");
    mkdirSync(home);
    const host = new AppHost({
      home,
      version: "0.6.0-test",
      pid: 1,
      exit: () => {},
      start: async () => ({ stop: async () => {}, retry: (b) => cc.retry(b) }),
      sections: () => [],
      write: (l) => events.push(JSON.parse(l)),
      log: () => {},
    });
    await host.begin();
    const send = async (cmd: Record<string, unknown>) => {
      host.input(`${JSON.stringify({ v: 1, ...cmd })}\n`);
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    };
    await send({ id: "1", cmd: "retry", bindingId: "b1" });
    expect(holds.has("b1", "helper_unavailable")).toBe(false);
    // Held again at once: the next try is too soon (once per 15 minutes).
    holds.set("b1", "helper_unavailable");
    await send({ id: "2", cmd: "retry", bindingId: "b1" });
    await send({ id: "3", cmd: "retry", bindingId: "nope" });
    expect(holds.has("b1", "helper_unavailable")).toBe(true);
    expect(events.filter((e) => e.type === "reply")).toEqual([
      { v: 1, type: "reply", id: "1", ok: true, result: { state: "applied" } },
      {
        v: 1,
        type: "reply",
        id: "2",
        ok: false,
        error: { code: "failed", detail: "not_permitted" },
      },
      {
        v: 1,
        type: "reply",
        id: "3",
        ok: false,
        error: { code: "failed", detail: "unknown_binding" },
      },
    ]);
    const rows = db
      .prepare("SELECT op, author, state FROM control_exec WHERE kind = 'request' ORDER BY rowid")
      .all();
    expect(rows).toEqual([
      { op: "retry-helper", author: MENU_AUTHOR, state: "applied" },
      { op: "retry-helper", author: MENU_AUTHOR, state: "rejected" },
    ]);
    expect(c.s.requests).toEqual({});
  });

  it("the menu's retry runs while C is unreadable (the helper is local)", async () => {
    const c = fakeC();
    const cc = new ControlClient({
      db,
      installation: "i1",
      port: { ...c.port, state: () => undefined },
      questions: new Questions(db),
      ops: { "retry-helper": retryHelperOp({ db }) },
      service: () => ({ instance: "x" }),
      status: () => ({ state: "running" }),
    });
    holds.set("b1", "helper_unavailable");
    expect(await cc.retry("b1")).toEqual({ state: "applied" });
    expect(holds.has("b1", "helper_unavailable")).toBe(false);
    expect(await cc.retry("nope")).toEqual({ state: "rejected", code: "unknown_binding" });
    // Check's `C` row: nothing is written while `C` is unreadable, whatever was written before.
    expect(cc.writeState()).toEqual({ error: "unavailable" });
  });

  it("Check's `C` row: a queued write is pending until C acknowledges or rejects it", async () => {
    const c = fakeC();
    let outcome = "queued";
    const commits: string[] = [];
    const make = () =>
      new ControlClient({
        db,
        installation: "i1",
        port: {
          ...c.port,
          commit: async (i, op) => {
            commits.push(op);
            await c.port.commit(i, op);
            for (const x of i)
              if (x.intent === "status.put") Object.assign(c.s.status, x.fields);
              else if (x.intent === "binding.put") c.s.bindings[x.binding] = x.fields;
            return { kind: "queued" };
          },
          settled: async () => ({ kind: outcome }),
        },
        service: () => ({ instance: "x" }),
        status: () => ({ state: "running" }),
      });
    let cc = make();
    await cc.tick();
    const { at } = cc.writeState();
    expect(cc.writeState()).toEqual({ at, pending: true });
    // A restart writing nothing still shows the queued write pending, then rejected if C refuses it.
    const n = commits.length;
    await cc.stop();
    cc = make();
    expect(cc.writeState()).toEqual({ at, pending: true });
    await cc.tick();
    expect(commits.length).toBe(n);
    expect(cc.writeState()).toEqual({ at, pending: true });
    outcome = "rejected";
    await cc.tick();
    expect(cc.writeState()).toEqual({ at, error: "rejected" });
    await cc.stop();
    cc = make();
    expect(cc.writeState()).toEqual({ at, error: "rejected" });
    // The next write, queued, is acknowledged.
    c.s.status = {};
    outcome = "queued";
    await cc.tick();
    expect(cc.writeState()).toMatchObject({ pending: true });
    outcome = "acknowledged";
    await cc.tick();
    expect(cc.writeState()).toEqual({ at: cc.writeState().at });
    // The next queued write is refused by C after it was queued.
    c.s.status = {};
    outcome = "queued";
    await cc.tick();
    expect(cc.writeState()).toMatchObject({ pending: true });
    outcome = "rejected";
    await cc.tick();
    expect(cc.writeState()).toMatchObject({ error: "rejected" });
    expect(cc.writeState().pending).toBeUndefined();
  });

  it("question and menu answer ids are UUIDv7 (SERVICE-CONTROL-PROFILE-01 Uuid)", async () => {
    const { cc, qid } = await setup();
    const v7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    expect(qid).toMatch(v7);
    await cc.answer(qid, "accept");
    expect(new ControlExec(db).answerTo(qid)?.id).toMatch(v7);
  });

  it("an accepted answer whose anomaly then went away: Resolved by itself, not the choice", async () => {
    const { c, cc, qid } = await setup();
    expect(await cc.answer(qid, "accept")).toEqual({ state: "executing" });
    await settle(cc);
    expect(c.s.questions[qid]?.resolved).toBeUndefined();
    // The items came back before the next pass: the acceptance ends void{vanished}.
    consume("vanished");
    await settle(cc);
    expect(new ControlExec(db).answerTo(qid)).toMatchObject({
      state: "failed",
      code: "snapshot_changed",
    });
    expect(c.s.questions[qid]?.resolved).toBeUndefined();
    expect(c.s.questions[qid]?.superseded).toEqual({ by: "vanished" });
  });

  it("a menu answer accepted before a crash runs after the restart from control_exec", async () => {
    const { c, cc, qid, q } = await setup();
    await cc.stop();
    // Admitted (its acceptance written), the host gone before it ran.
    const exec = new ControlExec(db);
    const entry = { qid, snapshotHash: q.snapshotHash, choice: "accept", at: "x" };
    const h = new Questions(db).handler(
      (id) => c.s.questions[id] as { anomalyId: string; kind: string },
    );
    const { row } = exec.admit(
      {
        kind: "answer",
        id: "m1",
        questionId: qid,
        binding: "b1",
        generation: 0,
        choice: "accept",
        author: MENU_AUTHOR,
      },
      { plan: () => h.plan?.(entry, "b1", "m1") ?? [] },
    );
    expect(row.state).toBe("accepted");
    const again = new ControlClient({
      db,
      installation: "i1",
      port: c.port,
      questions: new Questions(db),
      service: () => ({ instance: "x" }),
      status: () => ({ state: "running" }),
    });
    await settle(again);
    expect(exec.get("m1")?.state).toBe("executing");
    consume();
    await settle(again);
    expect(exec.get("m1")?.state).toBe("applied");
    expect(c.s.questions[qid]?.resolved).toMatchObject({ answerId: "m1", choice: "accept" });
  });

  it("the open questions of C are replayed to the menu, the ones asked before it too", async () => {
    const { c } = await setup();
    const told: unknown[] = [];
    const later = new ControlClient({
      db,
      installation: "i1",
      port: c.port,
      questions: new Questions(db),
      onQuestion: (e) => told.push(e),
      service: () => ({ instance: "x" }),
      status: () => ({ state: "running" }),
    });
    const { qid } = asked(c);
    const open = {
      questionId: qid,
      bindingId: "b1",
      kind: "unlink-deleted",
      counts: { deleted_in_apple: 2 },
      items: [],
      options: ["accept", "recreate"],
      resolved: false,
    };
    await later.tick();
    expect(told).toEqual([open]);
    expect(later.openQuestions()).toEqual([open]);
    await later.tick();
    expect(told).toHaveLength(1);
  });
});
