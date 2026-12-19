// The 0.6 S06 lifecycle and limit scenarios at L3 (E-053.4): the Reminders side is the real EventKit
// store, through the helper app; the server's side (C, the 429, the capacity, the migration's
// pairing and LIVE) stays injected on the fake side, as at L2. Each test stands for one ID of
// scenarios/scenarios-v1-auto.json (support/scenario.ts reports it). Skipped without the L3 setup
// (support/eventkit.ts); the L3 job (.github/workflows/l3.yml) requires it.

import { randomUUID } from "node:crypto";
import { toBase64url, toHex } from "@openlfcp/core";
import { setTitle } from "@openlfcp/shared-objects";
import type {
  ServiceControlIntent,
  ServiceControlRequest,
  ServiceControlValidation,
} from "@openlfcp/shared-objects/service-control";
import { afterEach, describe, expect } from "vitest";
import {
  ControlClient,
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
  sectionsTaken,
} from "../src/index.js";
import { ConnectionBudget } from "../src/lfcp/budget.js";
import { markerUrl } from "../src/ownership.js";
import { type Bridge, bridge } from "./support/bridge.js";
import { type EventKitRig, eventKitRig, l3Skip } from "./support/eventkit.js";
import { replicaC } from "./support/replica-c.js";
import { scenarioIt } from "./support/scenario.js";

const skip = l3Skip();
const INSTANCE = "bridge-l3";
const LINK = "lfcp://pair?x#secret";
let b: Bridge | undefined;
afterEach(async () => {
  await b?.close();
  b = undefined;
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
    pairing: {},
  };
  const port: ControlPort = {
    state: () => s as unknown as ServiceControlValidation,
    authorOf: () => root as never,
    commit: async (intents: readonly ServiceControlIntent[]) => {
      for (const i of intents)
        if (i.intent === "event.put") {
          const { intent: _, id, ...e } = i;
          s.events[id] = e;
        }
      return { kind: "acknowledged" };
    },
  };
  return { s, port };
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
      "sections: a new one is admitted, a paired one gets no second, the 9th is refused",
      async () => {
        const { rig, bb, task } = await onEventKit("S06 sections");
        const open = admission(bb);
        bindMore(bb, 1, 6); // with this binding: 7 of 8
        expect(sectionsTaken(bb.db).size).toBe(7);
        expect(open.check?.(request(hex(8)), undefined)).toBeUndefined();
        // A section already among the taken takes no new slot.
        expect(open.check?.(request(toHex(bb.R)), undefined)).toBeUndefined();
        bb.db
          .prepare("INSERT INTO meta (key, value) VALUES ('section.r8', ?)")
          .run(JSON.stringify({ installation: "section-8", x: hex(8) }));
        expect(sectionsTaken(bb.db).size).toBe(8);
        expect(open.check?.(request(hex(8)), undefined)).toMatchObject({ code: "not_permitted" });
        expect(open.check?.(request(hex(9)), undefined)).toEqual({
          state: "rejected",
          code: "capacity",
        });
        // The refusals touch nothing in Reminders: the section's list still syncs.
        await bb.edit(setTitle(bb.now(task.id), "Still syncing"));
        await bb.sync();
        await rig.until((i) => i.some((x) => x.title === "Still syncing"), "the rename");
      },
    );

    scenarioIt(
      "S06-CAPACITY",
      "capacity: two sections asked in one tick, the 8th takes the last slot and the 9th is rejected",
      async () => {
        const { rig, bb } = await onEventKit("S06 capacity");
        bindMore(bb, 1, 6); // with this binding: 7 of 8
        const server = serverC(bb.R);
        server.s.requests.r8 = request(hex(8));
        server.s.requests.r9 = request(hex(9));
        const cc = new ControlClient({
          db: bb.db,
          installation: "i",
          port: server.port,
          ops: { "pair-section": { ...admission(bb), run: async () => ({ wait: true }) } },
          service: () => SERVICE,
          status: () => ({ state: "running" }),
        });
        await cc.tick();
        await flush();
        await cc.stop();
        expect(server.s.events.r9).toMatchObject({ state: "rejected", code: "capacity" });
        expect(server.s.events.r8?.state).not.toBe("rejected");
        expect(sectionsTaken(bb.db).size).toBe(8);
        expect(bb.db.prepare("SELECT 1 FROM meta WHERE key = 'section.r9'").get()).toBeUndefined();
        expect(await rig.items()).toHaveLength(2); // the marker and A
      },
    );

    scenarioIt(
      "S06-429",
      "a 429 from the server backs off with jitter while the reminders keep syncing",
      async () => {
        const { rig, bb, task } = await onEventKit("S06 429");
        const server = serverC(bb.R);
        server.s.requests.r = request(hex(8));
        let now = Date.now();
        let runs = 0;
        const cc = new ControlClient({
          db: bb.db,
          installation: "i",
          port: server.port,
          ops: {
            "pair-section": {
              run: async ({ effect }) => {
                effect();
                runs++;
                return { repeat: "server_429" };
              },
            },
          },
          budget: new ConnectionBudget({ now: () => now, random: () => 0 }),
          random: () => 1,
          service: () => SERVICE,
          status: () => ({ state: "running" }),
          now: () => now,
        });
        await cc.tick();
        await flush();
        expect(runs).toBe(1);
        expect(server.s.events.r).toMatchObject({ state: "executing", code: "server_429" });
        // Full jitter: up to 10 s after the 1st 429, up to 20 s after the 2nd; never earlier.
        for (const wait of [10_000, 20_000]) {
          const before = runs;
          now += wait - 1;
          await cc.tick();
          await flush();
          expect(runs).toBe(before);
          // Meanwhile Reminders and LFCP sync as usual: the backoff is the server's side only.
          await bb.edit(setTitle(bb.now(task.id), `During ${wait}`));
          await bb.sync();
          await rig.until((i) => i.some((x) => x.title === `During ${wait}`), "the rename");
          now += 1;
          await cc.tick();
          await flush();
          expect(runs).toBe(before + 1);
        }
        await cc.stop();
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
      "an update restarts the host of a turned-off binding: it stays off and writes nothing",
      async () => {
        const { rig, bb, task } = await onEventKit("S06 update vs pause");
        new Holds(bb.db).set("b", "user_off");
        await bb.edit(setTitle(bb.now(task.id), "Renamed while off"));
        await rig.person.create("Made while off", "2026-11-12");
        await rig.until((i) => i.length === 3, "the reminder made while off");
        // shutdown{update}: the host and the helper stop, a new pair starts on the same state.
        await bb.restartHost();
        await rig.restart();
        expect(await bb.e.recoverAll()).toEqual([]);
        expect(new Holds(bb.db).has("b", "user_off")).toBe(true);
        expect((await bb.sync()).applied).toEqual({ kind: "held", holds: ["user_off"] });
        const titles = (await rig.items()).map((i) => i.title);
        expect(titles).toContain("A");
        expect(titles).not.toContain("Renamed while off");
        expect(bb.order()).toEqual([task.id]);
        // Turn on after the update: the one binding, both changes carried.
        new Holds(bb.db).lift("b", "user_off");
        await bb.sync();
        await rig.until((i) => i.some((x) => x.title === "Renamed while off"), "the rename");
        expect(bb.order()).toHaveLength(2);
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
