// E-025a.4.1: a complete check of a bound section (A§3.5) reaches `C` from the run process. A
// BridgeProcess on a real section replica (offline) and the fake Reminders account passes the
// binding; its ControlClient over a profile-validating `C` in memory publishes
// bindings[X].lastCompleteCheckAt. The test never writes last_complete_check_at itself: only a
// pass that read the whole list and the whole section and carried out every effect sets it.

import { receiptOf } from "@openlfcp/client";
import { toBase64url, toHex } from "@openlfcp/core";
import { principalRef } from "@openlfcp/shared-objects";
import { afterEach, describe, expect, it } from "vitest";
import {
  BINDING_WRITE_MS,
  BridgeProcess,
  bindingStatus,
  ControlClient,
  Holds,
} from "../src/index.js";
import { markerUrl } from "../src/ownership.js";
import { type Bridge, bridge } from "./support/bridge.js";
import { replicaC } from "./support/replica-c.js";

const INSTANCE = "1b2d3f4a-0000-4000-8000-0000000e025a";
const T0 = Date.parse("2026-12-19T10:00:00Z");
let b: Bridge;
let p: BridgeProcess | undefined;
let now: number;
afterEach(async () => {
  await p?.stop().catch(() => {});
  p = undefined;
  await b?.close();
});

/** The run process and the host's ControlClient; `live` is the section's lfcp_live. */
async function setup(live = true) {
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
            if (key === "isLive") return () => live;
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
    now: () => now,
    debounceMs: 5,
    maxDelayMs: 20,
    controlEveryMs: 60_000,
  });
  p = proc;
  await proc.start();
  const c = replicaC(T0, toBase64url(b.R));
  const cc = new ControlClient({
    db: b.db,
    installation: "i",
    port: c.port,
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
  /** The ticks, the passes they start, and the binding's write limit (A§3.5) after them. */
  const settle = async () => {
    for (let i = 0; i < 3; i++) {
      await cc.tick();
      await new Promise((r) => setTimeout(r, 0));
      await proc.idle();
      now += BINDING_WRITE_MS;
    }
  };
  return { proc, c, cc, settle };
}

const checkedAt = () => bindingStatus(b.db, "b")?.lastCompleteCheckAt ?? null;

describe("E-025a.4.1: lastCompleteCheckAt after a complete pass (A§3.5)", () => {
  it("a full pass of the bound section publishes bindings[X].lastCompleteCheckAt in C", async () => {
    const { proc, c, cc, settle } = await setup();
    // The start's own full pass already checked the binding (nothing to carry yet).
    expect(checkedAt()).toBe(new Date(T0).toISOString());
    await b.task("Buy milk");
    now = T0 + 5 * 60_000;
    const passAt = new Date(now).toISOString();
    expect(await proc.pass("b")).toMatchObject({
      kind: "applied",
      outcomes: [{ kind: "finalized" }],
    });
    expect(b.reminders(b.list.id).filter((r) => !r.completed)).toHaveLength(1);
    expect(checkedAt()).toBe(passAt);
    await settle();
    expect(c.entry()).toMatchObject({
      state: "on",
      // C's time has whole seconds (A§3).
      lastCompleteCheckAt: "2026-12-19T10:05:00Z",
      pending: { toApple: 0, toLfcp: 0 },
      refused: 0,
      unconfirmed: 0,
    });
    expect(c.rejected).toEqual([]);
    await cc.stop();
  });

  it("a pass without the live section is no complete check: nothing is published", async () => {
    const { proc, c, cc, settle } = await setup(false);
    expect(await proc.pass("b")).toMatchObject({ kind: "applied" });
    expect(checkedAt()).toBeNull();
    await settle();
    expect(c.entry()?.state).toBe("on");
    expect(c.entry()?.lastCompleteCheckAt).toBeUndefined();
    await cc.stop();
  });

  it("a dry pass (turned off) is no complete check", async () => {
    const { proc, cc } = await setup();
    new Holds(b.db).set("b", "user_off");
    b.db.prepare("UPDATE bindings SET last_complete_check_at = NULL WHERE id = 'b'").run();
    expect(await proc.pass("b")).toMatchObject({ kind: "dry", why: "user_off" });
    expect(checkedAt()).toBeNull();
    await cc.stop();
  });
});
