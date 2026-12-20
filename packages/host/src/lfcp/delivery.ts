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
// IDs and the rejection. A field whose refusal a [Try again] reopened
// (retryRefused) stays reopened when the batch reports more evidence later.

import { randomUUID } from "node:crypto";
import { type Field, sameProjection } from "@openlfcp/bridge-reminders/adapter";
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
          settleRetried(db, intent.binding_id, now, { ackedIntentId: intent.id });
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
    `SELECT id FROM conflicts WHERE intent_id = ? AND field = ?
       AND resolution IN ('retried', 'try_again')
       AND kind IN ('lfcp_rejected', 'lfcp_partial')`,
  );
  const conflicted: string[] = [];
  const recordedOnly: string[] = [];
  const retried: string[] = [];
  for (const field of fields) {
    const b = base.get(intent.binding_id, intent.task_id, field) as
      | { intent_id: string | null; apple_proj_json: string | null }
      | undefined;
    if (b?.intent_id !== intent.id) {
      // Finalized by a newer intent since (or never by this one): its base stands.
      recordedOnly.push(field);
      continue;
    }
    const reopened = retriedConflict.get(intent.id, field) as { id: string } | undefined;
    if (reopened !== undefined) {
      // A person's [Try again] already reopened it (retryRefused; `try_again` is what an earlier
      // bridge wrote): the next pass sends the change again, and more evidence of this batch
      // neither holds the field nor moves its base; the classification follows the evidence.
      db.prepare("UPDATE conflicts SET kind = ? WHERE id = ?").run(kind, reopened.id);
      retried.push(field);
      continue;
    }
    conflicted.push(field);
    const existing = openConflict.get(intent.id, field) as { id: string } | undefined;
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
      retried,
    },
  });
  return partial ? "partial" : "refused";
}

const REFUSED_UNRESOLVED = `SELECT id, kind FROM intents WHERE binding_id = ? AND direction = 'to_lfcp'
     AND state = 'refused' AND id NOT IN (SELECT intent_id FROM intent_resolutions)`;

const RETRIED_CONFLICTS = `SELECT c.id, c.task_id, c.field FROM conflicts c
     JOIN bases s ON s.binding_id = c.binding_id AND s.task_id = c.task_id
       AND s.field = c.field AND s.intent_id = c.intent_id
    WHERE c.intent_id = ? AND c.resolved_at IS NULL
      AND c.kind IN ('lfcp_rejected', 'lfcp_partial')`;

/**
 * The ids of the conflicts a [Try again] asked now would reopen (retryRefused): planned when the
 * request is admitted, so a refusal that comes later is left for its own [Try again].
 */
export function retryCandidates(db: BridgeDatabase, binding: string): string[] {
  const conflicts = db.prepare(RETRIED_CONFLICTS);
  return (db.prepare(REFUSED_UNRESOLVED).all(binding) as { id: string }[])
    .flatMap((i) => (conflicts.all(i.id) as { id: string }[]).map((c) => c.id))
    .sort();
}

/**
 * A person's [Try again] on a partly-synced binding (A§7.2): the next pass reconsiders the
 * refused changes by the generation rule. A field this refused intent still finalized gets its
 * `lfcp_rejected` / `lfcp_partial` conflict resolved and its Apple base set back to the LFCP
 * value the refused write was planned on (else the LFCP base), so the planner sees the Apple
 * change again even when the replica still shows the refused value. When the replica showed
 * something else at the rejection (a newer LFCP edit), its LFCP base goes back to that planned
 * value too: the write is reconsidered against its original basis, and the newer LFCP edit is a
 * conflict there (B14) rather than an unchanged side. A field finalized by a newer intent keeps its base and its
 * conflict; other conflicts (unknown_outcome, …) are left alone. The refused intent keeps its
 * bases, so it stays partly-synced until a newer write or decision takes them over
 * (settleRetried). `only` limits it to the conflicts a [Try again] was admitted with
 * (retryCandidates); a refusal that came later waits for its own. Returns how many fields are
 * retried.
 */
