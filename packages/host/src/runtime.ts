// What the CLI commands of PR 9 use, assembled for the real machine: paths and config (§2.2),
// bridge.sqlite, the EventKit transport over the helper app with its durable stages in
// transport_state, and section names resolved through the paired sections (pairedResources).
// Tests pass their own Runtime.

import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import type { DurableKV } from "@openlfcp/bridge-reminders/transport";
import { EventKitTransport } from "@openlfcp/bridge-transport-eventkit";
import { pairedResources } from "@openlfcp/client";
import { toHex } from "@openlfcp/core";
import { openNodeInstallation } from "@openlfcp/storage-node";
import type { ShellCode } from "./app/serve.js";
import { type BootstrapTransport, LIST_PREFIX, VERIFY_PREFIX } from "./bootstrap.js";
import { type BridgeConfig, type BridgePaths, bridgePaths, loadConfig } from "./config.js";
import type { QuestionEvent } from "./control/client.js";
import type { DepartOp, DepartReply, DepartureEvent } from "./control/depart-op.js";
import { type BridgeDatabase, openBridgeDatabase } from "./db/database.js";
import { Holds } from "./db/holds.js";
import { Journal } from "./db/journal.js";
import { type FaultBoard, faultFromEnv } from "./fault.js";
import { type Launchctl, launchctl } from "./launchd.js";
import { bridgeBudget } from "./lfcp/budget.js";
import type { MigrationPorts } from "./migration.js";
import { installationPorts, machineProcess } from "./run/machine.js";
import type { InstallationPorts } from "./run/process.js";

export interface ResolvedSection {
  readonly installationId: string;
  readonly resourceId: string;
  readonly title: string;
}

/** The run process as `run --app` holds it (src/app/serve.ts). */
export interface RunningProcess {
  stop(reason?: string): Promise<void>;
  /** Its transport: support commands use it, never a second one (A§7.3). */
  readonly transport?: BootstrapTransport;
  /** The helper's write mode follows the gate again (after a command's own narrow mode). */
  writesChanged?(): Promise<void>;
  /** The one-shot faults the support CLI arms in certification test mode (src/fault.ts). */
  readonly faults?: FaultBoard;
  /** Runs a support command serialized with its passes (BridgeProcess.exclusive). */
  exclusive?<T>(fn: () => Promise<T>): Promise<T>;
  /** Every installation connected to its server; undefined without installations. */
  connected?(): boolean | undefined;
  /** Some server refused the upgrade with HTTP 429 (I18): Check's server_429. */
  refused429?(): boolean;
  /**
   * The menu's answer to a question (IPC `answer`, E-042): the same control_exec admission as an
   * answer in `C`. The outcome of its row.
   */
  answer?(questionId: string, choice: string): Promise<{ state: string; code?: string }>;
  /**
   * The menu's [Try again] (IPC `retry`, E-008): op retry-helper through the same control_exec
   * admission as one in `C`, with its limits (E-043). The outcome of its row.
   */
  retry?(bindingId: string): Promise<{ state: string; code?: string }>;
  /**
   * The menu's Remove from Reminders (IPC `remove`, A§6.3): op remove through the same
   * control_exec admission as one in `C`; `ack` after `rejected{unresolved_work}`. Ends with the
   * request's outcome and its detail (JSON: the counts, `markerRetired:false{reason}`).
   */
  remove?(
    bindingId: string,
    ack: boolean,
  ): Promise<{ state: string; code?: string; detail?: string }>;
  /**
   * Uninstall / Disconnect from Obsidian (IPC `depart`, A§6.3): Remove on every section, then the
   * lifecycle record in every `C`. Replies at the admission; the phases come as `onDeparture`.
   */
  depart?(op: DepartOp, a: { ack?: boolean; anyway?: boolean }): DepartReply;
  /** The departure's phases for the shell's `departure` events; an open one is told again. */
  onDeparture?(listener: (e: DepartureEvent) => void): () => void;
  /** The units written to `C` (Check): the latest write, and the error of a later failed one. */
  controlWrites?():
    | { readonly at?: number; readonly error?: string; readonly pending?: boolean }
    | undefined;
  /** Questions asked and gone, for the shell's `question` events; returns the unsubscribe. */
  onQuestion?(listener: (e: QuestionEvent) => void): () => void;
  /** A `C` newer than this bridge knows is paired (A§3.5a): the shell shows "Update LFCP Bridge". */
  updateRequired?(): boolean;
}

export interface Runtime {
  readonly paths: BridgePaths;
  readonly db: BridgeDatabase;
  readonly config: BridgeConfig;
  readonly journal: Journal;
  readonly holds: Holds;
  /** The started transport (helper write mode off; the bootstrap switches it). */
  openTransport(): Promise<BootstrapTransport>;
  resolveSection(name: string): Promise<ResolvedSection | undefined>;
  /** The faults the support CLI arms (only inside a support command, src/fault.ts). */
  readonly faults?: FaultBoard;
  /** The run process's server connection (doctor's "server"); undefined when not known here. */
  readonly serverConnected?: () => boolean | undefined;
  readonly launchctl: Launchctl;
  readonly node: string;
  readonly cli: string;
  readonly verifySignature?: (app: string) => boolean;
  /**
   * What N8 needs from the machine: pairing, the new installation's connection, the old one's
   * close and revocationStatus. Undefined until the run process exists (PR 9 after 8): then
   * `sections add` and `migrate resume` say so; `migrate status` and `abort` work without it.
   */
  readonly migrationPorts?: () => Promise<MigrationPorts>;
  /** The installations' ports (SectionHost, access, who it is) for dry-run (PR 9b). */
  readonly openInstallations?: () => Promise<{
    readonly ports: readonly InstallationPorts[];
    close(): void;
  }>;
  /** Starts the run process (PR 9b); its stop stops it all. */
  readonly startProcess?: (
    /** `run --app`: the host is shutting down — no effect starts, also during the start. */
    shuttingDown?: () => boolean,
    /** `run --app`: the shell's code checks for the write gate (A§9.1) and this build's version. */
    app?: { readonly shell: ShellCode; readonly version: string },
  ) => Promise<RunningProcess>;
  close(): Promise<void>;
}

