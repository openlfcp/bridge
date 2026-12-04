import type { OpHandler } from "../control/client.js";
import type { BridgeDatabase } from "../db/database.js";
import { retryRejected } from "../lfcp/delivery.js";

/**
 * The `retry-helper` op: Try again on a partly-synced binding is a new pass by generation rules
 * (A§7.2). Resolves the binding's current-generation delivery conflicts, then runs its pass.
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
    run: async ({ row }) => {
      const b = live(row.binding);
      if (b === undefined) return { state: "rejected", code: "unknown_binding" };
      retryRejected(db, b.id);
      await pass(b.id);
      return { state: "applied" };
    },
  };
}
