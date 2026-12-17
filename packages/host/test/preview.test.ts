// The pure preview plan (A§6.1, QB10): filter labels, exclusion reasons, planHash, drift, free name.

import type { LfcpTask } from "@openlfcp/bridge-reminders/adapter";
import { describe, expect, it } from "vitest";
import {
  checkDrift,
  exclusionReason,
  FILTER_LABELS,
  freeListName,
  type PlanItem,
  PREVIEW_MAX_AGE_MS,
  type PreviewInput,
  planHash,
  preview,
} from "../src/control/preview.js";

const ME = "root-me";
const OTHER = "root-other";
const T0 = Date.parse("2026-12-17T10:00:00Z");

const task = (id: string, over: Partial<LfcpTask> = {}): LfcpTask => ({
  id,
  lifecycle: "active",
  title: `Task ${id}`,
  status: "todo",
  priority: "none",
  assignees: {},
  ...over,
});

const TASKS: readonly LfcpTask[] = [
  task("a", { assignees: { [ME]: true } }),
  task("b", { due: "2026-12-20" }),
  task("c"),
  task("d", { assignees: { [OTHER]: true }, due: "2026-12-20" }),
  task("e", { assignees: { [ME]: true }, status: "done" }),
  task("f", { assignees: { [ME]: true }, status: "cancelled" }),
  task("g", { assignees: { [ME]: true }, lifecycle: "deleted" }),
];

const input = (over: Partial<PreviewInput> = {}): PreviewInput => ({
  id: "pv1",
  now: T0,
  filter: "default",
  me: ME,
  tasks: TASKS,
  section: "Work",
  existingLists: [],
  ...over,
});

const items = (...ids: string[]): PlanItem[] => ids.map((taskId) => ({ taskId, action: "create" }));

describe("filter labels and exclusion reasons (QB10)", () => {
  it("labels each mode as A§6.1 words it", () => {
    expect(FILTER_LABELS).toEqual({
      default: "Assigned to me, plus unassigned tasks with a due date",
      mine: "Assigned to me",
      all: "All tasks",
    });
    expect(preview(input({ filter: "mine" })).filterLabel).toBe("Assigned to me");
  });

  it("default: mine, plus unassigned with a due date; each excluded Task gets its real reason", () => {
    const p = preview(input());
    expect(p.items).toEqual(items("a", "b"));
    expect(p.counts).toEqual({
      included: 2,
      excluded: 5,
      byReason: {
        unassigned_no_due: 1,
        assigned_to_others: 1,
        done: 1,
        cancelled: 1,
        deleted: 1,
      },
    });
  });

  it("mine: an unassigned Task is excluded as unassigned, another's as assigned to others", () => {
    expect(exclusionReason(task("b", { due: "2026-12-20" }), "mine", ME)).toBe("unassigned");
    expect(exclusionReason(task("c"), "default", ME)).toBe("unassigned_no_due");
    expect(exclusionReason(task("d", { assignees: { [OTHER]: true } }), "mine", ME)).toBe(
      "assigned_to_others",
    );
    expect(preview(input({ filter: "mine" })).items).toEqual(items("a"));
  });

  it("all: every open active Task; closed and deleted ones are still excluded", () => {
    const p = preview({ ...input({ filter: "all" }), me: "nobody" });
    expect(p.items).toEqual(items("a", "b", "c", "d"));
    expect(p.counts.byReason).toEqual({ done: 1, cancelled: 1, deleted: 1 });
  });

  it("unreadable Tasks are excluded as unreadable, also when the replica has no value for them", () => {
    const p = preview(input({ unreadable: ["a", "zz"] }));
    expect(p.items).toEqual(items("b"));
    expect(p.counts.byReason.unreadable).toBe(2);
    expect(p.counts.excluded).toBe(7);
  });

  it("keeps the reason of every excluded Task by id, while the examples stay bounded", () => {
    const done = ["p", "q", "r", "s"].map((id) =>
      task(id, { title: "Same", assignees: { [ME]: true }, status: "done" }),
    );
    const p = preview(input({ tasks: done, unreadable: ["zz"] }));
    expect(p.counts.excluded).toBe(5);
    expect(p.exclusions).toEqual({ p: "done", q: "done", r: "done", s: "done", zz: "unreadable" });
    expect(p.examples.excluded).toHaveLength(3);
  });

  it("shows a few examples, sorted by title", () => {
    const many = Array.from({ length: 6 }, (_, i) =>
      task(`t${i}`, { title: `T${5 - i}`, assignees: { [ME]: true } }),
    );
    const p = preview(input({ tasks: [...many, task("x", { title: "X" })] }));
    expect(p.examples.included).toEqual(["T0", "T1", "T2"]);
    expect(p.examples.excluded).toEqual([{ reason: "unassigned_no_due", title: "X" }]);
  });
});

