// The departure of the bridge from Obsidian (A§6.3 «Uninstall (menu)», «Disconnect from Obsidian…»):
// IPC `depart{op: uninstall|disconnect, ack?, anyway?}`. Its phases are one row of `lifecycle_ops`
// with `binding_id` NULL, so they go on after a restart (the host resumes an open one):
//
// | phase     | what                                                                              |
// |-----------|-----------------------------------------------------------------------------------|
// | (check)   | unresolved work of ALL the sections, summed, without `ack`: rejected{unresolved_  |
// |           | work, counts} and no row: one confirmation for the whole departure.             |
// | removing  | Remove on every binding that is not removed, one after the other, with the       |
// |           | departure's `ack`: work that came after the check stops it as `unresolved` until |
// |           | `depart{ack}`. A binding no `C` takes keeps it in `removing` (`detail.blocked`). |
// | lifecycle | every `C` shows `lifecycle = {op: uninstall, bindings, at}` (removedLifecycle,   |
// |           | also with no bindings), or `anyway` («Remove anyway»: the plugin is disconnected |
// |           | by hand). The record stays in `C` for the plugin's next open (A§5.3).            |
// | done      | uninstall: STOP, for the shell's deletion of the data. disconnect: the base      |
// |           | installation is retired (meta connect.base gone, installations retired); the app  |
// |           | and the host go on running.                                                       |
//
// `anyway` also ends the wait of a Remove for `C`, once the binding itself is unbound.

import { randomUUID } from "node:crypto";
import type { DepartOp, DepartState } from "../app/ipc.js";
import { DEPART_OPS } from "../app/ipc.js";
import type { BridgeDatabase } from "../db/database.js";
import type { Journal } from "../db/journal.js";
import type { MenuOutcome } from "./client.js";
import { closeOrphanRemoves, departureAt, unresolvedWork } from "./remove-op.js";

export { DEPART_OPS, type DepartOp, type DepartState };

/** One section's outcome of its Remove: what became of its marker in the Reminders list. */
export interface DepartureSection {
  readonly binding: string;
  /** The Reminders list the section was bound to (`null`: not known). */
  readonly listTitle: string | null;
  readonly markerRetired: boolean;
  /** Why the marker stayed (`markerRetired: false`), e.g. `transport_not_ok`, `unknown`. */
  readonly reason?: string;
}

export interface DepartureEvent {
  readonly op: DepartOp;
  readonly state: DepartState;
  /** `unresolved`: the counts of the work that needs the confirmation. */
  readonly counts?: Readonly<Record<string, number>>;
  /** From `lifecycle` on: the outcome of every removed section's Remove (read from its row). */
  readonly sections?: readonly DepartureSection[];
}

/** The reply of `depart`: the state, or a rejection with `detail` (the counts of unresolved work). */
export interface DepartReply {
  readonly state: string;
  readonly op?: DepartOp;
  readonly code?: string;
  readonly detail?: string;
}

export interface DepartOptions {
  readonly db: BridgeDatabase;
  readonly journal: Journal;
  /** Remove from Reminders of one binding with `ack` (menuRouting's remove). */
  readonly remove: (binding: string, ack: boolean) => Promise<MenuOutcome>;
  /** Every `C` shows the departure's lifecycle record `at`. */
  readonly published: (at: string) => boolean;
  /** Uninstall: STOP. */
  readonly stop: () => void;
  readonly now?: () => number;
  readonly pollMs?: number;
}

interface Row {
  readonly id: string;
  readonly op: DepartOp;
  readonly phase: string;
  readonly ack: number;
  readonly detail: string | null;
  readonly started: string;
}

const OPEN = `SELECT id, op, phase, ack, detail_json AS detail, started_at AS started FROM lifecycle_ops
  WHERE binding_id IS NULL AND op IN ('uninstall','disconnect') AND ended_at IS NULL`;

export class Departure {
  readonly #o: DepartOptions;
  readonly #listeners = new Set<(e: DepartureEvent) => void>();
  #last: DepartureEvent | undefined;
  #driver: Promise<void> | undefined;
  #stopped = false;
  #wake: (() => void) | undefined;

  constructor(o: DepartOptions) {
    this.#o = o;
  }

