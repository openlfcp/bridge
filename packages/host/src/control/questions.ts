// The questions of the holds (A§7.2) and the execution of their answers (A§3.4, A§7.1).
// A hold a person can answer is asked once per anomaly in `C.questions`: its `kind` and `counts`
// (the plugin words the question from them, U П3), up to 5 examples and the buttons it offers:
//
// | hold, its anomaly                         | kind                     | options                     |
// |-------------------------------------------|--------------------------|-----------------------------|
// | guard_mass_unlink, all deleted_in_apple   | unlink-deleted           | accept, recreate            |
// | guard_mass_unlink, all moved_out          | unlink-moved             | accept                      |
// | guard_mass_unlink, all task_gone          | unlink-task-gone         | accept                      |
// | guard_mass_unlink, all out_of_filter      | unlink-out-of-filter     | accept                      |
// | guard_mass_unlink, mixed causes           | unlink-mixed             | accept (counts per cause)   |
// | guard_mass_import                         | import                   | accept, suppress            |
// | guard_mass_status, Apple completed        | status-apple-completed   | accept, prefer_lfcp_status  |
// | guard_mass_status, Apple reopened         | status-apple-reopened    | accept, prefer_lfcp_status  |
// | guard_mass_status, LFCP todo → done       | status-lfcp-completed    | accept, reopen              |
// | guard_mass_status, other or mixed         | status-mixed             | accept                      |
// | guard_count_drop, the reminders side      | count-drop-apple         | accept                      |
// | guard_count_drop, the Tasks side          | count-drop-lfcp          | accept                      |
// | guard_backlog                             | backlog                  | accept                      |
// | helper_unavailable / helper_stall         | helper-unavailable/-stall| retry                       |
//
// A Restore button is offered only when its inverse set exists (inverseOf does not refuse). The
// other holds (ownership, foreign bridge, migration, access refused, ambiguous import) are not
// questions: they are the menu's "Needs attention" (E-043). "Decide later" is the client's own.
//
// An answer — from `C` or from the menu (IPC) — is admitted through control_exec by one handler:
// its question must still be the anomaly held (else rejected{snapshot_changed}), its choice one
// of the options (else rejected{not_permitted}); the acceptance, or the authorization and the
// decision, are written in the admission transaction (Holds.accept / Holds.restore).

import { createHash } from "node:crypto";
import type { ServiceControlAnswer } from "@openlfcp/shared-objects/service-control";
import { type AnomalyItem, type AnomalySnapshot, itemKey } from "../db/acceptances.js";
import { inverseOf, type RestoreChoice } from "../db/authorizations.js";
import type { BridgeDatabase } from "../db/database.js";
import { anomalyOf, type Hold, type HoldReason, Holds } from "../db/holds.js";
import type { OpHandler } from "./client.js";

export const QUESTION_KINDS = Object.freeze([
  "unlink-deleted",
  "unlink-moved",
  "unlink-task-gone",
  "unlink-out-of-filter",
  "unlink-mixed",
  "import",
  "status-apple-completed",
  "status-apple-reopened",
  "status-lfcp-completed",
  "status-mixed",
  "count-drop-apple",
  "count-drop-lfcp",
  "backlog",
  "helper-unavailable",
  "helper-stall",
]);

/** The hold reason a question's kind asks about (the table above). */
export function reasonOfKind(kind: string): HoldReason | undefined {
  if (kind.startsWith("unlink-")) return "guard_mass_unlink";
  if (kind.startsWith("status-")) return "guard_mass_status";
  if (kind.startsWith("count-drop-")) return "guard_count_drop";
  if (kind === "import") return "guard_mass_import";
  if (kind === "backlog") return "guard_backlog";
  if (kind === "helper-unavailable") return "helper_unavailable";
  if (kind === "helper-stall") return "helper_stall";
  return undefined;
}

/** What a hold asks: `C.questions` but binding, generation and time. */
export interface QuestionDraft {
  readonly reason: HoldReason;
  readonly kind: string;
  readonly anomalyId: string;
  readonly snapshotHash: string;
  readonly items: readonly string[];
  readonly counts: Readonly<Record<string, number>>;
  readonly options: readonly string[];
}

