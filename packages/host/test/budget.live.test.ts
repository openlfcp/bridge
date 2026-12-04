// The connection budget in a 429 storm (A§5.2), against the Rust reference server with its
// limit lowered below the bridge's: four sessions sharing one budget, each reconnecting fast,
// open at most 6 new WebSockets in any minute, and after a 429 none is opened for at least
// 5 s. Skipped without LFCP_SERVER_BIN; takes about 90 s.

import { platformWebSocket } from "@openlfcp/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SectionHost } from "../src/index.js";
import {
  BUDGET_WINDOW_MS,
  ConnectionBudget,
  JITTER_MIN_MS,
  NEW_PER_MINUTE,
} from "../src/lfcp/budget.js";
import { installation, memory } from "./support/lfcp.js";
import { type LiveServer, serverSkip, startServer } from "./support/server.js";

const skip = serverSkip();
let server: LiveServer | undefined;
beforeAll(async () => {
  if (skip === undefined)
    server = await startServer({
      limits: ["connections_per_ip_per_minute = 3", "max_connections_per_ip = 2"],
    });
}, 60_000);
afterAll(async () => {
  await server?.dispose();
});

class Recorded extends ConnectionBudget {
  readonly refusedAt: number[] = [];
  override rateLimited(): void {
    this.refusedAt.push(Date.now());
    super.rateLimited();
  }
}

describe.skipIf(skip !== undefined)(
  "ConnectionBudget, live 429 storm",
  { timeout: 150_000 },
  () => {
    it("keeps new connections within 6 a minute and waits out each 429", async () => {
      const url = (server as LiveServer).url;
      const budget = new Recorded();
      const opened: number[] = [];
      const hosts = Array.from({ length: 4 }, () => {
        const m = memory();
        return new SectionHost({
          url,
          installation: installation(),
          ...m,
          tickMs: 100,
          reconnect: () => 200,
          budget,
          webSocket: (u, p) => {
            opened.push(Date.now());
            return platformWebSocket()(u, p);
          },
        });
      });
      for (const h of hosts) h.start();
      // A minute and a half: the first minute's slots, the 429s, and the next minute's slots.
      await new Promise((r) => setTimeout(r, 90_000));
      await Promise.all(hosts.map((h) => h.stop()));

      expect(opened.length).toBeGreaterThan(NEW_PER_MINUTE);
      for (const s of opened)
        expect(
          opened.filter((o) => o >= s && o < s + BUDGET_WINDOW_MS - 2000).length,
        ).toBeLessThanOrEqual(NEW_PER_MINUTE);
      // The server refused some (3 a minute, 2 at once): each 429 holds every next one ≥ 5 s.
      expect(budget.refusedAt.length).toBeGreaterThan(0);
      for (const t of budget.refusedAt) {
        const next = opened.find((o) => o > t);
        if (next !== undefined) expect(next - t).toBeGreaterThanOrEqual(JITTER_MIN_MS - 1000);
      }
    });
  },
);
