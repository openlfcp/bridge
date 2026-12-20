// Delivery of to_lfcp intents (D-010 §5.9, R2-10; r3 P2-3): what the batch
// status of an intent's commit means for the intent, its fields' bases and
// conflicts, in one bridge.sqlite transaction.
//
// | batch                                   | here                                              |
// | receipt with no unitIds (no-op)         | delivered at once (the SDK keeps it `saved`)      |
// | saved, pending                          | syncing                                           |
// | accepted                                | delivered (releaseReceipt later); not final: an   |
// |                                         | ACKed unit the server lost is offered again → pending |
// | evidence-unavailable                    | unconfirmed, never green                          |
// | rejected, acceptedUnitIds empty         | refused; per field, by generation (below)         |
// | rejected, acceptedUnitIds not empty     | partial; per field, by the same generation rule   |
// | blocked                                 | hold access_refused → revocationStatus            |
//
// The generation rule (both rejected rows, r3 P2-3): a field whose base was
// last finalized by this intent (`bases.intent_id = id`) gets a conflict
// (`lfcp_rejected` / `lfcp_partial`) and its LFCP base becomes the projection
// of the replica **now**; a field finalized by a newer intent since keeps its
// base, and the refusal is only recorded (journal, the intent's evidence).
// The refused intent keeps its evidence: the SDK's status, the accepted unit
// IDs and the rejection.

import { randomUUID } from "node:crypto";
import type { BatchStatus } from "@openlfcp/client";
import { toHex } from "@openlfcp/core";
import type { BridgeDatabase } from "../db/database.js";
import { Holds } from "../db/holds.js";
import { Journal } from "../db/journal.js";

/** The projection and exact value of a field of a Task in the replica now (PR 8's projections). */
export type CurrentLfcp = (
  taskId: string,
  field: string,
) => { readonly proj: unknown; readonly shadow: unknown };

export type Delivery =
  | "delivered"
  | "syncing"
  | "unconfirmed"
  | "refused"
  | "partial"
  | "blocked"
  /** The same status again, or a final one already recorded: nothing changed. */
  | "unchanged"
  /** No to_lfcp intent has this operation ID (not the bridge's). */
  | "unknown-intent";

export interface DeliveryOptions {
  readonly current: CurrentLfcp;
  readonly now?: () => number;
  /** A blocked batch: the access tracker asks revocationStatus (§5.9). */
  readonly onBlocked?: (resourceHex: string) => void;
}

interface IntentRow {
  id: string;
  binding_id: string;
  task_id: string;
  fields_json: string;
  state: string;
  batch_status: string | null;
  accepted_unit_ids_json: string | null;
}

/** Applies one batch status of the commit `status.operationId` (§5.9). */
export function deliver(
  db: BridgeDatabase,
  status: BatchStatus,
  options: DeliveryOptions,
): Delivery {
  const now = options.now ?? Date.now;
  const iso = () => new Date(now()).toISOString();
  const journal = new Journal(db, now);
  let blockedResource: string | undefined;
  const result = db
    .transaction((): Delivery => {
      const intent = db
        .prepare(
          "SELECT id, binding_id, task_id, fields_json, state, batch_status, accepted_unit_ids_json FROM intents WHERE operation_id = ? AND direction = 'to_lfcp'",
        )
        .get(status.operationId) as IntentRow | undefined;
      if (intent === undefined) return "unknown-intent";
      const name = status.unitIds.length === 0 ? "noop" : status.status;
      const accepted = status.acceptedUnitIds.map(toHex).sort();
      const keptAccepted = (JSON.parse(intent.accepted_unit_ids_json ?? "[]") as string[]).sort();
      const sameEvidence =
        accepted.length === keptAccepted.length && accepted.every((u, i) => u === keptAccepted[i]);
      // A no-op receipt is delivered for good; a rejection stays one (the SDK keeps it) and
      // only its evidence may grow. Anything else follows the SDK: an accepted batch whose
      // units the server lost is offered again, pending until a new ACK (review PR 3b #6).
      if (intent.batch_status === "noop") return "unchanged";
      if (intent.batch_status === "rejected" && name !== "rejected") return "unchanged";
      if (intent.batch_status === name && sameEvidence) return "unchanged";
      const setStatus = db.prepare(
        "UPDATE intents SET batch_status = ?, accepted_unit_ids_json = ? WHERE id = ?",
      );
      const acceptedJson = JSON.stringify(accepted);
      switch (name) {
        case "noop":
        case "accepted":
          setStatus.run(name, acceptedJson, intent.id);
          // A resend of a refused change that is now delivered ends its refusal.
          settleRetried(db, intent.binding_id, now, intent.id);
          return "delivered";
        case "saved":
        case "pending":
          setStatus.run(name, acceptedJson, intent.id);
          return "syncing";
        case "evidence-unavailable":
          setStatus.run(name, acceptedJson, intent.id);
          return "unconfirmed";
        case "blocked": {
          setStatus.run(name, acceptedJson, intent.id);
          const binding = db
            .prepare("SELECT resource_id FROM bindings WHERE id = ?")
            .get(intent.binding_id) as { resource_id: string } | undefined;
          new Holds(db, now).set(intent.binding_id, "access_refused", {
            operationId: status.operationId,
          });
          blockedResource = binding?.resource_id;
          return "blocked";
        }
        case "rejected":
          return rejected(db, intent, status, accepted, options.current, iso, journal);
        default:
          return "unchanged";
      }
    })
    .immediate();
  if (blockedResource !== undefined) options.onBlocked?.(blockedResource);
  return result;
}

