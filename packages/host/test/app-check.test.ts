// L2, E-008: the Check window's rows (src/app/check.ts) from this host's own sources — the write
// gate kept in bridge.sqlite, the transport, the server connection and the writes to `C` — each
// with its error state.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { hostProbes, runCheck } from "../src/app/check.js";
import { type BridgeDatabase, openBridgeDatabase } from "../src/db/database.js";
import type { RunningProcess } from "../src/runtime.js";

const NOW = Date.parse("2026-12-16T12:00:00Z");
let dir: string;
let db: BridgeDatabase;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lfcp-app-check-"));
  db = openBridgeDatabase(join(dir, "bridge.sqlite"));
});
afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const gate = (g: Record<string, unknown>) =>
  db
    .prepare("INSERT INTO meta (key, value) VALUES ('cert_gate', ?)")
    .run(JSON.stringify({ detail: "", macOS: "15.2", ...g }));
const running = (o: {
  status: unknown;
  connected: boolean | undefined;
  writes: { at?: number; error?: string; pending?: boolean };
  refused429?: boolean;
}) =>
  ({
    stop: async () => {},
    transport: { status: () => o.status },
    connected: () => o.connected,
    refused429: () => o.refused429 === true,
    controlWrites: () => o.writes,
  }) as unknown as RunningProcess;

describe("check: this host's rows", () => {
  it("every row ok on a certified, connected host", async () => {
    gate({
      state: "certified",
      reason: "certified",
      at: "2026-12-16T11:00:00Z",
      artifactSliceId: "s1",
    });
    const p = running({ status: { state: "ok" }, connected: true, writes: { at: NOW - 1000 } });
    const autostart = "enabled";
    expect(await runCheck(hostProbes({ db, process: p, now: () => NOW, autostart }))).toEqual({
      tcc: { state: "ok" },
      signature: { state: "ok", artifactSliceId: "s1" },
      server: { state: "ok" },
      clock: { state: "ok" },
      manifest: { state: "ok", certState: "certified", certTestMode: false },
      autostart: { state: "ok" },
      control: { state: "ok", at: NOW - 1000 },
    });
  });

  it("each failure shows as its row's error", async () => {
    // The kept gate is an hour ahead of this clock: the clock went back.
    gate({
      state: "mismatch",
      reason: "nested-cdhash",
      at: "2026-12-16T13:00:00Z",
      artifactSliceId: "s1",
    });
    const p = running({
      status: { state: "needs_human", reason: "tcc_denied" },
      connected: false,
      writes: { at: NOW - 1000, error: "commit_failed" },
    });
    const autostart = "requiresApproval";
    const r = await runCheck(hostProbes({ db, process: p, now: () => NOW, autostart }));
    expect(r).toMatchObject({
      tcc: { state: "error", code: "tcc_denied" },
      signature: { state: "error", code: "nested-cdhash", artifactSliceId: "s1" },
      server: { state: "error", code: "unreachable" },
      clock: { state: "error", code: "clock_behind" },
      autostart: { state: "error", code: "requiresApproval" },
      control: { state: "error", code: "commit_failed" },
    });
    // The manifest row: a withdrawn certification.
    db.prepare("DELETE FROM meta WHERE key = 'cert_gate'").run();
    gate({ state: "withdrawn", reason: "withdrawn", at: "2026-12-16T11:00:00Z" });
    expect((await runCheck(hostProbes({ db, process: p, now: () => NOW }))).manifest).toEqual({
      state: "error",
      code: "withdrawn",
      certState: "withdrawn",
      certTestMode: false,
    });
  });

  it("a 429 upgrade is server_429; no manifest or no write yet is unknown, not ok", async () => {
    gate({ state: "unavailable", reason: "no-artifact-manifest", at: "2026-12-16T11:00:00Z" });
    const p = running({ status: { state: "ok" }, connected: false, writes: {}, refused429: true });
    const r = await runCheck(hostProbes({ db, process: p, now: () => NOW }));
    expect(r.server).toEqual({ state: "error", code: "server_429" });
    expect(r.signature).toEqual({ state: "unknown", code: "no-artifact-manifest" });
    expect(r.control).toEqual({ state: "unknown", code: "no_write" });
    // A write queued but not acknowledged by `C` is not a healthy write yet.
    const q = running({
      status: { state: "ok" },
      connected: true,
      writes: { at: 1, pending: true },
    });
    expect((await runCheck(hostProbes({ db, process: q, now: () => NOW }))).control).toEqual({
      state: "unknown",
      code: "write_pending",
      at: 1,
    });
  });

  it("without a run process or a gate the rows are unknown, never ok", async () => {
    const r = await runCheck(hostProbes({ db, process: undefined, now: () => NOW }));
    for (const row of [r.tcc, r.signature, r.server, r.manifest, r.control])
      expect(row.state).toBe("unknown");
  });
});
