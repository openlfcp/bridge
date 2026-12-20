// The plugin's side of the test host (docs/devel/test-host.md) for the live tests: the packed host
// as a child process, a plugin installation P that owns C and connects the host over IPC openURL,
// and a second plugin device Q that opens C.

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { join, resolve } from "node:path";
import {
  approvePairing,
  createIdentityResource,
  createPairingSession,
  fetchDeks,
  leafPayload,
  loadControlChain,
  pairingRequests,
  queueControlRecord,
  queueKeyPackage,
  resumeApproval,
  signChain,
  storeDek,
  syncChain,
} from "@openlfcp/client";
import { dataEpoch, generateResourceId, type ResourceId, toHex } from "@openlfcp/core";
import { dekCommitment, generateResourceDEK } from "@openlfcp/crypto";
import { SERVICE_CONTROL_PROFILE_ID } from "@openlfcp/shared-objects/service-control";
import { type NodeInstallation, openNodeInstallation } from "@openlfcp/storage-node";
import {
  DEVICE_KIND,
  sealKeyPackage,
  signControlRecord,
  validateControlChain,
} from "@openlfcp/wire";
import { expect } from "vitest";
import { SectionHost } from "../../src/index.js";
import { waitFor } from "./server.js";

const root = resolve(import.meta.dirname, "..", "..", "..", "..");

/** Packs the test host the way another repository does; the path of its entry. */
export function packTestHost(out: string): string {
  execFileSync(
    process.execPath,
    [join(root, "scripts", "test-host-pack.mjs"), "--installed", "--out", out],
    { cwd: root, stdio: "ignore" },
  );
  return join(out, "bridge-test-host.mjs");
}

export const iso = () => `${new Date().toISOString().slice(0, 19)}Z`;
export type Line = { type?: string; state?: string; code?: string; [k: string]: unknown };

