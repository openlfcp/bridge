// The 23 steps of verification-run.md at L3 (T§5): the L2 scenarios on the real EventKit store,
// through the helper app, with the person app as someone in Reminders. Each test stands for one ID
// of scenarios/scenarios-v1-auto.json (support/scenario.ts reports it). Step 11 (the card's URL
// field) is not equivalent in EventKit and is manual (H-5). Skipped without the L3 setup
// (support/eventkit.ts); the L3 job (.github/workflows/l3.yml) requires it.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTitle } from "@openlfcp/shared-objects";
import { afterEach, describe, expect } from "vitest";
import { verificationWrite } from "../src/fault.js";
import { EXIT, Holds, Journal } from "../src/index.js";
import { needsAttention } from "../src/needs-attention.js";
import { quarantined } from "../src/quarantine.js";
import { type Bridge, bridge } from "./support/bridge.js";
import { type EventKitRig, eventKitRig, l3Skip } from "./support/eventkit.js";
import { scenarioIt } from "./support/scenario.js";
import { type SupportHost, supportHost, supportRuntime } from "./support/socket.js";

const skip = l3Skip();
let b: Bridge | undefined;
let host: SupportHost | undefined;
let home: string | undefined;
afterEach(async () => {
  await host?.close();
  host = undefined;
  await b?.close();
  b = undefined;
  if (home !== undefined) rmSync(home, { recursive: true, force: true });
  home = undefined;
});

/** A bridge on a new EventKit list with Task "A" (due 2026-11-12) projected and linked. */
async function linked(title: string, over: { due?: string } = { due: "2026-11-12" }) {
  const rig: EventKitRig = await eventKitRig(title);
  const bb = await bridge({ rig });
  b = bb;
  const task = await bb.task("A", over);
  expect((await bb.sync()).outcomes).toEqual([{ kind: "finalized" }]);
  expect(bb.link(task.id)?.state).toBe("linked");
  const [item] = await rig.until((i) => i.length === 1, "the reminder");
  return { rig, bb, task, id: item?.ref.id as string };
}
const only = (rig: EventKitRig) => rig.items().then((i) => i[0]);

