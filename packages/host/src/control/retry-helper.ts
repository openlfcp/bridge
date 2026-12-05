// The op `retry-helper` of `C` (A§3.2, §7.2): a person's [Try again] on a binding held by
// helper_unavailable (Reminders does not answer) or helper_stall (it got stuck on the list). The
// limits are TryAgain's (db/attention.ts): once per 15 minutes; after three failures within 24
// hours, needs-attention and support. A try lifts the hold and tells the run process at once,
// which resumes the supervisor or forgets the list's stalls (run/machine.ts onHoldsLifted), then
// passes again. On a partly-synced binding without such a hold,
// [Try again] passes it again, and that pass reopens its refused changes (retryRefused) once it
// reads Reminders (A§7.2: by delivery's generation rules).

import { TryAgain, type TryAgainReason, type TryAgainResult } from "../db/attention.js";
import type { BridgeDatabase } from "../db/database.js";
import { Holds } from "../db/holds.js";
import { retryRefused } from "../lfcp/delivery.js";
import { partlySynced } from "../needs-attention.js";
import type { OpHandler } from "./client.js";

/** The reason a [Try again] on `binding` is for: helper_unavailable first (it is the wider one). */
export function tryAgainReason(db: BridgeDatabase, binding: string): TryAgainReason | undefined {
  const holds = new Holds(db);
  if (holds.has(binding, "helper_unavailable")) return "helper_unavailable";
  if (holds.has(binding, "helper_stall")) return "helper_stall";
  return undefined;
}

/** [Try again] on `binding`, from `C` or the menu. */
export function tryAgain(
  db: BridgeDatabase,
  binding: string,
  now: () => number = Date.now,
): TryAgainResult {
  const reason = tryAgainReason(db, binding);
  if (reason === undefined) return { kind: "not_held" };
  return new TryAgain(db, now).attempt(binding, reason);
}

export function retryHelperOp(o: {
  readonly db: BridgeDatabase;
  readonly now?: () => number;
  /**
   * A new pass of the binding (partly-synced's [Try again]); `before` reopens the refused
   * changes and is run by the pass once it reads Reminders, not before (A§7.2).
   */
  readonly pass?: (binding: string, before: () => void) => void;
  /** A try lifted `reason`: the supervisor resumes or the list's stalls are forgotten. */
  readonly lifted?: (reason: TryAgainReason) => void;
}): OpHandler {
  return {
    // SERVICE-CONTROL-PROFILE-01 §6.1: a binding-scoped op names its binding and generation.
    check: (entry, binding) =>
      binding === undefined || (entry as { generation?: unknown }).generation === undefined
        ? { state: "rejected", code: "not_permitted" }
        : undefined,
    run: async ({ row, effect }) => {
      if (!effect()) return { state: "failed", code: "not_permitted" };
      const binding = row.binding ?? "";
      const reason = tryAgainReason(o.db, binding);
      const r = tryAgain(o.db, binding, o.now);
      if (r.kind === "tried" && reason !== undefined) o.lifted?.(reason);
      if (r.kind === "not_held" && partlySynced(o.db, binding) > 0) {
        // The refused changes are reconsidered by the generation rule (lfcp/delivery.ts).
        o.pass?.(binding, () => retryRefused(o.db, binding, o.now));
      }
      // Nothing held: the helper answers already, which is what the person asked for.
      if (r.kind === "tried" || r.kind === "not_held") return { state: "applied" };
      // Too soon, or support's now (the binding shows needs-attention).
      return { state: "rejected", code: "not_permitted" };
    },
  };
}