/** C (or a Resource of `profile`): owned and hosted by the root, its DEK stored. */
export async function hostC(
  root: NodeInstallation,
  url: string,
  profile: string = SERVICE_CONTROL_PROFILE_ID,
): Promise<{ readonly C: ResourceId; readonly dek: ReturnType<typeof generateResourceDEK> }> {
  const C = generateResourceId();
  const dek = generateResourceDEK();
  const genesis = signControlRecord(
    { resourceId: C, controlSeq: 0n, prevControlId: null },
    {
      type: "GENESIS",
      dataProfile: profile,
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
  return { C, dek };
}

/** The test host as a child process: its stdout lines, its stdin, its exit. */
export function child(o: {
  readonly entry: string;
  readonly url: string;
  readonly state: string;
  readonly env: NodeJS.ProcessEnv;
}) {
  const lines: Line[] = [];
  const stderr: string[] = [];
  const p: ChildProcess = spawn(
    process.execPath,
    [o.entry, "--server", o.url, "--state", o.state, "--gate", "certified"],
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
  /** Sends a command and waits for its reply line. */
  const ask = async (id: string, cmd: Record<string, unknown>): Promise<Line> => {
    send({ id, ...cmd });
    await waitFor(
      `the reply to ${id}`,
      () => lines.some((l) => l.type === "reply" && l.id === id),
      30_000,
    );
    return lines.find((l) => l.type === "reply" && l.id === id) as Line;
  };
  return { p, lines, stderr, exited, send, ask };
}

/** Whether a process with this pid exists (kill 0: ESRCH when not). */
export const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
};

/**
 * The plugin's side of the base connection: P owns C and its Identity Resource, hands the host
 * the connect link over IPC `openURL`, approves its request (Service, scope [C], approval record
 * role `base`) and waits for `service` in C. P's client of C stays open (`rootC`).
 */
export async function connectHost(o: {
  readonly h: ReturnType<typeof child>;
  readonly P: NodeInstallation;
  readonly url: string;
}) {
  const { h, P, url } = o;
  const { C, dek } = await hostC(P, url);
  const hostP = new SectionHost({
    url,
    installation: P.installation,
    storage: P.storage,
    secrets: P.secrets,
    tickMs: 100,
  });
  const rootC = await hostP.openControl(C, "root");
  hostP.start();
  expect(
    await rootC.commit([{ intent: "initialize", attemptId: "att-1", createdAt: iso() }], "init"),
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
    await waitFor("A3 acknowledged, A4 done", async () => {
      const r = await resumeApproval(
        { ...P.flow, control: rootC.serviceControl },
        approved.operation,
      );
      if (r.kind !== "approved" && r.kind !== "approval-record-pending") throw new Error(r.kind);
      return r.kind === "approved";
    });
  } else if (approved.kind !== "approved") throw new Error(approved.kind);
  await waitFor("service in C", () => rootC.state()?.service !== undefined, 120_000);
  return { C, dek, hostP, rootC };
}

/**
 * A second plugin device Q, a personal device of P's person, opened on C.
 *
 * What `openControl` needs, and why it answers "no chain" (the plugin's `LfcpRuntime.openControl`
 * returns false) for ever when it is missing: C's Control Chain and its DEK must already be stored
 * on the device. Nothing fetches them on `openControl`: the device must be registered by the root
 * (a DEVICE_GRANT in C's chain and a key package for it, sent: `outbound` empty), then run
 * `syncChain` and `fetchDeks` with its own keys. A device that skipped them, or ran them before the
 * root's records were sent, finds nothing and never will; the retry below is bounded for that.
 */
export async function secondDevice(o: {
  readonly P: NodeInstallation;
  readonly C: ResourceId;
  readonly dek: ReturnType<typeof generateResourceDEK>;
  readonly url: string;
  readonly dir: string;
  readonly timeoutMs?: number;
}) {
  const { P, C, dek, url } = o;
  const Q = await openNodeInstallation(o.dir);
  const chain = await loadControlChain(P.storage, C);
  if (chain?.kind !== "linear") throw new Error("no chain");
  const rootId = P.installation.signer.descriptor.principalId;
  const cert = signChain(
    chain.state,
    P.installation.signer,
    leafPayload(rootId, Q.installation.signer.descriptor, DEVICE_KIND.PERSONAL, [1n, 2n, 3n], []),
  );
  const grant = signControlRecord(
    { resourceId: C, controlSeq: chain.state.seq + 1n, prevControlId: chain.state.head },
    { type: "DEVICE_GRANT", root: rootId, chain: cert },
    P.installation.signer,
  );
  await queueControlRecord(P.storage, grant.bytes);
  const kp = await sealKeyPackage({
    resourceId: C,
    epoch: dataEpoch(0n),
    controlHead: grant.recordId,
    recipient: Q.installation.signer.descriptor,
    dek,
    signer: P.installation.signer,
  });
  await queueKeyPackage(P.storage, kp.bytes);
  await waitFor("P sent the grant", async () => (await P.storage.outbound.list(C)).length === 0);
  const host = new SectionHost({
    url,
    installation: Q.installation,
    storage: Q.storage,
    secrets: Q.secrets,
    tickMs: 100,
  });
  let port: Awaited<ReturnType<SectionHost["openControl"]>> | undefined;
  await waitFor(
    "Q opens C (chain and key stored)",
    async () => {
      if (port !== undefined) return true;
      const ch = await Q.flow.network.connect(Q.installation.signer, url);
      try {
        const synced = await syncChain(Q.storage, ch, C);
        await fetchDeks(Q.storage, Q.secrets, ch, synced, {
          signer: Q.installation.signer,
          agreement: Q.installation.agreement,
        });
      } finally {
        ch.close();
      }
      port = await host.openControl(C, "personal").catch(() => undefined);
      return port !== undefined;
    },
    o.timeoutMs ?? 60_000,
  );
  host.start();
  return { Q, host, port: port as NonNullable<typeof port> };
}