export function retryRefused(
  db: BridgeDatabase,
  binding: string,
  now: () => number = Date.now,
  only?: readonly string[],
): number {
  const iso = new Date(now()).toISOString();
  const admitted = only === undefined ? undefined : new Set(only);
  return db
    .transaction((): number => {
      const intents = db.prepare(REFUSED_UNRESOLVED).all(binding) as {
        id: string;
        kind: string;
      }[];
      const conflicts = db.prepare(RETRIED_CONFLICTS);
      const rebaseApple = db.prepare(
        `UPDATE bases SET apple_proj_json = coalesce(
             (SELECT basis_json -> ('$.pL.' || bases.field) FROM intents WHERE id = bases.intent_id),
             lfcp_proj_json), updated_at = ?
           WHERE binding_id = ? AND task_id = ? AND field = ?`,
      );
      const basisOf = db.prepare(
        `SELECT s.lfcp_proj_json, i.basis_json FROM bases s JOIN intents i ON i.id = s.intent_id
          WHERE s.binding_id = ? AND s.task_id = ? AND s.field = ?`,
      );
      const rebaseLfcp = db.prepare(
        `UPDATE bases SET lfcp_proj_json = ?, lfcp_shadow_json = ?
           WHERE binding_id = ? AND task_id = ? AND field = ?`,
      );
      const rebase = (task: string, field: string) => {
        const r = basisOf.get(binding, task, field) as
          | { lfcp_proj_json: string | null; basis_json: string }
          | undefined;
        rebaseApple.run(iso, binding, task, field);
        if (r === undefined) return;
        const basis = JSON.parse(r.basis_json) as {
          pL?: Record<string, unknown>;
          pA?: Record<string, unknown>;
          shadow?: Record<string, unknown>;
        };
        if (basis.pL === undefined || !Object.hasOwn(basis.pL, field)) return;
        // The replica showed the refused value at the rejection: its LFCP base stays (resend).
        const lfcpBase =
          r.lfcp_proj_json === null ? null : (JSON.parse(r.lfcp_proj_json) as unknown);
        if (sameProjection(field as Field, lfcpBase, basis.pA?.[field] ?? null)) return;
        // Anything else (a newer LFCP edit): the write's own basis, so that edit is a change.
        const shadow = field === "status" || field === "priority" ? basis.shadow?.[field] : null;
        rebaseLfcp.run(
          JSON.stringify(basis.pL[field] ?? null),
          JSON.stringify(shadow ?? null),
          binding,
          task,
          field,
        );
      };
      const resolve = db.prepare(
        "UPDATE conflicts SET resolved_at = ?, resolution = 'retried' WHERE id = ?",
      );
      // An import's status is not a change of it (the Task starts open): its base is released so
      // the fields sent again settle the import once they finalize (settleRetried).
      const releaseStatus = db.prepare(
        `UPDATE bases SET intent_id = NULL, updated_at = ?
           WHERE binding_id = ? AND task_id = ? AND field = 'status' AND intent_id = ?`,
      );
      let retried = 0;
      for (const i of intents) {
        const fields = (
          conflicts.all(i.id) as { id: string; task_id: string; field: string }[]
        ).filter((c) => admitted === undefined || admitted.has(c.id));
        if (fields.length === 0) continue;
        for (const c of fields) {
          rebase(c.task_id, c.field);
          resolve.run(iso, c.id);
          retried++;
        }
        if (i.kind === "create_task")
          for (const task of new Set(fields.map((c) => c.task_id)))
            releaseStatus.run(iso, binding, task, i.id);
      }
      settleRetried(db, binding, now);
      return retried;
    })
    .immediate();
}

/**
 * A refused intent a [Try again] reopened is resolved `retried` once its resend is delivered:
 * it has no open conflict, finalizes no base any more (a newer write or decision took its fields
 * over) and no later to_lfcp intent of the same Task is still being sent or waits for its ACK
 * (A§7.2: partly-synced until delivered, not merely sent). An ACK of `ackedIntentId` counts only
 * when that intent is the refused one's replacement (authored after it, carrying one of its
 * fields), not an older or unrelated change's ACK. `nothingResent`: the pass planned no resend
 * (the person's value is the server's now), so there is nothing to wait for. The refused intent
 * keeps its state and evidence. A new refusal is a new intent.
 */
export function settleRetried(
  db: BridgeDatabase,
  binding: string,
  now: () => number = Date.now,
  options: { readonly ackedIntentId?: string; readonly nothingResent?: boolean } = {},
): void {
  db.prepare(
    `INSERT OR IGNORE INTO intent_resolutions (intent_id, resolution, resolved_at)
       SELECT i.id, 'retried', ? FROM intents i
        WHERE i.binding_id = ? AND i.direction = 'to_lfcp' AND i.state = 'refused'
          AND i.id NOT IN (SELECT intent_id FROM intent_resolutions)
          AND EXISTS (SELECT 1 FROM conflicts c WHERE c.intent_id = i.id
                        AND c.resolution IN ('retried', 'try_again'))
          AND NOT EXISTS (SELECT 1 FROM conflicts c WHERE c.intent_id = i.id AND c.resolved_at IS NULL)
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
          AND (? IS NOT NULL OR ? = 1 OR NOT EXISTS (SELECT 1 FROM bases s
                WHERE s.binding_id = i.binding_id AND s.task_id = i.task_id AND s.intent_id = i.id))
          AND (coalesce(json_extract(i.last_error_json, '$.dropped'), 0) = 0
               OR NOT EXISTS (SELECT 1 FROM intents n
                               WHERE n.binding_id = i.binding_id AND n.task_id = i.task_id
                                 AND n.direction = 'to_lfcp' AND n.id <> i.id
                                 AND n.created_at >= i.created_at
                                 AND (n.state IN ('prepared','effecting','applied')
                                      OR (n.state = 'finalized'
                                          AND coalesce(n.batch_status, '') NOT IN ('accepted','noop')))))`,
  ).run(
    new Date(now()).toISOString(),
    binding,
    options.ackedIntentId ?? null,
    options.ackedIntentId ?? null,
    options.nothingResent === true ? 1 : 0,
  );
}

