// E-034.1: the ops `turn-off` and `resume-binding` of a ControlClient over a profile-validating `C`
// in memory, on the run process of a real section replica (offline) and the fake Reminders
// (A§6.3, E11, T§3 «Lifecycle»): Turn off → the binding shows off, its passes are dry, nothing is
// written, the marker and the list stay; Turn on → the same binding and list, no pairing, a normal
// pass that carries what changed meanwhile.

import { receiptOf } from "@openlfcp/client";
import { toBase64url, toHex } from "@openlfcp/core";
import { principalRef, setTitle } from "@openlfcp/shared-objects";
import { afterEach, describe, expect, it } from "vitest";
import {
  BINDING_WRITE_MS,
  BridgeProcess,
  ControlClient,
  Holds,
  Journal,
  resumeBindingOp,
  turnOffOp,
} from "../src/index.js";
import { markerUrl } from "../src/ownership.js";
import { type Bridge, bridge } from "./support/bridge.js";
import { replicaC } from "./support/replica-c.js";

const INSTANCE = "1b2d3f4a-0000-4000-8000-000000000034";
const T0 = Date.parse("2026-12-18T10:00:00Z");
let b: Bridge;
let p: BridgeProcess | undefined;
let now: number;
afterEach(async () => {
  await p?.stop().catch(() => {});
  p = undefined;
  await b?.close();
});

