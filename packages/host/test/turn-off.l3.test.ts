// E-034.1 at L3: the ops `turn-off` and `resume-binding` of a ControlClient over an in-memory `C`
// (support/replica-c.ts) on the real EventKit store, through the helper app (A§6.3, T§3
// «Lifecycle»): Turn off → the binding shows off, its passes are dry, nothing is written, the
// marker and the list stay; Turn on → the same binding and list, a normal pass that carries what
// changed meanwhile. Skipped without the L3 setup (support/eventkit.ts); the L3 job
// (.github/workflows/l3.yml) requires it.

import { randomUUID } from "node:crypto";
import { toBase64url, toHex } from "@openlfcp/core";
import { setTitle } from "@openlfcp/shared-objects";
import { afterEach, describe, expect } from "vitest";
import {
  BINDING_WRITE_MS,
  ControlClient,
  Holds,
  Journal,
  resumeBindingOp,
  turnOffOp,
} from "../src/index.js";
import { markerUrl } from "../src/ownership.js";
import { type Bridge, bridge } from "./support/bridge.js";
import { eventKitRig, l3Skip } from "./support/eventkit.js";
import { replicaC } from "./support/replica-c.js";
import { scenarioIt } from "./support/scenario.js";

const skip = l3Skip();
const INSTANCE = "bridge-l3";
let b: Bridge | undefined;
afterEach(async () => {
  await b?.close();
  b = undefined;
});

describe.skipIf(skip !== undefined)("E-034.1 Turn off / Turn on (L3)", { timeout: 300_000 }, () => {
  scenarioIt(
    "S06-TURN-OFF-ON",
    "Turn off: off in C, nothing written, marker and list stay; Turn on carries what changed",
    async () => {
      const rig = await eventKitRig("Turn off");
      const bb = await bridge({ rig });
      b = bb;
      const url = markerUrl(INSTANCE, toHex(bb.R));
      const made = await rig.transport.apply({
        opKey: randomUUID(),
        kind: "marker_create",
        list: rig.list.id,
        markerUrl: url,
      });
      expect(made.ok).toBe(true);
      const milk = await bb.task("Buy milk");
      expect((await bb.sync()).outcomes).toEqual([{ kind: "finalized" }]);
      await rig.until((i) => i.some((x) => x.title === "Buy milk"), "the reminder");

      let now = Date.now();
      const c = replicaC(now, toBase64url(bb.R as unknown as Uint8Array));
      const passes: Promise<unknown>[] = [];
      const toggle = {
        db: bb.db,
        journal: new Journal(bb.db),
        shown: (r: string) =>
          (c.port.state()?.bindings[r] as { state?: string } | undefined)?.state,
        pass: (id: string) => {
          passes.push(bb.syncOf(id));
        },
        now: () => now,
      };
      const cc = new ControlClient({
        db: bb.db,
        installation: "i",
        port: c.port,
        ops: { "turn-off": turnOffOp(toggle), "resume-binding": resumeBindingOp(toggle) },
        service: () => ({
          instance: INSTANCE,
          kind: "reminders",
          label: "L3 Mac",
          platform: "macos",
          app: "0.6.0",
          artifactSliceId: "",
          macos: "15.0",
          cert: { state: "certified", manifestSeq: 0, certTestMode: false },
          capacity: { sections: 1, max: 8, devicesFree: 7 },
        }),
        status: () => ({ state: "running" }),
        now: () => now,
      });
      /** Ticks of the client after the binding's write limit (A§3.5), and the passes they start. */
      const settle = async () => {
        for (let i = 0; i < 3; i++) {
          await cc.tick();
          await Promise.all(passes);
          now += BINDING_WRITE_MS;
        }
      };
      const titles = async () =>
        (await rig.items())
          .filter((i) => i.linkUrl !== url)
          .map((i) => i.title)
          .sort();
      const listsBefore = (await rig.transport.lists()).lists.length;

      await settle();
      expect(c.entry()?.state).toBe("on");
      const off = c.ask("turn-off", {}, { generation: 0 });
      await settle();
      expect(new Holds(bb.db).has("b", "user_off")).toBe(true);
      expect(c.entry()?.state).toBe("off");
      expect(c.event(off)).toMatchObject({ state: "applied" });

      // While off: changes on both sides wait; a pass is held and writes nothing.
      await bb.edit(setTitle(bb.now(milk.id), "Buy oat milk"));
      await rig.person.create("Call the plumber", "2026-11-12");
      await rig.until((i) => i.length === 3, "the reminder made while off");
      expect((await bb.sync()).applied).toEqual({ kind: "held", holds: ["user_off"] });
      expect(await titles()).toEqual(["Buy milk", "Call the plumber"]);
      expect(bb.order()).toEqual([milk.id]);

      const on = c.ask("resume-binding", {}, { generation: 0 });
      await settle();
      expect(new Holds(bb.db).has("b", "user_off")).toBe(false);
      expect(passes).toHaveLength(1);
      // The first pass is a normal one: what changed while off is carried, in the same list.
      await rig.until((i) => i.some((x) => x.title === "Buy oat milk"), "the rename");
      expect(bb.order()).toHaveLength(2);
      expect((await rig.transport.lists()).lists).toHaveLength(listsBefore);
      expect(bb.link(milk.id)?.state).toBe("linked");
      await settle();
      expect(c.entry()?.state).toBe("on");
      expect(c.event(on)).toMatchObject({ state: "applied" });
      expect(c.rejected).toEqual([]);
      await cc.stop();
    },
  );
});