describe("planHash", () => {
  it("is stable: the order of Tasks and duplicates do not change it", () => {
    const h = planHash(items("a", "b", "c"), "default", "LFCP · Work");
    expect(planHash(items("c", "a", "b"), "default", "LFCP · Work")).toBe(h);
    expect(planHash(items("a", "b", "b", "c"), "default", "LFCP · Work")).toBe(h);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(preview(input({ tasks: [...TASKS].reverse(), id: "pv2", now: T0 + 5 })).planHash).toBe(
      preview(input()).planHash,
    );
  });

  it("is sensitive to the set of Tasks, the filter and the list name", () => {
    const h = planHash(items("a", "b"), "default", "LFCP · Work");
    expect(planHash(items("a"), "default", "LFCP · Work")).not.toBe(h);
    expect(planHash(items("a", "c"), "default", "LFCP · Work")).not.toBe(h);
    expect(planHash(items("a", "b"), "mine", "LFCP · Work")).not.toBe(h);
    expect(planHash(items("a", "b"), "default", "LFCP · Work 2")).not.toBe(h);
  });

  it("does not change with a Task's title or an excluded Task's reason", () => {
    const base = preview(input()).planHash;
    const renamed = TASKS.map((t) => (t.id === "a" ? { ...t, title: "Renamed" } : t));
    expect(preview(input({ tasks: renamed })).planHash).toBe(base);
    const reasoned = TASKS.map((t) => (t.id === "e" ? { ...t, status: "cancelled" } : t));
    expect(preview(input({ tasks: reasoned })).planHash).toBe(base);
  });
});

describe("drift (A§6.1)", () => {
  const shown = {
    createdAt: T0,
    filter: "default" as const,
    list: "LFCP · Work",
    items: items("a", "b", "c"),
  };
  const now = (current: PlanItem[], at = T0 + 1000) =>
    checkDrift(shown, { filter: "default", list: "LFCP · Work", items: current }, at);

  it("exactly 2 changed pairs turn on; 3 make a new preview", () => {
    expect(now(items("a", "b", "c"))).toEqual({ ok: true });
    expect(now(items("a", "b", "c", "d", "e"))).toEqual({ ok: true });
    expect(now(items("a", "b", "d"))).toEqual({ ok: true });
    expect(now(items("a", "b", "c", "d", "e", "f"))).toEqual({
      ok: false,
      reason: "tasks_changed",
      added: 3,
      removed: 0,
    });
    expect(now(items("a", "d"))).toMatchObject({ ok: false, added: 1, removed: 2 });
  });

  it("just under and exactly 1 h old turn on; just over expires", () => {
    expect(now(items("a", "b", "c"), T0 + PREVIEW_MAX_AGE_MS - 1)).toEqual({ ok: true });
    expect(now(items("a", "b", "c"), T0 + PREVIEW_MAX_AGE_MS)).toEqual({ ok: true });
    expect(now(items("a", "b", "c"), T0 + PREVIEW_MAX_AGE_MS + 1)).toMatchObject({
      ok: false,
      reason: "expired",
    });
  });

  it("another filter or list name is drift, whatever the Tasks", () => {
    const same = items("a", "b", "c");
    expect(
      checkDrift(shown, { filter: "mine", list: "LFCP · Work", items: same }, T0),
    ).toMatchObject({
      ok: false,
      reason: "filter_changed",
    });
    expect(
      checkDrift(shown, { filter: "default", list: "LFCP · Work 2", items: same }, T0),
    ).toMatchObject({ ok: false, reason: "list_changed" });
  });

  it("works on whole previews", () => {
    const p = preview(input());
    const later = preview(
      input({ id: "pv2", now: T0 + 60_000, tasks: [...TASKS, task("n", { due: "2027-01-01" })] }),
    );
    expect(checkDrift(p, later, later.createdAt)).toEqual({ ok: true });
  });
});

describe("free list name", () => {
  it("takes the plain name when it is free", () => {
    expect(freeListName("Work", ["Groceries"])).toBe("LFCP · Work");
    expect(freeListName("Work", [], true)).toBe("LFCP Verify · Work");
  });

  it("a collision takes the next free number", () => {
    expect(freeListName("Work", ["LFCP · Work"])).toBe("LFCP · Work 2");
    expect(freeListName("Work", ["LFCP · Work", "LFCP · Work 2", "LFCP · Work 4"])).toBe(
      "LFCP · Work 3",
    );
    expect(freeListName("Work", ["lfcp · work "])).toBe("LFCP · Work 2");
  });

  it("canonically equivalent Unicode titles collide", () => {
    expect(freeListName("Cafe\u0301", ["LFCP · Caf\u00e9"]).normalize("NFC")).toBe(
      "LFCP · Caf\u00e9 2",
    );
    expect(freeListName("Caf\u00e9", ["LFCP · Cafe\u0301"])).toBe("LFCP · Caf\u00e9 2");
  });

  it("a blank section title still gives a usable name", () => {
    expect(freeListName("   ", [])).toBe("LFCP · Untitled");
    expect(freeListName("", ["LFCP · Untitled"], false)).toBe("LFCP · Untitled 2");
  });

  it("the preview names its list from the Reminders state", () => {
    expect(preview(input({ existingLists: ["LFCP · Work"] })).list).toBe("LFCP · Work 2");
  });
});
