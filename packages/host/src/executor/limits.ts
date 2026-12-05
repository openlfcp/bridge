// Limits (A§8, E16; D-010 §7.2): a binding that is about to do far more
// than a person would stops with a hold before anything of its pass is
// prepared. A sliding window of 1 h counts what was prepared in it (prepared
// and executed alike) and the link transitions journaled in it, plus what the
// pass plans.
//
// | guard                                   | threshold                                             | hold              |
// |-----------------------------------------|-------------------------------------------------------|-------------------|
// | unlinks + out_of_filter + task_gone     | > max(3, 10 % of the links); in strict (24 h after    | guard_mass_unlink |
// |                                         | approve, bindings.strict_until) > 1                   |                   |
// | new Tasks from Apple                    | > 10 an hour, in strict too (E16; was > 3)            | guard_mass_import |
// | status changes                          | > 50 % of the links in one pass, with ≥ 6 links       | guard_mass_status |
// | count drop                              | `linked` on either side fell > 50 %, from ≥ 5         | guard_count_drop  |
// | backlog                                 | > 200 open intents                                    | guard_backlog     |
// | new reminders (to_apple create)         | not limited (as 0.5)                                  | —                 |
//
// A hold keeps the snapshot of the anomaly it held (A§7.1); a person's
// answer makes it a pending acceptance, checked at every admission — before
// the early "no guard, ok" — against the current set of its reason
// (acceptances.ts): vanished, consumed (in the transaction that prepares the
// pass: the caller's) or changed (held again whatever the threshold). The
// authorization of a Restore answer (its exact inverse set, authorizations.ts)
// is checked the same way against the guard that counts its effects.
//
// For a person: "Usually this means the filter got narrower or the list
// became unavailable, not that you deleted N tasks." Lifted by
// `resume --accept <hold>`. The bridge deletes no Task and no reminder in MVP.

import {
  type AcceptanceOutcome,
  Acceptances,
  type AnomalyItem,
  type AnomalySnapshot,
  compare,
  itemKey,
  snapshot,
} from "../db/acceptances.js";
import { Authorizations, compareInverse } from "../db/authorizations.js";
import type { BridgeDatabase } from "../db/database.js";
import { anomalyOf, type HoldReason, Holds } from "../db/holds.js";
import { Journal } from "../db/journal.js";
import type { NewIntent } from "./intents.js";

export interface LimitConfig {
  readonly windowMs: number;
  /** Unlinks: at most max(unlinksMin, unlinksShare × links); in strict at most unlinksStrict. */
  readonly unlinksMin: number;
  readonly unlinksShare: number;
  readonly unlinksStrict: number;
  /** New Tasks from Apple in the window; in strict (E16: the same as outside it). */
  readonly imports: number;
  readonly importsStrict: number;
  /** Status changes of one pass: at most statusShare × links, checked from statusMinLinks links. */
  readonly statusShare: number;
  readonly statusMinLinks: number;
  /** linked count falling by more than this share… */
  readonly countDropShare: number;
  /** …from at least this many. */
  readonly countDropMin: number;
  /** Open intents at once. */
  readonly backlog: number;
}

/** A§8 (E16). */
export const LIMITS: LimitConfig = Object.freeze({
  windowMs: 60 * 60_000,
  unlinksMin: 3,
  unlinksShare: 0.1,
  unlinksStrict: 1,
  imports: 10,
  importsStrict: 10,
  statusShare: 0.5,
  statusMinLinks: 6,
  countDropShare: 0.5,
  countDropMin: 5,
  backlog: 200,
});

/** The link transitions that count as unlinks (journal keys, PR 12 writes them). */
export const UNLINK_KEYS = Object.freeze(["link.unlinked", "link.out_of_filter", "link.task_gone"]);

/** A planned transition out of `linked`, the item of a guard_mass_unlink anomaly. */
export interface PlannedUnlink {
  readonly taskId: string;
  readonly cause: "deleted_in_apple" | "moved_out" | "task_gone" | "out_of_filter";
  readonly externalId?: string;
}

