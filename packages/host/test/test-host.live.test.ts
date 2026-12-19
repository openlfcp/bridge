// The test host (packages/host/test-host, docs/devel/test-host.md) as another repository runs it:
// packed by scripts/test-host-pack.mjs, started with `node` as a child process against the Rust
// reference server, its own HOME and TMPDIR. It prints the ready line once its run process runs; a
// test plugin (the root P with C, its Identity Resource and a pairing session J) hands it the
// connect link over IPC `openURL`, approves the request with its code, and reads `service` in C. SIGTERM: exit 0, no process left, nothing written outside --state, and
// neither run.lock nor support.sock left in it. Skipped without LFCP_SERVER_BIN.

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  approvePairing,
  createIdentityResource,
  createPairingSession,
  pairingRequests,
  resumeApproval,
  storeDek,
  syncChain,
} from "@openlfcp/client";
import { dataEpoch, generateResourceId, type ResourceId, toHex } from "@openlfcp/core";
import { dekCommitment, generateResourceDEK } from "@openlfcp/crypto";
import { SERVICE_CONTROL_PROFILE_ID } from "@openlfcp/shared-objects/service-control";
import { type NodeInstallation, openNodeInstallation } from "@openlfcp/storage-node";
import { signControlRecord, validateControlChain } from "@openlfcp/wire";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SUPPORT_SOCKET } from "../src/app/support.js";
import { SectionHost } from "../src/index.js";
import { type LiveServer, serverSkip, startServer, waitFor } from "./support/server.js";

const skip = serverSkip();
const root = resolve(import.meta.dirname, "..", "..", "..");
let server: LiveServer | undefined;
let dir = "";
let entry = "";
beforeAll(async () => {
  if (skip !== undefined) return;
  dir = mkdtempSync(join(tmpdir(), "lfcp-bridge-test-host-"));
  server = await startServer();
  const out = join(dir, "pack");
  execFileSync(
    process.execPath,
    [join(root, "scripts", "test-host-pack.mjs"), "--installed", "--out", out],
    { cwd: root, stdio: "ignore" },
  );
  entry = join(out, "bridge-test-host.mjs");
}, 180_000);
afterAll(async () => {
  await server?.dispose();
  if (dir !== "") rmSync(dir, { recursive: true, force: true });
});

const iso = () => `${new Date().toISOString().slice(0, 19)}Z`;
type Line = { type?: string; state?: string; code?: string; [k: string]: unknown };

/** C: a service-control Resource owned and hosted by the root, its DEK stored. */
async function hostC(root: NodeInstallation, url: string): Promise<ResourceId> {
  const C = generateResourceId();
  const dek = generateResourceDEK();
  const genesis = signControlRecord(
    { resourceId: C, controlSeq: 0n, prevControlId: null },
    {
      type: "GENESIS",
      dataProfile: SERVICE_CONTROL_PROFILE_ID,
      owner: root.installation.signer.descriptor,
      dekCommitment: dekCommitment(C, dataEpoch(0n), dek),
      endpoints: [{ url, priority: 0n }],
      coordinatorUrl: url,
    },
    root.installation.signer,
  );
  const chain = validateControlChain([genesis.bytes]);
  if (chain.kind !== "linear") throw new Error(chain.kind);
  const ch = await root.flow.network.connect(root.installation.signer, url);
  try {
    expect((await ch.host(genesis.bytes)).kind).toBe("ack");
    await syncChain(root.storage, ch, C);
  } finally {
    ch.close();
  }
  await storeDek(root.storage, root.secrets, chain, dataEpoch(0n), dek);
  return C;
}

