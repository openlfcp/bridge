// The bindings of 0.5 at the first start of 0.6 (A§5.3, E17, PLAN §E-036). Once TCC is granted the
// host `unbind`s each of them (bootstrap.ts): the marker is retired, the binding is `removed`, the
// list and its reminders stay. The installations of 0.5 are not touched — they are still active and
// have no approval records, so only a person revokes them, in Obsidian (A§5.3); nothing here
// revokes anything.
//
// The set is fixed by the migration that takes 0.5's database to 0.6 (schema.ts, V6): meta
// `legacy05.unbind` = {state, bindings[ids]}. A binding made by 0.6 is never in it.
//
//   pending → every id unbound (or already removed) → notice (the shell is told, U М1.5)
//   notice  → the shell's `legacyNoticeSeen` → done
//
// An unbind that STOP or Safe Mode refuses leaves the state `pending`: the next tick tries again.

import { Bootstrap } from "../bootstrap.js";
import type { BridgeDatabase } from "../db/database.js";
import type { Journal } from "../db/journal.js";
import type { RunningProcess } from "../runtime.js";
import type { Event } from "./ipc.js";

const KEY = "legacy05.unbind";

interface Record05 {
  state: "pending" | "notice" | "done";
  bindings: string[];
}

/** The bindings of 0.5 that wait for their unbind: they do not sync (apply, deliver) until then. */
export function legacyPendingBindings(db: BridgeDatabase): ReadonlySet<string> {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(KEY) as
    | { value: string }
    | undefined;
  if (row === undefined) return new Set();
  const r = JSON.parse(row.value) as Record05;
  return r.state === "pending" ? new Set(r.bindings) : new Set();
}

export interface LegacyUnbindOptions {
  readonly db: BridgeDatabase;
  readonly journal: Journal;
  /** This bridge's instance (the marker's url). */
  readonly instanceId: string;
  readonly stopped: () => boolean;
  readonly emit: (e: Event) => void;
}

export class LegacyUnbind {
  readonly #o: LegacyUnbindOptions;
  #running = false;

  constructor(o: LegacyUnbindOptions) {
    this.#o = o;
  }

  #read(): Record05 | undefined {
    const row = this.#o.db.prepare("SELECT value FROM meta WHERE key = ?").get(KEY) as
      | { value: string }
      | undefined;
    return row === undefined ? undefined : (JSON.parse(row.value) as Record05);
  }

  #write(r: Record05): void {
    this.#o.db.prepare("UPDATE meta SET value = ? WHERE key = ?").run(JSON.stringify(r), KEY);
  }

  /** The person of 0.5 has not yet seen the notice (or the unbind has not run). */
  get state(): Record05["state"] | undefined {
    return this.#read()?.state;
  }

  /** At the start: a notice the shell has not confirmed is shown again. */
  resume(): void {
    const r = this.#read();
    if (r?.state === "notice") this.#notify(r);
  }

  /** The shell's `legacyNoticeSeen`. */
  seen(): void {
    const r = this.#read();
    if (r?.state === "notice") this.#write({ ...r, state: "done" });
  }

  /** Periodic: with TCC granted, unbinds what is left of 0.5's bindings. */
  async tick(p: RunningProcess | undefined): Promise<void> {
    if (this.#running) return;
    this.#running = true;
    try {
      await this.#unbind(p);
    } finally {
      this.#running = false;
    }
  }

  async #unbind(p: RunningProcess | undefined): Promise<void> {
    const r = this.#read();
    if (r?.state !== "pending") return;
    if (p?.transport === undefined || p.exclusive === undefined || p.writesChanged === undefined)
      return;
    const { transport, exclusive, writesChanged } = p;
    if (transport.status().state !== "ok") return;
    for (const id of r.bindings) {
      const row = this.#o.db.prepare("SELECT state FROM bindings WHERE id = ?").get(id) as
        | { state: string }
        | undefined;
      if (row === undefined || row.state === "removed") continue;
      const out = await exclusive(async () => {
        const boot = new Bootstrap({
          db: this.#o.db,
          journal: this.#o.journal,
          transport,
          instanceId: this.#o.instanceId,
          stopped: this.#o.stopped,
        });
        try {
          return await boot.unbind(id);
        } finally {
          await writesChanged.call(p);
        }
      });
      // STOP or Safe Mode: nothing changed; the next tick asks again.
      if (out.refused !== undefined) return;
    }
    const done: Record05 = { ...r, state: "notice" };
    this.#write(done);
    this.#o.journal.append("info", "legacy05.unbound", {
      params: { lists: r.bindings.length },
    });
    this.#notify(done);
  }

  #notify(r: Record05): void {
    this.#o.emit({ type: "legacy05", lists: r.bindings.length });
  }
}