/** SERVICE-CONTROL-PROFILE-01: an Example is at most 80 Unicode scalars. */
const example = (s: string) => Array.from(s.trim()).slice(0, 80).join("");
const UNLINK_KIND: Readonly<Record<string, string>> = {
  deleted_in_apple: "unlink-deleted",
  moved_out: "unlink-moved",
  task_gone: "unlink-task-gone",
  out_of_filter: "unlink-out-of-filter",
};
/** The Restore a question's kind offers (the table above); the other kinds offer none. */
const RESTORE: Readonly<Record<string, readonly RestoreChoice[]>> = {
  "unlink-deleted": ["recreate"],
  import: ["suppress"],
  "status-apple-completed": ["prefer_lfcp_status"],
  "status-apple-reopened": ["prefer_lfcp_status"],
  "status-lfcp-completed": ["reopen"],
};
const isRestore = (c: string): c is RestoreChoice =>
  c === "prefer_lfcp_status" || c === "reopen" || c === "recreate" || c === "suppress";

const tally = (items: readonly AnomalyItem[], by: (i: AnomalyItem) => string) => {
  const out: Record<string, number> = {};
  for (const i of items) out[by(i)] = (out[by(i)] ?? 0) + 1;
  return out;
};
const one = (counts: Readonly<Record<string, number>>) => {
  const keys = Object.keys(counts);
  return keys.length === 1 ? keys[0] : undefined;
};
/**
 * The subtype of one status item by its whole transition (A§7.2, its basis and `before`),
 * undefined for any other change (a date only, a cancellation, …): Apple completed, or reopened,
 * a reminder whose Task was the other way; LFCP took a Task from todo to done.
 */
const statusKind = (i: AnomalyItem, snap: AnomalySnapshot): string | undefined => {
  const b = snap.bases[itemKey(i)] as
    | {
        pL?: { status?: { closed?: boolean } };
        pA?: { status?: { closed?: boolean } };
        shadow?: { status?: unknown };
      }
    | undefined;
  const lfcp = b?.pL?.status?.closed;
  const apple = b?.pA?.status?.closed;
  const now = b?.shadow?.status;
  if (i.direction === "to_lfcp") {
    if (apple === true && lfcp === false) return "status-apple-completed";
    if (apple === false && lfcp === true && (now === undefined || now === "done"))
      return "status-apple-reopened";
  }
  const was = (i.before as { status?: unknown } | undefined)?.status;
  if (i.direction === "to_apple" && was === "todo" && now === "done")
    return "status-lfcp-completed";
  return undefined;
};
/** The sides of a count drop, the LFCP side first: a Task gone also stops counting its reminder. */
const COUNT_SIDES = ["lfcp", "apple"] as const;

/** The kind of a guard's anomaly by the table above; its counts by cause or side. */
function guardKind(
  hold: Hold,
  snap: AnomalySnapshot,
): {
  readonly kind: string;
  readonly counts: Record<string, number>;
  /** The items the question is about (its examples); all when absent. */
  readonly about?: (i: AnomalyItem) => boolean;
} {
  const items = snap.items;
  const numbers = Object.fromEntries(
    Object.entries((hold.detail ?? {}) as Record<string, unknown>).filter(
      ([k, v]) => k !== "anomaly" && typeof v === "number" && Number.isInteger(v) && v >= 0,
    ),
  ) as Record<string, number>;
  switch (hold.reason) {
    case "guard_mass_unlink": {
      const byCause = tally(items, (i) => i.cause);
      const cause = one(byCause);
      const kind = (cause === undefined ? undefined : UNLINK_KIND[cause]) ?? "unlink-mixed";
      return { kind, counts: items.length > 0 ? byCause : { unlinks: numbers.unlinks ?? 0 } };
    }
    case "guard_mass_import":
      return { kind: "import", counts: { imports: items.length || (numbers.imports ?? 0) } };
    case "guard_mass_status": {
      const n = { statusChanges: items.length || (numbers.statusChanges ?? 0) };
      // One subtype for every item, else the generic question (dates, cancellations, mixtures).
      const kinds = new Set(items.map((i) => statusKind(i, snap)));
      const [kind] = kinds;
      return { kind: kinds.size === 1 && kind !== undefined ? kind : "status-mixed", counts: n };
    }
    case "guard_count_drop": {
      // The side that crossed the threshold, with the counts the pass measured (`<side>`,
      // `<side>Before`, Limits.admit's countDrop) — a side still down first; without them, the
      // side of the items.
      const counted = COUNT_SIDES.filter((s) => s in numbers && `${s}Before` in numbers);
      const crossed =
        counted.find((s) => (numbers[s] ?? 0) < (numbers[`${s}Before`] ?? 0)) ?? counted[0];
      const bySide = tally(items, (i) => i.direction);
      const side = crossed ?? one(bySide) ?? (bySide.lfcp ? "lfcp" : "apple");
      const counts =
        crossed === undefined
          ? { [side]: bySide[side] ?? 0 }
          : { [side]: numbers[side] ?? 0, [`${side}Before`]: numbers[`${side}Before`] ?? 0 };
      return { kind: `count-drop-${side}`, counts, about: (i) => i.direction === side };
    }
    default:
      return { kind: "backlog", counts: { backlog: items.length || (numbers.backlog ?? 0) } };
  }
}

