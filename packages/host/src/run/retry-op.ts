import type { OpHandler } from "../control/client.js";
import type { BridgeDatabase } from "../db/database.js";
import {
  type ResendPort,
  resendRefused,
  retryCandidates,
  retryRejected,
  settleRetried,
} from "../lfcp/delivery.js";

/**
 * The `retry-helper` op: Try again on a partly-synced binding is a new pass by generation rules
 * (A§7.2). The conflicts it covers are those of the binding at admission (stored as the row's
 * `effect_ids`); a failure that comes later is left for its own Try again. With a `resend` port
 * (the binding's SDK client and replica) the refused changes are dropped from the replica first,
 * so the resend does not build on the refused change (`resendRefused`); the item stays
 * partly-synced until the resend is delivered (`settleRetried`).
 */
export function retryHelperOp(
  db: BridgeDatabase,
  pass: (bindingId: string) => Promise<unknown>,
  resend?: (bindingId: string) => ResendPort | undefined,
): OpHandler {
  const live = (id: string | null | undefined) =>
    id === null || id === undefined
      ? undefined
      : (db.prepare("SELECT id FROM bindings WHERE id = ? AND state <> 'removed'").get(id) as
          | { id: string }
          | undefined);
  return {
    check: (_entry, binding) =>
      live(binding) === undefined ? { state: "rejected", code: "unknown_binding" } : undefined,
    plan: (_entry, binding) => (binding === undefined ? [] : retryCandidates(db, binding)),
    run: async ({ row, effect }) => {
      const b = live(row.binding);
      if (b === undefined) return { state: "stale", code: "stale_generation" };
      if (!effect()) return { state: "stale", code: "stale_generation" };
      const port = resend?.(b.id);
      if (port === undefined) retryRejected(db, b.id, Date.now, row.effectIds);
      else {
        try {
          await resendRefused(db, b.id, port, Date.now, row.effectIds);
        } catch {
          // The SDK could not drop the refused change now (the section is not open, the
          // connection is not ready): nothing changed, the request is asked again later.
          return { repeat: "helper_unavailable" };
        }
      }
      const out = (await pass(b.id)) as { kind?: string } | undefined;
      // A pass that did not run (Reminders not ready, helper stalled) is asked again later.
      if (out?.kind === "skipped") return { repeat: "helper_unavailable" };
      // Nothing to resend (the person's value is the server's now): the refusal ends here.
      settleRetried(db, b.id);
      return { state: "applied" };
    },
  };
}
