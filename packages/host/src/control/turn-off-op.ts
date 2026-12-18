// The ops `turn-off` and `resume-binding` of `C` (A§6.3, E11): a pause of the binding, not a
// removal.
//
// - `turn-off` sets the binding's hold `user_off`: no effect runs and its passes are dry (run
//   process); the installation, the marker, the links and the bases stay, nothing is revoked.
//   Only an active binding is turned off (one turning on, or needing attention, is the Remove's).
// - `resume-binding` (the plugin's Turn on of an off binding) lifts `user_off` and asks a pass: a
//   normal one — guards apply, what changed meanwhile may raise a question. The same binding, the
//   same list and installation: no preview, no pairing (E12: not an adopt).
// - While a Remove of the binding is open (lifecycle_ops), `resume-binding` is rejected: the
//   binding stays paused through Remove's wait (A§6.3 step 1).
// - The generation does not change: the approvals and a later Remove name the same one.
// - The effect (the hold set or lifted) is written in the transaction that marks the request's
//   first effect started (A§3.3), so a request run again after a restart neither repeats it nor
//   undoes a later Turn on or Turn off. A binding already off (on) marks the effect started all
//   the same and changes nothing.
// - The request is applied once `C` shows the binding off (no longer off); its write limit may
//   hold that back by up to a minute (A§3.5).

import type { BridgeDatabase } from "../db/database.js";
import { Holds } from "../db/holds.js";
import type { Journal } from "../db/journal.js";
import { type OpHandler, type OpOutcome, resourceRef } from "./client.js";

export interface TurnOffOptions {
  readonly db: BridgeDatabase;
  readonly journal: Journal;
  /** `bindings/<ref>.state` as `C` shows it. */
  readonly shown: (ref: string) => string | undefined;
  /** A pass of the binding, after Turn on. */
  readonly pass?: (binding: string) => unknown;
  readonly now?: () => number;
}

interface Live {
  readonly id: string;
  readonly state: string;
  readonly resource: string;
}

type Mode = "off" | "on";

const STALE = { state: "stale", code: "stale_generation" } as const;

function toggleOp(o: TurnOffOptions, to: Mode): OpHandler {
  const holds = new Holds(o.db, o.now);
  const live = (id: string | null | undefined): Live | undefined =>
    id == null
      ? undefined
      : (o.db
          .prepare(
            "SELECT id, state, resource_id AS resource FROM bindings WHERE id = ? AND state <> 'removed'",
          )
          .get(id) as Live | undefined);
  /** A Remove of the binding under way: its `user_off` is not lifted (A§6.3). */
  const removing = (id: string): boolean =>
    o.db
      .prepare(
        `SELECT 1 FROM lifecycle_ops WHERE binding_id = ? AND op = 'remove' AND ended_at IS NULL
           AND request_id NOT IN (SELECT id FROM control_exec WHERE ended_at IS NOT NULL)`,
      )
      .get(id) !== undefined;
  /** Applied once `C` shows what was asked, or once a later request moved the binding again. */
  const settled = (b: Live): OpOutcome => {
    const off = holds.has(b.id, "user_off");
    const shown = o.shown(resourceRef(b.resource) ?? "");
    if (to === "off") return !off || shown === "off" ? { state: "applied" } : { wait: true };
    return off || (shown !== undefined && shown !== "off") ? { state: "applied" } : { wait: true };
  };
  return {
    // SERVICE-CONTROL-PROFILE-01 §6.1: a binding-scoped op names its binding and generation.
    check: (entry, binding) => {
      if (binding === undefined || (entry as { generation?: unknown }).generation === undefined)
        return { state: "rejected", code: "not_permitted" };
      const b = live(binding);
      if (b === undefined) return { state: "rejected", code: "unknown_binding" };
      if (to === "off" && b.state !== "active" && !holds.has(b.id, "user_off"))
        return { state: "rejected", code: "not_permitted" };
      if (to === "on" && removing(b.id)) return { state: "rejected", code: "not_permitted" };
      return undefined;
    },
    run: async ({ row, effect }) => {
      const b = live(row.binding);
      // The binding removed since it was admitted.
      if (b === undefined) return STALE;
      if (row.effectStartedAt === null) {
        // Decided once: a binding already off (on) marks the effect started too, so a later tick
        // or a restart does not undo a newer Turn on (Turn off).
        // A Remove started since the admission: its pause stays.
        if (to === "on" && removing(b.id)) return { state: "rejected", code: "not_permitted" };
        const done = o.db.transaction((): boolean | "changed" => {
          if (!effect()) return false;
          if (holds.has(b.id, "user_off") === (to === "off")) return true;
          if (to === "off") holds.set(b.id, "user_off", { request: row.id });
          else holds.lift(b.id, "user_off");
          return "changed";
        })();
        // Cancelled before the effect: nothing changed.
        if (done === false) return STALE;
        if (done === "changed") {
          o.journal.append("info", to === "off" ? "binding.turned_off" : "binding.turned_on", {
            bindingId: b.id,
            params: {
              text:
                to === "off"
                  ? "Turned off: nothing is synchronized until Turn on; the list stays."
                  : "Turned on again: the bridge synchronizes this list.",
            },
          });
          if (to === "on") o.pass?.(b.id);
        }
      }
      return settled(b);
    },
  };
}

/** `turn-off`: the binding's hold `user_off` (A§6.3). */
export const turnOffOp = (o: TurnOffOptions): OpHandler => toggleOp(o, "off");

/** `resume-binding`: Turn on of a binding turned off — `user_off` lifted, then a normal pass. */
export const resumeBindingOp = (o: TurnOffOptions): OpHandler => toggleOp(o, "on");
