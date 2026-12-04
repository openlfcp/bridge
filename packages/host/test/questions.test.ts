// L0, E-042: the table of A§7.2 — one row, one test (control/questions.ts).

import { describe, expect, it } from "vitest";
import { questionOf, reasonOfKind } from "../src/control/questions.js";
import { type AnomalyItem, itemKey, snapshot } from "../src/db/acceptances.js";
import type { Hold, HoldReason } from "../src/db/holds.js";

const since = "2026-12-01T10:00:00.000Z";
const hold = (
  reason: HoldReason,
  items: readonly AnomalyItem[] = [],
  bases: (i: AnomalyItem) => unknown = () => ({}),
  counts: Record<string, number> = {},
): Hold => ({
  reason,
  since,
  detail: {
    ...counts,
    anomaly: snapshot(
      "b1",
      reason,
      "set",
      items,
      Object.fromEntries(items.map((i) => [itemKey(i), bases(i)])),
    ),
  },
});
const unlink = (taskId: string, cause: string): AnomalyItem => ({
  taskId,
  field: "link",
  direction: cause === "deleted_in_apple" || cause === "moved_out" ? "apple" : "lfcp",
  cause,
  before: "linked",
});
const status = (taskId: string, direction: string, before?: unknown): AnomalyItem => ({
  taskId,
  field: "completed",
  direction,
  cause: "status",
  ...(before === undefined ? {} : { before }),
});
const titles = (id: string) => `Task ${id}`;
const ask = (h: Hold) => {
  const q = questionOf(h, titles);
  if (q === undefined) throw new Error("no question");
  expect(reasonOfKind(q.kind)).toBe(h.reason);
  return q;
};