async function setup() {
  b = await bridge();
  now = T0;
  b.person.create(b.list.id, "LFCP bridge · не удалять", {
    url: markerUrl(INSTANCE, toHex(b.R)),
    completed: true,
  });
  const proc = new BridgeProcess({
    db: b.db,
    transport: b.t,
    installations: [
      {
        id: "i",
        host: new Proxy(b.host, {
          get(target, key) {
            if (key === "isLive") return () => true;
            const v = Reflect.get(target, key, target);
            return typeof v === "function" ? v.bind(target) : v;
          },
        }),
        receipt: (r, op) => receiptOf(b.storage, r, op),
        access: { accessCheckedNow: () => true, offlineCommitAllowed: () => true },
        me: principalRef(b.root),
        createdBy: b.root,
      },
    ],
    instanceId: INSTANCE,
    writesVerified: () => true,
    stopped: () => false,
    timeZone: "UTC",
    debounceMs: 5,
    maxDelayMs: 20,
    controlEveryMs: 60_000,
  });
  p = proc;
  await proc.start();
  const ref = toBase64url(b.R);
  const c = replicaC(T0, ref);
  const passes: string[] = [];
  const toggle = {
    db: b.db,
    journal: new Journal(b.db),
    shown: (r: string) => (c.port.state()?.bindings[r] as { state?: string } | undefined)?.state,
    pass: (id: string) => {
      passes.push(id);
      return proc.passInBackground(id);
    },
    now: () => now,
  };
  const cc = new ControlClient({
    db: b.db,
    installation: "i",
    port: c.port,
    ops: { "turn-off": turnOffOp(toggle), "resume-binding": resumeBindingOp(toggle) },
    service: () => ({
      instance: INSTANCE,
      kind: "reminders",
      label: "Test Mac",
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
  /** The ticks, the runs they start, and the binding's write limit (A§3.5) after them. */
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await cc.tick();
      await new Promise((r) => setTimeout(r, 0));
      await proc.idle();
      now += BINDING_WRITE_MS;
    }
  };
  return { proc, c, cc, settle, passes };
}

const reminders = () => b.reminders(b.list.id).filter((r) => !r.completed);
const marker = () => b.reminders(b.list.id).filter((r) => r.completed);
const listCount = () => b.store.lists.size;
const binding = () =>
  b.db
    .prepare("SELECT state, generation, target_ref, installation_id FROM bindings WHERE id = 'b'")
    .get();

describe("E-034.1: Turn off / Turn on (A§6.3, T§3 Lifecycle)", () => {
  it("Turn off: off in C, no effects, marker and list stay; Turn on: the same list, no pairing", async () => {
    const { proc, c, cc, settle, passes } = await setup();
    const milk = await b.task("Buy milk");
    expect(await proc.pass("b")).toMatchObject({ kind: "applied" });
    await settle();
    expect(c.entry()?.state).toBe("on");
    const before = { binding: binding(), lists: listCount(), installations: 1 };
    expect(reminders().map((r) => r.title)).toEqual(["Buy milk"]);

    const off = c.ask("turn-off", {}, { generation: 0 });
    await settle();
    expect(new Holds(b.db).has("b", "user_off")).toBe(true);
    expect(c.entry()?.state).toBe("off");
    expect(c.event(off)).toMatchObject({ state: "applied" });

    // While off: changes on both sides wait; a pass is dry and writes nothing.
    await b.edit(setTitle(b.now(milk.id), "Buy oat milk"));
    await b.task("Call the plumber");
    expect(await proc.pass("b")).toMatchObject({ kind: "dry", why: "user_off" });
    expect(reminders().map((r) => r.title)).toEqual(["Buy milk"]);
    // The marker, the list, the binding and its installation stay; nothing revoked.
    expect(marker()).toHaveLength(1);
    expect(binding()).toEqual(before.binding);
    expect(listCount()).toBe(before.lists);

    const on = c.ask("resume-binding", {}, { generation: 0 });
    await settle();
    expect(new Holds(b.db).has("b", "user_off")).toBe(false);
    expect(passes).toEqual(["b"]);
    await proc.idle();
    // The first pass is a normal one: what changed while off is synchronized, in the same list.
    expect(
      reminders()
        .map((r) => r.title)
        .sort(),
    ).toEqual(["Buy oat milk", "Call the plumber"]);
    expect(binding()).toEqual(before.binding);
    expect(listCount()).toBe(before.lists);
    expect(marker()).toHaveLength(1);
    // No pairing: no new installation, nothing in C's pairing.
    expect((b.db.prepare("SELECT count(*) AS n FROM installations").get() as { n: number }).n).toBe(
      before.installations,
    );
    expect(Object.keys(c.port.state()?.pairing ?? {})).toEqual([]);
    await settle();
    expect(c.entry()?.state).toBe("on");
    expect(c.event(on)).toMatchObject({ state: "applied" });
    expect(c.rejected).toEqual([]);
    await cc.stop();
  });

  it("Turn off of a binding already off is applied without a second hold; Turn on of an on binding is a no-op", async () => {
    const { c, cc, settle, passes } = await setup();
    new Holds(b.db).set("b", "user_off");
    const since = new Holds(b.db).of("b")[0]?.since;
    const off = c.ask("turn-off", {}, { generation: 0 });
    await settle();
    expect(c.event(off)).toMatchObject({ state: "applied" });
    expect(new Holds(b.db).of("b").map((h) => [h.reason, h.since])).toEqual([["user_off", since]]);
    new Holds(b.db).lift("b", "user_off");
    await settle();
    const on = c.ask("resume-binding", {}, { generation: 0 });
    await settle();
    expect(c.event(on)).toMatchObject({ state: "applied" });
    expect(passes).toEqual([]);
    await cc.stop();
  });

  it("refused: Turn off of a binding turning on, a request without its generation", async () => {
    const { c, cc, settle } = await setup();
    const bare = c.ask("turn-off");
    b.db.prepare("UPDATE bindings SET state = 'pending_dry_run' WHERE id = 'b'").run();
    const turning = c.ask("turn-off", {}, { generation: 0 });
    await settle();
    expect(c.event(bare)).toMatchObject({ state: "rejected", code: "not_permitted" });
    expect(c.event(turning)).toMatchObject({ state: "rejected", code: "not_permitted" });
    expect(new Holds(b.db).has("b", "user_off")).toBe(false);
    await cc.stop();
  });

  it("a Turn on run again after a later Turn off does not lift it", async () => {
    const { c, cc, settle } = await setup();
    new Holds(b.db).set("b", "user_off");
    const on = c.ask("resume-binding", {}, { generation: 0 });
    await settle();
    expect(c.event(on)).toMatchObject({ state: "applied" });
    // The row run again (a restart before its event was written): its effect is not repeated.
    new Holds(b.db).set("b", "user_off");
    const op = resumeBindingOp({ db: b.db, journal: new Journal(b.db), shown: () => "off" });
    const row = { binding: "b", effectStartedAt: "x" } as never;
    expect(await op.run({ row, entry: {} as never, effect: () => true })).toEqual({
      state: "applied",
    });
    expect(new Holds(b.db).has("b", "user_off")).toBe(true);
    await cc.stop();
  });
  it("a request already matching its state is decided once: a newer Turn off (on) is not undone", async () => {
    const { proc, c, cc, settle } = await setup();
    await b.task("Buy milk");
    expect(await proc.pass("b")).toMatchObject({ kind: "applied" });
    await settle();
    // Ticks inside the binding's write limit: `C` keeps showing what it showed (A§3.5).
    const tick = async () => {
      await cc.tick();
      await new Promise((r) => setTimeout(r, 0));
      await proc.idle();
    };
    // Turn off, written to `C` at once; the binding's next write waits a minute.
    const off = c.ask("turn-off", {}, { generation: 0 });
    await tick();
    await tick();
    expect(c.entry()?.state).toBe("off");
    expect(c.event(off)).toMatchObject({ state: "applied" });
    // Turn on, then a duplicate while `C` still shows off: the duplicate changes nothing.
    c.ask("resume-binding", {}, { generation: 0 });
    await tick();
    expect(new Holds(b.db).has("b", "user_off")).toBe(false);
    const dup = c.ask("resume-binding", {}, { generation: 0 });
    await tick();
    // A newer Turn off: the older duplicate Turn on must not lift it on a later tick.
    c.ask("turn-off", {}, { generation: 0 });
    await tick();
    await tick();
    expect(new Holds(b.db).has("b", "user_off")).toBe(true);
    await settle();
    expect(new Holds(b.db).has("b", "user_off")).toBe(true);
    expect(c.event(dup)).toMatchObject({ state: "applied" });
    // The reverse: Turn on written to `C`, then Turn off and a duplicate while `C` still shows on;
    // a newer Turn on is not undone by the duplicate.
    c.ask("resume-binding", {}, { generation: 0 });
    await tick();
    await tick();
    expect(c.entry()?.state).toBe("on");
    c.ask("turn-off", {}, { generation: 0 });
    await tick();
    expect(new Holds(b.db).has("b", "user_off")).toBe(true);
    const dupOff = c.ask("turn-off", {}, { generation: 0 });
    await tick();
    c.ask("resume-binding", {}, { generation: 0 });
    await tick();
    await tick();
    expect(new Holds(b.db).has("b", "user_off")).toBe(false);
    await settle();
    expect(new Holds(b.db).has("b", "user_off")).toBe(false);
    expect(c.event(dupOff)).toMatchObject({ state: "applied" });
    await cc.stop();
  });

  it("Turned off while a pass awaits a global find: the pass writes no link (A§6.3)", async () => {
    b = await bridge();
    await b.task("Tea");
    await b.sync();
    const tea = b.reminders().find((r) => r.title === "Tea");
    if (tea === undefined) throw new Error("no reminder");
    const task = b.db.prepare("SELECT task_id FROM links WHERE binding_id = 'b'").get() as {
      task_id: string;
    };
    b.person.delete(tea.ref);
    const find = b.t.find.bind(b.t);
    b.t.find = async (q, scope) => {
      const r = await find(q, scope);
      new Holds(b.db).set("b", "user_off");
      return r;
    };
    const r = await b.sync();
    expect(r.applied).toEqual({ kind: "held", holds: ["user_off"] });
    expect(b.link(task.task_id)?.state).toBe("linked");
  });

  it("an active binding needing attention shows off once turned off; the code stays in needsAttention", async () => {
    const { proc, c, cc, settle } = await setup();
    expect(await proc.pass("b")).toMatchObject({ kind: "applied" });
    new Holds(b.db).set("b", "ownership_lost");
    await settle();
    expect(c.entry()?.state).toBe("needs-attention");
    const off = c.ask("turn-off", {}, { generation: 0 });
    await settle();
    expect(c.entry()?.state).toBe("off");
    expect(c.entry()?.needsAttention).toEqual({ code: "ownership_lost" });
    expect(c.event(off)).toMatchObject({ state: "applied" });
    await cc.stop();
  });
});
