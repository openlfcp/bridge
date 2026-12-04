// The bridge's budget of new connections (A§5.2). The reference server allows 20 new WebSockets
// per minute per IP (limits.rs) and Obsidian on the same NAT has its own; the bridge as a whole —
// every installation's session (1 + K ≤ 9), their reconnects, and the pairing flows — opens at
// most NEW_PER_MINUTE new connections in any minute. A refused upgrade (HTTP 429) adds an
// exponential backoff with full jitter between 5 s and 5 min, until a connection gets through.
//
// Reservations, not counts: a connection made later (a reconnect after its backoff) holds its
// slot at the time it is planned for, so the slots of a minute are never given out twice. The
// window is a little longer than a minute: a planned connection is made on the next tick of its
// sync driver, up to a second after its slot.
//
// The identity flows (pairing, revocation status) reuse a session per Principal for a minute
// (the SDK's keep-alive): a flow waits until the budget has room, and only a WebSocket actually
// opened takes a slot.
//
// The SDK's upgrade probe (asking why a WebSocket failed before it opened) is one more request
// per failed attempt; it is not reserved, so in a 429 storm the server may see twice the budget —
// still under its limit.

import {
  connectionNetwork,
  type IdentityNetwork,
  platformWebSocket,
  type ReconnectPolicy,
  type UpgradeProbe,
  type WebSocketFactory,
} from "@openlfcp/client";
import { DEFAULT_KEEP_ALIVE_MS, nodeUpgradeProbe } from "@openlfcp/storage-node";

export const NEW_PER_MINUTE = 6;
/** A minute and the sync driver's tick, twice over. */
export const BUDGET_WINDOW_MS = 62_000;
export const JITTER_MIN_MS = 5000;
export const JITTER_MAX_MS = 5 * 60_000;

/** Full jitter after the `n`-th 429 in a row (n ≥ 1): uniform in [5 s, min(5 min, 5 s · 2ⁿ)]. */
export function fullJitter(n: number, random: () => number = Math.random): number {
  const top = Math.min(JITTER_MAX_MS, JITTER_MIN_MS * 2 ** Math.max(1, n));
  return Math.round(JITTER_MIN_MS + random() * (top - JITTER_MIN_MS));
}

export interface ConnectionBudgetOptions {
  readonly now?: () => number;
  readonly random?: () => number;
  readonly perMinute?: number;
  /** Waits `ms` (tests: a fake clock). */
  readonly sleep?: (ms: number) => Promise<void>;
}

export class ConnectionBudget {
  readonly #now: () => number;
  readonly #random: () => number;
  readonly #per: number;
  readonly #sleep: (ms: number) => Promise<void>;
  /** The planned times of new connections, sorted; older than the window are dropped. */
  #slots: number[] = [];
  /** 429s in a row; 0 once a connection got through. */
  #refused = 0;
  /** Not before this: the jittered wait after the last 429. */
  #quietUntil = 0;

  constructor(o: ConnectionBudgetOptions = {}) {
    this.#now = o.now ?? Date.now;
    this.#random = o.random ?? Math.random;
    this.#per = o.perMinute ?? NEW_PER_MINUTE;
    this.#sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** The slots planned so far within the window (tests, diagnostics). */
  get planned(): readonly number[] {
    this.#prune();
    return [...this.#slots];
  }

  /** 429s in a row. */
  get refused(): number {
    return this.#refused;
  }

  /**
   * Plans one new connection no sooner than `minDelay` from now, nor before the backoff of a
   * 429; returns the wait until its slot.
   */
  reserve(minDelay = 0): number {
    const at = this.#earliest(minDelay);
    this.#add(at);
    return at - this.#now();
  }

  /** Waits until a connection made now would be within the budget (nothing is taken). */
  async room(): Promise<void> {
    for (;;) {
      const wait = this.#earliest(0) - this.#now();
      if (wait <= 0) return;
      await this.#sleep(wait);
    }
  }

  /** A WebSocket opened now outside the planned slots. */
  note(): void {
    this.#prune();
    this.#add(this.#now());
  }

  /** An upgrade was refused with 429: the next connections wait a jittered, growing backoff. */
  rateLimited(): void {
    this.#refused++;
    this.#quietUntil = Math.max(
      this.#quietUntil,
      this.#now() + fullJitter(this.#refused, this.#random),
    );
  }

  /** A connection got through: the 429 backoff starts over. */
  connected(): void {
    this.#refused = 0;
  }

  /** The SDK's reconnect policy within the budget: its own delay, then the next slot. */
  policy(base: ReconnectPolicy): ReconnectPolicy {
    return (attempt) => {
      const d = base(attempt);
      return d === null ? null : this.reserve(d);
    };
  }

  /** The upgrade probe that tells the budget about a 429. */
  probe(inner: UpgradeProbe): UpgradeProbe {
    return async (url, protocols) => {
      const r = await inner(url, protocols);
      if (r?.status === 429) this.rateLimited();
      return r;
    };
  }

  /** A WebSocket factory whose every socket takes a slot. */
  webSocket(inner: WebSocketFactory): WebSocketFactory {
    return (url, protocols) => {
      this.note();
      return inner(url, protocols);
    };
  }

  /**
   * The identity network of the bridge's flows (openNodeInstallation's, within the budget): a
   * call waits for room; a new session takes its slot when its WebSocket opens.
   */
  identityNetwork(o: { readonly webSocket?: WebSocketFactory } = {}): IdentityNetwork {
    const inner = connectionNetwork({
      now: this.#now,
      timeout: () => new Promise((r) => setTimeout(r, 30_000).unref()),
      keepAliveMs: DEFAULT_KEEP_ALIVE_MS,
      webSocket: this.webSocket(o.webSocket ?? platformWebSocket()),
      upgradeProbe: this.probe(nodeUpgradeProbe()),
    });
    return {
      connect: async (signer, url) => {
        await this.room();
        return inner.connect(signer, url);
      },
      close: () => inner.close?.(),
    };
  }

  /** The earliest time from `minDelay` on, after a 429's backoff, a slot fits. */
  #earliest(minDelay: number): number {
    this.#prune();
    const from = Math.max(this.#now() + Math.max(0, minDelay), this.#quietUntil);
    const candidates = [from, ...this.#slots.map((s) => s + BUDGET_WINDOW_MS)]
      .filter((t) => t >= from)
      .sort((a, b) => a - b);
    return candidates.find((t) => this.#fits(t)) as number;
  }

  #add(t: number): void {
    this.#slots.push(t);
    this.#slots.sort((a, b) => a - b);
  }

  /** Whether one more slot at `t` keeps every window holding `t` within the budget. */
  #fits(t: number): boolean {
    const ends = [t, ...this.#slots.filter((s) => s >= t && s < t + BUDGET_WINDOW_MS)];
    return ends.every(
      (e) => this.#slots.filter((s) => s > e - BUDGET_WINDOW_MS && s <= e).length < this.#per,
    );
  }

  #prune(): void {
    const old = this.#now() - BUDGET_WINDOW_MS;
    this.#slots = this.#slots.filter((s) => s > old);
  }
}

/** The one budget of the bridge process (A§5.2: per bridge, not per installation). */
export const bridgeBudget = new ConnectionBudget();