/**
 * A rejection, first reported or with more evidence since (a NACK of one
 * unit, then an ACK of another: both reports are "rejected", review PR 3b
 * #5). The generation rule applies on every report: a field this intent last
 * finalized gets (or keeps) its conflict, now classified by the evidence;
 * a field finalized by a newer intent is only recorded.
 */
function rejected(
  db: BridgeDatabase,
  intent: IntentRow,
  status: BatchStatus,
  accepted: readonly string[],
  current: CurrentLfcp,
  iso: () => string,
  journal: Journal,
): Delivery {
  const partial = accepted.length > 0;
  const kind = partial ? "lfcp_partial" : "lfcp_rejected";
  const again = intent.batch_status === "rejected";
  db.prepare(
    `UPDATE intents SET state = 'refused', state_reason = ?, batch_status = 'rejected',
       accepted_unit_ids_json = ?, last_error_json = ? WHERE id = ?`,
  ).run(
    kind,
    JSON.stringify(accepted),
    JSON.stringify({
      code: status.rejection?.code ?? null,
      unitIds: (status.rejection?.unitIds ?? []).map(toHex),
      unitIdsAll: status.unitIds.map(toHex),
    }),
    intent.id,
  );
  const fields = JSON.parse(intent.fields_json) as string[];
  const base = db.prepare(
    "SELECT intent_id, apple_proj_json FROM bases WHERE binding_id = ? AND task_id = ? AND field = ?",
  );
  const openConflict = db.prepare(
    `SELECT id FROM conflicts WHERE intent_id = ? AND field = ? AND resolved_at IS NULL
       AND kind IN ('lfcp_rejected', 'lfcp_partial')`,
  );
  const retriedConflict = db.prepare(
    `SELECT id FROM conflicts WHERE intent_id = ? AND field = ? AND resolution = 'try_again'
       AND kind IN ('lfcp_rejected', 'lfcp_partial')`,
  );
  const conflicted: string[] = [];
  const recordedOnly: string[] = [];
  for (const field of fields) {
    const b = base.get(intent.binding_id, intent.task_id, field) as
      | { intent_id: string | null; apple_proj_json: string | null }
      | undefined;
    if (b?.intent_id !== intent.id) {
      // Finalized by a newer intent since (or never by this one): its base stands.
      recordedOnly.push(field);
      continue;
    }
    conflicted.push(field);
    const existing = openConflict.get(intent.id, field) as { id: string } | undefined;
    const retried = retriedConflict.get(intent.id, field) as { id: string } | undefined;
    if (existing === undefined && retried !== undefined) {
      // Try again already resolved this generation's conflict: a later report of the same batch
      // (another unit's ACK) adds evidence but must not hold the field again.
      db.prepare("UPDATE conflicts SET kind = ? WHERE id = ?").run(kind, retried.id);
      continue;
    }
    if (existing !== undefined) {
      // Already reported: the classification follows the evidence; the base is the replica's.
      db.prepare("UPDATE conflicts SET kind = ? WHERE id = ?").run(kind, existing.id);
      continue;
    }
    const now = current(intent.task_id, field);
    db.prepare(
      `UPDATE bases SET lfcp_proj_json = ?, lfcp_shadow_json = ?, updated_at = ?
         WHERE binding_id = ? AND task_id = ? AND field = ?`,
    ).run(
      JSON.stringify(now.proj),
      JSON.stringify(now.shadow),
      iso(),
      intent.binding_id,
      intent.task_id,
      field,
    );
    db.prepare(
      `INSERT INTO conflicts (id, binding_id, task_id, field, kind, lfcp_json, apple_json, intent_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      randomUUID(),
      intent.binding_id,
      intent.task_id,
      field,
      kind,
      JSON.stringify(now.proj),
      b.apple_proj_json,
      intent.id,
      iso(),
    );
  }
  journal.append("warn", partial ? "delivery.partial" : "delivery.rejected", {
    bindingId: intent.binding_id,
    taskId: intent.task_id,
    params: {
      intent: intent.id,
      task: intent.task_id,
      code: status.rejection?.code ?? null,
      accepted,
      again,
      conflicts: conflicted,
      recordedOnly,
    },
  });
  return partial ? "partial" : "refused";
}

const RETRY_ELIGIBLE = `resolved_at IS NULL
                 AND kind IN ('lfcp_rejected', 'lfcp_partial')
                 AND intent_id IS NOT NULL
                 AND EXISTS (SELECT 1 FROM bases b
                               WHERE b.binding_id = conflicts.binding_id
                                 AND b.task_id = conflicts.task_id
                                 AND b.field = conflicts.field
                                 AND b.intent_id = conflicts.intent_id)`;

/** Ids of the conflicts a Try again asked now covers (see `retryRejected`). */
export function retryCandidates(db: BridgeDatabase, bindingId: string): string[] {
  return (
    db
      .prepare(`SELECT id FROM conflicts WHERE binding_id = ? AND ${RETRY_ELIGIBLE} ORDER BY id`)
      .all(bindingId) as { id: string }[]
  ).map((r) => r.id);
}

/**
 * An explicit Try again on a partly-synced binding (A§7.2: a new pass by generation rules).
 * Resolves the open `lfcp_rejected` / `lfcp_partial` conflicts of the binding whose field is
 * still of the generation that failed (`bases.intent_id` is the conflict's intent): the field
 * is no longer held, so the next pass plans it again. The refused intent is not answered here:
 * the binding stays partly-synced until the resend is delivered (`settleRetried`). Other
 * conflict kinds and conflicts of a field a newer intent has finalized since are left as they
 * are. Returns the number of conflicts resolved.
 */
export function retryRejected(
  db: BridgeDatabase,
  bindingId: string,
  now: () => number = Date.now,
  only?: readonly string[],
): number {
  const resolve = db.prepare(
    `UPDATE conflicts SET resolved_at = ?, resolution = 'try_again'
       WHERE binding_id = ? AND id = ? AND ${RETRY_ELIGIBLE}`,
  );
  return db
    .transaction(() => {
      const at = new Date(now()).toISOString();
      let n = 0;
      for (const id of only ?? retryCandidates(db, bindingId))
        n += resolve.run(at, bindingId, id).changes;
      return n;
    })
    .immediate();
}

/**
 * The refused intents whose Try again has resolved every delivery conflict are answered
 * (intent_resolutions `try_again`: the binding's `refused` and N8's quiescence stop counting
 * them) once the resend is delivered (an ACK of `ackedIntentId` counts only when that intent
 * is the refused one's replacement: authored after it and carrying one of its fields, not an older or unrelated change's ACK): no later to_lfcp intent of the same Task is still being
 * sent or waits for its ACK. When Try again planned no resend (the person's value now equals
 * the server's), there is nothing to wait for and the refusal ends at once. The refused intent
 * keeps its state and evidence. Returns the number of intents answered.
 */
export function settleRetried(
  db: BridgeDatabase,
  bindingId: string,
  now: () => number = Date.now,
  ackedIntentId?: string,
): number {
  return db
    .prepare(
      `INSERT OR IGNORE INTO intent_resolutions (intent_id, resolution, resolved_at)
         SELECT i.id, 'try_again', ? FROM intents i
          WHERE i.binding_id = ? AND i.state = 'refused'
            AND i.state_reason IN ('lfcp_rejected', 'lfcp_partial')
            AND (? IS NULL OR EXISTS (SELECT 1 FROM intents a
                                       WHERE a.id <> i.id
                                         AND a.binding_id = i.binding_id
                                         AND a.direction = 'to_lfcp'
                                         AND a.state = 'finalized'
                                         AND a.batch_status IN ('accepted','noop')
                                         AND a.task_id = i.task_id
                                         AND a.created_at >= i.created_at
                                         AND EXISTS (SELECT 1 FROM json_each(a.fields_json) af
                                                      JOIN json_each(i.fields_json) rf
                                                        ON rf.value = af.value)))
            AND EXISTS (SELECT 1 FROM conflicts c WHERE c.intent_id = i.id
                          AND c.resolution = 'try_again')
            AND NOT EXISTS (SELECT 1 FROM conflicts c WHERE c.intent_id = i.id
                              AND c.resolved_at IS NULL
                              AND c.kind IN ('lfcp_rejected', 'lfcp_partial'))
            AND NOT EXISTS (SELECT 1 FROM intents n
                             WHERE n.binding_id = i.binding_id AND n.task_id = i.task_id
                               AND n.direction = 'to_lfcp' AND n.id <> i.id
                               AND n.created_at >= i.created_at
                               AND (n.state IN ('prepared','effecting','applied')
                                    OR (n.state = 'finalized'
                                        AND coalesce(n.batch_status, '') NOT IN ('accepted','noop'))))`,
    )
    .run(new Date(now()).toISOString(), bindingId, ackedIntentId ?? null)
    .changes;
}

/** What a resend needs of the SDK and the replica (see `resendRefused`). */
export interface ResendPort {
  /** Drops the refused units (hex ids) and rolls the replica back to the server's state. */
  drop(unitIds: readonly string[]): Promise<void>;
  /** The replica's value of a field now: after the rollback, the server's basis. */
  readonly current: CurrentLfcp;
}

interface RefusedRow {
  id: string;
  task_id: string;
  kind: string;
  fields_json: string;
  last_error_json: string | null;
}

/**
 * Try again on a refused change, deliverably. A change the server refused for good stays in the
 * SDK's replica as a blocked outbound item, and anything authored after it lists its hash as a
 * dependency, so a peer that never received it would keep the resend pending. Before the
 * conflicts are resolved (`retryRejected`), this drops the refused units from the replica
 * (once per intent) and puts the bases on the server's state:
 * - an update or completion: both bases of the refused fields become the replica's value after
 *   the rollback, so the next pass sees the person's value as a change on the server's basis;
 * - an import (`create_task`): the Task is gone from the replica, so its link becomes the
 *   `import_released` tombstone and its bases go: the reminder is a new import (same stable
 *   Task id), a fresh creation.
 * Returns the number of conflicts resolved. A failed drop throws and changes nothing for its
 * intent, so a repeated request tries it again.
 */
export async function resendRefused(
  db: BridgeDatabase,
  bindingId: string,
  port: ResendPort,
  now: () => number = Date.now,
  only?: readonly string[],
): Promise<number> {
  const ids = only ?? retryCandidates(db, bindingId);
  const covered = db
    .prepare(
      `SELECT id, task_id, kind, fields_json, last_error_json FROM intents
        WHERE id IN (SELECT intent_id FROM conflicts
                      WHERE binding_id = ? AND id IN (SELECT value FROM json_each(?))
                        AND ${RETRY_ELIGIBLE})
        ORDER BY created_at, id`,
    )
    .all(bindingId, JSON.stringify(ids)) as RefusedRow[];
  // One drop for every refused unit, in the order they were authored: a unit that built on
  // another is taken out with it (the SDK rolls the replica back once).
  const evidenceOf = (intent: RefusedRow) =>
    JSON.parse(intent.last_error_json ?? "{}") as { unitIds?: string[]; dropped?: boolean };
  const pending = covered.filter((intent) => evidenceOf(intent).dropped !== true);
  const units = pending.flatMap((intent) => evidenceOf(intent).unitIds ?? []);
  if (units.length > 0) await port.drop(units);
  for (const intent of pending)
    db.prepare("UPDATE intents SET last_error_json = ? WHERE id = ?").run(
      JSON.stringify({ ...evidenceOf(intent), dropped: true }),
      intent.id,
    );
  return db
    .transaction(() => {
      const at = new Date(now()).toISOString();
      // First: eligibility reads the bases the steps below rewrite or remove.
      const resolved = retryRejected(db, bindingId, now, ids);
      for (const intent of covered) {
        if (intent.kind === "create_task") {
          db.prepare(
            `UPDATE links SET state = 'unlinked', state_reason = 'import_released',
               rem_external_id = NULL, rem_id_cache = NULL, updated_at = ?
             WHERE binding_id = ? AND task_id = ? AND state IN ('linked','pending_lfcp_create')`,
          ).run(at, bindingId, intent.task_id);
          db.prepare("DELETE FROM bases WHERE binding_id = ? AND task_id = ?").run(
            bindingId,
            intent.task_id,
          );
          continue;
        }
        for (const field of JSON.parse(intent.fields_json) as string[]) {
          const held = db
            .prepare(
              `SELECT 1 FROM bases WHERE binding_id = ? AND task_id = ? AND field = ? AND intent_id = ?`,
            )
            .get(bindingId, intent.task_id, field, intent.id);
          if (held === undefined) continue;
          const v = port.current(intent.task_id, field);
          db.prepare(
            `UPDATE bases SET lfcp_proj_json = ?, lfcp_shadow_json = ?, apple_proj_json = ?, updated_at = ?
               WHERE binding_id = ? AND task_id = ? AND field = ?`,
          ).run(
            JSON.stringify(v.proj),
            JSON.stringify(v.shadow),
            JSON.stringify(v.proj),
            at,
            bindingId,
            intent.task_id,
            field,
          );
        }
      }
      return resolved;
    })
    .immediate();
}