/** What a pass plans for one binding, before anything is prepared. */
export interface PlannedWork {
  readonly intents: readonly NewIntent[];
  /**
   * Planned transitions to unlinked, out_of_filter or task_gone: each one (the items of the
   * anomaly), or only their number (a dry run; held as an `opaque` anomaly).
   */
  readonly unlinks: number | readonly PlannedUnlink[];
  /** New Tasks from Apple the pass would make, beyond its intents (a dry-run's count, §6.2). */
  readonly imports?: number;
  /**
   * The links `linked` now that this pass no longer counts on each side (Task gone, out of the
   * filter, unreadable; the reminder missing): what a guard_count_drop holds. Without it the
   * count drop is `opaque`.
   */
  readonly uncounted?: { readonly apple: readonly string[]; readonly lfcp: readonly string[] };
  /**
   * The sides whose `linked` count fell past the threshold this pass, with their counts
   * (`apple`/`appleBefore`, `lfcp`/`lfcpBefore`): guard_count_drop's hold keeps them, its question
   * names the side that crossed (A§7.2).
   */
  readonly countDrop?: Readonly<Record<string, number>>;
  /**
   * Whether the reads this plan came from were complete (the list's snapshot and every find
   * complete, LFCP live and rebuilt, nothing waiting); true when absent. An anomaly missing from an
   * incomplete plan is not seen, not gone (A§7.2): no answer ends `vanished`, no hold is lifted.
   */
  readonly complete?: boolean;
}

export type Admission =
  /**
   * accepted: the reasons whose pending acceptance this pass consumes (their pass's work is the new
   * baseline: its unlinks are journaled as accepted, its imports move the window).
   */
  | { readonly ok: true; readonly accepted?: readonly HoldReason[] }
  | {
      readonly ok: false;
      readonly holds: readonly HoldReason[];
      readonly counts: Readonly<Record<string, number>>;
    };

/** A pending answer: an acceptance or a Restore's authorization, by the same table (A§7.1). */
interface Answer {
  readonly kind: "acceptance" | "authorization";
  readonly id: string;
  readonly reason: HoldReason;
  readonly anomalyId: string;
  readonly compare: (current: AnomalySnapshot, present: boolean) => AcceptanceOutcome;
  readonly end: (outcome: AcceptanceOutcome) => boolean;
}

const STATUS_FIELDS = new Set(["status", "completed", "completion_date"]);
const isStatus = (fields: readonly string[]) => fields.some((f) => STATUS_FIELDS.has(f));
const isImport = (i: { readonly direction: string; readonly kind: string }) =>
  i.direction === "to_lfcp" && i.kind === "create_task";

