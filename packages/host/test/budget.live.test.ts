// The connection budget in a 429 storm (A§5.2), against the Rust reference server with its
// limit lowered below the bridge's: four sessions sharing one budget, each reconnecting fast,
// open at most 6 new WebSockets in any minute; each 429 leaves a full-jitter backoff within
// 5 s…5 min, and no WebSocket is opened inside it. The upgrade probes (a second upgrade after a
// failed one) count as new connections too; a WebSocket refused on the minute's last slot is
// still probed once there is room, so its 429 counts. The jitter draws are fixed at the middle of their
// range, so the second minute's connections come within the test's 90 s. Skipped without
// LFCP_SERVER_BIN; takes about 90 s.

import { platformWebSocket } from "@openlfcp/client";
import { nodeUpgradeProbe } from "@openlfcp/storage-node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SectionHost } from "../src/index.js";
import {
  BUDGET_WINDOW_MS,
  ConnectionBudget,
  JITTER_MAX_MS,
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
  /** The backoff each 429 left: from it to the first time a connection may be made. */
  readonly backoffs: number[] = [];
  override rateLimited(retryAfterMs?: number): void {
    const t = this.now();
    this.refusedAt.push(t);
    super.rateLimited(retryAfterMs);
    this.backoffs.push(this.quietUntil - t);
  }
}

describe.skipIf(skip !== undefined)(
  "ConnectionBudget, live 429 storm",
  { timeout: 150_000 },
  () => {
    it("keeps new connections within 6 a minute and waits out each 429", async () => {
      const url = (server as LiveServer).url;
      const budget = new Recorded({ random: () => 0.5 });
      /** Every upgrade request: the WebSockets and the probes. */
      const opened: number[] = [];
      /** WebSockets that failed before they opened; whether the minute's slots were all taken. */
      const failed: { at: number; full: boolean }[] = [];
      const probed: number[] = [];
      // Two connections of the bridge's other flows this minute: the four sessions take the
      // minute's last slots, so the WebSockets the server refuses are probed only once there is
      // room, and their 429s still count.
      const start = Date.now();
      for (let i = 0; i < NEW_PER_MINUTE - 4; i++) {
        budget.note();
        opened.push(start);
      }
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
            const ws = platformWebSocket()(u, p) as WebSocket;
            let open = false;
            ws.addEventListener("open", () => {
              open = true;
            });
            ws.addEventListener("error", () => {
              if (!open)
                failed.push({ at: Date.now(), full: budget.planned.length >= NEW_PER_MINUTE });
            });
            return ws as never;
          },
          upgradeProbe: (u, p) => {
            opened.push(Date.now());
            probed.push(Date.now());
            return nodeUpgradeProbe()(u, p);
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
      // The server refused some (3 a minute, 2 at once): each 429 left a backoff of 5 s…5 min,
      // and the next WebSocket after it waited it out.
      expect(budget.refusedAt.length).toBeGreaterThan(0);
      for (const b of budget.backoffs) {
        expect(b).toBeGreaterThanOrEqual(JITTER_MIN_MS);
        expect(b).toBeLessThanOrEqual(JITTER_MAX_MS);
      }
      // The WebSockets refused on the minute's last slots were probed a window later, within the
      // budget, and their 429s held the next connections back.
      const lastSlots = failed.filter((f) => f.full && f.at < start + 30_000);
      expect(lastSlots.length).toBeGreaterThan(0);
      const later = start + BUDGET_WINDOW_MS - 2000;
      expect(probed.filter((t) => t >= later).length).toBeGreaterThanOrEqual(lastSlots.length);
      expect(budget.refusedAt.filter((t) => t >= later).length).toBeGreaterThan(0);
      budget.refusedAt.forEach((t, i) => {
        const next = opened.find((o) => o > t);
        if (next !== undefined)
          expect(next - t).toBeGreaterThanOrEqual((budget.backoffs[i] as number) - 1);
      });
    });
  },
);
