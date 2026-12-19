// T§3 R3-1b at L3 (E-041c) and the guards of T§5 steps 14-16 and 19 (E-053.5) on the real EventKit
// store, through the helper app. STEP-14-16-19: 8 of 12 completed (4 moved to another list, 4 shared Tasks deleted) in Reminders →
// hold → the answer given in C (support/guard-answer.ts, as the verification run does; not
// Holds.restore) → one pass → the holds clear and the reminders stay as they were (same ids,
// completion and fields, none recreated). S06-RESTORE-SECOND-HOLD: a Restore waits behind a second
// hold. Skipped without the L3 setup
// (support/eventkit.ts); the L3 job (.github/workflows/l3.yml) requires it.

import type { AppleItem } from "@openlfcp/bridge-reminders";
import { deleteTask } from "@openlfcp/shared-objects";
import { afterEach, describe, expect } from "vitest";
import { Holds, type Intent } from "../src/index.js";
import { type Bridge, bridge } from "./support/bridge.js";
import { type EventKitRig, eventKitRig, l3Skip } from "./support/eventkit.js";
import { guardAnswers } from "./support/guard-answer.js";
import { scenarioIt } from "./support/scenario.js";

const skip = l3Skip();
let b: Bridge | undefined;
afterEach(async () => {
  await b?.close();
  b = undefined;
});

/** The reminders as the person sees them, ordered by id; `rev` (opaque, moves with any save) apart. */
const stable = (items: readonly AppleItem[]) =>
  items.map(({ rev: _rev, ...x }) => x).sort((a, b) => a.ref.id.localeCompare(b.ref.id));
const rows = (bb: Bridge, sql: string) => bb.db.prepare(sql).all();
const restore = (
  bb: Bridge,
  reason: Parameters<Holds["restore"]>[1],
  choice: Parameters<Holds["restore"]>[2],
) => {
  const r = new Holds(bb.db).restore("b", reason, choice);
  if ("refused" in r) throw new Error(r.refused);
};

/** A bridge on a new EventKit verification list with `n` Tasks projected and linked. */
async function linked(rig: EventKitRig, n: number) {
  const bb = await bridge({ rig });
  b = bb;
  const tasks = [];
  for (let k = 0; k < n; k++) tasks.push(await bb.task(`T${k}`));
  const first = await bb.sync();
  expect(first.outcomes).toEqual(Array.from({ length: n }, () => ({ kind: "finalized" })));
  for (const t of tasks) expect(bb.link(t.id)?.state).toBe("linked");
  const items = await rig.until((i) => i.length === n, `${n} reminders`);
  const byTitle = new Map(items.map((i) => [i.title, i]));
  return { bb, tasks, byTitle };
}