describe.skipIf(skip !== undefined)(
  "verification-run steps on EventKit (L3)",
  { timeout: 300_000 },
  () => {
    scenarioIt("STEP-01", "a due Task becomes a reminder: date without time, linked", async () => {
      const { rig } = await linked("step 1");
      const item = await only(rig);
      expect(item?.due?.date).toBe("2026-11-12");
      expect(item?.due?.time).toBeUndefined();
      expect(item?.linkUrl).toMatch(/^lfcp:\/\/task\//);
    });

    scenarioIt("STEP-02-03", "a rename goes both ways", async () => {
      const { rig, bb, task } = await linked("steps 2-3");
      await bb.edit(setTitle(bb.now(task.id), "From LFCP"));
      await bb.sync();
      await rig.until((i) => i[0]?.title === "From LFCP", "the title from LFCP");
      await rig.person.edit((await only(rig))?.ref.id as string, { title: "From Reminders" });
      await rig.until((i) => i[0]?.title === "From Reminders", "the title in Reminders");
      expect((await bb.sync()).outcomes).toEqual([{ kind: "finalized" }]);
      expect(bb.now(task.id).title).toBe("From Reminders");
    });

    scenarioIt(
      "STEP-04",
      "a time, alarm and note in Reminders: LFCP's due stays a date",
      async () => {
        const { rig, bb, task, id } = await linked("step 4");
        await rig.person.edit(id, { time: "18:30", alarm: 3600, notes: "bring the keys" });
        await rig.until(
          (i) => i[0]?.due?.time === "18:30" && i[0].alarms.length === 1 && i[0].hasNotes,
          "the time, the alarm and the note",
        );
        expect((await bb.sync()).plan.intents).toEqual([]);
        expect(bb.now(task.id).due).toBe("2026-11-12");
      },
    );

    scenarioIt("STEP-05", "a date moved in Reminders moves the Task's due", async () => {
      const { rig, bb, task, id } = await linked("step 5");
      await rig.person.edit(id, { due: "2026-11-14" });
      await rig.until((i) => i[0]?.due?.date === "2026-11-14", "the new date");
      expect((await bb.sync()).outcomes).toEqual([{ kind: "finalized" }]);
      expect(bb.now(task.id).due).toBe("2026-11-14");
    });

    scenarioIt(
      "STEP-06",
      "a rename in LFCP keeps the reminder's time, alarm and note",
      async () => {
        const { rig, bb, task, id } = await linked("step 6");
        await rig.person.edit(id, { time: "18:30", alarm: 3600, notes: "bring the keys" });
        await rig.until((i) => i[0]?.due?.time === "18:30" && i[0].hasNotes, "the personal fields");
        const before = await only(rig);
        const noteBefore = (await rig.person.show(id)).notes;
        expect(noteBefore).toBe("bring the keys");
        await bb.edit(setTitle(bb.now(task.id), "Renamed"));
        await bb.sync();
        const [item] = await rig.until((i) => i[0]?.title === "Renamed", "the new title");
        expect(item?.due?.time).toBe("18:30");
        expect(item?.alarms).toEqual(before?.alarms);
        expect(item?.alarms).toHaveLength(1);
        expect((await rig.person.show(id)).notes).toBe(noteBefore);
      },
    );

    scenarioIt("STEP-07-09", "priority, completion with its date, reopen", async () => {
      const { rig, bb, task, id } = await linked("steps 7-9");
      // 7: high priority set in Reminders reaches LFCP.
      await rig.person.edit(id, { priority: 1 });
      await rig.until((i) => i[0]?.priority === 1, "priority 1");
      expect((await bb.sync()).outcomes).toEqual([{ kind: "finalized" }]);
      expect(bb.now(task.id).priority).toBe("high");
      // 8: completed in Reminders: done, with the day it was completed on.
      await rig.person.complete(id);
      await rig.until((i) => i[0]?.completed === true, "completed");
      const completedOn = (await rig.person.show(id)).completionDate;
      const t = new Date();
      const today = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
      expect(completedOn).not.toBeNull();
      await bb.sync();
      expect(bb.now(task.id)).toMatchObject({ status: "done", completion_date: completedOn });
      expect(completedOn).toBe(today);
      // 9: reopened in LFCP: the reminder is open again.
      await bb.edit({ intent: { intent: "task.set_status", id: task.id, status: "todo" } });
      await bb.sync();
      await rig.until((i) => i[0]?.completed === false, "the reminder reopened");
      expect(bb.now(task.id).status).toBe("todo");
    });

    scenarioIt("STEP-10", "a new reminder in the list becomes a Task", async () => {
      const { rig, bb, task } = await linked("step 10");
      const id = await rig.person.create("Call mom", "2026-11-12");
      await rig.until((i) => i.length === 2, "the new reminder");
      const r = await bb.sync();
      expect(r.prepared.map((i) => [i.direction, i.kind])).toEqual([["to_lfcp", "create_task"]]);
      expect(r.outcomes).toEqual([{ kind: "finalized" }]);
      const added = bb.order().filter((t) => t !== task.id);
      expect(added).toHaveLength(1);
      expect(bb.now(added[0] as string)).toMatchObject({ title: "Call mom", due: "2026-11-12" });
      expect(bb.linkOf(id)).toMatchObject({ state: "linked", origin: "apple" });
    });

    scenarioIt(
      "STEP-12",
      "a cancelled Task completes its reminder and stays cancelled",
      async () => {
        const { rig, bb, task } = await linked("step 12");
        await bb.edit({ intent: { intent: "task.cancel", id: task.id } });
        await bb.sync();
        await rig.until((i) => i[0]?.completed === true, "the reminder completed");
        await bb.sync();
        expect(bb.now(task.id).status).toBe("cancelled");
      },
    );

    scenarioIt("STEP-13", "a deleted reminder unlinks its Task", async () => {
      const { rig, bb, task, id } = await linked("step 13");
      await rig.person.delete(id);
      await rig.until((i) => i.length === 0, "the reminder deleted");
      await bb.sync();
      expect(bb.link(task.id)).toMatchObject({
        state: "unlinked",
        state_reason: "deleted_in_apple",
      });
      expect(bb.now(task.id).title).toBe("A");
    });

    scenarioIt(
      "STEP-17-18",
      "Turn off waits on both sides, Turn on carries what changed",
      async () => {
        const { rig, bb, task } = await linked("steps 17-18");
        // 17: off. A rename in LFCP and a new reminder wait; the pass writes and imports nothing.
        new Holds(bb.db).set("b", "user_off");
        await bb.edit(setTitle(bb.now(task.id), "Renamed while off"));
        await rig.person.create("Made while off", "2026-11-12");
        await rig.until((i) => i.length === 2, "the reminder made while off");
        expect((await bb.sync()).applied).toEqual({ kind: "held", holds: ["user_off"] });
        const items = await rig.items();
        expect(items.find((i) => i.title === "A")?.due?.date).toBe("2026-11-12");
        expect(items.map((i) => i.title).sort()).toEqual(["A", "Made while off"]);
        expect(bb.order()).toEqual([task.id]);
        // 18: on. The same list and link; both changes arrive.
        new Holds(bb.db).lift("b", "user_off");
        const r = await bb.sync();
        expect(r.outcomes.every((o) => o.kind === "finalized")).toBe(true);
        await rig.until((i) => i.some((x) => x.title === "Renamed while off"), "the rename");
        expect(bb.link(task.id)?.state).toBe("linked");
        const added = bb.order().filter((t) => t !== task.id);
        expect(added).toHaveLength(1);
        expect(bb.now(added[0] as string).title).toBe("Made while off");
        expect(await rig.items()).toHaveLength(2);
      },
    );

    scenarioIt(
      "STEP-20",
      "a restart of the host: the same reminders, sync works again",
      async () => {
        const { rig, bb, task } = await linked("step 20");
        await rig.person.create("Call mom", "2026-11-12");
        await rig.until((i) => i.length === 2, "the new reminder");
        expect((await bb.sync()).outcomes).toEqual([{ kind: "finalized" }]);
        const before = await rig.items();
        // The host stops and starts: a new helper, a new executor settling what was in flight.
        await bb.restartHost();
        await rig.restart();
        expect(await bb.e.recoverAll()).toEqual([]);
        const after = await rig.items();
        expect(after.map((i) => [i.ref.id, i.title, i.due?.date]).sort()).toEqual(
          before.map((i) => [i.ref.id, i.title, i.due?.date]).sort(),
        );
        // Step 2 again: a rename each way.
        await bb.edit(setTitle(bb.now(task.id), "After restart"));
        await bb.sync();
        const [renamed] = await rig.until(
          (i) => i.some((x) => x.title === "After restart"),
          "the rename after the restart",
        );
        expect(renamed).toBeDefined();
        const id = (await rig.items()).find((i) => i.title === "After restart")?.ref.id as string;
        await rig.person.edit(id, { title: "Back in LFCP" });
        await rig.until((i) => i.some((x) => x.title === "Back in LFCP"), "the title in Reminders");
        expect((await bb.sync()).outcomes).toEqual([{ kind: "finalized" }]);
        expect(bb.now(task.id).title).toBe("Back in LFCP");
        expect(await rig.items()).toHaveLength(2);
      },
    );

    scenarioIt(
      "STEP-22",
      "a lost write answer: unknown_outcome, quarantine, resolved with accept",
      async () => {
        const { rig, bb, task } = await linked("step 22");
        const journal = new Journal(bb.db);
        rig.armLoseNextWriteAnswer({ applies: verificationWrite(bb.db), journal });
        await bb.edit(setTitle(bb.now(task.id), "Test 22 b"));
        expect((await bb.sync()).outcomes).toEqual([{ kind: "lost" }]);
        // The helper saved the write and was killed: one reminder, renamed, no duplicate.
        await rig.restart();
        await rig.until(
          (i) => i.length === 1 && i[0]?.title === "Test 22 b",
          "the renamed reminder",
        );
        // The next run settles the intent: unknown, never resent, quarantined.
        await bb.executor().recoverAll();
        const [entry] = quarantined(bb.db, "b");
        expect(quarantined(bb.db, "b")).toHaveLength(1);
        expect(entry).toMatchObject({ kind: "unknown_outcome", taskId: task.id });
        const keys = journal.list().map((e) => e.key);
        for (const k of ["fault.injected", "effect.lost", "intent.unknown_outcome"])
          expect(keys).toContain(k);
        expect(await rig.items()).toHaveLength(1);
        // The binding shows it, and `quarantine accept` (the support CLI): the write happened.
        expect(needsAttention(bb.db, "b")?.code).toBe("unknown_outcome");
        home = mkdtempSync(join(tmpdir(), "lfcp-l3-quarantine-"));
        host = await supportHost(supportRuntime(bb, home), bb.transport);
        const done = await host.call("quarantine", "accept", entry?.id as string);
        expect(done.code).toBe(EXIT.OK);
        expect(done.out).toContain("accepted: title recorded as written");
        expect(needsAttention(bb.db, "b")).toBeUndefined();
        expect(quarantined(bb.db, "b")).toEqual([]);
        await bb.sync();
        await bb.edit(setTitle(bb.now(task.id), "Test 22 c"));
        await bb.sync();
        await rig.until((i) => i.length === 1 && i[0]?.title === "Test 22 c", "the title syncing");
      },
    );

    scenarioIt("STEP-21", "an edit on both sides: LFCP wins, field.apple_overruled", async () => {
      const { rig, bb, task, id } = await linked("step 21");
      await bb.edit(setTitle(bb.now(task.id), "From LFCP"));
      await rig.person.edit(id, { title: "From Reminders" });
      await rig.until((i) => i[0]?.title === "From Reminders", "the title in Reminders");
      const r = await bb.sync();
      expect(r.prepared.map((i) => i.direction)).toEqual(["to_apple"]);
      await rig.until((i) => i[0]?.title === "From LFCP", "LFCP's title back");
      expect(bb.now(task.id).title).toBe("From LFCP");
      expect(
        bb.db.prepare("SELECT key FROM journal WHERE key = 'field.apple_overruled'").all(),
      ).toHaveLength(1);
    });

    scenarioIt("STEP-23", "a recurring reminder locks the Task's status", async () => {
      const { rig, bb, task, id } = await linked("step 23");
      await rig.person.edit(id, { recur: "daily" });
      await rig.until((i) => i[0]?.hasRecurrence === true, "the recurrence");
      expect((await bb.sync()).plan.transitions).toEqual([
        { taskId: task.id, kind: "status_lock" },
      ]);
      expect(bb.link(task.id)?.status_locked).toBe(1);
    });
  },
);
