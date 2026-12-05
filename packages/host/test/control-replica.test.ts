// L2, E-042: the questions of a real hold through a `C` that validates SERVICE-CONTROL-PROFILE-01
// (ServiceControlReplica): published by the host as the service, answered from `C` by a personal
// device and from the menu over IPC through the one control_exec admission (A§3.4), and the
// outcome of an accepted anomaly that went away before the next pass (A§7.1, T§R3-1a).

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateObjectId, type PrincipalId, type ResourceId, toBase64url } from "@openlfcp/core";
import { assign, principalRef, unassign } from "@openlfcp/shared-objects";
import {
  type ServiceControlIntent,
  ServiceControlReplica,
  type ServiceControlSignerClass,
} from "@openlfcp/shared-objects/service-control";
import { afterEach, describe, expect, it } from "vitest";
import { AppHost } from "../src/app/serve.js";
import { ControlClient, ControlExec, type ControlPort, Questions } from "../src/index.js";
import { type Bridge, bridge } from "./support/bridge.js";

const id = (n: number) => new Uint8Array(32).fill(n);
const A = id(1) as unknown as PrincipalId; // C's root
const B = id(2) as unknown as PrincipalId; // the bridge, a service device with the base approval
const P = id(3) as unknown as PrincipalId; // a personal device of A
const C = id(4) as unknown as ResourceId;
const iso = () => `${new Date().toISOString().slice(0, 19)}Z`;

/** `C` in memory: every change admitted by the profile as the server's clients would admit it. */
function replicaC() {
  const replica = ServiceControlReplica.empty({ resource: C, root: A, genesisSigner: A });
  const seq = new Map<string, number>();
  const write = (
    signer: PrincipalId,
    signerClass: ServiceControlSignerClass,
    intents: readonly ServiceControlIntent[],
  ) => {
    const k = toBase64url(signer as unknown as Uint8Array);
    const actorSeq = (seq.get(k) ?? 0) + 1;
    replica.write({ signer, signerClass, actorSeq }, intents);
    seq.set(k, actorSeq);
  };
  write(A, "root", [{ intent: "initialize", attemptId: "attempt-1", createdAt: iso() }]);
  write(A, "root", [
    {
      intent: "approval.create",
      approval: {
        role: "base",
        resource: toBase64url(C as unknown as Uint8Array),
        principal: principalRef(B),
        certDigest: toBase64url(id(5)),
        certId: toBase64url(id(6)),
        generation: 0,
        origin: "attempt-1",
        at: iso(),
      },
    },
  ]);
  const port: ControlPort = {
    state: () => replica.validate(),
    authorOf: (container, key) =>
      replica
        .creatorsOf(container, key)
        .find((c) => c.writerClass === "root" || c.writerClass === "personal")?.signer,
    commit: async (intents) => {
      try {
        write(B, "service-device", intents);
        return { kind: "acknowledged" };
      } catch (e) {
        return { kind: "rejected", reason: String(e) };
      }
    },
  };
  return { replica, port, write };
}

let b: Bridge | undefined;
let dir: string | undefined;
afterEach(async () => {
  await b?.close();
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  b = undefined;
  dir = undefined;
});

describe("E-042 L2: questions and answers through a profile-validating C", () => {
  it("answered from C and the menu, the anomaly then gone: Resolved by itself", async () => {
    b = await bridge({ filter: "mine" });
    const rig = b;
    const tasks = [];
    for (let k = 0; k < 4; k++) tasks.push(await rig.task(`T${k}`));
    await rig.sync();
    for (const t of tasks) await rig.edit(unassign(rig.now(t.id), rig.root));
    expect((await rig.sync()).applied).toEqual({ kind: "held", holds: ["guard_mass_unlink"] });

    const c = replicaC();
    const rejected: unknown[] = [];
    const cc = new ControlClient({
      db: rig.db,
      installation: "i",
      port: c.port,
      questions: new Questions(rig.db),
      service: () => ({
        instance: "bridge-l2",
        kind: "reminders",
        label: "Test Mac",
        platform: "macos",
        app: "0.6.0",
        artifactSliceId: "",
        macos: "15.0",
        cert: { state: "certified", manifestSeq: 1, certTestMode: false },
        capacity: { sections: 1, max: 8, devicesFree: 7 },
      }),
      status: () => ({ state: "running" }),
      onError: (e) => rejected.push(e),
      onQuestion: (e) => tell?.(e),
    });
    let tell: ((e: unknown) => void) | undefined;
    const settle = async () => {
      await cc.tick();
      await new Promise((r) => setTimeout(r, 0));
      await cc.tick();
    };

    // Published: C admitted the question the host wrote as the service.
    await settle();
    const [entry] = Object.entries(c.port.state()?.questions ?? {});
    if (entry === undefined) throw new Error(`no question in C: ${String(rejected)}`);
    const [qid, q] = entry;
    expect(q).toMatchObject({
      kind: "unlink-out-of-filter",
      counts: { out_of_filter: 4 },
      options: ["accept"],
    });

    // From C: a personal device answers.
    const aid = generateObjectId();
    c.write(P, "personal", [
      {
        intent: "answer.create",
        aid,
        answer: { qid, snapshotHash: q.snapshotHash, choice: "accept", at: iso() },
      },
    ]);
    await settle();
    // Not final while its acceptance waits for the next pass (A§3.4, profile §10).
    expect(new ControlExec(rig.db).get(aid)).toMatchObject({ state: "executing" });
    expect(c.port.state()?.events[aid]).toMatchObject({ state: "executing" });

    // From the menu over IPC: the same admission; the first accepted answer won.
    dir = mkdtempSync(join(tmpdir(), "lfcp-bridge-l2-"));
    const home = join(dir, "home");
    mkdirSync(home);
    const replies: Record<string, unknown>[] = [];
    const host = new AppHost({
      home,
      version: "0.6.0-test",
      pid: 1,
      exit: () => {},
      start: async () => ({
        stop: async () => {},
        answer: (x, choice) => cc.answer(x, choice),
        onQuestion: (l) => {
          tell = l as (e: unknown) => void;
          return () => {};
        },
      }),
      sections: () => [],
      write: (l) => replies.push(JSON.parse(l)),
      log: () => {},
    });
    await host.begin();
    host.input(
      `${JSON.stringify({ v: 1, id: "1", cmd: "answer", questionId: qid, choice: "accept" })}\n`,
    );
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(replies.filter((e) => e.type === "reply")).toEqual([
      {
        v: 1,
        type: "reply",
        id: "1",
        ok: false,
        error: { code: "failed", detail: "already_answered" },
      },
    ]);

    // The acceptance waits for the next pass; the question is not resolved before it.
    expect(c.port.state()?.questions[qid]?.resolved).toBeUndefined();

    // The Tasks come back before the next pass: the accepted anomaly is gone (void{vanished}).
    for (const t of tasks) await rig.edit(assign(rig.now(t.id), rig.root));
    expect((await rig.sync()).applied.kind).toBe("applied");
    expect(rig.db.prepare("SELECT state, outcome FROM acceptances").all()).toEqual([
      { state: "void", outcome: "vanished" },
    ]);
    await settle();
    const after = c.port.state()?.questions[qid];
    expect(after?.resolved).toBeUndefined();
    expect(after?.superseded).toEqual({ by: "vanished" });
    // The answer did not take effect: its final event says so, not applied.
    expect(c.port.state()?.events[aid]).toMatchObject({
      state: "failed",
      code: "snapshot_changed",
    });
    for (const t of tasks) expect(rig.link(t.id)?.state).toBe("linked");
    expect(rejected).toEqual([]);
  });
});
