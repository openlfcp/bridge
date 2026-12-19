// T§3 R3-1b at L3 (E-041c) and the guards of T§5 steps 14-16 and 19 (E-053.5) on the real EventKit
// store, through the helper app. STEP-14-16-19: 8 of 12 completed (or 4 deleted) in Reminders →
// hold → the answer given in C (support/guard-answer.ts, as the verification run does; not
// Holds.restore) → one pass → the holds clear and the reminders stay as they were (same ids,
// completion and fields, none recreated). S06-RESTORE-SECOND-HOLD: a Restore waits behind a second
// hold. Skipped without the L3 setup
// (support/eventkit.ts); the L3 job (.github/workflows/l3.yml) requires it.

import type { AppleItem } from "@openlfcp/bridge-reminders";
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
    "mass unlink guard: 4 deleted in Reminders, answered in C [Accept], the 4 Tasks unlinked and not recreated",
    async () => {
      const rig = await eventKitRig("guard unlink via C");
      // 12 links: 4 deleted is a mass unlink (> 3), not a count drop.
      const { bb, tasks, byTitle } = await linked(rig, 12);
      for (let k = 0; k < 4; k++) await rig.person.delete(byTitle.get(`T${k}`)?.ref.id as string);
      await rig.until((i) => i.length === 8, "8 reminders left");
      const before = stable(await rig.items());

      expect((await bb.sync()).applied).toEqual({ kind: "held", holds: ["guard_mass_unlink"] });
      for (const t of tasks) expect(bb.link(t.id)?.state).toBe("linked");
      const c = guardAnswers(bb);
      expect(await c.question("guard_mass_unlink")).toMatchObject({ kind: "unlink-deleted" });
      const { aid, qid } = await c.answer("guard_mass_unlink", "accept");
      expect(rows(bb, "SELECT reason FROM binding_holds")).toEqual([]);

      // The answered pass unlinks the 4 (accepted), the acceptance consumed.
      expect((await bb.sync()).applied).toMatchObject({ kind: "applied" });
      for (let k = 0; k < 12; k++)
        expect(bb.link(tasks[k]?.id as string)?.state).toBe(k < 4 ? "unlinked" : "linked");
      expect(rows(bb, "SELECT state, outcome FROM acceptances")).toEqual([
        { state: "consumed", outcome: "consumed" },
      ]);
      expect(rows(bb, "SELECT reason FROM binding_holds")).toEqual([]);
      await c.settled(aid, qid);
      // Not recreated: the next pass writes nothing, the 8 reminders stand as they were.
      expect((await bb.sync()).prepared).toEqual([]);
      expect(stable(await rig.items())).toEqual(before);
      expect(rows(bb, "SELECT key FROM journal WHERE key = 'link.recreated'")).toEqual([]);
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
