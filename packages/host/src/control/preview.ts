// The preview of a binding (A§6.1): a dry run over the section replica before any Reminders list
// exists. Pure: no I/O, no clock, no ids of its own; the caller passes the replica, the titles of
// the existing Reminders lists, the preview id and the time.
//
// - The filter (QB10) decides what is projected: `default` "Assigned to me, plus unassigned tasks
//   with a due date", `mine` "Assigned to me", `all` "All tasks". Every excluded Task gets its real
//   reason (deleted, done, cancelled, assigned to others, unassigned, unreadable).
// - `planHash` = sha256 over the sorted set of (TaskId, action), the filter and the list name.
// - Turn on drifts (a new preview: "The tasks changed: +3") when the preview is older than 1 h, the
//   filter or the list name differ, or the symmetric difference of the (TaskId, action) sets is
//   more than 2. Exactly 1 h old and exactly 2 changes still turn on.
// - The list name is free: "LFCP · Work", else "LFCP · Work 2", "LFCP · Work 3", … (no adopt, B17).
//   Titles compare after NFC normalization and case folding, so canonically equivalent spellings
//   collide (EventKit compares with Swift string equality). A blank section title becomes
//   "Untitled", so Bootstrap accepts the name.

import { createHash } from "node:crypto";
import { type FilterMode, inFilter, type LfcpTask } from "@openlfcp/bridge-reminders/adapter";
import { LIST_PREFIX, VERIFY_PREFIX } from "../bootstrap.js";
import { canonical } from "../db/acceptances.js";

/** The person-facing label of each filter mode (QB10). */
export const FILTER_LABELS: Readonly<Record<FilterMode, string>> = {
  default: "Assigned to me, plus unassigned tasks with a due date",
  mine: "Assigned to me",
  all: "All tasks",
};

/** How old a preview may be when Turn on uses it, inclusive. */
export const PREVIEW_MAX_AGE_MS = 60 * 60 * 1000;
/** How many (TaskId, action) pairs may differ when Turn on uses a preview, inclusive. */
export const PREVIEW_MAX_DRIFT = 2;
/** How many example titles a preview shows per group. */
export const PREVIEW_EXAMPLES = 3;
/** The section part of the list name when the section title is blank. */
export const UNTITLED_SECTION = "Untitled";

/** What the first pass after Turn on does with a Task: before the list exists, only create. */
export type PreviewAction = "create";

export type ExclusionReason =
  | "deleted"
  | "done"
  | "cancelled"
  | "assigned_to_others"
  /** `mine`: nobody is assigned. */
  | "unassigned"
  /** `default`: nobody is assigned and there is no due date. */
  | "unassigned_no_due"
  | "unreadable";

export const EXCLUSION_LABELS: Readonly<Record<ExclusionReason, string>> = {
  deleted: "Deleted",
  done: "Already done",
  cancelled: "Cancelled",
  assigned_to_others: "Assigned to someone else",
  unassigned: "Not assigned to anyone",
  unassigned_no_due: "Unassigned, without a due date",
  unreadable: "Cannot be read yet",
};

export interface PlanItem {
  readonly taskId: string;
  readonly action: PreviewAction;
}

export interface PreviewInput {
  readonly id: string;
  /** Epoch ms the preview is made at. */
  readonly now: number;
  readonly filter: FilterMode;
  /** The person's root (PrincipalRef); needed by `default` and `mine`. */
  readonly me?: string;
  /** The section's Tasks from the replica (deleted ones too). */
  readonly tasks: readonly LfcpTask[];
  /** Task ids the replica cannot read now. */
  readonly unreadable?: readonly string[];
  /** The section title. */
  readonly section: string;
  /** Titles of the Reminders lists that exist now. */
  readonly existingLists: readonly string[];
  readonly verification?: boolean;
}

export interface Preview {
  readonly id: string;
  readonly createdAt: number;
  readonly planHash: string;
  readonly filter: FilterMode;
  readonly filterLabel: string;
  /** The Reminders list Turn on creates. */
  readonly list: string;
  /** The plan, sorted by taskId. */
  readonly items: readonly PlanItem[];
  readonly counts: {
    readonly included: number;
    readonly excluded: number;
    readonly byReason: Readonly<Partial<Record<ExclusionReason, number>>>;
  };
  /** The reason of every excluded Task, by TaskId (unreadable ids absent from the replica too). */
  readonly exclusions: Readonly<Record<string, ExclusionReason>>;
  readonly examples: {
    readonly included: readonly string[];
    readonly excluded: readonly { readonly reason: ExclusionReason; readonly title: string }[];
  };
}

export type DriftCheck =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "expired" | "filter_changed" | "list_changed" | "tasks_changed";
      /** Pairs in the current plan, not in the preview. */
      readonly added: number;
      /** Pairs in the preview, not in the current plan. */
      readonly removed: number;
    };