  #open(): Row | undefined {
    return this.#o.db.prepare(OPEN).get() as Row | undefined;
  }

  /** The shell's listener; the state of the latest departure is told at once (a resumed one). */
  onDeparture(l: (e: DepartureEvent) => void): () => void {
    this.#listeners.add(l);
    if (this.#last !== undefined) l(this.#last);
    return () => this.#listeners.delete(l);
  }

  #tell(
    id: string,
    op: DepartOp,
    state: DepartState,
    counts?: Readonly<Record<string, number>>,
  ): void {
    this.#last = {
      op,
      state,
      ...(counts === undefined ? {} : { counts }),
      ...(state === "lifecycle" || state === "done" ? { sections: this.#sections(id) } : {}),
    };
    for (const l of this.#listeners) l(this.#last);
  }

  /**
   * The outcome of each section's Remove, from its own `lifecycle_ops` row (the latest ended one
   * of the binding, also one still waiting for publication) for the bindings that took part in
   * this departure (`detail.members`): the same after a restart and until the shell deletes the data.
   */
  #sections(id: string): DepartureSection[] {
    const dep = this.#o.db
      .prepare("SELECT detail_json AS detail FROM lifecycle_ops WHERE id = ?")
      .get(id) as { detail: string | null } | undefined;
    const members = new Set(
      (JSON.parse(dep?.detail ?? "{}") as { members?: string[] }).members ?? [],
    );
    const rows = this.#o.db
      .prepare(
        `SELECT b.id AS binding, b.target_title AS title,
                (SELECT o.detail_json FROM lifecycle_ops o
                  WHERE o.binding_id = b.id AND o.op = 'remove' AND o.phase IN ('lifecycle','done')
                  ORDER BY o.started_at DESC LIMIT 1) AS detail,
                EXISTS (SELECT 1 FROM lifecycle_ops o
                         WHERE o.binding_id = b.id AND o.op = 'remove'
                           AND o.phase IN ('lifecycle','done')) AS settled
           FROM bindings b ORDER BY b.created_at, b.id`,
      )
      .all() as {
      binding: string;
      title: string | null;
      detail: string | null;
      settled: number;
    }[];
    return rows
      .filter((r) => members.has(r.binding))
      .map((r) => {
        // A Remove that has not persisted its outcome (a restart in between): unknown, not omitted.
        if (r.settled === 0)
          return {
            binding: r.binding,
            listTitle: r.title,
            markerRetired: false,
            reason: "unknown",
          };
        const d = JSON.parse(r.detail ?? "{}") as { markerRetired?: boolean; reason?: string };
        // No detail: the marker was retired (the row stores a detail only for what stayed).
        const retired = r.detail === null || d.markerRetired === true;
        return {
          binding: r.binding,
          listTitle: r.title,
          markerRetired: retired,
          ...(retired ? {} : { reason: d.reason ?? "unknown" }),
        };
      });
  }

  /** After a restart: an open departure goes on from its phase and says where it is. */
  resume(): void {
    const row = this.#open();
    if (row === undefined) {
      // A finished uninstall is told again until the shell deletes the data (its summary).
      const last = this.#o.db
        .prepare(
          `SELECT id FROM lifecycle_ops WHERE binding_id IS NULL AND op = 'uninstall'
             AND phase = 'done' ORDER BY ended_at DESC, started_at DESC LIMIT 1`,
        )
        .get() as { id: string } | undefined;
      if (last !== undefined) this.#tell(last.id, "uninstall", "done");
      return;
    }
    const { unresolved } = JSON.parse(row.detail ?? "{}") as {
      unresolved?: Record<string, number>;
    };
    if (row.phase === "lifecycle") this.#tell(row.id, row.op, "lifecycle");
    else if (unresolved !== undefined && row.ack === 0)
      this.#tell(row.id, row.op, "unresolved", unresolved);
    else this.#tell(row.id, row.op, "removing");
    this.#drive(row.id);
  }

  /** The command: a new departure, or the open one again (with `anyway`). */
  depart(op: DepartOp, a: { ack?: boolean; anyway?: boolean }): DepartReply {
    const { db } = this.#o;
    const open = this.#open();
    if (open !== undefined) {
      if (open.op !== op) return { state: "rejected", code: "not_permitted" };
      const acked = a.ack === true && open.ack === 0;
      if (a.anyway === true || acked) {
        db.prepare(
          `UPDATE lifecycle_ops SET ack = ack OR ?, detail_json = ?, updated_at = ? WHERE id = ?`,
        ).run(
          a.ack === true ? 1 : 0,
          JSON.stringify({
            ...JSON.parse(open.detail ?? "{}"),
            ...(a.anyway ? { anyway: true } : {}),
            ...(acked ? { unresolved: undefined } : {}),
          }),
          this.#iso(),
          open.id,
        );
        if (acked && open.phase === "removing") this.#tell(open.id, op, "removing");
      }
      this.#wake?.();
      this.#drive(open.id);
      return { state: open.phase, op };
    }
    if (a.ack !== true) {
      const sum: Record<string, number> = {};
      const ids = db.prepare("SELECT id FROM bindings WHERE state <> 'removed'").all() as {
        id: string;
      }[];
      for (const b of ids)
        for (const [k, n] of Object.entries(unresolvedWork(db, b.id))) sum[k] = (sum[k] ?? 0) + n;
      if (Object.values(sum).some((n) => n > 0))
        return { state: "rejected", code: "unresolved_work", detail: JSON.stringify(sum) };
    }
    const id = `depart:${randomUUID()}`;
    const at = this.#iso();
    const members = (
      db.prepare("SELECT id FROM bindings WHERE state <> 'removed'").all() as { id: string }[]
    ).map((b) => b.id);
    db.prepare(
      `INSERT INTO lifecycle_ops (id, op, binding_id, phase, ack, detail_json, started_at, updated_at)
       VALUES (?, ?, NULL, 'removing', ?, ?, ?, ?)`,
    ).run(id, op, a.ack === true ? 1 : 0, JSON.stringify({ members }), at, at);
    this.#o.journal.append("info", "departure.started", { params: { op } });
    this.#tell(id, op, "removing");
    this.#drive(id);
    return { state: "removing", op };
  }

  #iso(): string {
    return new Date((this.#o.now ?? Date.now)()).toISOString();
  }

  #set(id: string, phase: string, detail?: Record<string, unknown>, end = false): void {
    const row = this.#o.db
      .prepare("SELECT detail_json AS detail FROM lifecycle_ops WHERE id = ?")
      .get(id) as { detail: string | null };
    const merged = JSON.stringify({ ...JSON.parse(row.detail ?? "{}"), ...detail });
    this.#o.db
      .prepare(
        `UPDATE lifecycle_ops SET phase = ?, detail_json = ?, updated_at = ?,
           ended_at = CASE WHEN ? THEN ? ELSE ended_at END WHERE id = ?`,
      )
      .run(phase, merged, this.#iso(), end ? 1 : 0, this.#iso(), id);
  }

  #drive(id: string): void {
    if (this.#driver !== undefined || this.#stopped) return;
    const run = this.#run(id).finally(() => {
      this.#driver = undefined;
    });
    this.#driver = run.catch((e: unknown) => {
      this.#o.journal.append("error", "departure.failed", {
        params: { code: (e as { code?: string }).code ?? "error" },
      });
    });
  }

  #sleep(): Promise<void> {
    return new Promise((done) => {
      const t = setTimeout(done, this.#o.pollMs ?? 1000);
      this.#wake = () => {
        clearTimeout(t);
        done();
      };
    });
  }

  async #run(id: string): Promise<void> {
    const { db } = this.#o;
    for (;;) {
      const row = this.#open();
      if (this.#stopped || row === undefined || row.id !== id) return;
      const detail = JSON.parse(row.detail ?? "{}") as {
        anyway?: boolean;
        unresolved?: Record<string, number>;
      };
      if (row.phase === "removing") {
        // Work that came after the admission waits for the confirmation (`depart{ack}`).
        if (detail.unresolved !== undefined && row.ack === 0) {
          await this.#sleep();
          continue;
        }
        const out = await this.#removeAll(id);
        if (this.#stopped) return;
        if (out !== undefined) {
          this.#set(id, "removing", { unresolved: out });
          this.#tell(id, row.op, "unresolved", out);
          continue;
        }
        this.#set(id, "lifecycle", { blocked: undefined, unresolved: undefined });
        this.#tell(id, row.op, "lifecycle");
        continue;
      }
      const anyway = detail.anyway === true;
      if (!anyway && !this.#o.published(departureAt(row.started))) {
        await this.#sleep();
        continue;
      }
      // STOP first: until it is written the row stays open and a restart finishes the uninstall.
      if (row.op === "uninstall") {
        try {
          this.#o.stop();
        } catch (e) {
          this.#o.journal.append("error", "departure.stop_failed", {
            params: { code: (e as { code?: string }).code ?? "error" },
          });
          await this.#sleep();
          continue;
        }
      }
      db.transaction(() => {
        if (row.op === "disconnect") {
          db.prepare("DELETE FROM meta WHERE key IN ('connect.base','connect.base.c')").run();
          db.prepare(
            "UPDATE installations SET status = 'retired', retired_at = coalesce(retired_at, ?) WHERE status <> 'revoked'",
          ).run(this.#iso());
        }
        this.#set(id, "done", undefined, true);
      })();
      this.#o.journal.append("info", "departure.done", { params: { op: row.op, anyway } });
      this.#tell(id, row.op, "done");
      return;
    }
  }

  /**
   * Remove on every binding until none is left. Undefined when done; the summed counts when work
   * that needs the confirmation came after the admission. A binding no `C` takes (or whose Remove
   * is rejected otherwise) stays in `detail.blocked` and is tried again.
   */
  async #removeAll(id: string): Promise<Record<string, number> | undefined> {
    const { db } = this.#o;
    for (;;) {
      const row = this.#open();
      if (this.#stopped || row === undefined || row.id !== id) return undefined;
      const todo = db
        .prepare("SELECT id FROM bindings WHERE state <> 'removed' ORDER BY created_at, id")
        .all() as { id: string }[];
      if (todo.length === 0) return undefined;
      // Bindings that came after the admission take part in the departure too.
      const members = new Set(
        (JSON.parse(row.detail ?? "{}") as { members?: string[] }).members ?? [],
      );
      if (todo.some((b) => !members.has(b.id)))
        this.#set(id, "removing", {
          members: [...new Set([...members, ...todo.map((b) => b.id)])],
        });
      const blocked: string[] = [];
      const sum: Record<string, number> = {};
      for (const b of todo) {
        // A request that ended without running leaves an open row; a live Remove goes on by itself.
        closeOrphanRemoves(db, b.id, this.#iso());
        const busy = db
          .prepare("SELECT 1 FROM lifecycle_ops WHERE binding_id = ? AND ended_at IS NULL")
          .get(b.id);
        if (busy !== undefined) continue;
        const r = await this.#removeOne(id, b.id, row.ack === 1);
        if (this.#stopped) return undefined;
        if (r?.state !== "rejected" || r.code === "not_permitted") continue;
        if (r.code === "unresolved_work") {
          for (const [k, n] of Object.entries(
            JSON.parse(r.detail ?? "{}") as Record<string, number>,
          ))
            sum[k] = (sum[k] ?? 0) + n;
        } else blocked.push(b.id);
      }
      if (Object.values(sum).some((n) => n > 0)) return sum;
      this.#set(id, "removing", { blocked: blocked.length > 0 ? blocked : undefined });
      if (blocked.length > 0)
        this.#o.journal.append("warn", "departure.blocked", { params: { count: blocked.length } });
      await this.#sleep();
    }
  }

  /** One Remove; with `anyway` it is not waited for past the unbinding (its wait is for `C`). */
  async #removeOne(id: string, binding: string, ack: boolean): Promise<MenuOutcome | undefined> {
    const remove = this.#o.remove(binding, ack);
    let out: MenuOutcome | undefined;
    let settled = false;
    const done = remove.then(
      (o) => {
        out = o;
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    while (!settled && !this.#stopped) {
      await Promise.race([done, this.#sleep()]);
      const state = this.#o.db.prepare("SELECT state FROM bindings WHERE id = ?").get(binding) as
        | { state: string }
        | undefined;
      const row = this.#open();
      const anyway = (JSON.parse(row?.detail ?? "{}") as { anyway?: boolean }).anyway === true;
      if (row?.id !== id || (anyway && state?.state === "removed")) break;
    }
    return out;
  }

  /** No more work; the driver in flight ends (it may wait on a stopping `C`). */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#wake?.();
    await this.#driver;
  }
}
