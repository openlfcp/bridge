// L3 (E-053.5): a guard's answer the way the verification run gives it (T§5 steps 14-16, 19):
// through `C`, not `resume --accept` or `Holds.restore`. The question the hold asks is published
// by a ControlClient over the bridge's database into an in-memory C (replica-c.ts); a personal
// device writes `answers/<aid>`; control_exec admits it and carries it out through the same
// handler as the menu's (questions.ts). The caller runs the pass that consumes the answer, then
// `settled()`.

import { toBase64url } from "@openlfcp/core";
import { expect } from "vitest";
import { ControlClient, Questions, reasonOfKind } from "../../src/index.js";
import type { Bridge } from "./bridge.js";
import { replicaC } from "./replica-c.js";

export function guardAnswers(bb: Bridge) {
  const c = replicaC(Date.now(), toBase64url(bb.R as unknown as Uint8Array));
  const errors: unknown[] = [];
  const cc = new ControlClient({
    db: bb.db,
    installation: "i",
    port: c.port,
    questions: new Questions(bb.db),
    service: () => ({
      instance: "bridge-l3",
      kind: "reminders",
      label: "L3 Mac",
      platform: "macos",
      app: "0.6.0",
      artifactSliceId: "",
      macos: "15.0",
      cert: { state: "certified", manifestSeq: 0, certTestMode: false },
      capacity: { sections: 1, max: 8, devicesFree: 7 },
    }),
    onError: (e) => errors.push(e),
    status: () => ({ state: "running" }),
  });
  /** A tick, the runs it started, and the tick they ask for (control-questions.test.ts). */
  const settle = async () => {
    await cc.tick();
    await new Promise((r) => setTimeout(r, 0));
    await cc.tick();
  };
  const open = () =>
    Object.entries(c.port.state()?.questions ?? {}).filter(([, q]) => q.superseded === undefined);
  return {
    c,
    /** The question the hold of `reason` asks in C, as a plugin client reads it. */
    async question(reason: string) {
      await cc.tick();
      const found = open().find(([, q]) => reasonOfKind(q.kind) === reason);
      if (found === undefined)
        throw new Error(`no question in C for ${reason}: ${errors.map(String).join("; ")}`);
      return { qid: found[0], ...found[1] };
    },
    /** Answers `choice` in C; returns once control_exec admitted it (the hold lifted, the answer executing). */
    async answer(reason: string, choice: string) {
      const q = await this.question(reason);
      expect(q.options).toContain(choice);
      const aid = c.answer(q.qid, q.snapshotHash, choice);
      await settle();
      expect(c.event(aid)).toMatchObject({ state: "executing" });
      return { aid, qid: q.qid };
    },
    /** After the pass consumed the answer: the answer applied and its question resolved. */
    async settled(aid: string, qid?: string) {
      await cc.tick();
      await new Promise((r) => setTimeout(r, 0));
      await settle();
      expect(c.event(aid)).toMatchObject({ state: "applied" });
      if (qid !== undefined) expect(c.port.state()?.questions[qid]?.resolved).toBeDefined();
    },
  };
}
