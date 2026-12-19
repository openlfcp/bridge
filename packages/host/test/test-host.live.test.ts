// The test host (packages/host/test-host, docs/devel/test-host.md) as another repository runs it:
// packed by scripts/test-host-pack.mjs, started with `node` as a child process against the Rust
// reference server, its own HOME and TMPDIR. It prints the ready line once its run process runs; a
// test plugin (the root P with C, its Identity Resource and a pairing session J) hands it the
// connect link over IPC `openURL`, approves the request with its code, and reads `service` in C. SIGTERM: exit 0, no process left, nothing written outside --state, and
// neither run.lock nor support.sock left in it. Skipped without LFCP_SERVER_BIN.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type NodeInstallation, openNodeInstallation } from "@openlfcp/storage-node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SUPPORT_SOCKET } from "../src/app/support.js";
import type { SectionHost } from "../src/index.js";
import { type LiveServer, serverSkip, startServer, waitFor } from "./support/server.js";
import { alive, child, connectHost, packTestHost } from "./support/test-host.js";

const skip = serverSkip();
let server: LiveServer | undefined;
let dir = "";
let entry = "";
beforeAll(async () => {
  if (skip !== undefined) return;
  dir = mkdtempSync(join(tmpdir(), "lfcp-bridge-test-host-"));
  server = await startServer();
  entry = packTestHost(join(dir, "pack"));
}, 180_000);
afterAll(async () => {
  await server?.dispose();
  if (dir !== "") rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(skip !== undefined)("the test host, a child process", { timeout: 300_000 }, () => {
  it("ready line, connect over IPC, service in C; SIGTERM leaves nothing behind", async () => {
    const url = (server as LiveServer).url;
    const home = join(dir, "home");
    const tmp = join(dir, "tmp");
    const state = join(dir, "state");
    mkdirSync(home);
    mkdirSync(tmp);
    const h = child({ entry, url, state, env: { ...process.env, HOME: home, TMPDIR: tmp } });
    const pid = h.p.pid as number;
    let hostP: SectionHost | undefined;
    let P: NodeInstallation | undefined;
    try {
      await waitFor(
        `the ready line (stderr: ${h.stderr.join("")})`,
        () => h.lines.some((l) => l.type === "test-host-ready"),
        60_000,
      );
      expect(h.lines[0]).toMatchObject({ type: "hello" });
      const ready = h.lines.find((l) => l.type === "test-host-ready");
      expect(ready).toMatchObject({
        v: 1,
        pid,
        state,
        server: url,
        gate: "certified",
        instance: expect.any(String),
      });

      // The plugin: P with C, its Identity Resource, J; the base connection over IPC.
      P = await openNodeInstallation(join(dir, "plugin"));
      const plugin = await connectHost({ h, P, url });
      hostP = plugin.hostP;
      const rootC = plugin.rootC;
      expect(rootC.state()?.service).toMatchObject({
        kind: "reminders",
        instance: ready?.instance,
      });
      expect(h.lines).toContainEqual({ v: 1, type: "pairing", state: "connected" });
    } finally {
      await hostP?.stop();
      P?.close();
      if (h.p.exitCode === null) h.p.kill("SIGTERM");
    }
    expect(await h.exited).toEqual({ code: 0, signal: null });
    expect(h.lines.filter((l) => l.type === "test-host-ready")).toHaveLength(1);
    expect(alive(pid)).toBe(false);
    // No process of its own left: none names its state directory.
    const ps = execFileSync("ps", ["-eo", "args"], { encoding: "utf8" });
    expect(ps.split("\n").filter((l) => l.includes(state))).toEqual([]);
    // Nothing outside --state; run.lock and support.sock gone from it.
    expect(readdirSync(home)).toEqual([]);
    expect(readdirSync(tmp)).toEqual([]);
    expect(existsSync(join(state, "run.lock"))).toBe(false);
    expect(existsSync(join(state, SUPPORT_SOCKET))).toBe(false);
  });
});
