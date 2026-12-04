import type { OpHandler } from "../control/client.js";
import type { BridgeDatabase } from "../db/database.js";
import { retryCandidates, retryRejected } from "../lfcp/delivery.js";

/**
 * The `retry-helper` op: Try again on a partly-synced binding is a new pass by generation rules
 * (A§7.2). The conflicts it covers are those of the binding at admission (stored as the row's
 * `effect_ids`); a failure that comes later is left for its own Try again.
 */
export function retryHelperOp(
  db: BridgeDatabase,
  pass: (bindingId: string) => Promise<unknown>,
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
      retryRejected(db, b.id, Date.now, row.effectIds);
      const out = (await pass(b.id)) as { kind?: string } | undefined;
      // A pass that did not run (Reminders not ready, helper stalled) is asked again later.
      if (out?.kind === "skipped") return { repeat: "helper_unavailable" };
      return { state: "applied" };
    },
  };
}
