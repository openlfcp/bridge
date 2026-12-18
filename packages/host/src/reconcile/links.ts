// Link transitions of a pass (D-010 §6.1–§6.4, B4, B11; PR 12). The plan
// says what changed; this applies it to `links` (and `bases`), after the
// unlink limit (§7.2, r2). Nothing is ever deleted or written in Apple or
// LFCP here: a reminder that leaves synchronization stays with the person,
// with its personal data — the link becomes a tombstone that keeps it out
// of imports and matching.
//
// | transition     | here                                                                     |
// |----------------|--------------------------------------------------------------------------|
// | task_gone      | link → task_gone (Task deleted in LFCP; lfcp_live in the plan)           |
// | out_of_filter  | link → out_of_filter (reassigned, no due …; temporary — B11, not B4)     |
// | apple_missing  | global find (url, externalId, all lists): in another list →              |
// |                | unlinked(moved_out); none, complete → unlinked(deleted_in_apple);        |
// |                | incomplete → wait (B4: decided only on a complete find)                  |
// | return_find    | back in the filter, nothing in the list: the same global find first      |
// |                | (R2-9 (3)): in another list → unlinked(moved_out); none, complete → the  |
// |                | link goes and the next pass makes a new projection; incomplete → wait    |
// | relink         | back in the filter, its reminder found: linked again; the bases go, so   |
// |                | the next pass agrees as on a first link (LFCP wins, status by the table) |
// | link_orphan    | an orphan reminder of ours: linked, as a first link                     |
// | quarantine     | link → quarantine (ambiguous): a person decides                          |
// | ignore_copies  | completed recurring copies → the link's ignored ids                      |
// | status_lock    | a recurrence on the reminder: status and due read-only both ways (§6.4)  |
// | status_unlock  | recurrence gone: unlocked; status and due bases go (re-agreed)           |
//
// unlinked (moved_out, deleted_in_apple) is the person's decision (B4): the
// Task does not come back to this list until `relink` (after MVP), whatever
// the filter says. out_of_filter and task_gone are temporary: a return
// relinks the same reminder when it can be found unambiguously.

import type { AppleItem, ListRef, RemindersTransport } from "@openlfcp/bridge-reminders";
import { type Plan, type Transition, taskLink } from "@openlfcp/bridge-reminders/adapter";
import { Authorizations } from "../db/authorizations.js";
import type { BridgeDatabase } from "../db/database.js";
import { anomalyOf, type HoldReason, Holds } from "../db/holds.js";
import { Journal } from "../db/journal.js";
import type { Executor } from "../executor/executor.js";
import type { Intent } from "../executor/intents.js";
import { Limits, type PlannedUnlink } from "../executor/limits.js";

export type LinkOutcome = {
  readonly taskId: string;
  readonly transition: Transition["kind"];
  /** What became of the link: its new state, "removed" (re-projection), or "waiting". */
  readonly result: string;
};

export type LinkApplyResult =
  | {
      readonly kind: "applied";
      readonly outcomes: readonly LinkOutcome[];
      /** The pass's intents, prepared after the whole pass was admitted (with `executor`). */
      readonly prepared: readonly Intent[];
    }
  /** The unlink limit (or another guard) stopped the pass: nothing applied, holds set. */
  | { readonly kind: "held"; readonly holds: readonly HoldReason[] };

interface LinkRow {
  rem_url: string | null;
  rem_external_id: string | null;
  rem_id_cache: string | null;
  ignored_external_ids_json: string;
}

type Located =
  | { readonly kind: "present"; readonly item: AppleItem }
  | { readonly kind: "elsewhere"; readonly item: AppleItem }
  | { readonly kind: "absent" }
  /** More than one reminder answers the link: a person decides (§5.4, B11). */
  | { readonly kind: "ambiguous" }
  | { readonly kind: "unknown" };

export interface LinkApplierOptions {
  readonly db: BridgeDatabase;
  readonly transport: RemindersTransport;
  readonly now?: () => number;
}

export class LinkApplier {
  readonly #o: LinkApplierOptions;
  readonly #now: () => number;
  readonly #journal: Journal;

  constructor(o: LinkApplierOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
    this.#journal = new Journal(o.db, this.#now);
  }

