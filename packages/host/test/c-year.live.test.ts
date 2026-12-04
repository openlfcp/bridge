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
 * Units and the latest Snapshot of each publisher (E27/Q-30), not the server's database file: 32 MiB for 0.6 (20 MiB and a compact
 * Snapshot of C come after 0.6). The cold client — a new personal device: C's units, the latest
 * Snapshot loaded with admission (§2.5), the tail — connects within `coldMs` by the median of
 * COLD_RUNS clients on the same year, admits the whole history (the Snapshot's changes and the
 * tail) within `admissionMs` by the median of those runs (the owner's decision, 2026-12-04), and
 * each of them peaks at `maxRssBytes` with the heap limits of COLD_NODE_FLAGS (Q-16/Q-17). `coldMs`: 15 s by the median of 3 runs in one job, the owner's 0.6
 * gate (owner-queue Q-32, 2026-12-04; E27); runners vary about 1.6x between runs; 10 s is the
 * post-0.6 target.
 */
const BUDGET = {
  historyBytes: 32 * MiB,
  coldMs: 15_000,
  maxRssBytes: 350 * MiB,
  admissionMs: 5_000,
} as const;
/** Cold clients on the one generated year (Q-32): the year is not written again. */
const COLD_RUNS = 3;
const median = (xs: readonly number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 === 1
    ? (s[m] as number)
    : Math.round(((s[m - 1] as number) + (s[m] as number)) / 2);
};
/**
 * LFCP_C_BUDGET (set per runner by c-year.yml's matrix): `enforce` (the default) fails the run over
 * budget; `report` prints the figures and does not fail on the budget. The owner's decision,
 * 2026-12-04: the budget is enforced on macos-15 and macos-26 and report-only on macos-15-intel.
 * The 0.6 release gate is Q-32 on ubuntu in sdk-ts; 10 s and Intel are post-0.6 targets. The
 * other checks (dedup evidence, the Snapshot loaded) fail the run in either mode.
 */
const budgetMode = process.env.LFCP_C_BUDGET || "enforce";
if (budgetMode !== "enforce" && budgetMode !== "report")
  throw new Error(`LFCP_C_BUDGET: ${budgetMode} (enforce or report)`);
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
      const colds: Awaited<ReturnType<typeof coldConnect>>[] = [];
      try {
        for (let run = 1; run <= COLD_RUNS; run++) {
          const c0 = Date.now();
          colds.push(await coldConnect(live.url, y));
          if (year) console.log(`cold client ${run}: ${Math.round((Date.now() - c0) / 1000)} s`);
        }
      } finally {
        await y.stop();
      }
      const cold = colds[0] as (typeof colds)[number];
      const coldMsRuns = colds.map((c) => c.coldMs);
      const coldMs = median(coldMsRuns);
      const maxRssBytes = Math.max(...colds.map((c) => c.maxRssBytes));
      const admissionMs = median(colds.map((c) => c.admissionMs));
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
        historyAllSnapshotBytes: history.allSnapshots,
        historyWithAllSnapshotsBytes: history.units + history.allSnapshots,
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
        coldMs,
        coldMsRuns,
        coldPhases: cold.phases,
        coldPhasesRuns: colds.map((c) => c.phases),
        coldCoveredUnits: cold.coveredUnits,
        snapshotLoaded: cold.snapshotLoaded,
        maxRssBytes,
        maxRssBytesRuns: colds.map((c) => c.maxRssBytes),
        admissionMs,
        admissionMsRuns: colds.map((c) => c.admissionMs),
        admittedUnits: cold.admittedUnits,
        replayMs: replay.ms,
        replayedUnits: replay.units,
        wallMs: y.wallMs,
        budget: BUDGET,
        budgetMode,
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
      // Each cold client took the Snapshot with the units that carry it, not a replay of them all.
      for (const c of colds) {
        expect(c.coveredUnits).toBe(y.units.bridge + y.units.root);
        expect(c.snapshotLoaded).toBe(true);
      }
      // The budget is the year's; a shorter one is within it too.
      expect(history.units).toBeGreaterThan(0);
      expect(history.snapshots).toBeGreaterThan(0);
      // Over budget fails the run where the budget is enforced (A§3.5, T§3); LFCP_C_BUDGET=report
      // (macos-15-intel) only says which measures are over.
      // Cold connect (Q-32) and admission (the owner's decision, 2026-12-04) by the median of the
      // runs; peak memory in every run.
      const over = (
        [
          ["historyBytes", history.total],
          ["coldMs", coldMs],
          ["maxRssBytes", maxRssBytes],
          ["admissionMs", admissionMs],
        ] as const
      ).filter(([k, v]) => v > BUDGET[k]);
      if (budgetMode === "report") {
        for (const [k, v] of over)
          console.log(`over budget (report-only): ${k} ${v} > ${BUDGET[k]}`);
        return;
      }
      expect(history.total).toBeLessThanOrEqual(BUDGET.historyBytes);
      expect(coldMs).toBeLessThanOrEqual(BUDGET.coldMs);
      expect(maxRssBytes).toBeLessThanOrEqual(BUDGET.maxRssBytes);
      expect(admissionMs).toBeLessThanOrEqual(BUDGET.admissionMs);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