/**
 * The question `hold` asks (the table above), undefined when it asks none. `title` names a Task
 * of the binding for the examples.
 */
export function questionOf(
  hold: Hold,
  title: (taskId: string) => string | undefined = () => undefined,
): QuestionDraft | undefined {
  if (hold.reason === "helper_unavailable" || hold.reason === "helper_stall") {
    // No snapshot: the hold itself, since it was set, is the anomaly.
    const anomalyId = `${hold.reason}:${hold.since}`;
    return {
      reason: hold.reason,
      kind: hold.reason.replace("_", "-"),
      anomalyId,
      snapshotHash: createHash("sha256").update(anomalyId).digest("hex"),
      items: [],
      counts: {},
      options: ["retry"],
    };
  }
  if (!hold.reason.startsWith("guard_")) return undefined;
  const snap = anomalyOf(hold.detail);
  if (snap === undefined) return undefined;
  const { kind, counts, about } = guardKind(hold, snap);
  const restore = (RESTORE[kind] ?? []).filter((c) => !("refused" in inverseOf(snap, c)));
  const items: string[] = [];
  for (const i of snap.items) {
    if (items.length === 5) break;
    if (about !== undefined && !about(i)) continue;
    const t = (i.taskId === undefined ? undefined : title(i.taskId)) ?? titleOf(i.after);
    if (t !== undefined && example(t) !== "") items.push(example(t));
  }
  return {
    reason: hold.reason,
    kind,
    anomalyId: snap.anomalyId,
    snapshotHash: snap.effectSetHash,
    items,
    counts,
    options: ["accept", ...restore],
  };
}

const titleOf = (after: unknown): string | undefined => {
  const t = (after as { title?: unknown } | null | undefined)?.title;
  return typeof t === "string" ? t : undefined;
};

/** A§7.2: the Apple side of a count drop is confirmed by 3 rechecks or after 30 minutes. */
const CONFIRM_APPLE_MS = 30 * 60_000;