  /**
   * Applies a pass of `bindingId` (review PR 12 #15, #16): the global finds are resolved first,
   * without changing anything; then the whole pass — its intents, the unlinks it will really make
   * (return_find's moved_out included), the dry run's count drop, matching's holds — is checked
   * once, on the state before any change. If anything stops it, nothing is applied and nothing
   * prepared (until `resume --accept`). Else the link transitions are applied, then, with
   * `executor`, the intents prepared (their limits already checked).
   */
  async apply(
    bindingId: string,
    plan: Plan,
    o: {
      readonly executor?: Executor;
      readonly guards?: readonly string[];
      /** The sides of guard_count_drop and their counts (Pass.plan's countDrop). */
      readonly countDrop?: Readonly<Record<string, number>>;
      /** The run of this pass's plan: an accepted count drop makes it the new baseline (#32). */
      readonly runId?: string;
      /** Whether the pass read the list's snapshot complete and LFCP live (true when absent). */
      readonly complete?: boolean;
    } = {},
  ): Promise<LinkApplyResult> {
    const db = this.#o.db;
    const b = db
      .prepare("SELECT resource_id, target_ref FROM bindings WHERE id = ?")
      .get(bindingId) as { resource_id: string; target_ref: string | null } | undefined;
    if (b === undefined) throw new Error(`no binding ${bindingId}`);
    const holds = new Holds(db, this.#now);
    // The holds matching found (§5.4): import_ambiguous (R2-9 (4)) stops imports — matching
    // already left them out —, foreign_bridge (§6.5) stops the binding.
    for (const h of plan.holds)
      if (holds.set(bindingId, h, { seen: new Date(this.#now()).toISOString() }))
        this.#journal.append("warn", `hold.${h}`, { bindingId });
    // A hold already set and not accepted (`resume --accept`) stops the whole pass, even when this
    // plan alone would pass (review PR 12 #19): the anomaly is the person's to accept, not the
    // next pass's to outgrow. import_ambiguous only stops imports — matching left them out already.
    // Only guards' holds with a `set` snapshot can see their anomaly gone (A§7.2 "Resolved by
    // itself", below); any other stops the pass here, before the global finds.
    const standing = holds.of(bindingId).filter((h) => h.reason !== "import_ambiguous");
    // A held count drop this pass measures again is confirmed once more only on full reads (below,
    // after the global finds); its question waits for the rechecks of A§7.2 (Questions.of).
    const recheckDrop =
      standing.some((h) => h.reason === "guard_count_drop") &&
      o.guards?.includes("guard_count_drop") === true &&
      plan.waiting.length === 0;
    const opaque = standing.some(
      (h) => !h.reason.startsWith("guard_") || anomalyOf(h.detail)?.kind !== "set",
    );
    if (opaque && !recheckDrop) return { kind: "held", holds: standing.map((h) => h.reason) };

    // 1. Global finds, nothing changed yet.
    const located = new Map<string, Located>();
    for (const t of plan.transitions) {
      if (t.kind !== "apple_missing" && t.kind !== "return_find") continue;
      const link = this.#link(bindingId, t.taskId);
      if (link !== undefined) located.set(t.taskId, await this.#locate(link, t.taskId, b));
    }
    // 2. The whole pass against the limits, on the state before any change.
    const unlinks: PlannedUnlink[] = [];
    for (const t of plan.transitions) {
      const externalId = () => {
        const e = this.#link(bindingId, t.taskId)?.rem_external_id;
        return e == null ? {} : { externalId: e };
      };
      if (t.kind === "task_gone" || t.kind === "out_of_filter")
        unlinks.push({ taskId: t.taskId, cause: t.kind, ...externalId() });
      const where = located.get(t.taskId);
      if (where?.kind === "elsewhere")
        unlinks.push({ taskId: t.taskId, cause: "moved_out", ...externalId() });
      else if (t.kind === "apple_missing" && where?.kind === "absent")
        unlinks.push({ taskId: t.taskId, cause: "deleted_in_apple", ...externalId() });
    }
    // What guard_count_drop holds: the links `linked` now that this plan no longer counts, per side
    // (as the plan counts linkedLfcp / linkedApple).
    const linkedNow = new Set(
      (
        db
          .prepare("SELECT task_id FROM links WHERE binding_id = ? AND state = 'linked'")
          .all(bindingId) as { task_id: string }[]
      ).map((r) => r.task_id),
    );
    const lfcpGone = new Set<string>();
    const appleGone = new Set<string>();
    for (const t of plan.transitions)
      if (t.kind === "task_gone" || t.kind === "out_of_filter" || t.kind === "quarantine")
        lfcpGone.add(t.taskId);
      else if (t.kind === "apple_missing") appleGone.add(t.taskId);
    for (const w of plan.waiting)
      if (w.waiting === "apple_incomplete") appleGone.add(w.taskId);
      else lfcpGone.add(w.taskId);
    for (const id of lfcpGone) appleGone.add(id);
    const uncounted = {
      apple: [...appleGone].filter((id) => linkedNow.has(id)),
      lfcp: [...lfcpGone].filter((id) => linkedNow.has(id)),
    };
    const extra: HoldReason[] = o.guards?.includes("guard_count_drop") ? ["guard_count_drop"] : [];
    // Only a complete read can show an anomaly gone (A§7.2): a reminder or a Task this pass could
    // not see (an incomplete list or find, LFCP not live or not rebuilt, unreadable) is left out of
    // the plan's sets, not gone — a hold and its question stay, an answer stays pending.
    const complete =
      o.complete !== false &&
      plan.waiting.length === 0 &&
      ![...located.values()].some((l) => l.kind === "unknown");
    // The confirmation of a held count drop: the list complete, LFCP live and rebuilt, every
    // global find complete (A§7.2).
    const planned = {
      intents: plan.intents,
      unlinks,
      uncounted,
      complete,
      ...(o.countDrop === undefined ? {} : { countDrop: o.countDrop }),
    };
    // Each confirming read also re-measures what the drop holds: the question and its acceptance
    // list the links still uncounted, not the ones back since the first read.
    const confirmed = () =>
      new Limits(db, undefined, this.#now).anomaly(bindingId, "guard_count_drop", planned);
    // The sides a recheck stores: each side still down against its pre-drop count — the held
    // `<side>Before` while that side's anomaly is held (a new threshold crossing measures from
    // the last pass's count, not the one before the drop), this pass's otherwise — with this
    // read's count; a side back to its count is dropped.
    const heldDrop = (standing.find((h) => h.reason === "guard_count_drop")?.detail ??
      {}) as Record<string, unknown>;
    const dropSides = (): Record<string, number> => {
      const measured = { apple: plan.counts.linkedApple, lfcp: plan.counts.linkedLfcp };
      const sides: Record<string, number> = {};
      for (const s of ["apple", "lfcp"] as const) {
        const held = heldDrop[`${s}Before`];
        const before = typeof held === "number" ? held : o.countDrop?.[`${s}Before`];
        if (typeof before === "number" && measured[s] < before)
          Object.assign(sides, { [s]: measured[s], [`${s}Before`]: before });
      }
      return sides;
    };
    if (recheckDrop && complete)
      holds.recheck(bindingId, "guard_count_drop", dropSides(), confirmed());
    if (opaque) return { kind: "held", holds: standing.map((h) => h.reason) };
    if (standing.length > 0) {
      // A standing guard's anomaly gone from this plan is lifted; one still there stops the pass.
      const gone = new Limits(db, undefined, this.#now).vanished(bindingId, planned, extra);
      const left = standing.map((h) => h.reason).filter((r) => !gone.includes(r));
      // A count drop held again below the threshold (an answer's anomaly changed, A§7.1) or only
      // partly back is still there on this complete read: it is rechecked too, so its question
      // can be asked (the recheck above counts the passes the guard still fires).
      // Its counts are this read's too, beside its snapshot: the held sides still down re-measured
      // (`<side>`), `<side>Before` kept; a side back to its count is dropped — the question is
      // about the side still affected.
      if (complete && extra.length === 0 && left.includes("guard_count_drop"))
        holds.recheck(bindingId, "guard_count_drop", dropSides(), confirmed());
      if (left.length > 0) return { kind: "held", holds: left };
    }
    // From the admission to the prepared intents, one transaction (all of it is synchronous): an
    // acceptance this pass consumes (A§7.1) is consumed with its work, or stays pending.
    // "Create new reminders from these tasks" (A§7.2): its Tasks whose authorization still waits.
    const answers = new Authorizations(db, this.#now);
    const recreating = answers.recreating(bindingId);
    return db
      .transaction((): LinkApplyResult => {
        // Turned off while the global finds were awaited (A§6.3): links and bases stay as they
        // are.
        if (holds.has(bindingId, "user_off")) return { kind: "held", holds: ["user_off"] };
        const admitted = new Limits(db, undefined, this.#now).admit(bindingId, planned, extra);
        const stopped: HoldReason[] = admitted.ok ? [] : [...admitted.holds];
        // An accepted anomaly: this pass's unlinks are journaled as accepted, its imports become
        // the new baseline — the next pass is not stopped by the very work a person accepted.
        const accepted = admitted.ok ? (admitted.accepted ?? []) : [];
        if (accepted.includes("guard_count_drop") && o.runId !== undefined)
          db.prepare(
            "UPDATE runs SET stats_json = json_set(coalesce(stats_json, '{}'), '$.countDropAccepted', json('true')) WHERE id = ?",
          ).run(o.runId);
        if (stopped.length > 0) return { kind: "held", holds: stopped };

        // 3. Apply: the link transitions, then the intents. A deleted link a recreate answer
        // authorized — consumed with this pass — gets a new projection instead of unlinked.
        const recreated = new Set(
          [...recreating]
            .filter(([, auth]) => answers.get(auth)?.state === "consumed")
            .map(([task]) => task),
        );
        const out: LinkOutcome[] = [];
        for (const t of plan.transitions) {
          const result = this.#one(
            bindingId,
            b,
            t,
            located.get(t.taskId),
            accepted.includes("guard_mass_unlink"),
            recreated.has(t.taskId),
          );
          out.push({ taskId: t.taskId, transition: t.kind, result });
        }
        const prepared =
          o.executor === undefined || plan.intents.length === 0
            ? []
            : (o.executor.prepare(
                bindingId,
                { intents: plan.intents, unlinks: 0 },
                { admitted: true },
              ) ?? []);
        // The Restore answers this pass moved on: Tasks finished, decisions done (A§7.2).
        answers.observe(bindingId, plan.restored, this.#journal);
        if (accepted.includes("guard_mass_import"))
          for (const i of prepared)
            if (i.kind === "create_task")
              holds.markAccepted(bindingId, "guard_mass_import", i.createdAt);
        return { kind: "applied", outcomes: out, prepared };
      })
      .immediate();
  }

  #link(bindingId: string, taskId: string): LinkRow | undefined {
    return this.#o.db
      .prepare(
        "SELECT rem_url, rem_external_id, rem_id_cache, ignored_external_ids_json FROM links WHERE binding_id = ? AND task_id = ?",
      )
      .get(bindingId, taskId) as LinkRow | undefined;
  }

  #one(
    bindingId: string,
    b: { resource_id: string; target_ref: string | null },
    t: Transition,
    where: Located | undefined,
    accepted = false,
    recreate = false,
  ): string {
    const db = this.#o.db;
    const at = new Date(this.#now()).toISOString();
    const link = this.#link(bindingId, t.taskId);
    const setState = (state: string, reason: string | null, from: readonly string[]) =>
      db
        .prepare(
          `UPDATE links SET state = ?, state_reason = ?, updated_at = ?
            WHERE binding_id = ? AND task_id = ? AND state IN (${from.map(() => "?").join(", ")})`,
        )
        .run(state, reason, at, bindingId, t.taskId, ...from).changes === 1;
    const journal = (level: "info" | "warn", key: string, params: Record<string, unknown> = {}) =>
      this.#journal.append(level, key, {
        bindingId,
        taskId: t.taskId,
        params: accepted ? { ...params, accepted: true } : params,
      });
    const dropBases = (fields?: readonly string[]) =>
      fields === undefined
        ? db
            .prepare("DELETE FROM bases WHERE binding_id = ? AND task_id = ?")
            .run(bindingId, t.taskId)
        : db
            .prepare(
              `DELETE FROM bases WHERE binding_id = ? AND task_id = ? AND field IN (${fields.map(() => "?").join(", ")})`,
            )
            .run(bindingId, t.taskId, ...fields);
    const tx = <T>(f: () => T): T => db.transaction(f).immediate();

    switch (t.kind) {
      case "task_gone":
      case "out_of_filter":
        return tx(() => {
          if (!setState(t.kind, null, ["linked"])) return "skipped";
          journal("info", `link.${t.kind}`);
          return t.kind;
        });
      case "apple_missing":
      case "return_find": {
        if (link === undefined || where === undefined) return "skipped";
        return tx(() => {
          const from = t.kind === "apple_missing" ? ["linked"] : ["out_of_filter", "task_gone"];
          if (where.kind === "unknown") return "waiting";
          if (where.kind === "ambiguous") {
            if (!setState("quarantine", "ambiguous_find", from)) return "skipped";
            journal("warn", "link.quarantine", { reason: "ambiguous_find" });
            return "quarantine";
          }
          if (where.kind === "elsewhere") {
            if (!setState("unlinked", "moved_out", from)) return "skipped";
            journal("warn", "link.unlinked", { reason: "moved_out" });
            return "unlinked";
          }
          if (where.kind === "present") {
            // The plan's snapshot missed it (or it came back): linked to what was found.
            this.#rememberItem(bindingId, t.taskId, where.item, at);
            if (!setState("linked", null, [...from, "linked"])) return "skipped";
            if (t.kind === "return_find") dropBases();
            return "linked";
          }
          if (t.kind === "apple_missing" && recreate) {
            // B11: the next pass projects the Task anew (a new reminder; notes, alarms and
            // recurrence are not restored). The link's tombstone would keep it unlinked.
            const r = db
              .prepare(
                "DELETE FROM links WHERE binding_id = ? AND task_id = ? AND state = 'linked'",
              )
              .run(bindingId, t.taskId);
            if (r.changes !== 1) return "skipped";
            dropBases();
            journal("info", "link.recreated", { reason: "deleted_in_apple" });
            return "removed";
          }
          if (t.kind === "apple_missing") {
            if (!setState("unlinked", "deleted_in_apple", from)) return "skipped";
            journal("warn", "link.unlinked", { reason: "deleted_in_apple" });
            return "unlinked";
          }
          // Back in the filter and its old reminder is gone everywhere: a new projection.
          db.prepare(
            "DELETE FROM links WHERE binding_id = ? AND task_id = ? AND state IN ('out_of_filter','task_gone')",
          ).run(bindingId, t.taskId);
          dropBases();
          journal("info", "link.reprojected");
          return "removed";
        });
      }
      case "relink":
        return tx(() => {
          if (t.item !== undefined) this.#rememberRef(bindingId, t.taskId, t.item, at);
          if (!setState("linked", null, ["out_of_filter", "task_gone"])) return "skipped";
          dropBases();
          journal("info", "link.relinked");
          return "linked";
        });
      case "link_orphan":
        return tx(() => {
          if (t.item === undefined) return "skipped";
          const r = db
            .prepare(
              `INSERT INTO links (binding_id, task_id, rem_url, rem_external_id, rem_id_cache, origin, state,
                 ignored_external_ids_json, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, 'lfcp', 'linked', ?, ?, ?) ON CONFLICT (binding_id, task_id) DO NOTHING`,
            )
            .run(
              bindingId,
              t.taskId,
              taskLink(t.taskId, b.resource_id, this.#instance()),
              t.item.externalId ?? null,
              t.item.id,
              JSON.stringify(t.ignore ?? []),
              at,
              at,
            );
          if (r.changes !== 1) return "skipped";
          journal("info", "link.relinked", { orphan: true });
          return "linked";
        });
      case "quarantine":
        return tx(() => {
          if (
            !setState("quarantine", t.reason ?? null, [
              "linked",
              "pending_apple_create",
              "pending_lfcp_create",
              "out_of_filter",
              "task_gone",
              "unlinked",
            ])
          )
            return "skipped";
          journal("warn", "link.quarantine", { reason: t.reason ?? null });
          return "quarantine";
        });
      case "ignore_copies":
        return tx(() => {
          if (link === undefined) return "skipped";
          const ids = new Set([
            ...(JSON.parse(link.ignored_external_ids_json) as string[]),
            ...(t.ignore ?? []),
          ]);
          db.prepare(
            "UPDATE links SET ignored_external_ids_json = ?, updated_at = ? WHERE binding_id = ? AND task_id = ?",
          ).run(JSON.stringify([...ids]), at, bindingId, t.taskId);
          return "ignored";
        });
      case "user_replaced":
        return tx(() => {
          const r = db
            .prepare(
              "UPDATE links SET url_state = 'user_replaced', rem_url = ?, updated_at = ? WHERE binding_id = ? AND task_id = ? AND state = 'linked'",
            )
            .run(t.url ?? null, at, bindingId, t.taskId);
          if (r.changes !== 1) return "skipped";
          journal("info", "link.user_replaced");
          return "user_replaced";
        });
      case "status_lock":
      case "status_unlock":
        return tx(() => {
          const lock = t.kind === "status_lock";
          db.prepare(
            "UPDATE links SET status_locked = ?, updated_at = ? WHERE binding_id = ? AND task_id = ?",
          ).run(lock ? 1 : 0, at, bindingId, t.taskId);
          if (!lock) dropBases(["status", "due"]);
          journal("info", lock ? "link.status_locked" : "link.status_unlocked");
          return lock ? "locked" : "unlocked";
        });
    }
  }

  /** Global find (§6.3, R2-9 (3)): by the link's URL and its externalId, in every list. */
  async #locate(
    link: LinkRow,
    taskId: string,
    b: { resource_id: string; target_ref: string | null },
  ): Promise<Located> {
    const t = this.#o.transport;
    const url = link.rem_url ?? taskLink(taskId, b.resource_id, this.#instance());
    const reads = [
      t.find({ url }, "all"),
      ...(link.rem_external_id === null
        ? []
        : [t.find({ externalId: link.rem_external_id }, "all")]),
    ];
    let results: Awaited<ReturnType<RemindersTransport["find"]>>[];
    try {
      results = await Promise.all(reads);
    } catch {
      return { kind: "unknown" };
    }
    // Nothing is decided on an incomplete find, found or not (§6.3, B4; review PR 12 #17).
    if (!results.every((r) => r.complete)) return { kind: "unknown" };
    const found = new Map<string, AppleItem>();
    const ignored = new Set(JSON.parse(link.ignored_external_ids_json) as string[]);
    for (const r of results)
      for (const i of r.items)
        if (i.ref.externalId === undefined || !ignored.has(i.ref.externalId))
          found.set(i.ref.id, i);
    const items = [...found.values()];
    if (items.length === 0) return { kind: "absent" };
    // One reminder, or the open one of recurring copies (§6.4); several → a person decides, never
    // the first of a list (review PR 12 #18).
    let one = items.length === 1 ? items[0] : undefined;
    if (one === undefined && this.#o.transport.capabilities.recurringCompletion === "copy") {
      const open = items.filter((i) => !i.completed);
      if (open.length === 1) one = open[0];
    }
    if (one === undefined) return { kind: "ambiguous" };
    return one.list === (b.target_ref as ListRef)
      ? { kind: "present", item: one }
      : { kind: "elsewhere", item: one };
  }

  #rememberItem(bindingId: string, taskId: string, item: AppleItem, at: string) {
    this.#rememberRef(bindingId, taskId, item.ref, at);
  }

  #rememberRef(
    bindingId: string,
    taskId: string,
    ref: { readonly id: string; readonly externalId?: string },
    at: string,
  ) {
    this.#o.db
      .prepare(
        "UPDATE links SET rem_id_cache = ?, rem_external_id = coalesce(?, rem_external_id), updated_at = ? WHERE binding_id = ? AND task_id = ?",
      )
      .run(ref.id, ref.externalId ?? null, at, bindingId, taskId);
  }

  #instance(): string {
    const r = this.#o.db.prepare("SELECT value FROM meta WHERE key = 'bridge_instance_id'").get() as
      | { value: string }
      | undefined;
    return r?.value ?? "";
  }
}
