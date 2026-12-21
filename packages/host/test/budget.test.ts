// The bridge's connection budget (A§5.2): at most 6 new connections in any minute, and after a
// 429 a full-jitter backoff between 5 s and 5 min. A fake clock drives it.

import type { WebSocketFactory, WebSocketLike } from "@openlfcp/client";
import { describe, expect, it } from "vitest";
import { SectionHost, type SectionHostTimers } from "../src/index.js";
import {
  BUDGET_WINDOW_MS,
  ConnectionBudget,
  fullJitter,
  JITTER_MAX_MS,
  JITTER_MIN_MS,
  LATE_MS,
  NEW_PER_MINUTE,
} from "../src/lfcp/budget.js";
import { installation, memory } from "./support/lfcp.js";

/** A WebSocket that never opens (nor fails). */
const idleSocket = (): WebSocketLike => ({
  binaryType: "arraybuffer",
  protocol: "",
  onopen: null,
  onmessage: null,
  onclose: null,
  onerror: null,
  send: () => undefined,
  close: () => undefined,
});

function clock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms: number) => {
      t += ms;
    },
  };
}

/** The most slots any window of a minute (the budget's window) holds. */
function densest(slots: readonly number[]): number {
  return Math.max(
    0,
    ...slots.map((s) => slots.filter((o) => o >= s && o < s + BUDGET_WINDOW_MS).length),
  );
}