/** What a resend needs of the SDK and the replica (see `dropRefused`, `resendRefused`). */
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

/** The refused intents of the conflicts a [Try again] covers, in the order they were authored. */
function coveredRefused(
  db: BridgeDatabase,
  binding: string,
  only: readonly string[] | undefined,
): RefusedRow[] {
  return db
    .prepare(
      `SELECT id, task_id, kind, fields_json, last_error_json FROM intents
        WHERE id IN (SELECT c.intent_id FROM conflicts c
                      WHERE c.binding_id = ? AND c.id IN (SELECT value FROM json_each(?)))
        ORDER BY created_at, id`,
    )
    .all(binding, JSON.stringify(only ?? retryCandidates(db, binding))) as RefusedRow[];
}

const evidenceOf = (intent: RefusedRow) =>
  JSON.parse(intent.last_error_json ?? "{}") as { unitIds?: string[]; dropped?: boolean };

/**
 * Step 1 of a deliverable Try again (async, before the pass). A change the server refused for
 * good stays in the SDK's replica as a blocked outbound item, and anything authored after it lists
 * its hash as a dependency, so a peer that never received it would keep the resend pending. This
 * drops the refused units of the covered intents from the replica (one drop, once per intent) and
 * remembers it in the intent's evidence. A failed drop throws and changes nothing, so a repeated
 * request tries it again.
 */
export async function dropRefused(
  db: BridgeDatabase,
  binding: string,
  port: ResendPort,
  only?: readonly string[],
): Promise<void> {
  const pending = coveredRefused(db, binding, only).filter((i) => evidenceOf(i).dropped !== true);
  const units = pending.flatMap((i) => evidenceOf(i).unitIds ?? []);
  if (units.length > 0) await port.drop(units);
  for (const intent of pending)
    db.prepare("UPDATE intents SET last_error_json = ? WHERE id = ?").run(
      JSON.stringify({ ...evidenceOf(intent), dropped: true }),
      intent.id,
    );
}

/**
 * Step 2 (sync, as the pass's `before`): reopens the refused fields (`retryRefused`) and puts
 * the bases on the server's state, the replica after the rollback of `dropRefused`:
 * - an update or completion: both bases of the refused fields become the replica's value, so the
 *   next pass sees the person's value as a change on the server's basis, never on top of the
 *   rejected hash;
 * - an import (`create_task`): the Task is gone from the replica, so its link becomes the
 *   `import_released` tombstone and its bases go: the reminder is a new import (same stable Task
 *   id), a fresh creation.
 * The refused intent stays partly-synced until the resend is delivered (`settleRetried`).
 * Returns how many fields are reopened.
 */
export function resendRefused(
  db: BridgeDatabase,
  binding: string,
  current: CurrentLfcp,
  now: () => number = Date.now,
  only?: readonly string[],
): number {
  return db
    .transaction((): number => {
      const at = new Date(now()).toISOString();
      // First: eligibility reads the bases the steps below rewrite or remove.
      const covered = coveredRefused(db, binding, only);
      const reopened = retryRefused(db, binding, now, only);
      for (const intent of covered) {
        if (intent.kind === "create_task") {
          db.prepare(
            `UPDATE links SET state = 'unlinked', state_reason = 'import_released',
               updated_at = ?
             WHERE binding_id = ? AND task_id = ? AND state IN ('linked','pending_lfcp_create')`,
          ).run(at, binding, intent.task_id);
          db.prepare("DELETE FROM bases WHERE binding_id = ? AND task_id = ?").run(
            binding,
            intent.task_id,
          );
          continue;
        }
        for (const field of JSON.parse(intent.fields_json) as string[]) {
          const held = db
            .prepare(
              `SELECT 1 FROM bases WHERE binding_id = ? AND task_id = ? AND field = ? AND intent_id = ?`,
            )
            .get(binding, intent.task_id, field, intent.id);
          if (held === undefined) continue;
          const v = current(intent.task_id, field);
          // A newer LFCP edit made before the rejection: `retryRefused` put the bases on the
          // write's own basis, so that edit stays a change and wins the conflict (B14).
          const written = db
            .prepare("SELECT basis_json FROM intents WHERE id = ?")
            .get(intent.id) as { basis_json: string } | undefined;
          const pL = (JSON.parse(written?.basis_json ?? "{}") as { pL?: Record<string, unknown> })
            .pL;
          if (
            pL !== undefined &&
            Object.hasOwn(pL, field) &&
            !sameProjection(field as Field, pL[field] ?? null, v.proj)
          )
            continue;
          db.prepare(
            `UPDATE bases SET lfcp_proj_json = ?, lfcp_shadow_json = ?, apple_proj_json = ?, updated_at = ?
               WHERE binding_id = ? AND task_id = ? AND field = ?`,
          ).run(
            JSON.stringify(v.proj),
            JSON.stringify(v.shadow),
            JSON.stringify(v.proj),
            at,
            binding,
            intent.task_id,
            field,
          );
        }
      }
      return reopened;
    })
    .immediate();
}
