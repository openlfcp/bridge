// The bridge's connection budget (A§5.2): at most 6 new connections in any minute, and after a
// 429 a full-jitter backoff between 5 s and 5 min. A fake clock drives it.

import { describe, expect, it } from "vitest";
import {
  BUDGET_WINDOW_MS,
  ConnectionBudget,
  fullJitter,
  JITTER_MAX_MS,
  JITTER_MIN_MS,
  NEW_PER_MINUTE,
} from "../src/lfcp/budget.js";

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

  it("notes a 429 seen by the upgrade probe", async () => {
    const b = new ConnectionBudget({ random: () => 0 });
    const probe = b.probe(async () => ({ status: 429 }) as never);
    await probe("wss://server.test/", []);
    expect(b.refused).toBe(1);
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