/** Why `task` is not projected under `mode`, or undefined when it is. */
export function exclusionReason(
  task: LfcpTask,
  mode: FilterMode,
  me: string | undefined,
): ExclusionReason | undefined {
  if (task.lifecycle !== "active") return "deleted";
  if (task.status === "done") return "done";
  if (task.status === "cancelled") return "cancelled";
  if (inFilter(task, mode, me)) return undefined;
  if (Object.keys(task.assignees).length > 0) return "assigned_to_others";
  return mode === "mine" ? "unassigned" : "unassigned_no_due";
}

const titleKey = (t: string): string => t.trim().normalize("NFC").toLowerCase();

/** The first list title with `base` that no existing list has (canonically, case-insensitive). */
export function freeListName(
  section: string,
  existing: readonly string[],
  verification = false,
): string {
  const title = section.trim() || UNTITLED_SECTION;
  const base = `${verification ? VERIFY_PREFIX : LIST_PREFIX}${title}`;
  const taken = new Set(existing.map(titleKey));
  if (!taken.has(titleKey(base))) return base;
  for (let n = 2; ; n++) {
    const name = `${base} ${n}`;
    if (!taken.has(titleKey(name))) return name;
  }
}

const pairKey = (i: PlanItem): string => `${i.taskId}\u0000${i.action}`;

export function planHash(items: readonly PlanItem[], filter: FilterMode, list: string): string {
  const pairs = [...new Set(items.map(pairKey))].sort();
  return createHash("sha256").update(canonical({ filter, list, pairs })).digest("hex");
}

const byTitle = (a: LfcpTask, b: LfcpTask): number =>
  a.title < b.title ? -1 : a.title > b.title ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

export function preview(input: PreviewInput): Preview {
  const unreadable = new Set(input.unreadable ?? []);
  const included: LfcpTask[] = [];
  const excluded: { task: LfcpTask; reason: ExclusionReason }[] = [];
  for (const task of input.tasks) {
    const reason = unreadable.has(task.id)
      ? "unreadable"
      : exclusionReason(task, input.filter, input.me);
    if (reason === undefined) included.push(task);
    else excluded.push({ task, reason });
  }
  const seen = new Set(input.tasks.map((t) => t.id));
  const unseen = [...unreadable].filter((id) => !seen.has(id)).sort();

  const byReason: Partial<Record<ExclusionReason, number>> = {};
  for (const e of excluded) byReason[e.reason] = (byReason[e.reason] ?? 0) + 1;
  if (unseen.length > 0) byReason.unreadable = (byReason.unreadable ?? 0) + unseen.length;
  const exclusions: Record<string, ExclusionReason> = {};
  for (const e of excluded) exclusions[e.task.id] = e.reason;
  for (const id of unseen) exclusions[id] = "unreadable";

  const items = included
    .map((t): PlanItem => ({ taskId: t.id, action: "create" }))
    .sort((a, b) => (a.taskId < b.taskId ? -1 : a.taskId > b.taskId ? 1 : 0));
  const list = freeListName(input.section, input.existingLists, input.verification);
  return {
    id: input.id,
    createdAt: input.now,
    planHash: planHash(items, input.filter, list),
    filter: input.filter,
    filterLabel: FILTER_LABELS[input.filter],
    list,
    items,
    counts: {
      included: items.length,
      excluded: excluded.length + unseen.length,
      byReason,
    },
    exclusions,
    examples: {
      included: [...included]
        .sort(byTitle)
        .slice(0, PREVIEW_EXAMPLES)
        .map((t) => t.title),
      excluded: [...excluded]
        .sort((a, b) => byTitle(a.task, b.task))
        .slice(0, PREVIEW_EXAMPLES)
        .map((e) => ({ reason: e.reason, title: e.task.title })),
    },
  };
}

/**
 * Whether Turn on may use `shown` (the preview the person saw) given `current` (a fresh preview
 * of the same binding, made at `now`). Checked in order: age, filter, list name, task drift.
 */
export function checkDrift(
  shown: Pick<Preview, "createdAt" | "filter" | "list" | "items">,
  current: Pick<Preview, "filter" | "list" | "items">,
  now: number,
): DriftCheck {
  const before = new Set(shown.items.map(pairKey));
  const after = new Set(current.items.map(pairKey));
  const added = [...after].filter((k) => !before.has(k)).length;
  const removed = [...before].filter((k) => !after.has(k)).length;
  const fail = (reason: Exclude<DriftCheck, { ok: true }>["reason"]): DriftCheck => ({
    ok: false,
    reason,
    added,
    removed,
  });
  if (now - shown.createdAt > PREVIEW_MAX_AGE_MS) return fail("expired");
  if (shown.filter !== current.filter) return fail("filter_changed");
  if (shown.list !== current.list) return fail("list_changed");
  if (added + removed > PREVIEW_MAX_DRIFT) return fail("tasks_changed");
  return { ok: true };
}
