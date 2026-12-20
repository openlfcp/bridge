// The op `retry-helper` of `C` (A§3.2, §7.2): a person's [Try again] on a binding held by
// helper_unavailable (Reminders does not answer) or helper_stall (it got stuck on the list). The
// limits are TryAgain's (db/attention.ts): once per 15 minutes; after three failures within 24
// hours, needs-attention and support. A try lifts the hold and tells the run process at once,
// which resumes the supervisor or forgets the list's stalls (run/machine.ts onHoldsLifted), then
// passes again. On a partly-synced binding without such a hold,
// [Try again] passes it again, and that pass reopens its refused changes (retryRefused) once it
// reads Reminders (A§7.2: by delivery's generation rules). The refusals it covers are planned at
// admission (the row's `effect_ids`): one that comes later waits for its own [Try again].

import { TryAgain, type TryAgainReason, type TryAgainResult } from "../db/attention.js";
import type { BridgeDatabase } from "../db/database.js";
import { Holds } from "../db/holds.js";
import {
  dropRefused,
  type ResendPort,
  resendRefused,
  retryCandidates,
  retryRefused,
  settleRetried,
} from "../lfcp/delivery.js";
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
   * changes and is run by the pass once it reads Reminders, not before (A§7.2). The pass is
   * awaited: one that did not run `before` is asked again.
   */
  readonly pass?: (binding: string, before: () => void) => unknown;
  /**
   * The binding's SDK client and replica (`ResendPort`): with it, [Try again] on a partly-synced
   * binding first drops the refused changes from the replica (`dropRefused`), so the resend is a
   * new change on the server's basis, never on top of the rejected one (`resendRefused`). The
   * refusal stays partly-synced until that resend is delivered (`settleRetried`). Undefined
   * result: the host is not open now, the request is asked again later.
   */
  readonly resend?: (binding: string) => ResendPort | undefined;
  /** A try lifted `reason` on `binding`: the supervisor resumes or its list's stalls are forgotten. */
  readonly lifted?: (reason: TryAgainReason, binding: string) => void;
}): OpHandler {
  const live = (id: string | null | undefined): boolean =>
    id != null &&
    o.db.prepare("SELECT 1 FROM bindings WHERE id = ? AND state <> 'removed'").get(id) !==
      undefined;
  return {
    // SERVICE-CONTROL-PROFILE-01 §6.1: a binding-scoped op names its binding and generation.
    check: (entry, binding) =>
      binding === undefined || (entry as { generation?: unknown }).generation === undefined
        ? { state: "rejected", code: "not_permitted" }
        : live(binding)
          ? undefined
          : { state: "rejected", code: "unknown_binding" },
    plan: (_entry, binding) => (binding === undefined ? [] : retryCandidates(o.db, binding)),
    run: async ({ row, effect }) => {
      const stale = { state: "stale", code: "stale_generation" } as const;
      // The binding removed since it was admitted.
      if (!live(row.binding)) return stale;
      const binding = row.binding ?? "";
      const reason = tryAgainReason(o.db, binding);
      // `effect()` right before each effect (A§3.3): lifting a hold, or reopening the refused
      // changes. Until one begins, a cancel still stops the request.
      if (reason !== undefined && !effect()) return stale;
      const r =
        reason === undefined ? ({ kind: "not_held" } as const) : tryAgain(o.db, binding, o.now);
      if (r.kind === "tried" && reason !== undefined) o.lifted?.(reason, binding);
      if (r.kind === "not_held" && partlySynced(o.db, binding) > 0) {
        // The refused changes are reconsidered by the generation rule (lfcp/delivery.ts).
        const port = o.resend?.(binding);
        // A provider that has no port now (host not open): nothing is changed, asked again later.
        if (o.resend !== undefined && port === undefined) return { repeat: "helper_unavailable" };
        if (port !== undefined) {
          if (!effect()) return stale;
          try {
            await dropRefused(o.db, binding, port, row.effectIds);
          } catch {
            // The SDK could not drop the refused change now (the section is not open, the
            // connection is not ready): nothing changed, the request is asked again later.
            return { repeat: "helper_unavailable" };
          }
        }
        let reopened = false;
        let cancelled = false;
        const out = (await o.pass?.(binding, () => {
          if (!effect()) {
            cancelled = true;
            return;
          }
          if (port === undefined) retryRefused(o.db, binding, o.now, row.effectIds);
          else resendRefused(o.db, binding, port.current, o.now, row.effectIds);
          reopened = true;
        })) as { kind?: string } | undefined;
        if (cancelled) return stale;
        // A pass that did not reopen them (skipped, dry, a failed or incomplete read, a standing
        // hold) leaves the work only in memory: the request stays open (executing, durable) and is
        // run again, so a restart carries it on instead of losing it. No effect began: a cancel
        // still stops it.
        if (!reopened) return { repeat: "helper_unavailable" };
        // Nothing to resend (the person's value is the server's now): the refusal ends here.
        // A pass that did not apply its plan has replanned nothing: the refusal stays open.
        if (port !== undefined && out?.kind === "applied")
          settleRetried(o.db, binding, o.now, { nothingResent: true });
      } else if (r.kind === "not_held" && !effect()) return stale;
      // Nothing held: the helper answers already, which is what the person asked for.
      if (r.kind === "tried" || r.kind === "not_held") return { state: "applied" };
      // Too soon, or support's now (the binding shows needs-attention).
      return { state: "rejected", code: "not_permitted" };
    },
  };
}
