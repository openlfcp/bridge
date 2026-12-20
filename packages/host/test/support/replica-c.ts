// `C` in memory for the ControlClient tests of the preview and turn-on ops (A§6.1): every change
// admitted by the profile as the server's clients would admit it. The root A made it and approved
// the bridge B as its base; a personal device P of A writes the requests on a section X.

import { generateObjectId, type PrincipalId, type ResourceId, toBase64url } from "@openlfcp/core";
import { principalRef } from "@openlfcp/shared-objects";
import {
  type ServiceControlIntent,
  ServiceControlReplica,
  type ServiceControlSignerClass,
} from "@openlfcp/shared-objects/service-control";
import type { ControlPort } from "../../src/index.js";

const id = (n: number) => new Uint8Array(32).fill(n);
const A = id(1) as unknown as PrincipalId; // C's root
const B = id(2) as unknown as PrincipalId; // the bridge
const P = id(3) as unknown as PrincipalId; // a personal device of A
const C = id(4) as unknown as ResourceId;
const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;

/** `C` made at `t0`, its requests on the section whose ResourceRef is `x`. */
export function replicaC(t0: number, x: string) {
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
  write(A, "root", [{ intent: "initialize", attemptId: "attempt-1", createdAt: iso(t0) }]);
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
        at: iso(t0),
      },
    },
  ]);
  const rejected: string[] = [];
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
        rejected.push(String(e));
        return { kind: "rejected", reason: String(e) };
      }
    },
  };
  /** P writes `requests/<rid>` of `op` on X; `extra`: more fields of the request (generation). */
  const ask = (
    op: string,
    args: Record<string, unknown> = {},
    extra: Record<string, unknown> = {},
  ) => {
    const rid = generateObjectId();
    write(P, "personal", [
      {
        intent: "request.create",
        rid,
        request: {
          op,
          binding: x,
          args,
          client: { app: "obsidian", protocol: 1 },
          at: iso(t0),
          ...extra,
        },
      },
    ]);
    return rid;
  };
  /** P writes `answers/<aid>` to question `qid` (A§3.4): the answer a plugin client gives. */
  const answer = (qid: string, snapshotHash: string, choice: string) => {
    const aid = generateObjectId();
    write(P, "personal", [
      {
        intent: "answer.create",
        aid,
        answer: { qid, snapshotHash, choice, at: iso(t0) },
      },
    ]);
    return aid;
  };
  /** `bindings/<X>` as C shows it. */
  const entry = () => port.state()?.bindings[x] as Record<string, unknown> | undefined;
  const event = (rid: string) => port.state()?.events[rid];
  /** What the turn-on op reads of `bindings/<ref>`: its state and its preview's id. */
  const shown = (ref: string) => {
    const b = port.state()?.bindings[ref] as
      | { state?: string; preview?: { id?: string } }
      | undefined;
    return {
      ...(b?.state === undefined ? {} : { state: b.state }),
      ...(b?.preview?.id === undefined ? {} : { preview: b.preview.id }),
    };
  };
  return { port, ask, answer, entry, event, shown, rejected };
}