/** transport_state rows of one transport and installation key, as a DurableKV. */
export class DatabaseKV implements DurableKV {
  constructor(
    private readonly db: BridgeDatabase,
    private readonly transport: string,
    private readonly installationKey: string,
  ) {}
  get(key: string): unknown {
    const r = this.db
      .prepare(
        "SELECT value_json FROM transport_state WHERE transport = ? AND installation_key = ? AND key = ?",
      )
      .get(this.transport, this.installationKey, key) as { value_json: string } | undefined;
    return r === undefined ? undefined : JSON.parse(r.value_json);
  }
  put(key: string, value: unknown): void {
    this.db
      .prepare(
        `INSERT INTO transport_state (transport, installation_key, key, value_json) VALUES (?, ?, ?, ?)
         ON CONFLICT (transport, installation_key, key) DO UPDATE SET value_json = excluded.value_json`,
      )
      .run(this.transport, this.installationKey, key, JSON.stringify(value));
  }
  delete(key: string): void {
    this.db
      .prepare(
        "DELETE FROM transport_state WHERE transport = ? AND installation_key = ? AND key = ?",
      )
      .run(this.transport, this.installationKey, key);
  }
  keys(prefix = ""): readonly string[] {
    return (
      this.db
        .prepare(
          "SELECT key FROM transport_state WHERE transport = ? AND installation_key = ? AND key LIKE ? ORDER BY key",
        )
        .all(this.transport, this.installationKey, `${prefix.replaceAll("%", "\\%")}%`) as {
        key: string;
      }[]
    ).map((r) => r.key);
  }
}

export async function machineRuntime(env: NodeJS.ProcessEnv = process.env): Promise<Runtime> {
  const paths = bridgePaths(env);
  // The first run on a machine: the data directory does not exist yet (R-023).
  mkdirSync(paths.home, { recursive: true, mode: 0o700 });
  const db = openBridgeDatabase(paths.database);
  const config = loadConfig(paths.config);
  const journal = new Journal(db);
  const transports: EventKitTransport[] = [];
  return {
    paths,
    db,
    config,
    journal,
    holds: new Holds(db),
    launchctl,
    node: process.execPath,
    cli: process.argv[1] ?? "lfcp-bridge",
    async openTransport() {
      const appPath = config.helperPath ?? paths.helperApp;
      const t = new EventKitTransport({ appPath, writes: "off" });
      transports.push(t);
      const lists = (
        db
          .prepare(
            "SELECT target_ref FROM bindings WHERE state <> 'removed' AND target_ref IS NOT NULL",
          )
          .all() as {
          target_ref: string;
        }[]
      ).map((r) => r.target_ref);
      await t.open({
        installationKey: config.bridgeInstanceId,
        state: new DatabaseKV(db, "eventkit", config.bridgeInstanceId),
        scope: { listTitlePrefixes: [LIST_PREFIX, VERIFY_PREFIX], listIds: lists as never[] },
      });
      return t;
    },
    async resolveSection(name) {
      const installations = db
        .prepare("SELECT id, dir FROM installations WHERE status = 'active' ORDER BY created_at")
        .all() as { id: string; dir: string }[];
      for (const i of installations) {
        const node = await openNodeInstallation(i.dir);
        try {
          const found = (await pairedResources(node)).find((s) => s.name === name);
          if (found !== undefined)
            return { installationId: i.id, resourceId: toHex(found.resource), title: name };
        } finally {
          node.close();
        }
      }
      return undefined;
    },
    openInstallations: () => installationPorts(db, { budget: bridgeBudget }),
    startProcess: async (shuttingDown, app) => {
      const fault = faultFromEnv(env);
      // LFCP_BRIDGE_APP: set by the shell of LFCP Bridge.app to its bundle (A§2.1).
      const appBundle = env.LFCP_BRIDGE_APP;
      return machineProcess({
        db,
        config,
        paths,
        ...(fault === undefined ? {} : { fault }),
        ...(appBundle ? { appBundle } : {}),
        ...(shuttingDown === undefined ? {} : { shuttingDown }),
        ...(app === undefined ? {} : { app }),
      });
    },
    verifySignature: (app) => {
      try {
        // codesign --verify exits non-zero on a broken signature.
        execFileSync("codesign", ["--verify", "--strict", app], { stdio: "ignore" });
        return true;
      } catch {
        return false;
      }
    },
    async close() {
      for (const t of transports) await t.close().catch(() => {});
      db.close();
    },
  };
}
