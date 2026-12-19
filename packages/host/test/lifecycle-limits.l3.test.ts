// The 0.6 S06 lifecycle and limit scenarios at L3 (E-053.4): the Reminders side is the real EventKit
// store, through the helper app; the server's side (C, the 429, the capacity, the migration's
// pairing and LIVE) stays injected on the fake side, as at L2. Each test stands for one ID of
// scenarios/scenarios-v1-auto.json (support/scenario.ts reports it). Skipped without the L3 setup
// (support/eventkit.ts); the L3 job (.github/workflows/l3.yml) requires it.

import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toBase64url, toHex } from "@openlfcp/core";
import { setTitle } from "@openlfcp/shared-objects";
import type {
  ServiceControlIntent,
  ServiceControlRequest,
  ServiceControlValidation,
} from "@openlfcp/shared-objects/service-control";
import { afterEach, describe, expect, vi } from "vitest";
import { resume, stop, stopState } from "../src/db/stop.js";
import {
  ControlClient,
  ControlExec,
  type ControlPort,
  Departure,
  type DepartureEvent,
  Holds,
  Journal,
  type MigrationPorts,
  Migrations,
  type OpHandler,
  pairSectionOp,
  Questions,
  type RemoveProcess,
  removedLifecycle,
  removeOp,
  sectionInstallation,
  sectionsTaken,
} from "../src/index.js";
import { ConnectionBudget, NEW_PER_MINUTE } from "../src/lfcp/budget.js";
import { markerUrl } from "../src/ownership.js";
import { type Bridge, bridge } from "./support/bridge.js";
import { type EventKitRig, eventKitRig, l3Skip } from "./support/eventkit.js";
import { installation } from "./support/lfcp.js";
import { replicaC } from "./support/replica-c.js";
import { scenarioIt } from "./support/scenario.js";

/**
 * The server's answers to the pair-section flow (the fake side): a pairing link that reads, the
 * account's live count, the approval of the section's pairing, and the connection to the server,
 * which a test makes refuse (a 429). Off: the SDK is the real one.
 */
const sdk = vi.hoisted(() => ({
  on: false,
  live: 0,
  section: "",
  connect: async (): Promise<{ close(): void }> => ({ close() {} }),
}));
vi.mock("@openlfcp/client", async (actual) => {
  const a = await actual<typeof import("@openlfcp/client")>();
  return {
    ...a,
    PairingLinkText: class {
      constructor(readonly text: string) {}
    },
    syncChain: (...x: Parameters<typeof a.syncChain>) =>
      sdk.on ? { state: { liveBound: new Map([["00".repeat(32), sdk.live]]) } } : a.syncChain(...x),
    genesisOwner: (c: Parameters<typeof a.genesisOwner>[0]) =>
      sdk.on ? new Uint8Array(32) : a.genesisOwner(c),
    requestPairing: (...x: Parameters<typeof a.requestPairing>) =>
      sdk.on ? { kind: "requested", operation: "op-1" } : a.requestPairing(...x),
    completePairing: (...x: Parameters<typeof a.completePairing>) =>
      sdk.on
        ? {
            kind: "approved",
            certificate: {},
            candidates: [{ resource: Buffer.from(sdk.section, "hex"), status: "ready" }],
          }
        : a.completePairing(...x),
  };
});
vi.mock("@openlfcp/wire", async (actual) => {
  const a = await actual<typeof import("@openlfcp/wire")>();
  return {
    ...a,
    parsePairingUri: (t: string) =>
      sdk.on
        ? { endpoints: ["ws://x"], identityResourceId: new Uint8Array(32) }
        : a.parsePairingUri(t),
    pairingDeviceSigner: (l: Parameters<typeof a.pairingDeviceSigner>[0]) =>
      sdk.on ? {} : a.pairingDeviceSigner(l),
  };
});

