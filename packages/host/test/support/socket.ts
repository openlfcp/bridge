// Support commands as the bundle's lfcp-bridge runs them (A§7.3, E-006): `run --app` over a test
// runtime serves support.sock; every call goes through the thin client (src/app/client.ts), the
// host's queue and the run process's transport — the runtime's own openTransport is never used.

import { existsSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { receiptOf } from "@openlfcp/client";
import { expect } from "vitest";
import { supportClient } from "../../src/app/client.js";
import { SUPPORT_SOCKET } from "../../src/app/support.js";
import type { BootstrapTransport } from "../../src/bootstrap.js";
import { bridgePaths, loadConfig } from "../../src/config.js";
import type { FaultBoard } from "../../src/fault.js";
import { EXIT, Holds, Journal, main } from "../../src/index.js";
import type { RunningProcess, Runtime } from "../../src/runtime.js";
import type { Bridge } from "./bridge.js";

const UID = process.getuid?.() ?? 501;

/** A runtime over `b`'s database and transport, with `home` as its data directory. */
export function supportRuntime(b: Bridge, home: string): Runtime {
  const paths = bridgePaths({ LFCP_BRIDGE_HOME: home, LFCP_BRIDGE_LOGS: join(home, "logs") }, home);
  const rt: Runtime = {
    paths,
    db: b.db,
    config: loadConfig(paths.config),
    journal: new Journal(b.db),
    holds: new Holds(b.db),
    openTransport: async () => b.t as never,
    resolveSection: async () => undefined,
    launchctl: { load: () => {}, unload: () => {} } as never,
    node: "node",
    cli: "lfcp-bridge",
    openInstallations: async () => ({
      ports: [
        {
          id: "i",
          host: b.host,
          receipt: (r, op) => receiptOf(b.storage, r, op),
          access: { accessCheckedNow: () => true, offlineCommitAllowed: () => true },
          createdBy: b.root,
        },
      ],
      close: () => {},
    }),
    close: async () => {},
  };
  return rt;
}

export interface Answer {
  readonly code: number;
  /** stdout lines joined with "\n", as the 0.5 tests read them. */
  readonly out: string;
  readonly err: string;
}

export interface SupportHost {
  /** One `lfcp-bridge <argv>` through support.sock. */
  call(...argv: string[]): Promise<Answer>;
  /** How many times the runtime's own transport was asked for (always 0). */
  readonly transportsOpened: () => number;
  /** The shell goes away: the host ends, exit 0. */
  close(): Promise<void>;
}

/**
 * The host of `run --app` over `rt` (its data directory, database, config), with `transport` as
 * the run process's. `connected` is the run process's server connection (doctor's "server").
 * `process` starts a real run process instead (a BridgeProcess: its passes, gates and control
 * look), for scenarios whose completion is the work going on after the command.
 */
export async function supportHost(
  rt: Runtime,
  transport: BootstrapTransport,
  o: {
    readonly connected?: () => boolean | undefined;
    /** The run process's fault board (`certification-test fault`). */
    readonly faults?: FaultBoard;
    readonly process?: () => Promise<RunningProcess>;
  } = {},
): Promise<SupportHost> {
  let opened = 0;
  const runtime: Runtime = {
    ...rt,
    async openTransport() {
      opened++;
      throw new Error("a support command opened a second transport");
    },
    startProcess:
      o.process ??
      (async () => ({
        stop: async () => {},
        transport,
        exclusive: <T>(fn: () => Promise<T>) => fn(),
        connected: o.connected ?? (() => undefined),
        ...(o.faults === undefined ? {} : { faults: o.faults }),
      })),
    // The test owns the database.
    close: async () => {},
  };
  const input = new PassThrough();
  const log: string[] = [];
  const done = main(["run", "--app"], {
    out: (l) => log.push(l),
    err: (l) => log.push(l),
    runtime: async () => runtime,
    app: { input, write: () => {} },
    launchAgent05: {
      path: join(rt.paths.home, "no-agent.plist"),
      home: rt.paths.home,
      launchctl: () => {},
    },
    support: { uid: UID, peerUid: async () => UID },
  });
  const path = join(rt.paths.home, SUPPORT_SOCKET);
  for (let i = 0; i < 400 && !existsSync(path); i++) await new Promise((r) => setTimeout(r, 5));
  if (!existsSync(path)) throw new Error(`no ${SUPPORT_SOCKET}: ${log.join("; ")}`);
  return {
    async call(...argv) {
      const out: string[] = [];
      const err: string[] = [];
      const code = await supportClient({
        path,
        argv,
        io: { out: (l) => out.push(l), err: (l) => err.push(l) },
        launch: async () => {
          throw new Error("the app runs: the client must not start it");
        },
      });
      return { code, out: out.join("\n"), err: err.join("\n") };
    },
    transportsOpened: () => opened,
    async close() {
      input.end();
      expect(await done).toBe(EXIT.OK);
    },
  };
}
