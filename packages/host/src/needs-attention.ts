// What a binding shows in `C` beyond its stored state (A§6.1, §7.2–7.3): `needsAttention.code`
// for the E19 cases, and the state needs-attention or partly-synced.
//
// The codes come from where the bridge keeps each case: the holds ownership_lost, foreign_bridge,
// import_ambiguous, migration; the quarantine (unknown_outcome, ambiguous_match, shared_item); a
// bootstrap step with an unknown outcome; Safe Mode once its automatic try is spent (E-047); and the
// codes raised in `needs_attention` (db/attention.ts). Of several, the widest stop is shown: the
// bridge, then the binding, the imports, the items.
//
// partly-synced (A§7.2, the semantics of lfcp/delivery.ts): a change to LFCP refused or partly
// refused, blocked, or whose delivery has no evidence — while it still owns a field (its base was
// last finalized by it). A refusal of fields a newer intent finalized since is only recorded
// (delivery's generation rule) and does not count.

import {
  ATTENTION_SCOPES,
  Attention,
  type AttentionCode,
  type AttentionScope,
} from "./db/attention.js";
import type { BridgeDatabase } from "./db/database.js";
import { Holds } from "./db/holds.js";
import { Runs } from "./executor/safe-mode.js";
import { quarantined } from "./quarantine.js";

const HOLD_CODES: ReadonlySet<string> = new Set([
  "ownership_lost",
  "foreign_bridge",
  "import_ambiguous",
  "migration",
]);

const WIDEST: readonly AttentionScope[] = ["bridge", "binding", "imports", "items"];

/** Every needs-attention code of `binding` now, sorted. */
export function attentionCodes(db: BridgeDatabase, binding: string): readonly AttentionCode[] {
  const out = new Set<AttentionCode>(new Attention(db).raised(binding));
  for (const h of new Holds(db).of(binding))
    if (HOLD_CODES.has(h.reason)) out.add(h.reason as AttentionCode);
  for (const e of quarantined(db, binding))
    out.add(e.kind === "ambiguous_match" && e.detail === "shared_item" ? "shared_item" : e.kind);
  const steps = db
    .prepare(
      "SELECT step FROM bootstrap_ops WHERE binding_id = ? AND state = 'unknown_outcome' ORDER BY step",
    )
    .all(binding) as { step: string }[];
  for (const s of steps)
    if (s.step === "list" || s.step === "marker") out.add(`bootstrap.${s.step}.unknown`);
  if (new Runs(db).safeMode()?.autoTried !== undefined) out.add("safe_mode");
  return [...out].sort();
}

/** The code `bindings[X].needsAttention` shows: the one that stops the most. */
export function needsAttention(
  db: BridgeDatabase,
  binding: string,
): { readonly code: AttentionCode; readonly scope: AttentionScope } | undefined {
  const codes = attentionCodes(db, binding);
  for (const scope of WIDEST) {
    const code = codes.find((c) => ATTENTION_SCOPES[c] === scope);
    if (code !== undefined) return { code, scope };
  }
  return undefined;
}

/** Changes to LFCP refused, blocked or without evidence that still own a field, unresolved. */
export function partlySynced(db: BridgeDatabase, binding: string): number {
  return (
    db
      .prepare(
        `SELECT count(*) AS n FROM intents i
          WHERE i.binding_id = ? AND i.direction = 'to_lfcp'
            AND i.id NOT IN (SELECT intent_id FROM intent_resolutions)
            AND (i.state = 'refused' OR (i.state = 'finalized'
              AND i.batch_status IN ('evidence-unavailable', 'blocked')))
            AND (EXISTS (SELECT 1 FROM bases s WHERE s.binding_id = i.binding_id
                   AND s.task_id = i.task_id AND s.intent_id = i.id)
                 OR coalesce(json_extract(i.last_error_json, '$.dropped'), 0) = 1)`,
      )
      .get(binding) as { n: number }
  ).n;
}

/**
 * The state `bindings[X].state` shows (A§6.1): off (`user_off`, A§6.3), then needs-attention,
 * then partly-synced, over the stored one. The helper's failures that [Try again] is for (A§7.2:
 * helper_unavailable — Reminders isn't responding — and helper_stall — stuck on this binding's list) show as partly-synced too: it is
 * the version-1 state whose action is [Try again] (`retry-helper`, which takes those holds first),
 * where a state of their own would be unknown to a version-1 reader and lose the action
 * (SERVICE-CONTROL-PROFILE-01 §11). `status` tells Reminders not responding apart.
 */
export function shownState(db: BridgeDatabase, binding: string, stored: string): string {
  const holds = new Holds(db);
  // Turned off by the person (A§7.2 `user_off`): off, whatever else waits for Turn on — a
  // needs-attention code still shows in `needsAttention`.
  if (holds.has(binding, "user_off")) return "off";
  if (needsAttention(db, binding) !== undefined) return "needs-attention";
  if (holds.has(binding, "helper_unavailable") || holds.has(binding, "helper_stall"))
    return "partly-synced";
  if (partlySynced(db, binding) > 0) return "partly-synced";
  return stored;
}