describe("A§7.2: the question of each hold", () => {
  it("unlink, all deleted in Reminders: accept or recreate", () => {
    const q = ask(
      hold(
        "guard_mass_unlink",
        ["t1", "t2"].map((t) => unlink(t, "deleted_in_apple")),
      ),
    );
    expect(q).toMatchObject({
      kind: "unlink-deleted",
      counts: { deleted_in_apple: 2 },
      options: ["accept", "recreate"],
      items: ["Task t1", "Task t2"],
    });
  });

  it("unlink, all moved out of the list: accept", () => {
    const q = ask(hold("guard_mass_unlink", [unlink("t1", "moved_out")]));
    expect(q).toMatchObject({ kind: "unlink-moved", options: ["accept"] });
  });

  it("unlink, all Tasks gone: accept", () => {
    const q = ask(hold("guard_mass_unlink", [unlink("t1", "task_gone")]));
    expect(q).toMatchObject({ kind: "unlink-task-gone", options: ["accept"] });
  });

  it("unlink, all out of the filter: accept", () => {
    const q = ask(hold("guard_mass_unlink", [unlink("t1", "out_of_filter")]));
    expect(q).toMatchObject({
      kind: "unlink-out-of-filter",
      counts: { out_of_filter: 1 },
      options: ["accept"],
    });
  });

  it("unlink, mixed causes: accept, counts per cause, no recreate", () => {
    const q = ask(
      hold("guard_mass_unlink", [
        unlink("t1", "deleted_in_apple"),
        unlink("t2", "out_of_filter"),
        unlink("t3", "out_of_filter"),
      ]),
    );
    expect(q).toMatchObject({
      kind: "unlink-mixed",
      counts: { deleted_in_apple: 1, out_of_filter: 2 },
      options: ["accept"],
    });
  });

  it("mass import: accept or keep only in Reminders", () => {
    const item: AnomalyItem = {
      taskId: "t1",
      field: "task",
      direction: "to_lfcp",
      cause: "import",
      after: { title: "Buy milk" },
    };
    const q = ask(hold("guard_mass_import", [item], () => ({ reminder: { id: "x1" } })));
    expect(q).toMatchObject({
      kind: "import",
      counts: { imports: 1 },
      options: ["accept", "suppress"],
    });
  });

  it("status, completed in Reminders: accept or reopen the reminders", () => {
    const q = ask(
      hold("guard_mass_status", [status("t1", "to_lfcp")], () => ({
        rev: "r1",
        pL: { status: { closed: false } },
        pA: { status: { closed: true, date: "2026-12-01" } },
      })),
    );
    expect(q).toMatchObject({
      kind: "status-apple-completed",
      counts: { statusChanges: 1 },
      options: ["accept", "prefer_lfcp_status"],
    });
  });

  it("status, reopened in Reminders: accept or complete them again", () => {
    const q = ask(
      hold("guard_mass_status", [status("t1", "to_lfcp")], () => ({
        rev: "r1",
        pL: { status: { closed: true, date: "2026-11-30" } },
        pA: { status: { closed: false } },
      })),
    );
    expect(q).toMatchObject({
      kind: "status-apple-reopened",
      options: ["accept", "prefer_lfcp_status"],
    });
  });

  it("status, completed in LFCP from todo: accept or reopen the Tasks", () => {
    const q = ask(
      hold("guard_mass_status", [status("t1", "to_apple", { status: "todo" })], () => ({
        pL: { status: { closed: true } },
        pA: { status: { closed: false } },
        shadow: { status: "done" },
      })),
    );
    expect(q).toMatchObject({ kind: "status-lfcp-completed", options: ["accept", "reopen"] });
  });

  it("status, mixed sides: accept only", () => {
    const q = ask(
      hold("guard_mass_status", [status("t1", "to_lfcp"), status("t2", "to_apple")], () => ({
        pA: { status: { closed: true } },
      })),
    );
    expect(q).toMatchObject({ kind: "status-mixed", options: ["accept"] });
  });

  it("count drop of the reminders: accept", () => {
    const item = { taskId: "t1", field: "linked", direction: "apple", cause: "count_drop" };
    const q = ask(hold("guard_count_drop", [item]));
    expect(q).toMatchObject({
      kind: "count-drop-apple",
      counts: { apple: 1 },
      options: ["accept"],
    });
  });

  it("count drop of the Tasks: accept (0.5's hold: its counts)", () => {
    const h: Hold = {
      reason: "guard_count_drop",
      since,
      detail: { lfcp: 2, lfcpBefore: 10, anomaly: snapshot("b1", "guard_count_drop", "opaque") },
    };
    const q = ask(h);
    expect(q).toMatchObject({
      kind: "count-drop-lfcp",
      counts: { lfcp: 2, lfcpBefore: 10 },
      options: ["accept"],
    });
  });

  it("backlog: accept", () => {
    const item = { taskId: "t1", field: "open", direction: "to_apple", cause: "backlog" };
    const q = ask(hold("guard_backlog", [item]));
    expect(q).toMatchObject({ kind: "backlog", counts: { backlog: 1 }, options: ["accept"] });
  });

  it("helper unavailable: try again", () => {
    const q = ask({ reason: "helper_unavailable", since });
    expect(q).toMatchObject({ kind: "helper-unavailable", options: ["retry"], items: [] });
  });

  it("helper stalled on the list: try again", () => {
    const q = ask({ reason: "helper_stall", since });
    expect(q).toMatchObject({ kind: "helper-stall", options: ["retry"] });
    expect(q.anomalyId).not.toBe(questionOf({ reason: "helper_stall", since: "x" })?.anomalyId);
  });

  it("the other holds ask nothing: they are Needs attention (E-043)", () => {
    for (const reason of [
      "ownership_lost",
      "foreign_bridge",
      "import_ambiguous",
      "migration",
      "access_refused",
    ] as const)
      expect(questionOf({ reason, since })).toBeUndefined();
  });

  it("examples: at most five, each at most 80 characters", () => {
    const items = ["a", "b", "c", "d", "e", "f"].map((t) => unlink(t, "task_gone"));
    const q = questionOf(hold("guard_mass_unlink", items), () => "é".repeat(100));
    expect(q?.items).toHaveLength(5);
    expect(q?.items[0]).toBe("é".repeat(80));
    expect(q?.counts).toEqual({ task_gone: 6 });
  });
});