/** The test host as a child process: its stdout lines, its stdin, its exit. */
function child(o: {
  readonly url: string;
  readonly state: string;
  readonly env: NodeJS.ProcessEnv;
}) {
  const lines: Line[] = [];
  const stderr: string[] = [];
  const p: ChildProcess = spawn(
    process.execPath,
    [entry, "--server", o.url, "--state", o.state, "--gate", "certified"],
    { env: o.env, stdio: ["pipe", "pipe", "pipe"] },
  );
  let rest = "";
  p.stdout?.setEncoding("utf8");
  p.stdout?.on("data", (d: string) => {
    rest += d;
    const parts = rest.split("\n");
    rest = parts.pop() ?? "";
    for (const l of parts) if (l !== "") lines.push(JSON.parse(l) as Line);
  });
  p.stderr?.setEncoding("utf8");
  p.stderr?.on("data", (d: string) => stderr.push(d));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((ok) =>
    p.once("exit", (code, signal) => ok({ code, signal })),
  );
  const send = (cmd: Record<string, unknown>) =>
    p.stdin?.write(`${JSON.stringify({ v: 1, ...cmd })}\n`);
  return { p, lines, stderr, exited, send };
}

/** Whether a process with this pid exists (kill 0: ESRCH when not). */
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

describe.skipIf(skip !== undefined)("the test host, a child process", { timeout: 300_000 }, () => {
  it("ready line, connect over IPC, service in C; SIGTERM leaves nothing behind", async () => {
    const url = (server as LiveServer).url;
    const home = join(dir, "home");
    const tmp = join(dir, "tmp");
    const state = join(dir, "state");
    mkdirSync(home);
    mkdirSync(tmp);
    const h = child({ url, state, env: { ...process.env, HOME: home, TMPDIR: tmp } });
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

      // The plugin: P with C initialized for the attempt, its Identity Resource, J.
      P = await openNodeInstallation(join(dir, "plugin"));
      const C = await hostC(P, url);
      hostP = new SectionHost({
        url,
        installation: P.installation,
        storage: P.storage,
        secrets: P.secrets,
        tickMs: 100,
      });
      const rootC = await hostP.openControl(C, "root");
      hostP.start();
      expect(
        await rootC.commit(
          [{ intent: "initialize", attemptId: "att-1", createdAt: iso() }],
          "init",
        ),
      ).not.toMatchObject({ kind: "rejected" });
      await waitFor("P has C", () => rootC.state() !== undefined);
      const created = await createIdentityResource({
        ...P.flow,
        url,
        label: "Obsidian",
        roster: [
          {
            resource: C,
            entry: { profile: SERVICE_CONTROL_PROFILE_ID, endpoints: [url], coordinator: url },
          },
        ],
      });
      if (created.kind !== "created") throw new Error(JSON.stringify(created));
      const session = await createPairingSession(P.flow);
      if (session.kind !== "created") throw new Error(JSON.stringify(session));
      const link =
        `lfcp-bridge://connect?attempt=att-1&vault=Vault&c=${toHex(C)}` +
        `&root=${toHex(P.installation.signer.descriptor.principalId)}` +
        `&j=${toHex(session.pairingDevice)}#link=${encodeURIComponent(session.link.reveal())}`;
      h.send({ id: "1", cmd: "openURL", url: link });
      await waitFor(
        "the code",
        () => h.lines.some((l) => l.type === "pairing" && l.state === "code"),
        60_000,
      );
      const code = h.lines.find((l) => l.type === "pairing" && l.state === "code")?.code;
      const [review] = await pairingRequests({ ...P.flow, session: session.session });
      expect(review?.fingerprint).toBe(code);
      if (review === undefined) throw new Error("no request");
      const approved = await approvePairing({
        ...P.flow,
        review,
        preset: "service",
        scope: [C],
        control: rootC.serviceControl,
        approvalRecord: { role: "base", origin: "att-1" },
      });
      if (approved.kind === "approval-record-pending") {
        const root = P;
        await waitFor("A3 acknowledged, A4 done", async () => {
          const r = await resumeApproval(
            { ...root.flow, control: rootC.serviceControl },
            approved.operation,
          );
          if (r.kind !== "approved" && r.kind !== "approval-record-pending")
            throw new Error(r.kind);
          return r.kind === "approved";
        });
      } else if (approved.kind !== "approved") throw new Error(approved.kind);
      await waitFor("service in C", () => rootC.state()?.service !== undefined, 120_000);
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
