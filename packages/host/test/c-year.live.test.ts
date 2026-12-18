// The synthetic year of C (A§3.5, T§3; E-030): on every L2 run, a short, sparse year (eight days,
// past the seven-day cleanup) checks the generator, the measures and that the cleanup of C leaves
// control_exec whole. `pnpm c-year` (LFCP_C_YEAR=1) runs the year of T§3 — 365 days, 20
// transitions a day per binding — and holds it to the budget of A§3.5; LFCP_C_DAYS and
// LFCP_C_TRANSITIONS change it, LFCP_C_REPORT names a JSON file for the figures. The nightly
// c-year.yml runs it. Skipped without LFCP_SERVER_BIN.

import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openBridgeDatabase } from "../src/index.js";
import { coldConnect, historyBytes, synthesizeYear, treeBytes } from "./support/c-year.js";
import { type LiveServer, serverSkip, startServer } from "./support/server.js";

const MiB = 1024 * 1024;
/**
 * A§3.5, for a year, as the owner set it for 0.6. `historyBytes` is the stored bytes of C's Data
 * Units and Snapshots, not the server's database file: 32 MiB for 0.6 (20 MiB and a compact
 * Snapshot of C come after 0.6). The cold client — a new personal device: C's units, the latest
 * Snapshot loaded with admission (§2.5), the tail — connects within `coldMs`, admits the whole
 * history (the Snapshot's changes and the tail) within `admissionMs`, and peaks at `maxRssBytes`
 * with the heap limits of COLD_NODE_FLAGS (Q-16/Q-17). The cold connection and admission gates are
 * the 0.6 figures measured after E28 with a margin for the slowest runner (E29): macos-15-intel
 * spread 5.7–11.0 s and 2.4–5.0 s over three nights on the same history; 10 s and 5 s stay the
 * A§3.5 targets after 0.6.
 */
const BUDGET = {
  historyBytes: 32 * MiB,
  coldMs: 15_000,
  maxRssBytes: 350 * MiB,
  admissionMs: 7_500,
} as const;
const year = process.env.LFCP_C_YEAR === "1";
const days = Number(process.env.LFCP_C_DAYS ?? (year ? 365 : 8));
const transitionsPerDay = Number(process.env.LFCP_C_TRANSITIONS ?? (year ? 20 : 2));

const skip = serverSkip();
let server: LiveServer | undefined;
beforeAll(async () => {
  if (skip === undefined) server = await startServer();
}, 60_000);
afterAll(async () => {
  await server?.dispose();
});

describe.skipIf(skip !== undefined)("synthetic year of C, live", () => {
  it(`writes ${days} days of C within the budget; control_exec keeps the dedup evidence`, {
    timeout: year ? 6 * 3_600_000 : 600_000,
  }, async () => {
    const live = server as LiveServer;
    const dir = mkdtempSync(join(tmpdir(), "lfcp-c-year-"));
    const db = openBridgeDatabase(join(dir, "bridge.sqlite"));
    const t0 = Date.now();
    try {
      const y = await synthesizeYear({
        url: live.url,
        db,
        days,
        transitionsPerDay,
        onWeek: (w, units) => {
          if (year)
            console.log(`week ${w}: ${units} units, ${Math.round((Date.now() - t0) / 1000)} s`);
        },
      });
      let cold: Awaited<ReturnType<typeof coldConnect>>;
      try {
        const c0 = Date.now();
        cold = await coldConnect(live.url, y);
        if (year) console.log(`cold client: ${Math.round((Date.now() - c0) / 1000)} s`);
      } finally {
        await y.stop();
      }
      // For reference: a restart of the bridge with no profile state replays every unit it holds.
      const replay = await y.admitHistory();
      // What the server keeps, its write-ahead log checkpointed: stopped, not disposed.
      await live.stop();
      const history = historyBytes(live.stateDir, y.C);
      const figures = {
        days,
        transitionsPerDay,
        historyBytes: history.total,
        historyUnitBytes: history.units,
        historySnapshotBytes: history.snapshots,
        serverBytes: treeBytes(live.stateDir),
        serverFiles: Object.fromEntries(
          readdirSync(live.stateDir, { recursive: true, withFileTypes: true })
            .filter((e) => e.isFile())
            .map((e) => {
              const p = join(e.parentPath, e.name);
              return [p.slice(live.stateDir.length + 1), statSync(p).size];
            }),
        ),
        units: y.units,
        unitBytes: y.bytes,
        counts: y.counts,
        controlExec: y.controlExec,
        coldMs: cold.coldMs,
        coldPhases: cold.phases,
        coldCoveredUnits: cold.coveredUnits,
        snapshotLoaded: cold.snapshotLoaded,
        maxRssBytes: cold.maxRssBytes,
        admissionMs: cold.admissionMs,
        admittedUnits: cold.admittedUnits,
        replayMs: replay.ms,
        replayedUnits: replay.units,
        wallMs: y.wallMs,
        budget: BUDGET,
      };
      console.log(JSON.stringify(figures));
      const report = process.env.LFCP_C_REPORT;
      if (report !== undefined && report !== "") {
        mkdirSync(dirname(report), { recursive: true });
        writeFileSync(report, `${JSON.stringify(figures, null, 2)}\n`);
      }

      expect(y.counts.questions).toBe(8 * 2 * Math.floor(days / 7));
      // The cleanup removed answers and events from C, never a control_exec row (B19).
      expect(y.controlExec.cleaned).toBeGreaterThan(0);
      expect(y.controlExec.kept).toBe(y.controlExec.cleaned);
      expect(y.controlExec.rows).toBe(y.counts.questions);
      expect(replay.units).toBe(y.units.bridge + y.units.root);
      // The cold client took the Snapshot with the units that carry it, not a replay of them all.
      expect(cold.coveredUnits).toBe(y.units.bridge + y.units.root);
      expect(cold.snapshotLoaded).toBe(true);
      // The budget is the year's; a shorter one is within it too.
      expect(history.units).toBeGreaterThan(0);
      expect(history.snapshots).toBeGreaterThan(0);
      // Over budget fails the run: a release blocker (A§3.5, T§3). There is no report-only mode.
      expect(history.total).toBeLessThanOrEqual(BUDGET.historyBytes);
      expect(cold.coldMs).toBeLessThanOrEqual(BUDGET.coldMs);
      expect(cold.maxRssBytes).toBeLessThanOrEqual(BUDGET.maxRssBytes);
      expect(cold.admissionMs).toBeLessThanOrEqual(BUDGET.admissionMs);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