/** The holds of the bridge database as questions, and the one way their answers are carried out. */
export class Questions {
  constructor(
    private readonly db: BridgeDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  /** The questions the holds of `binding` ask now. */
  of(binding: string): QuestionDraft[] {
    return this.held(binding, (h) => this.#confirmed(h));
  }

  /**
   * The questions of every hold of `binding` standing, confirmed or not: a count drop waiting for
   * its recheck (after a wake) is still held — a question already asked of it stays open.
   */
  held(binding: string, only: (h: Hold) => boolean = () => true): QuestionDraft[] {
    const title = this.db.prepare(
      "SELECT rem_title_snapshot AS t FROM links WHERE binding_id = ? AND task_id = ?",
    );
    const titleOf = (taskId: string) =>
      (title.get(binding, taskId) as { t: string | null } | undefined)?.t ?? undefined;
    return new Holds(this.db, this.now)
      .of(binding)
      .filter(only)
      .map((h) => questionOf(h, titleOf))
      .filter((q) => q !== undefined);
  }

  /**
   * A§7.2: a count drop is asked only after its confirmation reads — at least one recheck (the
   * LFCP side's on a live, rebuilt view, see ReconcileLinks), and on the Apple side 3 rechecks or
   * 30 minutes; a wake after the drop wants a recheck after the wake.
   */
  #confirmed(h: Hold): boolean {
    if (h.reason !== "guard_count_drop") return true;
    const d = (h.detail ?? {}) as Record<string, unknown>;
    const rechecks = typeof d.rechecks === "number" ? d.rechecks : 0;
    if (rechecks < 1) return false;
    const checkedAt = typeof d.checkedAt === "string" ? Date.parse(d.checkedAt) : Number.NaN;
    const wake = (
      this.db.prepare("SELECT value FROM meta WHERE key = 'last_wake_at'").get() as
        | { value: string }
        | undefined
    )?.value;
    const since = Date.parse(h.since);
    if (wake !== undefined && Date.parse(wake) > since && !(checkedAt > Date.parse(wake)))
      return false;
    // The rules of the side the question is about (A§7.2): the side still affected.
    const lfcp = questionOf(h)?.kind === "count-drop-lfcp";
    return lfcp || rechecks >= 3 || this.now() - since >= CONFIRM_APPLE_MS;
  }

  /**
   * The question of `binding` that asks about `anomalyId` as `kind`, while its hold stands —
   * confirmed or not: a question already asked stays answerable while a count drop waits for its
   * recheck, but not once its rechecks moved the drop to the other side (another kind) or
   * changed its set (another `snapshotHash`, when given).
   */
  asking(
    binding: string,
    anomalyId: string,
    kind: string,
    snapshotHash?: string,
  ): QuestionDraft | undefined {
    return this.held(binding).find(
      (q) =>
        q.anomalyId === anomalyId &&
        q.kind === kind &&
        (snapshotHash === undefined || q.snapshotHash === snapshotHash),
    );
  }

  /**
   * Whether an answer outside `C` ended the anomaly (`resume --accept`, a support CLI): an
   * acceptance or an authorization of it.
   */
  answeredElsewhere(anomalyId: string): boolean {
    const q = (t: string) =>
      this.db.prepare(`SELECT 1 FROM ${t} WHERE anomaly_id = ? LIMIT 1`).get(anomalyId) !==
      undefined;
    return q("acceptances") || q("authorizations");
  }

  /**
   * How the acceptance or authorization an answer made ended (A§7.1): `pending` while a pass has
   * not looked, else its outcome — `incomplete`, a Restore that left an item unrestored;
   * `undefined` when the answer made none.
   */
  settled(
    answerId: string,
  ): "pending" | "consumed" | "vanished" | "changed" | "incomplete" | undefined {
    const rows = ["acceptances", "authorizations"].flatMap(
      (t) =>
        this.db.prepare(`SELECT state, outcome FROM ${t} WHERE answer_id = ?`).all(answerId) as {
          state: string;
          outcome: string | null;
        }[],
    );
    if (rows.length === 0) return undefined;
    // A Restore waits for its decision too: its replacement reminders or status writes (A§7.2).
    const deciding =
      this.db
        .prepare("SELECT 1 FROM decisions WHERE answer_id = ? AND state = 'pending' LIMIT 1")
        .get(answerId) !== undefined;
    if (deciding || rows.some((r) => r.state === "pending")) return "pending";
    // A Restore whose write a later change of the person's superseded is incomplete (A§7.2).
    const unrestored =
      this.db
        .prepare(
          `SELECT 1 FROM decisions d JOIN decision_items i ON i.decision_id = d.id
            WHERE d.answer_id = ? AND i.state = 'changed' LIMIT 1`,
        )
        .get(answerId) !== undefined;
    if (unrestored) return "incomplete";
    if (rows.some((r) => r.outcome === "changed")) return "changed";
    return rows.every((r) => r.outcome === "vanished") ? "vanished" : "consumed";
  }

  /**
   * The handler of answers; `asked` gives the question an answer names (its anomaly and kind).
   * The answer from the menu takes the same handler through the same control_exec admission.
   */
  handler(
    asked: (
      qid: string,
    ) =>
      | { readonly anomalyId: string; readonly kind: string; readonly snapshotHash?: string }
      | undefined,
  ): OpHandler {
    const target = (entry: object, binding: string | undefined) => {
      const qid = (entry as { readonly qid?: unknown }).qid;
      const q = typeof qid === "string" ? asked(qid) : undefined;
      return q === undefined || binding === undefined
        ? undefined
        : this.asking(binding, q.anomalyId, q.kind, q.snapshotHash);
    };
    return {
      check: (entry, binding) => {
        const q = target(entry, binding);
        if (q === undefined) return { state: "rejected", code: "snapshot_changed" };
        return q.options.includes((entry as ServiceControlAnswer).choice)
          ? undefined
          : { state: "rejected", code: "not_permitted" };
      },
      plan: (entry, binding, answerId) => {
        const q = target(entry, binding);
        if (q === undefined || binding === undefined) return [];
        const choice = (entry as ServiceControlAnswer).choice;
        const holds = new Holds(this.db, this.now);
        const o = { answerId };
        if (isRestore(choice)) {
          const r = holds.restore(binding, q.reason, choice, o);
          if ("refused" in r) throw new Error(`restore refused: ${r.refused}`);
          return [r.decision.id, ...(r.authorization === undefined ? [] : [r.authorization.id])];
        }
        // accept, retry: the hold lifts; a guard's anomaly becomes a pending acceptance.
        holds.accept(binding, q.reason, o);
        return [];
      },
      // Final only once its effects are: the pass consuming the acceptance or authorization, a
      // Restore's decision done (A§3.4, SERVICE-CONTROL-PROFILE-01 §10).
      run: async ({ row }) => {
        const ended = this.settled(row.id);
        if (ended === "pending") return { wait: true };
        return ended === undefined || ended === "consumed"
          ? { state: "applied" }
          : { state: "failed", code: "snapshot_changed" };
      },
    };
  }
}