const skip = l3Skip();
const INSTANCE = "bridge-l3";
const LINK = "lfcp://pair?x#secret";
let b: Bridge | undefined;
const tmps: string[] = [];
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "lfcp-l3-limits-"));
  tmps.push(d);
  return d;
};
afterEach(async () => {
  sdk.on = false;
  sdk.live = 0;
  sdk.connect = async () => ({ close() {} });
  await b?.close();
  b = undefined;
  for (const d of tmps.splice(0)) rmSync(d, { recursive: true, force: true });
});

const SERVICE = {
  instance: INSTANCE,
  kind: "reminders",
  label: "L3 Mac",
  platform: "macos",
  app: "0.6.0",
  artifactSliceId: "",
  macos: "15.0",
  cert: { state: "certified", manifestSeq: 0, certTestMode: false },
  capacity: { sections: 1, max: 8, devicesFree: 7 },
} as const;

/** A bridge on a new EventKit list with its marker and Task "A" projected, linked. */
async function onEventKit(title: string, tasks = 1) {
  const rig: EventKitRig = await eventKitRig(title);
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
  const made2 = [];
  for (let k = 0; k < tasks; k++) made2.push(await bb.task(k === 0 ? "A" : `A${k}`));
  expect((await bb.sync()).outcomes.every((o) => o.kind === "finalized")).toBe(true);
  await rig.until((i) => i.filter((x) => x.linkUrl !== url).length === tasks, "the reminders");
  const c = replicaC(Date.now(), toBase64url(bb.R as unknown as Uint8Array));
  return { rig, bb, url, c, task: made2[0] as (typeof made2)[number], tasks: made2 };
}

/** A section's request for the pair-section op on the resource `n`. */
const hex = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const request = (resource: string): ServiceControlRequest => ({
  op: "pair-section",
  binding: Buffer.from(resource, "hex").toString("base64url"),
  args: { link: LINK },
  client: { app: "obsidian", protocol: 1 },
  at: "2026-11-19T09:59:00Z",
});
const bindMore = (bb: Bridge, from: number, to: number) => {
  for (let n = from; n <= to; n++)
    bb.db
      .prepare(
        "INSERT INTO bindings (id, installation_id, resource_id, adapter, transport, state, created_at) VALUES (?, 'i', ?, 'apple-reminders', 'eventkit', 'active', 'x')",
      )
      .run(`more-${n}`, hex(n));
};
const admission = (bb: Bridge, handler: Partial<OpHandler> = {}) => ({
  ...pairSectionOp({
    db: bb.db,
    installation: "i",
    installations: "/nonexistent",
    budget: new ConnectionBudget(),
    write: async () => {},
    written: () => false,
    published: () => undefined,
  }),
  ...handler,
});

/** The server's side of `C`: it holds the requests and applies the events the client writes. */
function serverC(root: unknown) {
  const s = {
    requests: {} as Record<string, unknown>,
    answers: {},
    cancels: {},
    events: {} as Record<string, Record<string, unknown>>,
    questions: {},
    bindings: {},
    approvals: {},
    pairing: {} as Record<string, unknown>,
  };
  const port: ControlPort = {
    state: () => s as unknown as ServiceControlValidation,
    authorOf: () => root as never,
    commit: async (intents: readonly ServiceControlIntent[]) => {
      for (const i of intents) {
        if (i.intent === "event.put") {
          const { intent: _, id, ...e } = i;
          s.events[id] = e;
        }
        if (i.intent === "pairing.create") s.pairing[i.rid] = i.pairing;
      }
      return { kind: "acknowledged" };
    },
  };
  return { s, port };
}

/**
 * A ControlClient running the real pair-section op against `server`: D_X opens without a network,
 * the SDK's answers are the fake ones above, and every connection goes through `budget`.
 */