describe("ConnectionBudget", () => {
  it("gives out 6 slots now and the 7th a window later", () => {
    const c = clock();
    const b = new ConnectionBudget({ now: c.now, random: () => 0.5 });
    const waits = Array.from({ length: 13 }, () => b.reserve());
    expect(waits.slice(0, NEW_PER_MINUTE)).toEqual(Array(NEW_PER_MINUTE).fill(0));
    expect(waits.slice(NEW_PER_MINUTE, 12)).toEqual(Array(6).fill(BUDGET_WINDOW_MS));
    expect(waits[12]).toBe(2 * BUDGET_WINDOW_MS);
  });

  it("keeps every minute within the budget for reconnects planned at random delays", () => {
    const c = clock();
    const b = new ConnectionBudget({ now: c.now });
    const all: number[] = [];
    let seed = 7;
    const rnd = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    for (let i = 0; i < 200; i++) {
      all.push(c.now() + b.reserve(Math.floor(rnd() * 90_000)));
      c.advance(Math.floor(rnd() * 3000));
    }
    expect(densest(all)).toBeLessThanOrEqual(NEW_PER_MINUTE);
  });

  it("waits a full-jitter backoff after a 429, growing until a connection gets through", () => {
    const c = clock();
    const b = new ConnectionBudget({ now: c.now, random: () => 1 });
    b.rateLimited();
    expect(b.reserve()).toBe(10_000);
    b.rateLimited();
    b.rateLimited();
    expect(b.refused).toBe(3);
    expect(b.reserve()).toBe(40_000);
    b.connected();
    expect(b.refused).toBe(0);
  });

  it("lets the identity flows wait for room without taking a slot", async () => {
    const c = clock();
    const sleeps: number[] = [];
    const b = new ConnectionBudget({
      now: c.now,
      sleep: async (ms) => {
        sleeps.push(ms);
        c.advance(ms);
      },
    });
    for (let i = 0; i < NEW_PER_MINUTE; i++) b.note();
    await b.room();
    expect(sleeps).toEqual([BUDGET_WINDOW_MS]);
    expect(b.planned).toEqual([]);
    const ws = b.webSocket(() => ({}) as never);
    ws("wss://server.test/", []);
    expect(b.planned).toEqual([c.now()]);
  });

  it("moves a slot planned before a 429 past its backoff, and gives the old one back", () => {
    const c = clock();
    const b = new ConnectionBudget({ now: c.now, random: () => 1 });
    const at = b.plan(1000);
    b.rateLimited();
    const moved = b.due(at);
    expect(moved).toBe(c.now() + 10_000);
    expect(b.planned).toEqual([moved]);
    // A slot after the backoff stays.
    expect(b.due(moved)).toBe(moved);
    b.release(moved);
    expect(b.planned).toEqual([]);
  });

  it("plans again a slot that passed more than LATE_MS ago (a suspended driver)", () => {
    const c = clock();
    const b = new ConnectionBudget({ now: c.now });
    const stale = b.plan();
    c.advance(125_000);
    for (let i = 0; i < NEW_PER_MINUTE; i++) b.plan();
    // The budget dropped the stale slot: made now, it would be the 7th in this minute.
    expect(b.due(stale)).toBe(c.now() + BUDGET_WINDOW_MS);
    // A slot that is due within the slack stays.
    const fresh = b.plan(1000);
    c.advance(1000 + LATE_MS);
    expect(b.due(fresh)).toBe(fresh);
  });

  it("never waits less than the server's Retry-After", () => {
    const c = clock();
    const b = new ConnectionBudget({ now: c.now, random: () => 0 });
    b.rateLimited(90_000);
    expect(b.reserve()).toBe(90_000);
  });

  it("notes a 429 seen by the upgrade probe, with its Retry-After", async () => {
    const c = clock();
    const b = new ConnectionBudget({ now: c.now, random: () => 0 });
    const probe = b.probe(async () => ({ status: 429, retryAfterMs: 20_000 }) as never);
    await probe("wss://server.test/", []);
    expect(b.refused).toBe(1);
    expect(b.reserve()).toBe(20_000);
  });

  it("makes the upgrade probe only within the budget, and it takes a slot", async () => {
    const c = clock();
    const b = new ConnectionBudget({ now: c.now, random: () => 0 });
    let probes = 0;
    const probe = b.probe(async () => {
      probes++;
      return { status: 429, retryAfterMs: 120_000 } as never;
    });
    await probe("wss://server.test/", []);
    expect([probes, b.planned]).toEqual([1, [c.now()]]);
    // Inside the 429's backoff: no probe.
    expect(await probe("wss://server.test/", [])).toBeUndefined();
    expect(probes).toBe(1);
    // After it, with the failed WebSocket on the minute's last slot: no probe (no room), and the
    // failure counts as a 429, so the backoff still moves on.
    c.advance(120_000);
    while (b.planned.length < NEW_PER_MINUTE) b.note();
    expect(await probe("wss://server.test/", [])).toBeUndefined();
    expect([probes, b.refused, b.planned.length]).toEqual([1, 2, NEW_PER_MINUTE]);
    expect(b.quietUntil - c.now()).toBeGreaterThanOrEqual(JITTER_MIN_MS);
  });

  it("backs off a WebSocket failed on a staggered window's last slot", async () => {
    const c = clock();
    const b = new ConnectionBudget({ now: c.now, random: () => 0.5 });
    let probes = 0;
    const probe = b.probe(async () => {
      probes++;
      return undefined;
    });
    for (let i = 0; i < NEW_PER_MINUTE - 1; i++) b.note();
    c.advance(BUDGET_WINDOW_MS - 1000);
    // The last slot: its WebSocket is refused by a limit that clears half a second later.
    b.note();
    const last = c.now();
    c.advance(500);
    expect(await probe("wss://server.test/", [])).toBeUndefined();
    expect([probes, b.refused]).toEqual([0, 1]);
    // The next connection waits the 429's jittered backoff, not only for the window's room.
    expect(c.now() + b.reserve() - last).toBeGreaterThanOrEqual(JITTER_MIN_MS);
  });

  it("makes no upgrade probe once its session is stopped", async () => {
    const c = clock();
    const b = new ConnectionBudget({ now: c.now });
    for (let i = 0; i < NEW_PER_MINUTE; i++) b.note();
    let probes = 0;
    const probe = b.probe(
      async () => {
        probes++;
        return { status: 429 } as never;
      },
      () => true,
    );
    expect(await probe("wss://server.test/", [])).toBeUndefined();
    expect([probes, b.refused, b.planned.length]).toEqual([0, 0, NEW_PER_MINUTE]);
  });

  it("gives the last slot to one of two identity flows that ask at once", async () => {
    const c = clock();
    const b = new ConnectionBudget({ now: c.now, sleep: () => new Promise(() => undefined) });
    for (let i = 0; i < NEW_PER_MINUTE - 1; i++) b.note();
    let dials = 0;
    const network = b.identityNetwork({
      webSocket: () => {
        dials++;
        return idleSocket();
      },
    });
    const signer = () => installation().signer;
    const pending = [
      network.connect(signer(), "ws://127.0.0.1:9/v1/ws"),
      network.connect(signer(), "ws://127.0.0.1:9/v1/ws"),
    ];
    for (const p of pending) p.catch(() => undefined);
    await new Promise((r) => setImmediate(r));
    expect(dials).toBe(1);
    expect(b.planned.length).toBe(NEW_PER_MINUTE);
    network.close?.();
  });

  it("refuses an identity flow still waiting for room once its network is closed", async () => {
    const c = clock();
    let wake: () => void = () => undefined;
    const b = new ConnectionBudget({
      now: c.now,
      random: () => 0,
      sleep: () =>
        new Promise<void>((r) => {
          wake = r;
        }),
    });
    let dials = 0;
    const network = b.identityNetwork({
      webSocket: () => {
        dials++;
        return idleSocket();
      },
    });
    b.rateLimited();
    const queued = network.connect(installation().signer, "ws://127.0.0.1:9/v1/ws");
    network.close?.();
    c.advance(JITTER_MIN_MS);
    wake();
    await expect(queued).rejects.toThrow(/closed/);
    expect(dials).toBe(0);
  });
});

