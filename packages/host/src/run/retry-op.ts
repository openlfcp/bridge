import type { OpHandler } from "../control/client.js";
import type { BridgeDatabase } from "../db/database.js";
import { retryRejected } from "../lfcp/delivery.js";

/**
 * The `retry-helper` op: Try again on a partly-synced binding is a new pass by generation rules
 * (A§7.2). Resolves the binding's current-generation delivery conflicts, then runs its pass.
 * The release is the op's first effect: `effect()` is asked before it (A§3.3), and a pass that
 * did not run (`skipped`) takes the release back, so the refusal stays visible and the op repeats.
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
  const undo = (bindingId: string, at: string) =>
    db.transaction(() => {
      db.prepare(
        `DELETE FROM intent_resolutions WHERE resolution = 'try_again' AND resolved_at = ?
           AND intent_id IN (SELECT id FROM intents WHERE binding_id = ?)`,
      ).run(at, bindingId);
      db.prepare(
        `UPDATE conflicts SET resolved_at = NULL, resolution = NULL
           WHERE binding_id = ? AND resolution = 'try_again' AND resolved_at = ?`,
      ).run(bindingId, at);
    })();
  return {
    check: (_entry, binding) =>
      live(binding) === undefined ? { state: "rejected", code: "unknown_binding" } : undefined,
    // The conflicts open at admission are this request's scope; a repeat keeps it (A§7.2), so a
    // refusal that appears later stays open until the user asks again.
    plan: (_entry, binding) =>
      live(binding) === undefined
        ? []
        : (
            db
              .prepare(
                `SELECT id FROM conflicts WHERE binding_id = ? AND resolved_at IS NULL
                   AND kind IN ('lfcp_rejected', 'lfcp_partial') ORDER BY id`,
              )
              .all(binding) as { id: string }[]
          ).map((r) => r.id),
    run: async ({ row, effect }) => {
      const b = live(row.binding);
      if (b === undefined) return { state: "rejected", code: "unknown_binding" };
      if (!effect()) return { state: "applied" };
      const at = Date.now();
      retryRejected(db, b.id, () => at, row.effectIds);
      const out = await pass(b.id);
      if (
        typeof out === "object" &&
        out !== null &&
        (out as { kind?: unknown }).kind === "skipped"
      ) {
        undo(b.id, new Date(at).toISOString());
        return { repeat: "helper_unavailable" };
      }
      return { state: "applied" };
    },
  };
}