function sectionClient(
  bb: Bridge,
  server: ReturnType<typeof serverC>,
  over: Partial<ConstructorParameters<typeof ControlClient>[0]> & {
    budget?: ConnectionBudget;
  } = {},
) {
  const budget = over.budget ?? new ConnectionBudget();
  const pair = pairSectionOp({
    db: bb.db,
    installation: "i",
    installations: join(tmp(), "installations"),
    budget,
    write: (intents) => cc.write(intents),
    written: (rid) => server.s.pairing[rid] !== undefined,
    published: (rid) => server.s.events[rid]?.state as string | undefined,
    open: async () =>
      ({
        close() {},
        flow: { network: { connect: () => sdk.connect() }, storage: {} },
        installation: installation(),
      }) as never,
    opened: async () => {},
  });
  const cc: ControlClient = new ControlClient({
    db: bb.db,
    installation: "i",
    port: server.port,
    exec: new ControlExec(bb.db, { dropUnapprovedDevice: (row) => pair.drop(row.id) }),
    ops: { "pair-section": pair },
    service: () => SERVICE,
    status: () => ({ state: "running" }),
    ...over,
    budget,
  });
  return cc;
}
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

describe.skipIf(skip !== undefined)(
  "0.6 lifecycle and limit scenarios on EventKit (L3)",
  { timeout: 300_000 },
  () => {
    scenarioIt(
      "S06-BASE",
      "the base connection: C shows the binding on, nothing rejected, the list untouched",
      async () => {
        const { rig, bb, c, url } = await onEventKit("S06 base");
        let now = Date.now();
        const cc = new ControlClient({
          db: bb.db,
          installation: "i",
          port: c.port,
          service: () => SERVICE,
          status: () => ({ state: "running" }),
          now: () => now,
        });
        for (let i = 0; i < 3; i++) {
          await cc.tick();
          now += 1_000;
        }
        expect(c.entry()?.state).toBe("on");
        expect(c.rejected).toEqual([]);
        // The base connection only reads and publishes: the reminders and the marker are as they were.
        const items = await rig.items();
        expect(items.map((i) => i.title)).toContain("A");
        expect(items.some((i) => i.linkUrl === url)).toBe(true);
        await cc.stop();
      },
    );

    scenarioIt(
      "S06-SECTIONS",
      "sections: a new one is paired and works on EventKit, a paired one gets no second, the 9th is refused",
      async () => {
        const rig = await eventKitRig("S06 sections");
        const bb = await bridge({ rig, unbound: true });
        b = bb;
        const X = toHex(bb.R);
        const made = await rig.transport.apply({
          opKey: randomUUID(),
          kind: "marker_create",
          list: rig.list.id,
          markerUrl: markerUrl(INSTANCE, toHex(bb.R)),
        });
        expect(made.ok).toBe(true);
        const task = await bb.task("A");
        const open = admission(bb);
        bindMore(bb, 1, 6); // 6 of 8 taken; the section X is the 7th
        expect(open.check?.(request(X), undefined)).toBeUndefined();
        // The section's pairing, from the plugin's request to applied, on the server's fake answers.
        sdk.on = true;
        sdk.section = X;
        const server = serverC(bb.R);
        server.s.requests.r7 = request(X);
        let now = Date.now();
        const cc = sectionClient(bb, server, { now: () => now });
        for (let i = 0; i < 40 && server.s.events.r7?.state !== "applied"; i++) {
          await cc.tick();
          await flush();
          now += 1_000;
        }
        await cc.stop();
        expect(server.s.events.r7?.state).toBe("applied");
        expect(server.s.pairing.r7).toBeDefined();
        const section = sectionInstallation(bb.db, X);
        expect(section).toBeDefined();
        expect(sectionsTaken(bb.db).size).toBe(7);
        // A section already paired gets no second Principal; a section already taken no new slot.
        expect(open.check?.(request(X), undefined)).toMatchObject({ code: "not_permitted" });
        bb.db
          .prepare("INSERT INTO meta (key, value) VALUES ('section.r8', ?)")
          .run(JSON.stringify({ installation: "section-8", x: hex(8) }));
        expect(sectionsTaken(bb.db).size).toBe(8);
        expect(open.check?.(request(hex(8)), undefined)).toMatchObject({ code: "not_permitted" });
        expect(open.check?.(request(hex(9)), undefined)).toEqual({
          state: "rejected",
          code: "capacity",
        });
        // The paired section works: its binding on the section's installation syncs to EventKit.
        bb.db
          .prepare(
            `INSERT INTO bindings (id, installation_id, resource_id, adapter, transport, target_ref, filter_mode, state, verification, created_at)
             VALUES ('b', ?, ?, 'apple-reminders', ?, ?, 'all', 'active', ?, 'x')`,
          )
          .run(section, X, rig.id, rig.list.id, rig.verification === true ? 1 : 0);
        const first = await bb.sync();
        expect(first.outcomes, JSON.stringify(first.applied)).toEqual([{ kind: "finalized" }]);
        await rig.until((i) => i.some((x) => x.title === "A"), "the reminder");
        await bb.edit(setTitle(bb.now(task.id), "Still syncing"));
        await bb.sync();
        await rig.until((i) => i.some((x) => x.title === "Still syncing"), "the rename");
      },
    );

    scenarioIt(
      "S06-CAPACITY",
      "capacity: a full account fails the pairing; turned-off sections count, the 8th takes the last slot and the 9th is rejected",
      async () => {
        const { rig, bb } = await onEventKit("S06 capacity");
        bindMore(bb, 1, 6); // with this binding: 7 of 8
        new Holds(bb.db).set("more-1", "user_off"); // a turned-off section still takes its slot
        expect(sectionsTaken(bb.db).size).toBe(7);
        const before = (await rig.items()).map((i) => i.title).sort();
        // The account is full (live(I) over the limit): the 8th section's pairing fails with
        // capacity and gives its slot back; Reminders is untouched.
        sdk.on = true;
        sdk.live = 31;
        sdk.section = hex(8);
        const full = serverC(bb.R);
        full.s.requests.f8 = request(hex(8));
        let now = Date.now();
        const cc1 = sectionClient(bb, full, { now: () => now });
        for (let i = 0; i < 20 && full.s.events.f8?.state !== "failed"; i++) {
          await cc1.tick();
          await flush();
          now += 1_000;
        }
        await cc1.stop();
        expect(full.s.events.f8).toMatchObject({ state: "failed", code: "capacity" });
        expect(sectionsTaken(bb.db).size).toBe(7);
        expect((await rig.items()).map((i) => i.title).sort()).toEqual(before);
        // Room on the account: two sections asked in one tick, the 8th takes the last slot, the 9th is rejected.
        sdk.live = 0;
        const server = serverC(bb.R);
        server.s.requests.r8 = request(hex(8));
        server.s.requests.r9 = request(hex(9));
        const cc = sectionClient(bb, server, {
          now: () => now,
          ops: { "pair-section": { ...admission(bb), run: async () => ({ wait: true }) } },
        });
        await cc.tick();
        await flush();
        await cc.stop();
        expect(server.s.events.r9).toMatchObject({ state: "rejected", code: "capacity" });
        expect(server.s.events.r8?.state).not.toBe("rejected");
        expect(sectionsTaken(bb.db).size).toBe(8);
        expect(bb.db.prepare("SELECT 1 FROM meta WHERE key = 'section.r9'").get()).toBeUndefined();
        expect((await rig.items()).map((i) => i.title).sort()).toEqual(before);
      },
    );

    scenarioIt(
      "S06-429",
      "a 429 from the server backs off with jitter within 6 new connections a minute while the reminders keep syncing",
      async () => {
        const { rig, bb, task } = await onEventKit("S06 429");
        const server = serverC(bb.R);
        server.s.requests.r = request(hex(8));
        sdk.on = true;
        sdk.section = hex(8);
        let now = Date.now();
        const budget = new ConnectionBudget({
          now: () => now,
          random: () => 0,
          sleep: async (ms) => {
            now += ms;
          },
        });
        // The server refuses every upgrade with 429: the connection takes its slot, the budget learns the 429.
        const attempts: number[] = [];
        sdk.connect = async () => {
          await budget.room();
          attempts.push(now);
          budget.note();
          budget.rateLimited();
          throw new Error("upgrade refused: 429");
        };
        let draw = 0.5;
        const cc = sectionClient(bb, server, { budget, random: () => draw, now: () => now });
        await cc.tick();
        await flush();
        expect(attempts).toHaveLength(1);
        expect(server.s.events.r).toMatchObject({ state: "executing", code: "server_429" });
        // Full jitter with a draw of 0.5: 5 s + 0.5 · 5 s after the 1st 429, 5 s + 0.5 · 15 s after
        // the 2nd; never earlier (the deterministic 10 s / 20 s of no jitter would be too late).
        for (const wait of [7_500, 12_500]) {
          const before = attempts.length;
          now += wait - 1;
          await cc.tick();
          await flush();
          expect(attempts).toHaveLength(before);
          // Meanwhile Reminders and LFCP sync as usual: the backoff is the server's side only.
          await bb.edit(setTitle(bb.now(task.id), `During ${wait}`));
          await bb.sync();
          await rig.until((i) => i.some((x) => x.title === `During ${wait}`), "the rename");
          now += 1;
          await cc.tick();
          await flush();
          expect(attempts).toHaveLength(before + 1);
        }
        // A storm: the draw at its minimum retries every 5 s, the budget keeps the bridge to 6 new
        // connections in any minute.
        draw = 0;
        for (let i = 0; i < 300 && attempts.length < 20; i++) {
          now += 1_000;
          await cc.tick();
          await flush();
        }
        await cc.stop();
        expect(attempts.length).toBeGreaterThanOrEqual(20);
        for (const [k, t] of attempts.entries())
          expect(
            attempts.filter((u) => u > t - 60_000 && u <= t).length,
            `at attempt ${k}`,
          ).toBeLessThanOrEqual(NEW_PER_MINUTE);
        expect(server.s.events.r).toMatchObject({ state: "executing", code: "server_429" });
      },
    );

    scenarioIt(
      "S06-ANSWERS",
      "an answer in the menu restores the 4 deleted reminders; a second answer is stale",
      async () => {
        const { rig, bb, c, tasks } = await onEventKit("S06 answers", 12);
        for (const t of tasks.slice(0, 4)) {
          const item = (await rig.items()).find((i) => i.title === t.title);
          await rig.person.delete(item?.ref.id as string);
        }
        await rig.until((i) => i.length === 9, "8 reminders and the marker");
        expect((await bb.sync()).applied).toEqual({ kind: "held", holds: ["guard_mass_unlink"] });
        let now = Date.now();
        const cc = new ControlClient({
          db: bb.db,
          installation: "i",
          port: c.port,
          questions: new Questions(bb.db),
          service: () => SERVICE,
          status: () => ({ state: "running" }),
          now: () => now,
        });
        await cc.tick();
        const [qid] = Object.keys((c.port.state() as unknown as { questions: object }).questions);
        expect(qid).toBeDefined();
        // A choice the question does not offer is refused; the hold stays.
        expect(await cc.answer(qid as string, "suppress")).toEqual({
          state: "rejected",
          code: "not_permitted",
        });
        expect(new Holds(bb.db).has("b", "guard_mass_unlink")).toBe(true);
        expect(await cc.answer(qid as string, "recreate")).toEqual({ state: "executing" });
        // The answered pass projects the 4 Tasks anew; the next one writes the reminders.
        expect((await bb.sync()).applied).toMatchObject({ kind: "applied" });
        await bb.sync();
        await rig.until((i) => i.length === 13, "the 12 reminders and the marker");
        now += 1_000;
        await cc.tick();
        // Asked again, the answered question is stale.
        expect((await cc.answer(qid as string, "accept")).state).toBe("rejected");
        await cc.stop();
      },
    );

    scenarioIt(
      "S06-UPDATE-VS-PAUSE",
      "an update restarts the host and syncing goes on; a Pause (STOP) stays until Resume; a turned-off binding stays off",
      async () => {
        const home = tmp();
        let updating = false;
        const rig = await eventKitRig("S06 update vs pause");
        const bb = await bridge({
          rig,
          stopped: () => updating || stopState(home) !== undefined,
        });
        b = bb;
        const made = await rig.transport.apply({
          opKey: randomUUID(),
          kind: "marker_create",
          list: rig.list.id,
          markerUrl: markerUrl(INSTANCE, toHex(bb.R)),
        });
        expect(made.ok).toBe(true);
        const task = await bb.task("A");
        expect((await bb.sync()).outcomes.every((o) => o.kind === "finalized")).toBe(true);
        await rig.until((i) => i.some((x) => x.title === "A"), "the reminder");
        const restart = async () => {
          await bb.restartHost();
          await rig.restart();
          expect(await bb.e.recoverAll()).toEqual([]);
        };
        const denied = (outcomes: readonly { kind: string }[]) =>
          outcomes.length > 0 && outcomes.every((o) => o.kind === "denied");

        // shutdown{update}: no effect starts while the host stops; there is no STOP, so the new
        // host takes the prepared change up by itself.
        await bb.edit(setTitle(bb.now(task.id), "Edited before the update"));
        updating = true;
        const held = await bb.sync();
        expect(denied(held.outcomes)).toBe(true);
        expect((await rig.items()).map((i) => i.title)).not.toContain("Edited before the update");
        await restart();
        updating = false;
        expect(stopState(home)).toBeUndefined();
        for (const i of held.prepared) await bb.e.run(i.id);
        await rig.until(
          (i) => i.some((x) => x.title === "Edited before the update"),
          "the update's rename",
        );

        // Pause: STOP is persistent. A restart does not lift it; only Resume does.
        stop(home, "Pause syncing (menu)");
        await bb.edit(setTitle(bb.now(task.id), "Edited while paused"));
        const paused = await bb.sync();
        expect(denied(paused.outcomes)).toBe(true);
        await restart();
        expect(stopState(home)).toBeDefined();
        for (const i of paused.prepared) expect((await bb.e.run(i.id)).kind).toBe("denied");
        expect((await rig.items()).map((i) => i.title)).not.toContain("Edited while paused");
        resume(home);
        for (const i of paused.prepared) await bb.e.run(i.id);
        await rig.until(
          (i) => i.some((x) => x.title === "Edited while paused"),
          "the rename after Resume",
        );

        // A turned-off binding stays off across the update and writes nothing.
        new Holds(bb.db).set("b", "user_off");
        await bb.edit(setTitle(bb.now(task.id), "Renamed while off"));
        await rig.person.create("Made while off", "2026-11-12");
        await rig.until(
          (i) => i.some((x) => x.title === "Made while off"),
          "the reminder made while off",
        );
        await restart();
        expect(new Holds(bb.db).has("b", "user_off")).toBe(true);
        expect((await bb.sync()).applied).toEqual({ kind: "held", holds: ["user_off"] });
        expect((await rig.items()).map((i) => i.title)).not.toContain("Renamed while off");
        new Holds(bb.db).lift("b", "user_off");
        await bb.sync();
        await rig.until((i) => i.some((x) => x.title === "Renamed while off"), "the rename");
      },
    );

    scenarioIt(
      "S06-UNINSTALL-NO-PLUGIN",
      "Uninstall with the plugin away removes the section; the reminders stay in the list",
      async () => {
        const { rig, bb, c } = await onEventKit("S06 uninstall");
        let now = Date.now();
        const process: RemoveProcess = {
          exclusive: (fn) => fn(),
          transport: rig.transport,
          writesChanged: async () => {},
        };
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
          service: () => SERVICE,
          status: () => ({ state: "running" }),
          now: () => now,
        });
        const told: DepartureEvent[] = [];
        let stops = 0;
        const d = new Departure({
          db: bb.db,
          journal: new Journal(bb.db),
          remove: (id, ack) => cc.remove(id, ack),
          published: (at) => {
            const l = cc.lifecycleShown();
            return l?.op === "uninstall" && l.at === at && cc.lifecycleAcked(at);
          },
          stop: () => {
            stops += 1;
          },
          now: () => now,
          pollMs: 5,
        });
        d.onDeparture((e) => void told.push(e));
        expect(d.depart("uninstall", {})).toMatchObject({ state: "removing", op: "uninstall" });
        for (let i = 0; i < 60 && told.at(-1)?.state !== "done"; i++) {
          await cc.tick();
          await new Promise((r) => setTimeout(r, 100));
          now += 1_000;
        }
        expect(told.at(-1)?.state).toBe("done");
        expect(stops).toBe(1);
        expect(c.port.state()?.lifecycle).toMatchObject({ op: "uninstall" });
        expect(bb.db.prepare("SELECT state FROM bindings WHERE id = 'b'").get()).toEqual({
          state: "removed",
        });
        // Nothing is deleted from Reminders: the list and its reminder stay.
        const items = await rig.items();
        expect(items.map((i) => i.title)).toContain("A");
        await d.stop();
        await cc.stop();
      },
    );

    scenarioIt(
      "S06-MIGRATION-05",
      "a 0.5 bridge migrates: frozen and held, then switched to the new installation",
      async () => {
        const { rig, bb, task } = await onEventKit("S06 migration");
        const clock = { t: Date.now() };
        const at = (ms: number) => new Date(ms).toISOString();
        const calls: string[] = [];
        const server = { live: false, revoked: false };
        const ports: MigrationPorts = {
          async pair(req) {
            calls.push(`pair ${req.from} ${req.sections.join(",")}`);
            return { id: "i2", dir: "/new", principal: "p2", root: "r", label: "Mac" };
          },
          async catchUp() {
            return [
              { resourceId: toHex(bb.R), live: server.live, connectedAt: at(clock.t + 1_000) },
            ];
          },
          async closeOld(inst) {
            calls.push(`closeOld ${inst}`);
          },
          reconcile() {},
          async revocationStatus() {
            return server.revoked ? "revocation-proven" : "active";
          },
        };
        const m = new Migrations({
          db: bb.db,
          journal: new Journal(bb.db),
          ports,
          now: () => clock.t,
        });
        const out = await m.add("i", ["Inbox"]);
        if (out.state !== "started") throw new Error(`not started: ${JSON.stringify(out)}`);
        expect(out.migration).toMatchObject({ phase: "catching_up", to: "i2" });
        // Frozen: the pass is held and the reminders see no change, though LFCP changed.
        await bb.edit(setTitle(bb.now(task.id), "Renamed while frozen"));
        expect((await bb.sync()).applied).toEqual({ kind: "held", holds: ["migration"] });
        expect((await rig.items()).map((i) => i.title)).not.toContain("Renamed while frozen");
        // A fresh LIVE on the new installation: the binding is switched, the hold lifted.
        expect((await m.advance(out.migration.id)).phase).toBe("catching_up");
        server.live = true;
        clock.t += 60_000;
        expect((await m.advance(out.migration.id)).phase).toBe("awaiting_revocation");
        expect(new Holds(bb.db).has("b", "migration")).toBe(false);
        expect(bb.db.prepare("SELECT installation_id FROM bindings WHERE id = 'b'").get()).toEqual({
          installation_id: "i2",
        });
        expect(calls).toEqual(["pair i Inbox", "closeOld i"]);
        server.revoked = true;
        expect((await m.advance(out.migration.id)).phase).toBe("done");
        // The same list and reminders, as the 0.5 bridge left them.
        expect((await rig.items()).map((i) => i.title)).toContain("A");
      },
    );
  },
);