export class Limits {
  constructor(
    private readonly db: BridgeDatabase,
    private readonly config: LimitConfig = LIMITS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Whether the binding is in its strict window (24 h after approve, `strict_until`). */
  strict(bindingId: string): boolean {
    const r = this.db.prepare("SELECT strict_until FROM bindings WHERE id = ?").get(bindingId) as
      | { strict_until: string | null }
      | undefined;
    return r?.strict_until != null && Date.parse(r.strict_until) > this.now();
  }

  /**
   * Whether `planned` may be prepared for `bindingId`; when not, the holds
   * are set (and journaled) and nothing of the pass is to be prepared.
   */
  admit(
    bindingId: string,
    planned: PlannedWork,
    /** Guards found outside the limits for this pass (the dry run's guard_count_drop). */
    extra: readonly HoldReason[] = [],
  ): Admission {
    const m = this.#measure(bindingId, planned);
    const fired = [...new Set([...m.holds, ...extra])];
    const acceptances = new Acceptances(this.db, this.now);
    const authorizations = new Authorizations(this.db, this.now);
    // The answers waiting: acceptances and the authorizations of Restore answers (A§7.1), one table.
    const pending: Answer[] = [
      ...acceptances.pending(bindingId).map((a) => ({
        kind: "acceptance" as const,
        id: a.id,
        reason: a.reason,
        anomalyId: a.anomalyId,
        compare: (cur: AnomalySnapshot, present: boolean) => compare(a, cur, present),
        end: (o: AcceptanceOutcome) => acceptances.end(a.id, o),
      })),
      ...authorizations.pending(bindingId).map((a) => ({
        kind: "authorization" as const,
        id: a.id,
        reason: a.reason,
        anomalyId: a.anomalyId,
        compare: (cur: AnomalySnapshot, present: boolean) => compareInverse(a, cur, present),
        end: (o: AcceptanceOutcome) => authorizations.end(a.id, o),
      })),
    ];
    // Without an answer waiting, as 0.5: no guard, ok.
    if (fired.length === 0 && pending.length === 0) return { ok: true };

    // Every pending answer against the current set of its reason (A§7.1), even below the
    // threshold: vanished and changed end here; consumed ones end only if the pass is admitted.
    const current = new Map<HoldReason, AnomalySnapshot>();
    const now = (reason: HoldReason) => {
      const known = current.get(reason);
      if (known !== undefined) return known;
      const snap = this.#snapshot(bindingId, reason, planned);
      current.set(reason, snap);
      return snap;
    };
    const consumed: Answer[] = [];
    const changed = new Set<HoldReason>();
    const journal = new Journal(this.db, this.now);
    for (const p of pending) {
      const outcome = p.compare(now(p.reason), fired.includes(p.reason));
      // Gone from an incomplete read: the answer waits for a complete one (A§7.2).
      if (outcome === "vanished" && planned.complete === false) continue;
      if (outcome === "consumed") {
        consumed.push(p);
        continue;
      }
      p.end(outcome);
      journal.append(outcome === "changed" ? "warn" : "info", `${p.kind}.${outcome}`, {
        bindingId,
        params: { reason: p.reason, anomalyId: p.anomalyId },
      });
      if (outcome === "changed") changed.add(p.reason);
    }
    // The pass goes through only when every guard it fires is covered by a consumed answer; a
    // changed anomaly is held again whatever the threshold (conservative).
    const covered = new Set(consumed.map((c) => c.reason));
    const holds = [...new Set([...fired.filter((r) => !covered.has(r)), ...changed])];
    if (holds.length > 0) {
      this.#hold(bindingId, holds, m.counts, now, planned.countDrop);
      return { ok: false, holds, counts: m.counts };
    }
    // Consumed: in the caller's transaction, with the preparation of the pass (a crash before its
    // commit leaves the answer pending; a consumed one is never repeated).
    const at = new Date(this.now()).toISOString();
    const h = new Holds(this.db, this.now);
    for (const c of consumed) {
      c.end("consumed");
      h.markAccepted(bindingId, c.reason, at);
      journal.append("info", `${c.kind}.consumed`, {
        bindingId,
        params: { reason: c.reason, anomalyId: c.anomalyId },
      });
    }
    return covered.size === 0 ? { ok: true } : { ok: true, accepted: [...covered] };
  }

  /**
   * "Resolved by itself" (A§7.2): a guard's hold, not answered, whose anomaly is gone — its
   * reason's current set in `planned` is empty and its guard no longer fires — is lifted
   * (journaled `hold.vanished`); its question is then superseded `vanished`. Only a `set`
   * snapshot can be seen gone: an opaque one waits for its answer. The lifted reasons.
   */
  vanished(
    bindingId: string,
    planned: PlannedWork,
    extra: readonly HoldReason[] = [],
  ): HoldReason[] {
    if (planned.complete === false) return [];
    const fired = new Set([...this.#measure(bindingId, planned).holds, ...extra]);
    const h = new Holds(this.db, this.now);
    const journal = new Journal(this.db, this.now);
    const out: HoldReason[] = [];
    for (const hold of h.of(bindingId)) {
      const snap = anomalyOf(hold.detail);
      if (!hold.reason.startsWith("guard_") || fired.has(hold.reason) || snap?.kind !== "set")
        continue;
      const cur = this.#snapshot(bindingId, hold.reason, planned);
      if (cur.kind !== "set" || cur.items.length > 0 || !h.lift(bindingId, hold.reason)) continue;
      out.push(hold.reason);
      journal.append("info", "hold.vanished", {
        bindingId,
        params: { reason: hold.reason, anomalyId: snap.anomalyId },
      });
    }
    return out;
  }

  /** What admit would answer, setting nothing: a dry-run shows the guards that would stop it. */
  check(bindingId: string, planned: PlannedWork): Admission {
    const m = this.#measure(bindingId, planned);
    return m.holds.length === 0 ? { ok: true } : { ok: false, holds: m.holds, counts: m.counts };
  }

  /** The measures of A§8 and the guards they fire. */
  #measure(
    bindingId: string,
    planned: PlannedWork,
  ): { readonly holds: HoldReason[]; readonly counts: Readonly<Record<string, number>> } {
    const c = this.config;
    const since = new Date(this.now() - c.windowMs).toISOString();
    const strict = this.strict(bindingId);
    const one = (sql: string, ...args: unknown[]) =>
      (this.db.prepare(sql).get(...args) as { n: number }).n;
    const links = one(
      "SELECT count(*) AS n FROM links WHERE binding_id = ? AND state = 'linked'",
      bindingId,
    );
    // After an accepted anomaly the window starts at its baseline (resume --accept, §7.5).
    const h = new Holds(this.db, this.now);
    const after = (reason: HoldReason) => {
      const a = h.acceptedAt(bindingId, reason);
      return a !== undefined && a > since ? a : since;
    };
    const imported = one(
      "SELECT count(*) AS n FROM intents WHERE binding_id = ? AND direction = 'to_lfcp' AND kind = 'create_task' AND created_at > ?",
      bindingId,
      after("guard_mass_import"),
    );
    const open = one(
      "SELECT count(*) AS n FROM intents WHERE binding_id = ? AND state IN ('prepared','effecting','applied')",
      bindingId,
    );
    const unlinked = one(
      `SELECT count(*) AS n FROM journal WHERE binding_id = ? AND ts > ?
         AND key IN (${UNLINK_KEYS.map(() => "?").join(", ")})
         AND coalesce(json_extract(params_json, '$.accepted'), 0) = 0`,
      bindingId,
      after("guard_mass_unlink"),
      ...UNLINK_KEYS,
    );
    const counts = {
      links,
      unlinks:
        unlinked + (typeof planned.unlinks === "number" ? planned.unlinks : planned.unlinks.length),
      imports: imported + planned.intents.filter(isImport).length + (planned.imports ?? 0),
      statusChanges: planned.intents.filter((i) => isStatus(i.fields)).length,
      backlog: open + planned.intents.length,
      strict: strict ? 1 : 0,
    };
    const holds: HoldReason[] = [];
    const unlinkLimit = strict ? c.unlinksStrict : Math.max(c.unlinksMin, c.unlinksShare * links);
    if (counts.unlinks > unlinkLimit) holds.push("guard_mass_unlink");
    if (counts.imports > (strict ? c.importsStrict : c.imports)) holds.push("guard_mass_import");
    if (links >= c.statusMinLinks && counts.statusChanges > c.statusShare * links)
      holds.push("guard_mass_status");
    if (counts.backlog > c.backlog) holds.push("guard_backlog");
    return { holds, counts };
  }

  /** What `reason` holds in `planned` now (a count drop's confirming read, Holds.recheck). */
  anomaly(bindingId: string, reason: HoldReason, planned: PlannedWork): AnomalySnapshot {
    return this.#snapshot(bindingId, reason, planned);
  }

  /** What `reason` holds in `planned` now: its items (A§7.1), or `opaque` when the plan gives none. */
  #snapshot(bindingId: string, reason: HoldReason, planned: PlannedWork): AnomalySnapshot {
    const items: AnomalyItem[] = [];
    const bases: Record<string, unknown> = {};
    const intent = (i: NewIntent, field: string, cause: string, before?: unknown) => {
      const item: AnomalyItem = {
        taskId: i.taskId,
        field,
        direction: i.direction,
        cause,
        ...(before === undefined ? {} : { before }),
        after: i.payload,
      };
      items.push(item);
      bases[itemKey(item)] = i.basis;
    };
    switch (reason) {
      case "guard_mass_unlink":
        // Only a number: nothing to compare, unless it is none.
        if (typeof planned.unlinks === "number") {
          if (planned.unlinks > 0) return snapshot(bindingId, reason, "opaque");
          break;
        }
        for (const u of planned.unlinks)
          items.push({
            taskId: u.taskId,
            ...(u.externalId === undefined ? {} : { externalId: u.externalId }),
            field: "link",
            // Where it happened: the reminder (Apple) or the Task (LFCP).
            direction: u.cause === "deleted_in_apple" || u.cause === "moved_out" ? "apple" : "lfcp",
            cause: u.cause,
            before: "linked",
          });
        break;
      case "guard_mass_import":
        for (const i of planned.intents) if (isImport(i)) intent(i, "task", "import");
        break;
      case "guard_mass_status": {
        // Before: the exact LFCP status the bridge last agreed on (the base's shadow), the proof of
        // a todo → done that "Reopen the tasks for everyone" needs (A§7.2).
        const prior = this.db.prepare(
          "SELECT lfcp_shadow_json FROM bases WHERE binding_id = ? AND task_id = ? AND field = 'status'",
        );
        for (const i of planned.intents)
          if (isStatus(i.fields)) {
            const r = prior.get(bindingId, i.taskId) as
              | { lfcp_shadow_json: string | null }
              | undefined;
            const was =
              r?.lfcp_shadow_json == null ? undefined : (JSON.parse(r.lfcp_shadow_json) as unknown);
            const field = i.fields.filter((f) => STATUS_FIELDS.has(f)).join(",");
            intent(i, field, "status", was === undefined ? undefined : { status: was });
          }
        break;
      }
      case "guard_backlog": {
        // What waits: the open intents (one per Task and direction) and this plan's.
        const open = this.db
          .prepare(
            "SELECT id, task_id, direction, basis_json FROM intents WHERE binding_id = ? AND state IN ('prepared','effecting','applied') ORDER BY id",
          )
          .all(bindingId) as {
          id: string;
          task_id: string;
          direction: string;
          basis_json: string;
        }[];
        for (const o of open) {
          const item: AnomalyItem = {
            taskId: o.task_id,
            field: "open",
            direction: o.direction,
            cause: "backlog",
            rev: o.id,
          };
          items.push(item);
          bases[itemKey(item)] = JSON.parse(o.basis_json) as unknown;
        }
        for (const i of planned.intents) intent(i, `plan:${i.kind}`, "backlog");
        break;
      }
      case "guard_count_drop": {
        // The links each side stopped counting (A§8: `linked` of the side, previous → this pass).
        if (planned.uncounted === undefined) return snapshot(bindingId, reason, "opaque");
        for (const side of ["apple", "lfcp"] as const)
          for (const taskId of [...planned.uncounted[side]].sort())
            items.push({
              taskId,
              field: "linked",
              direction: side,
              cause: "count_drop",
              before: "linked",
            });
        break;
      }
      default:
        return snapshot(bindingId, reason, "opaque");
    }
    return snapshot(bindingId, reason, "set", items, bases);
  }

  /**
   * The count of `linked` on one side, from the previous pass to this one
   * (guard_count_drop): a fall by more than countDropShare from at least
   * countDropMin sets the hold. True when it did.
   */
  countDrop(bindingId: string, side: "apple" | "lfcp", previous: number, current: number): boolean {
    if (!this.wouldDrop(previous, current)) return false;
    this.#hold(
      bindingId,
      ["guard_count_drop"],
      { [side]: current, [`${side}Before`]: previous },
      // Only the counts: nothing to compare (the pass's own count drop comes through admit).
      (reason) => snapshot(bindingId, reason, "opaque"),
    );
    return true;
  }

  /** Whether a fall from `previous` to `current` is a count drop (no hold set). */
  wouldDrop(previous: number, current: number): boolean {
    return (
      previous >= this.config.countDropMin && current < previous * (1 - this.config.countDropShare)
    );
  }

  /** Sets the holds, each with the snapshot of its anomaly (what an answer accepts). */
  #hold(
    bindingId: string,
    holds: readonly HoldReason[],
    counts: Readonly<Record<string, number>>,
    anomaly: (reason: HoldReason) => AnomalySnapshot,
    countDrop: Readonly<Record<string, number>> = {},
  ) {
    const h = new Holds(this.db, this.now);
    for (const reason of holds)
      h.set(bindingId, reason, {
        ...counts,
        ...(reason === "guard_count_drop" ? countDrop : {}),
        anomaly: anomaly(reason),
      });
    new Journal(this.db, this.now).append("error", "guard.limit", {
      bindingId,
      params: { holds: holds.join(", "), ...counts },
    });
  }
}
