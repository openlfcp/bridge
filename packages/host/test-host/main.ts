// The test host: the bridge host of `lfcp-bridge run --app`, on the fake Reminders account, for
// the L2 tests of other repositories (the plugin's: a real host against the reference server).
// Test-only: not in packages/host/src, so neither tsc's dist/ nor the .app's bundle carries it, and
// the product CLI cannot reach it. scripts/test-host-pack.mjs bundles it (docs/devel/test-host.md).
//
//   node bridge-test-host.mjs --server <ws url> --state <dir> [--gate certified|uncertified|unavailable]
//
// - The host is `run --app` itself (commands.ts main): run.lock, bridge.sqlite, the base connection
//   (lfcp-bridge://connect over IPC `openURL`), support.sock, the shutdown; its run process is
//   test-host/process.ts (FakeTransport, the write gate's decision fixed by --gate).
// - stdin and stdout are the shell's channel (docs/reference/app-ipc-v1.md): commands in, events
//   and replies out, one JSON object a line. Once the run process runs, one more line of its own:
//   {"v":1,"type":"test-host-ready","pid","state","server","gate","instance","version"}.
// - Everything it writes is under --state: the data directory, its logs (HOME is never touched).
// - Its own commands, `test-host.*` lines on stdin (commands.ts): `test-host.raise-hold` raises a
//   guard question in C. Every other line goes to the shell's channel as it is.
// - SIGTERM, SIGINT, `shutdown` or stdin closed: the host stops, exit 0.
// - Exit 2: bad arguments or the server does not answer /health.

import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { FakeStore, FakeTransport } from "@openlfcp/bridge-reminders/fake";
import { initializeAutomerge } from "@openlfcp/shared-objects";
import { LIST_PREFIX, VERIFY_PREFIX } from "../src/bootstrap.js";
import { main, VERSION } from "../src/commands.js";
import { DatabaseKV, machineRuntime } from "../src/runtime.js";
import { TestCommands } from "./commands.js";
import { FAKE_TRANSPORT, fakeProcess, GATES, type TestGate } from "./process.js";

export const READY = "test-host-ready";
const USAGE =
  "usage: bridge-test-host --server <ws url> --state <dir> [--gate certified|uncertified|unavailable]";

const err = (line: string) => process.stderr.write(`${line}\n`);

function args(argv: readonly string[]) {
  const o: Record<string, string> = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if (k === undefined || !/^--(server|state|gate)$/.test(k) || v === undefined) return undefined;
    o[k.slice(2)] = v;
  }
  const gate = GATES[(o.gate ?? "certified") as TestGate["state"]];
  if (o.server === undefined || o.state === undefined || gate === undefined) return undefined;
  return { server: o.server, state: resolve(o.state), gate };
}

/** ws(s)://host/… → http(s)://host/health: the reference server's health check. */
async function serverAnswers(url: string, ms = 10_000): Promise<boolean> {
  let health: string;
  try {
    const u = new URL(url);
    health = `${u.protocol === "wss:" ? "https:" : "http:"}//${u.host}/health`;
  } catch {
    return false;
  }
  const until = Date.now() + ms;
  while (Date.now() < until) {
    try {
      if ((await fetch(health, { signal: AbortSignal.timeout(2000) })).ok) return true;
    } catch {
      // not yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

async function testHost(argv: readonly string[]): Promise<number> {
  const a = args(argv);
  if (a === undefined) {
    err(USAGE);
    return 2;
  }
  if (!(await serverAnswers(a.server))) {
    err(`bridge-test-host: ${a.server} does not answer /health`);
    return 2;
  }
  await initializeAutomerge();
  // The data directory and the logs under --state; the machine's own never.
  const env = {
    ...process.env,
    LFCP_BRIDGE_HOME: a.state,
    LFCP_BRIDGE_LOGS: join(a.state, "logs"),
  };
  // The fake account lives as long as the test host: a restart of the run process keeps it.
  const store = new FakeStore();
  let instance = "";
  let ready = false;
  let commands: TestCommands | undefined;
  // The shell's channel: stdin without the `test-host.*` lines, which are answered here.
  const input = new PassThrough();
  let rest = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    rest += chunk;
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      const reply = commands?.handle(line);
      if (reply === undefined) input.write(`${line}\n`);
      else process.stdout.write(`${reply}\n`);
    }
  });
  process.stdin.on("end", () => input.end(rest === "" ? undefined : rest));
  const code = await main(["run", "--app"], {
    out: err,
    err,
    runtime: async () => {
      const rt = await machineRuntime(env);
      instance = rt.config.bridgeInstanceId;
      commands = new TestCommands(rt.db);
      return {
        ...rt,
        // Support commands open no helper either.
        openTransport: async () => {
          const t = new FakeTransport(store);
          await t.open({
            installationKey: rt.config.bridgeInstanceId,
            state: new DatabaseKV(rt.db, FAKE_TRANSPORT, rt.config.bridgeInstanceId),
            scope: { listTitlePrefixes: [LIST_PREFIX, VERIFY_PREFIX], listIds: [] },
          });
          return t;
        },
        startProcess: (shuttingDown, app) =>
          fakeProcess({
            db: rt.db,
            config: rt.config,
            paths: rt.paths,
            store,
            gate: a.gate,
            version: app?.version ?? VERSION,
            ...(shuttingDown === undefined ? {} : { shuttingDown }),
          }),
      };
    },
    app: {
      input,
      write: (line) => {
        process.stdout.write(`${line}\n`);
        if (ready) return;
        const e = JSON.parse(line) as { type?: string; state?: string };
        if (e.type !== "status" || e.state !== "running") return;
        ready = true;
        process.stdout.write(
          `${JSON.stringify({
            v: 1,
            type: READY,
            pid: process.pid,
            state: a.state,
            server: a.server,
            gate: a.gate.state,
            instance,
            version: VERSION,
          })}\n`,
        );
      },
    },
    // No LaunchAgent of 0.5 here: run --app finds none to retire.
    launchAgent05: { path: join(a.state, "no-launch-agent.plist"), home: a.state },
  });
  commands?.close();
  return code;
}

process.exitCode = await testHost(process.argv.slice(2));
// The test harness may keep its end of stdin open after the shutdown: do not wait for it.
process.stdin.destroy();
