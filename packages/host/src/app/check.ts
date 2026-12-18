// The Check window's data (IPC `check`, E-008): one row per thing the person can check, each
// ok, error with its code, or unknown when this host cannot tell. Each row comes from a probe;
// tests pass their own probes to inject failures, so no injection code ships.

import type { GateReason } from "../artifact/gate.js";
import { keptGate } from "../artifact/write-gate.js";
import type { BridgeDatabase } from "../db/database.js";
import { certificationTest } from "../db/instance-flags.js";
import type { RunningProcess } from "../runtime.js";

export const CHECK_ROWS = [
  "tcc",
  "signature",
  "server",
  "clock",
  "manifest",
  "autostart",
  "control",
] as const;
export type CheckRowName = (typeof CHECK_ROWS)[number];

/** A row: `code` names the error (or why it is unknown); other fields are the row's details. */
export interface CheckRow {
  readonly state: "ok" | "error" | "unknown";
  readonly code?: string;
  readonly [detail: string]: string | number | boolean | undefined;
}
export type CheckReport = Readonly<Record<CheckRowName, CheckRow>>;
export type CheckProbes = Partial<Record<CheckRowName, () => CheckRow | Promise<CheckRow>>>;

/** Runs every probe; a missing one is unknown, a throwing one is an error. */
export async function runCheck(probes: CheckProbes): Promise<CheckReport> {
  const rows = await Promise.all(
    CHECK_ROWS.map(async (name): Promise<CheckRow> => {
      const probe = probes[name];
      if (probe === undefined) return { state: "unknown", code: "not_checked" };
      try {
        return await probe();
      } catch {
        return { state: "error", code: "probe_failed" };
      }
    }),
  );
  return Object.fromEntries(CHECK_ROWS.map((n, i) => [n, rows[i]])) as CheckReport;
}

const SIGNATURE_ERRORS: readonly GateReason[] = [
  "no-identity",
  "code-invalid",
  "shell-cdhash",
  "nested-cdhash",
];
/** The clock is behind when it is earlier than a time this host already recorded by this much. */
const CLOCK_SLACK_MS = 5 * 60_000;

/** This host's probes; autostart is the SMAppService.Status the shell sent with `check`. */
export function hostProbes(o: {
  readonly db: BridgeDatabase;
  readonly process: RunningProcess | undefined;
  readonly now: () => number;
  readonly autostart?: string | undefined;
}): CheckProbes {
  const p = o.process;
  const notRunning: CheckRow = { state: "unknown", code: "not_running" };
  return {
    tcc: () => {
      const s = p?.transport?.status();
      if (s === undefined) return notRunning;
      return s.state === "ok" ? { state: "ok" } : { state: "error", code: s.reason };
    },
    signature: () => {
      const g = keptGate(o.db);
      if (g === undefined) return { state: "unknown", code: "not_checked" };
      const row = g.artifactSliceId === undefined ? {} : { artifactSliceId: g.artifactSliceId };
      if (SIGNATURE_ERRORS.includes(g.reason)) return { state: "error", code: g.reason, ...row };
      // The gate stops before the signature and nested code without an artifact manifest.
      return g.reason === "no-artifact-manifest"
        ? { state: "unknown", code: g.reason, ...row }
        : { state: "ok", ...row };
    },
    manifest: () => {
      const g = keptGate(o.db);
      if (g === undefined) return { state: "unknown", code: "not_checked" };
      const row = { certState: g.state, certTestMode: certificationTest(o.db) };
      if (g.state === "certified") return { state: "ok", ...row };
      return SIGNATURE_ERRORS.includes(g.reason)
        ? { state: "unknown", code: "signature", ...row }
        : { state: "error", code: g.reason, ...row };
    },
    server: () => {
      const c = p?.connected?.();
      if (c === undefined) return { state: "unknown", code: p ? "no_installation" : "not_running" };
      if (c) return { state: "ok" };
      return { state: "error", code: p?.refused429?.() ? "server_429" : "unreachable" };
    },
    autostart: () => {
      if (o.autostart === undefined) return { state: "unknown", code: "not_checked" };
      return o.autostart === "enabled" ? { state: "ok" } : { state: "error", code: o.autostart };
    },
    clock: () => {
      const gateAt = Date.parse(keptGate(o.db)?.at ?? "");
      const seen = Math.max(Number.isNaN(gateAt) ? 0 : gateAt, p?.controlWrites?.()?.at ?? 0);
      return seen - o.now() > CLOCK_SLACK_MS
        ? { state: "error", code: "clock_behind" }
        : { state: "ok" };
    },
    control: () => {
      const w = p?.controlWrites?.();
      if (w === undefined) return notRunning;
      const at = w.at === undefined ? {} : { at: w.at };
      if (w.error !== undefined) return { state: "error", code: w.error, ...at };
      // A queued write is healthy only once `C` acknowledges it.
      if (w.pending) return { state: "unknown", code: "write_pending", ...at };
      // No write yet, and none failed: nothing shows that writing works.
      return w.at === undefined
        ? { state: "unknown", code: "no_write" }
        : { state: "ok", at: w.at };
    },
  };
}

/** serve-app's `check` (IPC, E-008): this host's rows; autostart as the shell sent it. */
export const hostCheck =
  (db: BridgeDatabase, now: () => number = Date.now) =>
  (process: RunningProcess | undefined, autostart?: string): Promise<CheckReport> =>
    runCheck(hostProbes({ db, process, now, autostart }));
