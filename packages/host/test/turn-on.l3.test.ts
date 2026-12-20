// E-033.3 at L3: preview → Turn on (A§6.1) on the real EventKit store, through the helper app.
// The section's Tasks are in an offline SectionHost (support/bridge.ts, no binding yet); `C` is in
// memory (support/replica-c.ts); the account already has the list "LFCP · <section>", so the
// preview's free name is "LFCP · <section> 2". Turn on bootstraps in the helper's bootstrap mode
// (the list, then the marker), the binding goes active with strict limits for 24 h (E16), and its
// first pass, in the verified mode, makes the included Tasks reminders of the new list. Skipped
// without the L3 setup (support/eventkit.ts); the L3 job (.github/workflows/l3.yml) requires it.

import type { AppleItem } from "@openlfcp/bridge-reminders";
import { toBase64url, toHex } from "@openlfcp/core";
import { principalRef } from "@openlfcp/shared-objects";
import { afterEach, describe, expect } from "vitest";
import {
  BINDING_WRITE_MS,
  ControlClient,
  Journal,
  type PreviewSource,
  previewBindings,
  previewOp,
  STRICT_MS,
  storedPreview,
  type TurnOnGate,
  type TurnOnProcess,
  turnOnOp,
} from "../src/index.js";
import { sectionView } from "../src/reconcile/section-view.js";
import { type Bridge, bridge } from "./support/bridge.js";
import { type EventKitAccount, eventKitAccount, l3Skip } from "./support/eventkit.js";
import { replicaC } from "./support/replica-c.js";
import { scenarioIt } from "./support/scenario.js";

const skip = l3Skip();
const INSTANCE = "bridge-l3";
const CERTIFIED: TurnOnGate = { writes: true, state: "certified" };
let b: Bridge | undefined;
afterEach(async () => {
  await b?.close();
  b = undefined;
});

describe.skipIf(skip !== undefined)(
  "E-033.3 turn-on on EventKit (L3)",
  { timeout: 300_000 },
  () => {
    scenarioIt(
      "S06-PREVIEW",
      "preview → Turn on: the list under the free name with the included Tasks, active with strict 24 h",
      async () => {
        const account: EventKitAccount = await eventKitAccount("Turn on");
        // The gate certifies this OS's writes (A§9.1): the executor's and the op's.
        const bb = await bridge({ rig: account, unbound: true, writes: () => CERTIFIED.writes });
        b = bb;
        await bb.task("Call the plumber");
        await bb.task("Pay the rent", { due: "2027-01-15", unassigned: true });
        await bb.task("Someday", { unassigned: true });
        const x = toHex(bb.R);
        // pair-section recorded X's own installation (A§4.3).
        bb.db
          .prepare("INSERT INTO meta (key, value) VALUES ('section.r0', ?)")
          .run(JSON.stringify({ installation: "i", x, operation: "op", ready: true }));

        let now = Date.now();
        const c = replicaC(now, toBase64url(bb.R as unknown as Uint8Array));
        const transport = account.transport;
        const source: PreviewSource = {
          section: async () => {
            const view = sectionView(bb.host, bb.R);
            return view === undefined
              ? undefined
              : {
                  view: { ...view, live: true },
                  title: account.section,
                  me: principalRef(bb.root),
                };
          },
          lists: async () => (await transport.lists()).lists.map((l) => l.title),
        };
        const passes: ReturnType<Bridge["syncOf"]>[] = [];
        const process: TurnOnProcess = {
          exclusive: (fn) => fn(),
          transport,
          // The gate certifies this helper's writes: the verified mode, on the "LFCP · " lists.
          writesChanged: () => transport.setWriteMode("verified"),
          passInBackground: (id) => passes.push(bb.syncOf(id)),
        };
        const shown = (ref: string) => c.shown(ref);
        const cc = new ControlClient({
          db: bb.db,
          installation: "i",
          port: c.port,
          ops: {
            preview: previewOp({
              db: bb.db,
              installation: "i",
              source,
              shown: (ref) => shown(ref).preview,
              now: () => now,
            }),
            "turn-on": turnOnOp({
              db: bb.db,
              journal: new Journal(bb.db),
              installation: "i",
              source,
              gate: () => CERTIFIED,
              shown,
              process: () => process,
              instanceId: INSTANCE,
              now: () => now,
            }),
          },
          previews: () => previewBindings(bb.db, "i", CERTIFIED),
          service: () => ({
            instance: INSTANCE,
            kind: "reminders",
            label: "L3 Mac",
            platform: "macos",
            app: "0.6.0",
            artifactSliceId: "",
            macos: "15.0",
            cert: { state: CERTIFIED.state, manifestSeq: 0, certTestMode: false },
            capacity: { sections: 1, max: 8, devicesFree: 7 },
          }),
          status: () => ({ state: "running" }),
          now: () => now,
        });
        /** Ticks of the client, after the binding's write limit (A§3.5), until `ok`. */
        const until = async (ok: () => boolean, what: string) => {
          for (let i = 0; i < 20 && !ok(); i++) {
            now += BINDING_WRITE_MS;
            await cc.tick();
            await new Promise((r) => setTimeout(r, 100));
          }
          if (!ok()) throw new Error(`no ${what}`);
        };

        const free = `${account.list.title} 2`;
        const preview = c.ask("preview");
        await until(() => c.event(preview)?.state === "applied", "preview");
        expect(c.entry()).toMatchObject({ state: "preview", list: free });
        const kept = storedPreview(bb.db, x)?.preview;
        expect(kept?.counts.included).toBe(2);

        const states = new Set<unknown>();
        const turnOn = c.ask("turn-on", { previewId: kept?.id, planHash: kept?.planHash });
        await until(() => {
          states.add(c.entry()?.state);
          return c.event(turnOn)?.state === "applied";
        }, "turn-on applied");
        expect([...states]).toEqual(["preview", "turning-on", "on"]);
        expect(c.entry()).toMatchObject({ state: "on", list: free, filter: "default" });
        expect(c.rejected).toEqual([]);

        // The list under the free name, the taken one left as it was; the binding active, strict 24 h.
        const lists = (await transport.lists()).lists;
        const list = lists.find((l) => l.title === free);
        expect(list).toBeDefined();
        expect(lists.filter((l) => l.title === account.list.title)).toHaveLength(1);
        const row = bb.db.prepare("SELECT * FROM bindings WHERE resource_id = ?").get(x) as
          | Record<string, unknown>
          | undefined;
        expect(row).toMatchObject({
          state: "active",
          bootstrap_step: "done",
          target_ref: list?.id,
        });
        expect(Date.parse(String(row?.strict_until)) - Date.parse(String(row?.approved_at))).toBe(
          STRICT_MS,
        );

        // Its first pass: the included Tasks as reminders of the new list (the marker aside).
        expect(passes).toHaveLength(1);
        const [pass] = await Promise.all(passes);
        expect(pass?.applied).toMatchObject({ kind: "applied" });
        expect(pass?.outcomes).toEqual([{ kind: "finalized" }, { kind: "finalized" }]);
        const titles = (items: readonly AppleItem[]) =>
          items
            .filter((i) => !i.linkUrl?.startsWith("lfcp://bridge/"))
            .map((i) => i.title)
            .sort();
        const items = await account.until(
          list?.id as string,
          (i) => titles(i).length === 2,
          "2 reminders",
        );
        expect(titles(items)).toEqual(["Call the plumber", "Pay the rent"]);
      },
    );
  },
);