describe.skipIf(skip !== undefined)("T§3 R3-1b on EventKit (L3)", { timeout: 300_000 }, () => {
  scenarioIt(
    "STEP-14-16-19",
    "mass status guard: 8 of 12 completed in Reminders, answered in C [Accept], reminders untouched",
    async () => {
      const rig = await eventKitRig("guard status via C");
      const { bb, tasks, byTitle } = await linked(rig, 12);
      for (let k = 0; k < 8; k++) await rig.person.complete(byTitle.get(`T${k}`)?.ref.id as string);
      await rig.until((i) => i.filter((x) => x.completed).length === 8, "8 completed");
      const before = stable(await rig.items());

      expect((await bb.sync()).applied).toEqual({ kind: "held", holds: ["guard_mass_status"] });
      for (const t of tasks) expect(bb.now(t.id).status).toBe("todo");
      const c = guardAnswers(bb);
      expect(await c.question("guard_mass_status")).toMatchObject({
        kind: "status-apple-completed",
      });
      const { aid, qid } = await c.answer("guard_mass_status", "accept");
      expect(rows(bb, "SELECT reason FROM binding_holds")).toEqual([]);

      // The answered pass: Apple's completions come to LFCP; nothing is written to Reminders.
      const r = await bb.sync();
      expect(r.applied).toMatchObject({ kind: "applied" });
      expect(r.prepared.every((i: Intent) => i.direction === "to_lfcp")).toBe(true);
      expect(rows(bb, "SELECT state, outcome FROM authorizations")).toEqual([]);
      expect(rows(bb, "SELECT state, outcome FROM acceptances")).toEqual([
        { state: "consumed", outcome: "consumed" },
      ]);
      expect(rows(bb, "SELECT reason FROM binding_holds")).toEqual([]);
      for (let k = 0; k < 12; k++)
        expect(bb.now(tasks[k]?.id as string).status).toBe(k < 8 ? "done" : "todo");
      await c.settled(aid, qid);
      expect(stable(await rig.items())).toEqual(before);
      // No new question, no hold on the next pass.
      expect((await bb.sync()).prepared).toEqual([]);
      expect(rows(bb, "SELECT reason FROM binding_holds")).toEqual([]);
    },
  );

  scenarioIt(
    "STEP-14-16-19",
    "move guard: 4 reminders moved to another list, answered in C [Accept], the 4 Tasks unlinked, the moved reminders untouched",
    async () => {
      const rig = await eventKitRig("guard move via C");
      // 12 links: 4 moved out is a mass unlink (> 3).
      const { bb, tasks, byTitle } = await linked(rig, 12);
      const dest = await rig.person.newList("guard move target");
      const moved = [0, 1, 2, 3].map((k) => byTitle.get(`T${k}`)?.ref.id as string);
      const shown = await Promise.all(moved.map((id) => rig.person.show(id)));
      for (const id of moved) expect(await rig.person.move(id, dest)).toBe(id);
      await rig.until((i) => i.length === 8, "8 reminders left");
      const before = stable(await rig.items());
      // The same reminders in the destination list: the same ids, completion and fields.
      const inDest = async () =>
        Promise.all(moved.map(async (id) => ({ id, ...(await rig.person.show(id)) })));
      const movedBefore = await inDest();
      // Their full items too (bridge task URL, due date, recurrence), as the helper reads them.
      const destItems = async () => stable(await rig.itemsOf(dest));
      const destBefore = await destItems();
      expect(destBefore.map((x) => x.ref.id).sort()).toEqual([...moved].sort());
      movedBefore.forEach((m, k) => {
        expect(m.list).toBe(dest);
        expect(m).toMatchObject({ ...shown[k], list: dest });
      });

      expect((await bb.sync()).applied).toEqual({ kind: "held", holds: ["guard_mass_unlink"] });
      for (const t of tasks) expect(bb.link(t.id)?.state).toBe("linked");
      const c = guardAnswers(bb);
      expect(await c.question("guard_mass_unlink")).toMatchObject({ kind: "unlink-moved" });
      const { aid, qid } = await c.answer("guard_mass_unlink", "accept");
      expect(rows(bb, "SELECT reason FROM binding_holds")).toEqual([]);

      expect((await bb.sync()).applied).toMatchObject({ kind: "applied" });
      for (let k = 0; k < 12; k++)
        expect(bb.link(tasks[k]?.id as string)).toMatchObject(
          k < 4 ? { state: "unlinked", state_reason: "moved_out" } : { state: "linked" },
        );
      expect(rows(bb, "SELECT reason FROM binding_holds")).toEqual([]);
      await c.settled(aid, qid);
      // Nothing written back: the next pass is empty, the 8 stand, the 4 stay as moved.
      expect((await bb.sync()).prepared).toEqual([]);
      expect(stable(await rig.items())).toEqual(before);
      expect(await inDest()).toEqual(movedBefore);
      expect(await destItems()).toEqual(destBefore);
    },
  );

  scenarioIt(
    "STEP-14-16-19",
    "task deletion guard: 4 shared Tasks deleted, answered in C [Accept], all 12 reminders untouched and not recreated",
    async () => {
      const rig = await eventKitRig("guard task gone via C");
      const { bb, tasks } = await linked(rig, 12);
      const before = stable(await rig.items());
      expect(before).toHaveLength(12);

      // The deletion is on the shared side (another device's), not in Reminders.
      for (let k = 0; k < 4; k++) await bb.edit(deleteTask(bb.now(tasks[k]?.id as string)));
      expect((await bb.sync()).applied).toMatchObject({
        kind: "held",
        holds: expect.arrayContaining(["guard_mass_unlink"]),
      });
      const c = guardAnswers(bb);
      expect(await c.question("guard_mass_unlink")).toMatchObject({ kind: "unlink-task-gone" });
      // Every hold the pass set is answered in C (a count drop may come with the mass unlink).
      const answers: { aid: string; qid: string }[] = [];
      for (let n = 0; n < 4; n++) {
        const held = rows(bb, "SELECT reason FROM binding_holds") as { reason: string }[];
        if (held.length === 0) break;
        answers.push(await c.answer(held[0]?.reason as string, "accept"));
      }
      expect(answers.length).toBeGreaterThan(0);
      expect(rows(bb, "SELECT reason FROM binding_holds")).toEqual([]);

      expect((await bb.sync()).applied).toMatchObject({ kind: "applied" });
      expect(rows(bb, "SELECT reason FROM binding_holds")).toEqual([]);
      for (let k = 0; k < 12; k++)
        expect(bb.link(tasks[k]?.id as string)?.state).toBe(k < 4 ? "task_gone" : "linked");
      for (const a of answers) await c.settled(a.aid, a.qid);
      // The bridge deletes nothing in Reminders and recreates nothing: the same 12, as they were.
      expect(stable(await rig.items())).toEqual(before);
      expect((await bb.sync()).prepared).toEqual([]);
      expect(stable(await rig.items())).toEqual(before);
      expect(rows(bb, "SELECT reason FROM binding_holds")).toEqual([]);
    },
  );

  scenarioIt(
    "S06-RESTORE-SECOND-HOLD",
    "Restore waits behind a second hold: nothing done until it is lifted, then the same pass goes",
    async () => {
      const rig = await eventKitRig("R3-1b second hold");
      const { bb, tasks, byTitle } = await linked(rig, 12);
      for (let k = 0; k < 8; k++) await rig.person.complete(byTitle.get(`T${k}`)?.ref.id as string);
      await rig.until((i) => i.filter((x) => x.completed).length === 8, "8 completed");
      expect((await bb.sync()).applied).toEqual({ kind: "held", holds: ["guard_mass_status"] });
      restore(bb, "guard_mass_status", "prefer_lfcp_status");

      // A second hold arrives before the answered pass: nothing is written, the answer waits.
      new Holds(bb.db).set("b", "ownership_lost");
      expect((await bb.sync()).applied).toEqual({ kind: "held", holds: ["ownership_lost"] });
      expect(rows(bb, "SELECT state, outcome FROM authorizations")).toEqual([
        { state: "pending", outcome: null },
      ]);
      expect((await rig.items()).filter((i) => i.completed)).toHaveLength(8);

      // Lifted: the same pass carries the 8 writes and consumes the authorization.
      new Holds(bb.db).lift("b", "ownership_lost");
      const r = await bb.sync();
      expect(r.prepared).toHaveLength(8);
      expect(rows(bb, "SELECT state, outcome FROM authorizations")).toEqual([
        { state: "consumed", outcome: "consumed" },
      ]);
      await rig.until((i) => i.every((x) => !x.completed), "all 12 open");
      for (const t of tasks) expect(bb.now(t.id).status).toBe("todo");
    },
  );
});
