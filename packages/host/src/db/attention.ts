// Needs attention and [Try again] (A§7.2–7.3, E19).
//
// The codes of `bindings[X].needsAttention.code` and how much each one stops (A§7.3, said once
// here): the items in quarantine only; the new imports only (import_ambiguous); the whole binding;
// the whole bridge (Safe Mode). Most codes follow from state kept elsewhere (holds, quarantine,
// bootstrap_ops, Safe Mode: see ../needs-attention.ts); the table `needs_attention` keeps the ones
// that do not — raised by the bridge, cleared by support (helper_unavailable/helper_stall after
// three failed tries, list_missing).
//
// [Try again] of helper_unavailable / helper_stall (A§7.2): once per 15 minutes per binding and
// reason — helper_unavailable once per 15 minutes for the bridge, its helper being one for every
// binding (its tries are kept under SHARED). A try the hold comes back after, before the helper
// answered (`recovered`), is a failure; the third failure within 24 hours raises needs-attention
// with the reason as its code. Then no try is taken until support resolves it
// (`resume --accept <reason> --binding <b>`), which also forgets the tries.

import type { BridgeDatabase } from "./database.js";
import { Journal } from "./journal.js";

export type AttentionScope = "items" | "imports" | "binding" | "bridge";

/** A§7.3: each needs-attention code and what it stops. */
export const ATTENTION_SCOPES = Object.freeze({
  unknown_outcome: "items",
  ambiguous_match: "items",
  shared_item: "items",
  import_ambiguous: "imports",
  foreign_bridge: "binding",
  ownership_lost: "binding",
  migration: "binding",
  "bootstrap.list.unknown": "binding",
  "bootstrap.marker.unknown": "binding",
  list_missing: "binding",
  helper_unavailable: "binding",
  helper_stall: "binding",
  safe_mode: "bridge",
} as const satisfies Record<string, AttentionScope>);

export type AttentionCode = keyof typeof ATTENTION_SCOPES;

export const isAttentionCode = (c: string): c is AttentionCode =>
  Object.hasOwn(ATTENTION_SCOPES, c);

export type TryAgainReason = "helper_unavailable" | "helper_stall";

export const isTryAgainReason = (r: string): r is TryAgainReason =>
  r === "helper_unavailable" || r === "helper_stall";

export const TRY_AGAIN_EVERY_MS = 15 * 60_000;
export const TRY_AGAIN_WINDOW_MS = 24 * 60 * 60_000;
export const TRY_AGAIN_FAILURES = 3;

const iso = (ms: number) => new Date(ms).toISOString();

/** The tries of helper_unavailable: one helper, one count for every binding. */
const SHARED = "*";
const keyOf = (binding: string, reason: TryAgainReason) =>
  reason === "helper_unavailable" ? SHARED : binding;