describe("fullJitter", () => {
  it("stays within 5 s … 5 min and reaches the cap", () => {
    for (let n = 1; n < 20; n++) {
      expect(fullJitter(n, () => 0)).toBe(JITTER_MIN_MS);
      const top = fullJitter(n, () => 1);
      expect(top).toBeLessThanOrEqual(JITTER_MAX_MS);
      expect(top).toBeGreaterThan(JITTER_MIN_MS);
    }
    expect(fullJitter(10, () => 1)).toBe(JITTER_MAX_MS);
  });
});

/** A fake clock that drives the hosts' sync drivers, letting their async work run each tick. */
function driven(c: ReturnType<typeof clock>) {
  const fns = new Set<() => void>();
  const timers: SectionHostTimers = {
    now: c.now,
    setInterval: (fn) => {
      fns.add(fn);
      return fn;
    },
    clearInterval: (h) => fns.delete(h as () => void),
  };
  const settle = async () => {
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  return {
    timers,
    settle,
    async advance(ms: number, step = 100) {
      for (let t = 0; t < ms; t += step) {
        c.advance(step);
        for (const fn of [...fns]) fn();
        await settle();
      }
    },
  };
}

/** Sockets that fail before they open; `opened` has the time of each. */
function failing(c: ReturnType<typeof clock>, opened: number[]): WebSocketFactory {
  return () => {
    opened.push(c.now());
    const ws = idleSocket();
    setImmediate(() => ws.onerror?.({} as never));
    return ws;
  };
}

describe("SectionHost within a ConnectionBudget", () => {
  it("does not reconnect inside the backoff of a 429 another host got after it planned", async () => {
    const c = clock();
    const d = driven(c);
    const budget = new ConnectionBudget({ now: c.now, random: () => 1 });
    const openedA: number[] = [];
    const openedB: number[] = [];
    const host = (opened: number[], refused: boolean) =>
      new SectionHost({
        url: "ws://127.0.0.1:9/v1/ws",
        installation: installation(),
        ...memory(),
        timers: d.timers,
        tickMs: 100,
        reconnect: () => 1000,
        budget,
        webSocket: failing(c, opened),
        upgradeProbe: async () => (refused ? ({ status: 429 } as never) : undefined),
      });
    const a = host(openedA, false);
    const b = host(openedB, true);
    const t0 = c.now();
    a.start();
    await d.settle();
    // A failed without a 429: its reconnect is planned 1 s on. B is refused 500 ms in.
    expect(openedA).toEqual([t0]);
    await d.advance(500);
    b.start();
    await d.settle();
    expect(openedB).toEqual([t0 + 500]);
    expect(budget.refused).toBe(1);
    // The 429's backoff (10 s, random 1) holds A's planned reconnect too.
    await d.advance(12_000);
    expect(openedA.length).toBeGreaterThan(1);
    expect(openedA[1]).toBeGreaterThanOrEqual(t0 + 500 + 10_000);
    await a.stop();
    await b.stop();
    expect(budget.planned.filter((s) => s > c.now())).toEqual([]);
  });

  it("does not make the slots a suspended driver missed on top of those planned on wake", async () => {
    const c = clock();
    const d = driven(c);
    const budget = new ConnectionBudget({ now: c.now });
    const opened: number[] = [];
    const hosts = Array.from(
      { length: 9 },
      () =>
        new SectionHost({
          url: "ws://127.0.0.1:9/v1/ws",
          installation: installation(),
          ...memory(),
          timers: d.timers,
          budget,
          webSocket: () => {
            opened.push(c.now());
            return idleSocket();
          },
        }),
    );
    for (const h of hosts) h.start();
    await d.settle();
    expect(opened.length).toBe(NEW_PER_MINUTE);
    // Suspended for two minutes: the 3 waiting hosts' slots passed unused.
    c.advance(125_000);
    for (const h of hosts) h.wake();
    await d.settle();
    await d.advance(100);
    const after = opened.filter((t) => t > c.now() - 1000);
    expect(after.length).toBeLessThanOrEqual(NEW_PER_MINUTE);
    await Promise.all(hosts.map((h) => h.stop()));
  });
});
