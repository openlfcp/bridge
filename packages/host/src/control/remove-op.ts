// The op `remove` of `C` (A§6.3 «Remove from Reminders», E11, B19): the section X leaves
// Reminders; the list stays. Its phases are rows of `lifecycle_ops` (planned at the admission, so
// a menu request keeps its `ack` too) and go on after a restart:
//
// | phase     | what                                                                              |
// |-----------|-----------------------------------------------------------------------------------|
// | waiting   | hold `user_off` (the first effect); the started effects (intents `effecting`) end |
// |           | or 60 s pass. The deadline only ends the wait: `effecting` and an operation still |
// |           | in flight are not an outcome and nothing is retried (B19).                        |
// | (check)   | unresolved work — intents `effecting`/`prepared`, the quarantine, `refused` and   |
// |           | `unconfirmed` delivery, an unknown bootstrap step (E19) — without `ack`:          |
// |           | rejected{unresolved_work} with the counts in `detail`; the op ends there. A new   |
// |           | `remove{ack:true}` goes past it.                                                 |
// | unbinding | `unbind` while the installation is still active (bootstrap.ts): the marker        |
// |           | retired, or `markerRetired:false{reason}` (no TCC, no list…); the binding is      |
// |           | `removed`. The retire's key is the op's, recorded as sent before it goes out: a   |
// |           | lost answer (or a restart) is recovered, never resent (B19); unknown stays a      |
// |           | `markerRetired:false{unknown_outcome, opKey}` for support.                        |
// |           | Its intents, conflicts and evidence stay in bridge.sqlite, inert:                 |
// |           | `permits` wants an active binding and the executor skips a removed one's intents. |
// | lifecycle | `C.lifecycle` names `{binding: X, generation}` (removedLifecycle): the plugin     |
// |           | revokes the section's Principal (A§5.3). Applied once `C` shows it.               |
//
// A binding still `bootstrapping` takes the same path (unbind is allowed there); an unknown
// list/marker step counts as unresolved, so its Remove needs the confirmation.

import { Bootstrap, type BootstrapTransport } from "../bootstrap.js";
import type { BridgeDatabase } from "../db/database.js";
import { Holds } from "../db/holds.js";
import type { Journal } from "../db/journal.js";
import { quarantined } from "../quarantine.js";
import { type OpHandler, type OpOutcome, resourceRef } from "./client.js";
import { bindingStatus } from "./status.js";

/** How long Remove waits for the started effects (A§6.3 step 1). */
export const REMOVE_WAIT_MS = 60_000;
/** How long `C.lifecycle` keeps naming a removed binding (the cleanup's 7 days, A§3.5 §9). */
export const LIFECYCLE_KEEP_MS = 7 * 24 * 60 * 60_000;

/** What the op needs of the run process (BridgeProcess). */
export interface RemoveProcess {
  exclusive<T>(fn: () => Promise<T>): Promise<T>;
  readonly transport: BootstrapTransport;
  /** The helper's write mode back to the gate's after unbind's narrow one. */
  writesChanged(): Promise<void>;
}

export interface RemoveOptions {
  readonly db: BridgeDatabase;
  readonly journal: Journal;
  readonly process: () => RemoveProcess | undefined;
  /** This bridge's instance (the marker's url). */
  readonly instanceId: string;
  readonly stopped?: () => boolean;
  /** `C.lifecycle` names `{binding: ref, generation}`. */
  readonly published: (ref: string, generation: number) => boolean;
  readonly now?: () => number;
  readonly waitMs?: number;
}

/** The counts of `rejected{unresolved_work}` (A§6.3 step 2). */
export interface UnresolvedWork {
  readonly effecting: number;
  readonly prepared: number;
  readonly quarantine: number;
  readonly refused: number;
  readonly unconfirmed: number;
  /** Bootstrap steps started or of unknown outcome (E19). */
  readonly bootstrap: number;
}

