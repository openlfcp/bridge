// The departure of the bridge from Obsidian (A§6.3 «Uninstall (menu)», «Disconnect from Obsidian…»):
// IPC `depart{op: uninstall|disconnect, ack?, anyway?}`. Its phases are one row of `lifecycle_ops`
// with `binding_id` NULL, so they go on after a restart (the host resumes an open one):
//
// | phase     | what                                                                              |
// |-----------|-----------------------------------------------------------------------------------|
// | (check)   | unresolved work of ALL the sections, summed, without `ack`: rejected{unresolved_  |
// |           | work, counts} and no row: one confirmation for the whole departure.             |
// | removing  | Remove (with ack) on every binding that is not removed, one after the other.     |
// | lifecycle | every `C` shows `lifecycle = {op: uninstall, bindings, at}` (removedLifecycle,   |
// |           | also with no bindings), or `anyway` («Remove anyway»: the plugin is disconnected |
// |           | by hand). The record stays in `C` for the plugin's next open (A§5.3).            |
// | done      | uninstall: STOP, for the shell's deletion of the data. disconnect: the base      |
// |           | installation is retired (meta connect.base gone, installations retired); the app  |
// |           | and the host go on running.                                                       |
//
// A section whose Remove cannot be admitted (no `C` owns it) is left and named in `detail.skipped`.

import { randomUUID } from "node:crypto";
import type { DepartOp, DepartState } from "../app/ipc.js";
import { DEPART_OPS } from "../app/ipc.js";
import type { BridgeDatabase } from "../db/database.js";
import type { Journal } from "../db/journal.js";
import type { MenuOutcome } from "./client.js";
import { departureAt, unresolvedWork } from "./remove-op.js";

export { DEPART_OPS, type DepartOp, type DepartState };

export interface DepartureEvent {
  readonly op: DepartOp;
  readonly state: DepartState;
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

  #tell(op: DepartOp, state: DepartState): void {
    this.#last = { op, state };
    for (const l of this.#listeners) l(this.#last);
  }

  /** After a restart: an open departure goes on from its phase and says where it is. */
  resume(): void {
    const row = this.#open();
    if (row === undefined) return;
    this.#tell(row.op, row.phase === "lifecycle" ? "lifecycle" : "removing");
    this.#drive(row.id);
  }

  /** The command: a new departure, or the open one again (with `anyway`). */
  depart(op: DepartOp, a: { ack?: boolean; anyway?: boolean }): DepartReply {
    const { db } = this.#o;
    const open = this.#open();
    if (open !== undefined) {
      if (open.op !== op) return { state: "rejected", code: "not_permitted" };
      if (a.anyway === true || (a.ack === true && open.ack === 0))
        db.prepare(
          `UPDATE lifecycle_ops SET ack = ack OR ?, detail_json = ?, updated_at = ? WHERE id = ?`,
        ).run(
          a.ack === true ? 1 : 0,
          JSON.stringify({
            ...JSON.parse(open.detail ?? "{}"),
            ...(a.anyway ? { anyway: true } : {}),
          }),
          this.#iso(),
          open.id,
        );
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
    db.prepare(
      `INSERT INTO lifecycle_ops (id, op, binding_id, phase, ack, started_at, updated_at)
       VALUES (?, ?, NULL, 'removing', ?, ?, ?)`,
    ).run(id, op, a.ack === true ? 1 : 0, at, at);
    this.#o.journal.append("info", "departure.started", { params: { op } });
    this.#tell(op, "removing");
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
      if (row.phase === "removing") {
        const skipped = await this.#removeAll();
        if (this.#stopped) return;
        this.#set(id, "lifecycle", skipped.length > 0 ? { skipped } : undefined);
        this.#tell(row.op, "lifecycle");
        continue;
      }
      const anyway = (JSON.parse(row.detail ?? "{}") as { anyway?: boolean }).anyway === true;
      if (!anyway && !this.#o.published(departureAt(row.started))) {
        await this.#sleep();
        continue;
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
      if (row.op === "uninstall") this.#o.stop();
      this.#o.journal.append("info", "departure.done", { params: { op: row.op, anyway } });
      this.#tell(row.op, "done");
      return;
    }
  }

  /** Remove on every binding; the ids left because no `C` could take them. */
  async #removeAll(): Promise<string[]> {
    const { db } = this.#o;
    const skipped = new Set<string>();
    for (;;) {
      const todo = (
        db
          .prepare("SELECT id FROM bindings WHERE state <> 'removed' ORDER BY created_at, id")
          .all() as {
          id: string;
        }[]
      ).filter((b) => !skipped.has(b.id));
      if (todo.length === 0 || this.#stopped) return [...skipped];
      for (const b of todo) {
        // A Remove already open goes on by itself (its `C` resumes it after a restart).
        const busy = db
          .prepare("SELECT 1 FROM lifecycle_ops WHERE binding_id = ? AND ended_at IS NULL")
          .get(b.id);
        if (busy !== undefined) continue;
        const r = await this.#o.remove(b.id, true);
        if (this.#stopped) return [...skipped];
        if (r.state === "rejected" && r.code !== "not_permitted") skipped.add(b.id);
      }
      await this.#sleep();
    }
  }

  /** No more work; the driver in flight ends (it may wait on a stopping `C`). */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#wake?.();
    await this.#driver;
  }
}
