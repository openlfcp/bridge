// The bridge's budget of new connections (A§5.2). The reference server allows 20 new WebSockets
// per minute per IP (limits.rs) and Obsidian on the same NAT has its own; the bridge as a whole —
// every installation's session (1 + K ≤ 9), their reconnects, and the pairing flows — opens at
// most NEW_PER_MINUTE new connections in any minute. A refused upgrade (HTTP 429) adds an
// exponential backoff with full jitter between 5 s and 5 min, until a connection gets through.
//
// Reservations, not counts: a connection made later (a reconnect after its backoff) holds its
// slot at the time it is planned for, so the slots of a minute are never given out twice. The
// window is a little longer than a minute: a planned connection is made on the next tick of its
// sync driver, up to LATE_MS after its slot. A slot is checked again when it is due (`due`): a
// 429 that came after it was planned moves it past its backoff, and a slot whose time has long
// passed (a driver that was suspended) is planned again from now, so every connection is
// counted at about the time it is made.
//
// The identity flows (pairing, revocation status) reuse a session per Principal for a minute
// (the SDK's keep-alive): a flow waits until the budget has room and dials in the same turn (the
// SDK opens the WebSocket synchronously), so two flows never share the last slot; only a
// WebSocket actually opened takes a slot.
//
// The SDK's upgrade probe (asking why a WebSocket failed before it opened) is one more upgrade
// request, which the server may accept: it takes a slot. When the failed WebSocket took the last
// slot of the minute, the probe waits for room, so a 429 there still moves the backoff on and
// gives its Retry-After; the SDK holds the connection CONNECTING meanwhile. While a 429 backoff
// runs, or once its session is stopped, the failure is reported without the probe.

import {
  connectionNetwork,
  type IdentityNetwork,
  platformWebSocket,
  type UpgradeProbe,
  type WebSocketFactory,
} from "@openlfcp/client";
import { DEFAULT_KEEP_ALIVE_MS, nodeUpgradeProbe } from "@openlfcp/storage-node";

export const NEW_PER_MINUTE = 6;
/** A minute and the sync driver's tick, twice over. */
export const BUDGET_WINDOW_MS = 62_000;
/** How late after its slot a planned connection may still be made on it (the window's slack). */
export const LATE_MS = BUDGET_WINDOW_MS - 60_000;
export const JITTER_MIN_MS = 5000;
export const JITTER_MAX_MS = 5 * 60_000;
/** How often an upgrade probe waiting for room checks whether its session stopped. */
const PROBE_POLL_MS = 1000;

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
  /** The budget's clock (slots are times on it). */
  readonly now: () => number;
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
    this.now = o.now ?? Date.now;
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

  /** No connection is made before this: the backoff of the last 429s (tests, diagnostics). */
  get quietUntil(): number {
    return this.#quietUntil;
  }

  /**
   * Plans one new connection no sooner than `minDelay` from now, nor before the backoff of a
   * 429; returns the wait until its slot.
   */
  reserve(minDelay = 0): number {
    return this.plan(minDelay) - this.now();
  }

  /** As `reserve`, returning the slot (a time on `now`). */
  plan(minDelay = 0): number {
    const at = this.#earliest(minDelay);
    this.#add(at);
    return at;
  }

  /**
   * The slot `at` planned before: itself, or a new slot (`at` is given back) when a 429 came
   * after it was planned and its backoff covers `at`, or when `at` passed more than LATE_MS ago.
   */
  due(at: number): number {
    if (at >= this.#quietUntil && this.now() <= at + LATE_MS) return at;
    this.release(at);
    return this.plan();
  }

  /** A planned slot is not used (the connection was planned again, or is not needed). */
  release(at: number): void {
    const i = this.#slots.indexOf(at);
    if (i >= 0) this.#slots.splice(i, 1);
  }

  /** Waits until a connection made now would be within the budget (nothing is taken). */
  async room(): Promise<void> {
    for (;;) {
      const wait = this.#earliest(0) - this.now();
      if (wait <= 0) return;
      await this.#sleep(wait);
    }
  }

  /** A WebSocket opened now outside the planned slots. */
  note(): void {
    this.#prune();
    this.#add(this.now());
  }

  /**
   * An upgrade was refused with 429: the next connections wait a jittered, growing backoff, and
   * never less than the server's Retry-After (I18).
   */
  rateLimited(retryAfterMs = 0): void {
    this.#refused++;
    this.#quietUntil = Math.max(
      this.#quietUntil,
      this.now() + Math.max(fullJitter(this.#refused, this.#random), retryAfterMs),
    );
  }

  /** A connection got through: the 429 backoff starts over. */
  connected(): void {
    this.#refused = 0;
  }

  /**
   * The upgrade probe within the budget: it waits until a connection made now would be within
   * the budget (it takes the slot), and it tells the budget about a 429. While a 429 backoff
   * runs, or once `stopped()`, nothing is learnt (undefined).
   */
  probe(inner: UpgradeProbe, stopped: () => boolean = () => false): UpgradeProbe {
    return async (url, protocols) => {
      for (;;) {
        if (stopped() || this.#quietUntil > this.now()) return undefined;
        const wait = this.#earliest(0) - this.now();
        // No await between this check and the probe's slot.
        if (wait <= 0) break;
        await this.#sleep(Math.min(wait, PROBE_POLL_MS));
      }
      this.note();
      const r = await inner(url, protocols);
      if (r?.status === 429) this.rateLimited(r.retryAfterMs);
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
   * call waits for room; a new session takes its slot when its WebSocket opens, in the same turn
   * as the last check for room. After close(), a waiting call is refused.
   */
  identityNetwork(o: { readonly webSocket?: WebSocketFactory } = {}): IdentityNetwork {
    let closed = false;
    const inner = connectionNetwork({
      now: this.now,
      timeout: () => new Promise((r) => setTimeout(r, 30_000).unref()),
      keepAliveMs: DEFAULT_KEEP_ALIVE_MS,
      webSocket: this.webSocket(o.webSocket ?? platformWebSocket()),
      upgradeProbe: this.probe(nodeUpgradeProbe(), () => closed),
    });
    const refuse = () => new Error("the identity network is closed");
    return {
      connect: async (signer, url) => {
        for (;;) {
          if (closed) throw refuse();
          const wait = this.#earliest(0) - this.now();
          // No await between this check and the WebSocket: the SDK opens it synchronously.
          if (wait <= 0) return inner.connect(signer, url);
          await this.#sleep(wait);
        }
      },
      close: () => {
        closed = true;
        inner.close?.();
      },
    };
  }

  /** The earliest time from `minDelay` on, after a 429's backoff, a slot fits. */
  #earliest(minDelay: number): number {
    this.#prune();
    const from = Math.max(this.now() + Math.max(0, minDelay), this.#quietUntil);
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
    const old = this.now() - BUDGET_WINDOW_MS;
    this.#slots = this.#slots.filter((s) => s > old);
  }
}

/** The one budget of the bridge process (A§5.2: per bridge, not per installation). */
export const bridgeBudget = new ConnectionBudget();