/** What keeps Remove from going on without the person's confirmation. */
export function unresolvedWork(db: BridgeDatabase, binding: string): UnresolvedWork {
  const n = (sql: string) => (db.prepare(sql).get(binding) as { n: number }).n;
  const q = quarantined(db, binding);
  const unknown = q.filter((e) => e.kind === "unknown_outcome").length;
  const st = bindingStatus(db, binding);
  return {
    effecting: n("SELECT count(*) AS n FROM intents WHERE binding_id = ? AND state = 'effecting'"),
    prepared: n("SELECT count(*) AS n FROM intents WHERE binding_id = ? AND state = 'prepared'"),
    quarantine: q.length,
    refused: st?.refused ?? 0,
    // bindingStatus counts an unknown outcome as unconfirmed too: here it is the quarantine's.
    unconfirmed: Math.max(0, (st?.unconfirmed ?? 0) - unknown),
    bootstrap: n(
      "SELECT count(*) AS n FROM bootstrap_ops WHERE binding_id = ? AND state IN ('effecting','unknown_outcome')",
    ),
  };
}

interface Op {
  readonly binding: string;
  readonly generation: number;
  readonly phase: string;
  readonly ack: number;
  readonly detail: string | null;
  readonly started: string;
  readonly ended: string | null;
}

