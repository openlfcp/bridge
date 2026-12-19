// E-034.3 at L3: Remove from Reminders without TCC (A§6.3 step 3, T§3 «Lifecycle») on the real
// EventKit store. The binding's list and its marker are made through the helper that has
// Reminders access; Remove then runs through a copy of the helper without it (the person withdrew
// the access): the binding is removed, `C.lifecycle` names it, the request is applied with
// `markerRetired:false{reason}`, and the marker stays in the list. Skipped without the L3 setup
// (support/eventkit.ts); the L3 job (.github/workflows/l3.yml) requires it.

import { randomUUID } from "node:crypto";
import { toBase64url, toHex } from "@openlfcp/core";
import { afterEach, describe, expect } from "vitest";
import {
  ControlClient,
  Journal,
  type RemoveProcess,
  removedLifecycle,
  removeOp,
} from "../src/index.js";
import { markerUrl } from "../src/ownership.js";
import { type Bridge, bridge } from "./support/bridge.js";
import { eventKitRig, l3Skip, noTccHelper } from "./support/eventkit.js";
import { replicaC } from "./support/replica-c.js";
import { scenarioIt } from "./support/scenario.js";

const skip = l3Skip();
const INSTANCE = "bridge-l3";
let b: Bridge | undefined;
let denied: Awaited<ReturnType<typeof noTccHelper>> | undefined;
afterEach(async () => {
  await denied?.close();
  denied = undefined;
  await b?.close();
  b = undefined;
});

describe.skipIf(skip !== undefined)("E-034.3 Remove without TCC (L3)", { timeout: 300_000 }, () => {
  scenarioIt(
    "S06-REMOVE-NO-TCC",
    "Remove → applied with markerRetired:false{reason}; the binding removed, the marker stays",
    async () => {
      const rig = await eventKitRig("Remove");
      const bb = await bridge({ rig });
      b = bb;
      const url = markerUrl(INSTANCE, toHex(bb.R));
      // The marker, made by the helper with access as the bootstrap makes it.
      const made = await rig.transport.apply({
        opKey: randomUUID(),
        kind: "marker_create",
        list: rig.list.id,
        markerUrl: url,
      });
      expect(made.ok).toBe(true);
      await rig.until((items) => items.some((i) => i.linkUrl === url), "the marker");

      denied = await noTccHelper();
      // The ungranted helper ran and answered: not a launch failure (`unavailable`).
      expect(denied.status()).toMatchObject({
        state: "needs_human",
        reason: expect.stringMatching(/^tcc_(not_determined|denied)$/),
      });
      const transport = denied;
      const process: RemoveProcess = {
        exclusive: (fn) => fn(),
        transport,
        writesChanged: async () => {},
      };
      let now = Date.now();
      const ref = toBase64url(bb.R as unknown as Uint8Array);
      const c = replicaC(now, ref);
      const cc = new ControlClient({
        db: bb.db,
        installation: "i",
        port: c.port,
        lifecycle: () => removedLifecycle(bb.db, "i", now),
        ops: {
          remove: removeOp({
            db: bb.db,
            journal: new Journal(bb.db),
            process: () => process,
            instanceId: INSTANCE,
            published: (r, generation) =>
              (
                (
                  c.port.state()?.lifecycle as {
                    bindings?: { binding?: string; generation?: number }[];
                  }
                )?.bindings ?? []
              ).some((x) => x.binding === r && x.generation === generation),
            now: () => now,
          }),
        },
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

      const rid = c.ask("remove", {}, { generation: 0 });
      for (let i = 0; i < 10 && c.event(rid)?.state !== "applied"; i++) {
        await cc.tick();
        await new Promise((r) => setTimeout(r, 100));
        now += 1_000;
      }
      const ev = c.event(rid) as { state?: string; detail?: string } | undefined;
      expect(ev?.state).toBe("applied");
      const detail = JSON.parse(ev?.detail ?? "{}") as { markerRetired?: boolean; reason?: string };
      expect(detail.markerRetired).toBe(false);
      expect(detail.reason).toBe("transport_not_ok");
      expect(bb.db.prepare("SELECT state FROM bindings WHERE id = 'b'").get()).toEqual({
        state: "removed",
      });
      expect(c.port.state()?.lifecycle).toMatchObject({
        op: "remove",
        bindings: [{ binding: ref, generation: 0 }],
      });
      // Not asserted: C's other refusals. `bindings/<X>.lifecycle` is published as an object while
      // the profile types it as a string, so C refuses that entry while Remove is open (a separate
      // defect, the same at L2); the request's event and `C.lifecycle` above are what Remove writes.
      // The marker stays: the helper with access still reads it in the list.
      const items = await rig.items();
      expect(items.filter((i) => i.linkUrl === url)).toHaveLength(1);
    },
  );
});