/** The codes the bridge raised itself (the table `needs_attention`). */
export class Attention {
  constructor(
    private readonly db: BridgeDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  /** Raises `code` on `binding`; true when it was not raised. */
  raise(binding: string, code: AttentionCode): boolean {
    return (
      this.db
        .prepare(
          "INSERT OR IGNORE INTO needs_attention (binding_id, code, scope, since) VALUES (?, ?, ?, ?)",
        )
        .run(binding, code, ATTENTION_SCOPES[code], iso(this.now())).changes === 1
    );
  }

  /** Clears `code` from `binding`; true when it was raised. */
  clear(binding: string, code: AttentionCode): boolean {
    return (
      this.db
        .prepare("DELETE FROM needs_attention WHERE binding_id = ? AND code = ?")
        .run(binding, code).changes === 1
    );
  }

  /** The codes raised on `binding`. */
  raised(binding: string): readonly AttentionCode[] {
    return (
      this.db
        .prepare("SELECT code FROM needs_attention WHERE binding_id = ? ORDER BY code")
        .all(binding) as { code: string }[]
    )
      .map((r) => r.code)
      .filter(isAttentionCode);
  }
}

export type TryAgainResult =
  | { readonly kind: "tried" }
  /** Nothing to try: the hold is not set. */
  | { readonly kind: "not_held" }
  /** The last try was less than 15 minutes ago: not before `at`. */
  | { readonly kind: "too_soon"; readonly at: string }
  /** Three tries failed within 24 hours: support's now. */
  | { readonly kind: "needs_attention" };

export class TryAgain {
  constructor(
    private readonly db: BridgeDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * A person's [Try again] on `binding`: when allowed, the try is recorded and the hold lifted (on
   * every binding for helper_unavailable: the helper is one for all). The caller then resumes the
   * supervisor or forgets the stalls.
   */
  attempt(binding: string, reason: TryAgainReason): TryAgainResult {
    return this.db
      .transaction((): TryAgainResult => {
        if (new Attention(this.db, this.now).raised(binding).includes(reason))
          return { kind: "needs_attention" };
        const held = this.db
          .prepare("SELECT 1 FROM binding_holds WHERE binding_id = ? AND reason = ?")
          .get(binding, reason);
        if (held === undefined) return { kind: "not_held" };
        const now = this.now();
        const key = keyOf(binding, reason);
        if (this.#failures(key, reason, now) >= TRY_AGAIN_FAILURES)
          return { kind: "needs_attention" };
        const last = this.#last(key, reason);
        if (last !== undefined && now - Date.parse(last.at) < TRY_AGAIN_EVERY_MS)
          return { kind: "too_soon", at: iso(Date.parse(last.at) + TRY_AGAIN_EVERY_MS) };
        this.db
          .prepare("INSERT INTO try_again (binding_id, reason, at) VALUES (?, ?, ?)")
          .run(key, reason, iso(now));
        if (reason === "helper_unavailable")
          this.db
            .prepare(
              `DELETE FROM binding_holds WHERE reason = ? AND binding_id NOT IN
                 (SELECT binding_id FROM needs_attention WHERE code = ?)`,
            )
            .run(reason, reason);
        else
          this.db
            .prepare("DELETE FROM binding_holds WHERE binding_id = ? AND reason = ?")
            .run(binding, reason);
        new Journal(this.db, this.now).append("info", "helper.try_again", {
          bindingId: binding,
          params: { reason },
        });
        return { kind: "tried" };
      })
      .immediate();
  }

  /**
   * The hold `reason` was set again on `binding` (Holds.set): the try before it, unless the helper
   * answered since, failed. With three failures within 24 hours needs-attention is raised on
   * `binding`; true then.
   */
  failed(binding: string, reason: TryAgainReason): boolean {
    const now = this.now();
    const key = keyOf(binding, reason);
    this.db
      .prepare(
        `UPDATE try_again SET failed_at = ? WHERE binding_id = ? AND reason = ?
           AND failed_at IS NULL AND recovered_at IS NULL`,
      )
      .run(iso(now), key, reason);
    const n = this.#failures(key, reason, now);
    if (n < TRY_AGAIN_FAILURES) return false;
    if (new Attention(this.db, this.now).raise(binding, reason))
      new Journal(this.db, this.now).append("error", "attention.raised", {
        bindingId: binding,
        params: { code: reason, failures: n },
      });
    return true;
  }

  /**
   * The helper answered after a try (helper_unavailable: it started again; helper_stall: the list
   * was read): that try did not fail, whatever comes later.
   */
  recovered(binding: string, reason: TryAgainReason): void {
    this.db
      .prepare(
        `UPDATE try_again SET recovered_at = ? WHERE binding_id = ? AND reason = ?
           AND failed_at IS NULL AND recovered_at IS NULL`,
      )
      .run(iso(this.now()), keyOf(binding, reason), reason);
  }

  /** Support resolved `reason` on `binding`: needs-attention cleared, the tries forgotten. */
  reset(binding: string, reason: TryAgainReason): void {
    new Attention(this.db, this.now).clear(binding, reason);
    this.db
      .prepare("DELETE FROM try_again WHERE binding_id = ? AND reason = ?")
      .run(keyOf(binding, reason), reason);
  }

  #failures(key: string, reason: TryAgainReason, now: number): number {
    return (
      this.db
        .prepare(
          "SELECT count(*) AS n FROM try_again WHERE binding_id = ? AND reason = ? AND failed_at > ?",
        )
        .get(key, reason, iso(now - TRY_AGAIN_WINDOW_MS)) as { n: number }
    ).n;
  }

  #last(key: string, reason: TryAgainReason): { readonly at: string } | undefined {
    return this.db
      .prepare(
        "SELECT at FROM try_again WHERE binding_id = ? AND reason = ? ORDER BY at DESC LIMIT 1",
      )
      .get(key, reason) as { at: string } | undefined;
  }
}