interface Binding {
  readonly id: string;
  readonly state: string;
  readonly resource: string;
  readonly generation: number;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** The op of a request that ended without running it (cancelled at once): not open any more. */
export function closeOrphanRemoves(db: BridgeDatabase, binding: string, at: string): void {
  db.prepare(
    `UPDATE lifecycle_ops SET phase = 'cancelled', ended_at = ?, updated_at = ?
      WHERE binding_id = ? AND ended_at IS NULL AND request_id IN
        (SELECT id FROM control_exec WHERE ended_at IS NOT NULL)`,
  ).run(at, at, binding);
}

export function removeOp(o: RemoveOptions): OpHandler {
  const { db } = o;
  const now = o.now ?? Date.now;
  const holds = new Holds(db, o.now);
  const closeOrphans = (binding: string) => closeOrphanRemoves(db, binding, iso(now()));
  const opOf = (id: string) =>
    db
      .prepare(
        `SELECT binding_id AS binding, generation, phase, ack, detail_json AS detail,
           started_at AS started, ended_at AS ended FROM lifecycle_ops WHERE id = ?`,
      )
      .get(id) as Op | undefined;
  const bindingOf = (id: string) =>
    db
      .prepare("SELECT id, state, resource_id AS resource, generation FROM bindings WHERE id = ?")
      .get(id) as Binding | undefined;
  const phase = (id: string, to: string, detail?: string, end = false) =>
    db
      .prepare(
        `UPDATE lifecycle_ops SET phase = ?, detail_json = coalesce(?, detail_json), updated_at = ?,
           ended_at = CASE WHEN ? THEN ? ELSE ended_at END WHERE id = ?`,
      )
      .run(to, detail ?? null, iso(now()), end ? 1 : 0, iso(now()), id);
  const unbind = async (id: string, b: Binding): Promise<OpOutcome | undefined> => {
    let detail: { markerRetired: boolean; reason?: string; opKey?: string };
    if (b.state === "removed") {
      // Unbound before a crash cut the phase short: what became of the marker is not known.
      detail = { markerRetired: false, reason: "unknown" };
    } else {
      const p = o.process();
      if (p === undefined) return { repeat: "helper_unavailable" };
      // The key is the op's, recorded as sent before the write goes out: after a lost answer or a
      // restart recover settles it and nothing is sent again (B19).
      const opKey = `unbind:${b.id}:${id}`;
      const sent = (JSON.parse(opOf(id)?.detail ?? "{}") as { sent?: string }).sent === opKey;
      const r = await p.exclusive(async () => {
        const boot = new Bootstrap({
          db,
          journal: o.journal,
          transport: p.transport,
          instanceId: o.instanceId,
          stopped: o.stopped ?? (() => false),
          now,
        });
        try {
          return await boot.unbind(b.id, {
            opKey,
            sent,
            sending: () => phase(id, "unbinding", JSON.stringify({ sent: opKey })),
          });
        } finally {
          await p.writesChanged();
        }
      });
      // STOP or Safe Mode: nothing changed; a pause, the op stays open.
      if (r.refused !== undefined) return { repeat: "helper_unavailable" };
      detail = r.retired
        ? { markerRetired: true }
        : {
            markerRetired: false,
            reason: r.failed ?? r.denied?.[0] ?? "no_marker",
            ...(r.failed === undefined ? {} : { opKey }),
          };
    }
    phase(id, "lifecycle", JSON.stringify(detail));
    return undefined;
  };

  /** The outcome of an ended op; `applied` names a marker that stayed (A§6.3 step 6). */
  const ended = (op: Op | undefined): OpOutcome => {
    if (op?.phase === "rejected")
      return {
        state: "rejected",
        code: "unresolved_work",
        ...(op.detail ? { detail: op.detail } : {}),
      };
    if (op?.phase === "cancelled") return { wait: true };
    if (op?.phase !== "done") return { state: "stale" };
    const marker = JSON.parse(op.detail ?? "{}") as { markerRetired?: boolean };
    return marker.markerRetired === true || op.detail === null
      ? { state: "applied" }
      : { state: "applied", detail: op.detail };
  };

  return {
    // SERVICE-CONTROL-PROFILE-01 §6.1: a binding-scoped op names its binding and generation.
    check: (entry, binding) => {
      if (binding === undefined || (entry as { generation?: unknown }).generation === undefined)
        return { state: "rejected", code: "not_permitted" };
      const b = bindingOf(binding);
      if (b === undefined || b.state === "removed")
        return { state: "rejected", code: "unknown_binding" };
      closeOrphans(binding);
      const open = db
        .prepare("SELECT 1 FROM lifecycle_ops WHERE binding_id = ? AND ended_at IS NULL")
        .get(binding);
      // One open op per binding: a Remove under way is not started twice.
      return open === undefined ? undefined : { state: "rejected", code: "not_permitted" };
    },
    plan: (entry, binding, rid) => {
      const b = binding === undefined ? undefined : bindingOf(binding);
      if (b === undefined) return [];
      const ack = (entry as { args?: { ack?: unknown } }).args?.ack === true;
      const at = iso(now());
      db.prepare(
        `INSERT INTO lifecycle_ops (id, op, binding_id, generation, request_id, phase, ack, started_at, updated_at)
         VALUES (?, 'remove', ?, ?, ?, 'waiting', ?, ?, ?)`,
      ).run(rid, b.id, b.generation, rid, ack ? 1 : 0, at, at);
      return [];
    },
    run: async ({ row, effect }) => {
      const op = opOf(row.id);
      const b = op === undefined ? undefined : bindingOf(op.binding);
      if (op === undefined || b === undefined) return { state: "stale" };
      // Ended before a crash let its event be written: the same outcome again.
      if (op.ended !== null) return ended(op);
      if (row.effectStartedAt === null) {
        // The hold in the transaction that marks the first effect: a request run again neither
        // repeats it nor undoes a later Turn on.
        const go = db.transaction((): boolean => {
          if (!effect()) return false;
          if (!holds.has(b.id, "user_off")) holds.set(b.id, "user_off", { request: row.id });
          return true;
        })();
        // Cancelled before the effect: the op ends, nothing changed.
        if (!go) {
          phase(row.id, "cancelled", undefined, true);
          return { wait: true };
        }
        o.journal.append("info", "binding.removing", {
          bindingId: b.id,
          params: { text: "Removing from Reminders: nothing is synchronized; the list stays." },
        });
      }
      if (op.phase === "waiting") {
        const started = unresolvedWork(db, b.id).effecting;
        const deadline = Date.parse(op.started) + (o.waitMs ?? REMOVE_WAIT_MS);
        // The deadline only ends the wait (B19): an effect still effecting is unresolved work.
        if (started > 0 && now() < deadline) return { wait: true };
        const counts = unresolvedWork(db, b.id);
        if (op.ack === 0 && Object.values(counts).some((n) => n > 0)) {
          const detail = JSON.stringify(counts);
          phase(row.id, "rejected", detail, true);
          return { state: "rejected", code: "unresolved_work", detail };
        }
        phase(row.id, "unbinding");
      }
      if ((opOf(row.id)?.phase ?? "") === "unbinding") {
        const out = await unbind(row.id, b);
        if (out !== undefined) return out;
      }
      const last = opOf(row.id);
      if (last?.phase === "lifecycle") {
        if (!o.published(resourceRef(b.resource) ?? "", last.generation)) return { wait: true };
        phase(row.id, "done", undefined, true);
        o.journal.append("info", "binding.removed_from_reminders", {
          bindingId: b.id,
          params: { text: "Removed from Reminders: the list stays.", detail: last.detail ?? "" },
        });
      }
      return ended(opOf(row.id));
    },
  };
}

/** `at` of the record a departure publishes: the same write after a restart. */
export const departureAt = (started: string) => `${started.slice(0, 19)}Z`;

/**
 * `C.lifecycle` of an installation's `C` (A§6.3 step 5): the bindings under its root whose Remove
 * reached the lifecycle phase, for 7 days after it ended; undefined when there was none.
 */
export function removedLifecycle(
  db: BridgeDatabase,
  installation: string,
  now: number,
): Readonly<Record<string, unknown>> | undefined {
  // A departure (depart-op.ts) names every removed binding in every `C`, also with none. A
  // finished Disconnect stops there: a new connection's `C` must not tell the plugin to revoke it.
  const dep = db
    .prepare(
      `SELECT op, started_at AS at, ended_at AS ended FROM lifecycle_ops
        WHERE binding_id IS NULL AND op IN ('uninstall','disconnect') AND phase IN ('lifecycle','done')
        ORDER BY started_at DESC, id DESC LIMIT 1`,
    )
    .get() as { op: string; at: string; ended: string | null } | undefined;
  const departing =
    dep !== undefined &&
    (dep.ended === null ||
      (dep.op === "uninstall" && now - Date.parse(dep.ended) < LIFECYCLE_KEEP_MS));
  const rows = db
    .prepare(
      `SELECT b.resource_id AS resource, o.generation, o.started_at AS at, o.ended_at AS ended
         FROM lifecycle_ops o JOIN bindings b ON b.id = o.binding_id
         JOIN installations i ON i.id = b.installation_id
        WHERE o.op = 'remove' AND o.phase IN ('lifecycle','done')
          AND (? OR b.installation_id = ?
            OR (i.root <> '' AND i.root = (SELECT root FROM installations WHERE id = ?)))
        ORDER BY o.started_at, o.id`,
    )
    .all(departing ? 1 : 0, installation, installation) as {
    resource: string;
    generation: number;
    at: string;
    ended: string | null;
  }[];
  const kept = rows.filter(
    (r) => r.ended === null || now - Date.parse(r.ended) < LIFECYCLE_KEEP_MS,
  );
  if (rows.length === 0 && !departing) return undefined;
  const bindings = kept.flatMap((r) => {
    const binding = resourceRef(r.resource);
    return binding === undefined ? [] : [{ binding, generation: r.generation }];
  });
  // The time of the latest Remove that reached `C`: the same write after a restart.
  if (departing) return { op: "uninstall", bindings, at: departureAt(dep.at) };
  const at = rows.map((r) => r.at).reduce((a, x) => (x > a ? x : a), "");
  return { op: "remove", bindings, at: `${at.slice(0, 19)}Z` };
}
