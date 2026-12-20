// The status fields of `bindings/<X>` (A§3.2, §3.5): the generation, the last complete check and
// what keeps "Up to date" away — open intents per direction, refused and unconfirmed ones (no
// person has resolved them).
//
// This module only computes the fields. Their writer moves to E-030c: the runtime client of `C`
// that publishes `service`/`status`/`bindings/<X>`, the heartbeat (E28), the write limit of
// one per minute per binding (A§3.5) and the cleanup of the maps. E-030b has no code for them.

import type { BridgeDatabase } from "../db/database.js";

export interface BindingStatus {
  readonly generation: number;
  readonly lastCompleteCheckAt: string | null;
  readonly pending: { readonly toApple: number; readonly toLfcp: number };
  readonly refused: number;
  /** An unknown outcome waiting for a person, or a batch to LFCP not confirmed final. */
  readonly unconfirmed: number;
}

export function bindingStatus(db: BridgeDatabase, binding: string): BindingStatus | undefined {
  const b = db
    .prepare("SELECT generation, last_complete_check_at AS at FROM bindings WHERE id = ?")
    .get(binding) as { generation: number; at: string | null } | undefined;
  if (b === undefined) return undefined;
  const n = (sql: string) => (db.prepare(sql).get(binding) as { n: number }).n;
  const unresolved = "id NOT IN (SELECT intent_id FROM intent_resolutions)";
  // The generation rule of delivery.ts (r3 P2-3): a to_lfcp failure still counts only while some
  // field's base was last finalized by this intent; a newer intent that finalized all its fields
  // leaves the failure recorded in the journal, not in the counters.
  const owns = `EXISTS (SELECT 1 FROM bases WHERE bases.intent_id = intents.id)`;
  // A refusal Try again dropped from the replica (a resend of its own) stays until that resend
  // is delivered (`settleRetried`), though its bases were taken over by the resend.
  const resending = `coalesce(json_extract(last_error_json, '$.dropped'), 0) = 1`;
  const open = "state IN ('prepared','effecting','applied')";
  return Object.freeze({
    generation: b.generation,
    lastCompleteCheckAt: b.at,
    pending: Object.freeze({
      toApple: n(
        `SELECT count(*) AS n FROM intents WHERE binding_id = ? AND direction = 'to_apple' AND ${open}`,
      ),
      toLfcp: n(
        `SELECT count(*) AS n FROM intents WHERE binding_id = ? AND direction = 'to_lfcp' AND ${open}`,
      ),
    }),
    refused: n(
      `SELECT count(*) AS n FROM intents WHERE binding_id = ? AND state = 'refused' AND ${unresolved}
         AND (direction = 'to_apple' OR ${owns} OR ${resending})`,
    ),
    unconfirmed: n(
      `SELECT count(*) AS n FROM intents WHERE binding_id = ? AND ((state = 'quarantined'
         AND state_reason = 'unknown_outcome' AND ${unresolved}) OR (direction = 'to_lfcp'
         AND state = 'finalized' AND coalesce(batch_status, '') NOT IN ('accepted','noop')
         AND ${owns}))`,
    ),
  });
}

/** A check that saw the whole section and the whole list (A§3.5 "Up to date" ≤ 75 min). */
export function markCompleteCheck(db: BridgeDatabase, binding: string, at: string): void {
  db.prepare("UPDATE bindings SET last_complete_check_at = ? WHERE id = ?").run(at, binding);
}

/** A new generation of the binding (turn-off/on, remove): requests for the old one are stale. */
export function nextGeneration(db: BridgeDatabase, binding: string): number {
  return (
    db
      .prepare("UPDATE bindings SET generation = generation + 1 WHERE id = ? RETURNING generation")
      .get(binding) as { generation: number }
  ).generation;
}

/**
 * The open lifecycle op of a binding (A§6.3, A§3 `bindings/<X>.lifecycle`): its op and phase, so a
 * plugin can tell a Remove's wait from an ordinary pause. `undefined` when no op is open.
 */
export function openLifecycle(
  db: BridgeDatabase,
  binding: string,
): { readonly op: string; readonly phase: string } | undefined {
  return db
    .prepare("SELECT op, phase FROM lifecycle_ops WHERE binding_id = ? AND ended_at IS NULL")
    .get(binding) as { op: string; phase: string } | undefined;
}
