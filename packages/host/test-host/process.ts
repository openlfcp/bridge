// The run process of the test host (test-host/main.ts): what run/machine.ts's machineProcess opens,
// with the fake Reminders account in place of the helper. Every active installation (the base
// connect records, the sections pair-section records), the installations opened while it runs,
// the BridgeProcess and the C client of each installation with its ops (hostControl), reading the
// sections through previewSourceOf, the menu's routing. What it leaves out: the helper and its
// supervisor (nothing to supervise), the write gate by the manifests (the decision is fixed by
// --gate), Uninstall / Disconnect (Departure) and the fault injection.

import { hostname } from "node:os";
import type { FakeStore } from "@openlfcp/bridge-reminders/fake";
import { FakeTransport } from "@openlfcp/bridge-reminders/fake";
import { LIST_PREFIX, VERIFY_PREFIX } from "../src/bootstrap.js";
import type { BridgeConfig, BridgePaths } from "../src/config.js";
import type { ControlClient, QuestionEvent } from "../src/control/client.js";
import type { TurnOnGate } from "../src/control/preview-op.js";
import type { BridgeDatabase } from "../src/db/database.js";
import { Journal } from "../src/db/journal.js";
import { stopState } from "../src/db/stop.js";
import { errorCode } from "../src/diag/errors.js";
import { bridgeBudget } from "../src/lfcp/budget.js";
import {
  hostControl,
  installationPorts,
  menuRouting,
  openInstallation,
  previewSourceOf,
  runtimeInstallations,
} from "../src/run/machine.js";
import { BridgeProcess } from "../src/run/process.js";
import { DatabaseKV, type RunningProcess } from "../src/runtime.js";

/** The write gate's decision the test host runs by (A§9.1). */
export type TestGate = TurnOnGate & {
  readonly state: "certified" | "uncertified" | "unavailable";
};

export const GATES: Readonly<Record<TestGate["state"], TestGate>> = {
  certified: { writes: true, state: "certified" },
  uncertified: { writes: false, state: "uncertified" },
  unavailable: { writes: false, state: "unavailable" },
};

/** The transport_state rows of the fake account (never the helper's "eventkit" ones). */
export const FAKE_TRANSPORT = "fake";

export async function fakeProcess(o: {
  readonly db: BridgeDatabase;
  readonly config: BridgeConfig;
  readonly paths: BridgePaths;
  /** The fake Reminders account: one for the life of the test host, across restarts. */
  readonly store: FakeStore;
  readonly gate: TestGate;
  /** The version the C client writes in `service`. */
  readonly version: string;
  readonly shuttingDown?: () => boolean;
}): Promise<RunningProcess & { readonly process: BridgeProcess }> {
  const { db, config, paths } = o;
  const journal = new Journal(db);
  const lists = (
    db
      .prepare(
        "SELECT target_ref FROM bindings WHERE state <> 'removed' AND target_ref IS NOT NULL",
      )
      .all() as { target_ref: string }[]
  ).map((r) => r.target_ref);
  const transport = new FakeTransport(o.store);
  let opened: Awaited<ReturnType<typeof installationPorts>> | undefined;
  let process: BridgeProcess | undefined;
  const controls: ControlClient[] = [];
  const questionListeners = new Set<(e: QuestionEvent) => void>();
  const runtime = runtimeInstallations({
    process: () => process,
    open: (id) => openInstallation(db, id, { budget: bridgeBudget }),
    opened: (id) => journal.append("info", "installation.opened", { params: { installation: id } }),
  });
  const previewSource = previewSourceOf({
    process: () => process,
    open: runtime.open,
    transport: () => transport,
  });
  const release = async () => {
    runtime.releasing();
    await Promise.allSettled(controls.map((c) => c.stop()));
    await transport.close().catch(() => {});
    await runtime.close();
    opened?.close();
  };
  try {
    await transport.open({
      installationKey: config.bridgeInstanceId,
      state: new DatabaseKV(db, FAKE_TRANSPORT, config.bridgeInstanceId),
      scope: { listTitlePrefixes: [LIST_PREFIX, VERIFY_PREFIX], listIds: lists as never[] },
    });
    opened = await installationPorts(db, { budget: bridgeBudget });
    const started = new BridgeProcess({
      db,
      transport,
      installations: opened.ports,
      instanceId: config.bridgeInstanceId,
      writesVerified: () => o.gate.writes,
      stopped: () => stopState(paths.home) !== undefined,
      ...(o.shuttingDown === undefined ? {} : { shuttingDown: o.shuttingDown }),
    });
    process = started;
    await started.start();
    for (const p of opened.ports) {
      const control = p.control;
      if (control === undefined) continue;
      const client = hostControl({
        db,
        ports: { ...p, control },
        installations: paths.installations,
        budget: bridgeBudget,
        journal,
        openSection: runtime.open,
        source: previewSource,
        decision: () => o.gate,
        service: {
          instance: config.bridgeInstanceId,
          label: hostname(),
          app: o.version,
          macos: "15.0",
        },
        status: () => ({ state: "running" }),
        process: () => process,
        stopped: () => stopState(paths.home) !== undefined,
        onQuestion: (e) => {
          for (const l of questionListeners) l(e);
        },
      });
      controls.push(client);
      client.start();
    }
  } catch (e) {
    journal.append("error", "test_host.start_failed", { params: { code: errorCode(e) } });
    await process?.stop("failed to start").catch(() => {});
    await release();
    throw e;
  }
  const running = process;
  return {
    process: running,
    transport: running.transport,
    exclusive: (fn) => running.exclusive(fn),
    writesChanged: () => running.writesChanged(),
    connected: () => running.connected(),
    refused429: () => running.refused429(),
    ...menuRouting(controls),
    onQuestion: (l) => {
      questionListeners.add(l);
      for (const e of controls.flatMap((c) => c.openQuestions())) l(e);
      return () => questionListeners.delete(l);
    },
    async stop(reason = "exit") {
      try {
        await Promise.allSettled(controls.map((c) => c.stop()));
        await running.stop(reason);
      } finally {
        await release();
      }
    },
  };
}
