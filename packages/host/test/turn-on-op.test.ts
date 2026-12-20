// E-033.3: the `turn-on` op of a ControlClient over a profile-validating `C` in memory (A§6.1): the
// preview → Turn on path (turning-on, the list under the free name, the marker, active with strict
// limits for 24 h, on), drift → snapshot_changed and a new preview, an uncertified OS →
// rejected{uncertified}, an unknown bootstrap outcome → needs-attention, and a restart mid-way. L2,
// through the run process's wiring against the reference server, is turn-on-op.live.test.ts.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LfcpTask } from "@openlfcp/bridge-reminders/adapter";
import { FakePerson, FakeStore, FakeTransport } from "@openlfcp/bridge-reminders/fake";
import { MemoryKV } from "@openlfcp/bridge-reminders/transport";
import { toBase64url } from "@openlfcp/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LIST_PREFIX, VERIFY_PREFIX } from "../src/bootstrap.js";
import {
  BINDING_WRITE_MS,
  type BridgeDatabase,
  ControlClient,
  type ControlPort,
  Journal,
  openBridgeDatabase,
  type PreviewSource,
  previewBindings,
  previewOp,
  STRICT_MS,
  storedPreview,
  type TurnOnGate,
  type TurnOnProcess,
  turnOnOp,
} from "../src/index.js";
import { markerUrl } from "../src/ownership.js";
import { publishedCertState } from "../src/run/machine.js";
import { replicaC } from "./support/replica-c.js";

const X = new Uint8Array(32).fill(9); // the paired section
const XHEX = Buffer.from(X).toString("hex");
const XREF = toBase64url(X);
const T0 = Date.parse("2026-12-18T10:00:00Z");
const ME = "root-me";
const INSTANCE = "bridge-l2";
const replica = () => replicaC(T0, XREF);

const task = (tid: string, over: Partial<LfcpTask> = {}): LfcpTask => ({
  id: tid,
  lifecycle: "active",
  title: `Task ${tid}`,
  status: "todo",
  priority: "none",
  assignees: {},
  ...over,
});

let dir: string;
let db: BridgeDatabase;
let now: number;
let tasks: LfcpTask[];
let store: FakeStore;
let transport: FakeTransport;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "lfcp-bridge-to-"));
  db = openBridgeDatabase(join(dir, "bridge.sqlite"));
  now = T0;
  duringRead = undefined;
  db.prepare(
    "INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES ('base', 'b', 'p', 'r', 'l', 'x')",
  ).run();
  // pair-section recorded X's own installation (A§4.3).
  db.prepare(
    "INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES ('section-1', 's', 'p', 'r', 'l', 'x')",
  ).run();
  db.prepare("INSERT INTO meta (key, value) VALUES ('section.r0', ?)").run(
    JSON.stringify({ installation: "section-1", x: XHEX, operation: "op", ready: true }),
  );
  tasks = [
    task("a", { assignees: { [ME]: true }, title: "Buy milk" }),
    task("b", { due: "2026-12-20", title: "Call the plumber" }),
    task("c", { title: "Someday" }),
  ];
  // The person's Reminders: the name the preview would take first is taken.
  store = new FakeStore();
  new FakePerson(store).createList("LFCP · Work");
  transport = new FakeTransport(store);
  await transport.open({
    installationKey: "base",
    state: new MemoryKV(),
    scope: { listTitlePrefixes: [LIST_PREFIX, VERIFY_PREFIX], listIds: [] },
  });
});
afterEach(async () => {
  await transport.close();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Runs once while the next read of the section is under way. */
let duringRead: (() => void) | undefined;
const source: PreviewSource = {
  section: async () => {
    const f = duringRead;
    duringRead = undefined;
    f?.();
    return { view: { tasks, unreadable: [], live: true }, title: "Work", me: ME };
  },
  lists: async () => (await transport.lists()).lists.map((l) => l.title),
};

const CERTIFIED: TurnOnGate = { writes: true, state: "certified" };
const UNCERTIFIED: TurnOnGate = { writes: false, state: "uncertified" };

/** The run process as the op sees it: the host's queue, the transport, the passes asked. */
const process = () => {
  const passes: string[] = [];
  let modes = 0;
  const p: TurnOnProcess = {
    exclusive: (fn) => fn(),
    transport,
    writesChanged: async () => {
      modes++;
    },
    passInBackground: (b) => passes.push(b),
  };
  return { p, passes, modes: () => modes };
};

const client = (
  port: ControlPort,
  gate: { current: TurnOnGate },
  run = process().p,
  certTest = false,
  stopped: () => boolean = () => false,
) => {
  let n = 0;
  const newId = () => `pv-${++n}`;
  const shown = (ref: string) =>
    port.state()?.bindings[ref] as { state?: string; preview?: { id?: string } } | undefined;
  return new ControlClient({
    db,
    installation: "base",
    port,
    ops: {
      preview: previewOp({
        db,
        installation: "base",
        source,
        certTest: () => certTest,
        shown: (ref) => shown(ref)?.preview?.id,
        now: () => now,
        newId,
      }),
      "turn-on": turnOnOp({
        db,
        journal: new Journal(db),
        installation: "base",
        source,
        gate: () => gate.current,
        certTest: () => certTest,
        shown: (ref) => {
          const b = shown(ref);
          return {
            ...(b?.state === undefined ? {} : { state: b.state }),
            ...(b?.preview?.id === undefined ? {} : { preview: b.preview.id }),
          };
        },
        process: () => run,
        stopped,
        instanceId: INSTANCE,
        now: () => now,
        newId,
      }),
    },
    previews: () =>
      previewBindings(db, "base", { ...gate.current, writes: gate.current.writes || certTest }),
    service: () => ({
      instance: INSTANCE,
      kind: "reminders",
      label: "Test Mac",
      platform: "macos",
      app: "0.6.0",
      artifactSliceId: "",
      macos: "15.0",
      cert: {
        state: publishedCertState(certTest, gate.current.state),
        manifestSeq: 0,
        certTestMode: certTest,
      },
      capacity: { sections: 1, max: 8, devicesFree: 7 },
    }),
    status: () => ({ state: "running" }),
    now: () => now,
  });
};
const settle = async (cc: ControlClient) => {
  for (let i = 0; i < 4; i++) {
    await cc.tick();
    await new Promise((r) => setTimeout(r, 0));
  }
};
/** Time for the binding's write limit (A§3.5), then the ticks. */
const later = async (cc: ControlClient) => {
  now += BINDING_WRITE_MS;
  await settle(cc);
};

/** The preview of X, shown in C; the args of its Turn on. */
async function previewed(c: ReturnType<typeof replica>, cc: ControlClient) {
  const rid = c.ask("preview");
  await settle(cc);
  expect(c.event(rid)).toMatchObject({ state: "applied" });
  const kept = storedPreview(db, XHEX)?.preview;
  if (kept === undefined) throw new Error("no preview kept");
  return { previewId: kept.id, planHash: kept.planHash };
}

const bindingRow = () =>
  db.prepare("SELECT * FROM bindings WHERE resource_id = ?").get(XHEX) as
    | Record<string, unknown>
    | undefined;
const listsTitled = (title: string) => [...store.lists.values()].filter((l) => l.title === title);

describe("E-033.3: turn-on (A§6.1)", () => {
  it("preview → Turn on: turning-on, the list under the free name and the marker, active with strict 24 h, on", async () => {
    const c = replica();
    const run = process();
    const cc = client(c.port, { current: CERTIFIED }, run.p);
    const args = await previewed(c, cc);
    expect(c.entry()).toMatchObject({ state: "preview", list: "LFCP · Work 2" });

    const rid = c.ask("turn-on", args);
    await settle(cc);
    // The binding row is made, no effect yet; C shows it after the binding's write limit.
    expect(bindingRow()).toMatchObject({
      state: "bootstrapping",
      bootstrap_step: "scan",
      installation_id: "section-1",
      target_title: "LFCP · Work 2",
      filter_mode: "default",
    });
    expect(c.event(rid)?.state).toBe("executing");
    expect(c.entry()?.state).toBe("preview");
    expect(listsTitled("LFCP · Work 2")).toHaveLength(0);

    await later(cc);
    expect(c.entry()?.state).toBe("turning-on");
    expect(c.entry()?.preview).toBeUndefined();
    await settle(cc);
    // Bootstrapped: the list under the free name, the marker, active with strict limits.
    const list = listsTitled("LFCP · Work 2");
    expect(list).toHaveLength(1);
    expect(listsTitled("LFCP · Work")).toHaveLength(1);
    const marker = [...store.items.values()].find((i) => i.linkUrl === markerUrl(INSTANCE, XHEX));
    expect(marker).toMatchObject({ list: list[0]?.id });
    const b = bindingRow();
    expect(b).toMatchObject({ state: "active", bootstrap_step: "done", target_ref: list[0]?.id });
    expect(b?.approved_at).toBe(new Date(now).toISOString());
    expect(b?.strict_until).toBe(new Date(now + STRICT_MS).toISOString());
    expect(run.passes).toEqual([b?.id]);
    expect(run.modes()).toBe(1);
    expect(storedPreview(db, XHEX)).toBeUndefined();
    expect(c.event(rid)?.state).toBe("executing");

    await later(cc);
    expect(c.entry()).toMatchObject({ state: "on", list: "LFCP · Work 2", filter: "default" });
    await settle(cc);
    expect(c.event(rid)).toMatchObject({ state: "applied" });
    expect(c.rejected).toEqual([]);
    await cc.stop();
  });

  it("drift: a new preview is kept and published, then rejected{snapshot_changed}", async () => {
    const c = replica();
    const cc = client(c.port, { current: CERTIFIED });
    const args = await previewed(c, cc);
    // Three more Tasks the filter includes: three pairs added (> PREVIEW_MAX_DRIFT).
    for (const t of ["d", "e", "f"]) tasks.push(task(t, { assignees: { [ME]: true } }));
    const rid = c.ask("turn-on", args);
    await settle(cc);
    expect(c.event(rid)?.state).toBe("executing");
    const next = storedPreview(db, XHEX);
    expect(next).toMatchObject({ rid, preview: { id: "pv-2", counts: { included: 5 } } });
    await later(cc);
    expect(c.entry()).toMatchObject({
      state: "preview",
      preview: { id: "pv-2", planHash: next?.preview.planHash, counts: { included: 5 } },
    });
    await settle(cc);
    expect(c.event(rid)).toMatchObject({ state: "rejected", code: "snapshot_changed" });
    expect(bindingRow()).toBeUndefined();
    expect(listsTitled("LFCP · Work 2")).toHaveLength(0);

    // Turn on from the new preview binds.
    const again = c.ask("turn-on", { previewId: "pv-2", planHash: next?.preview.planHash });
    await settle(cc);
    await later(cc);
    await settle(cc);
    await later(cc);
    expect(c.event(again)).toMatchObject({ state: "applied" });
    expect(c.entry()?.state).toBe("on");
    await cc.stop();
  });

  it("a small change (within the drift rule) binds; a preview replaced by a later one is snapshot_changed", async () => {
    const c = replica();
    const cc = client(c.port, { current: CERTIFIED });
    const first = await previewed(c, cc);
    now += BINDING_WRITE_MS;
    const second = await previewed(c, cc);
    expect(second.previewId).not.toBe(first.previewId);
    const stale = c.ask("turn-on", first);
    await settle(cc);
    expect(c.event(stale)).toMatchObject({ state: "rejected", code: "snapshot_changed" });

    tasks.push(task("d", { assignees: { [ME]: true } }));
    const rid = c.ask("turn-on", second);
    await settle(cc);
    expect(bindingRow()?.state).toBe("bootstrapping");
    await later(cc);
    await settle(cc);
    await later(cc);
    expect(c.event(rid)).toMatchObject({ state: "applied" });
    await cc.stop();
  });

  it("an uncertified OS: the preview has no Turn on, and turn-on is rejected{uncertified}", async () => {
    const c = replica();
    const cc = client(c.port, { current: UNCERTIFIED });
    const args = await previewed(c, cc);
    expect(c.entry()).toMatchObject({
      state: "preview",
      preview: { turnOn: false, blocked: "uncertified" },
    });
    const rid = c.ask("turn-on", args);
    await settle(cc);
    expect(c.event(rid)).toMatchObject({ state: "rejected", code: "uncertified" });
    expect(bindingRow()).toBeUndefined();
    expect(listsTitled("LFCP · Work 2")).toHaveLength(0);
    await cc.stop();
  });

  it("certification test mode on an uncertified OS: Verify list, verification binding, normal Turn on (A§9.4)", async () => {
    const c = replica();
    const cc = client(c.port, { current: UNCERTIFIED }, process().p, true);
    const args = await previewed(c, cc);
    expect(c.entry()).toMatchObject({
      state: "preview",
      list: "LFCP Verify · Work",
      preview: { turnOn: true, blocked: "" },
    });
    const rid = c.ask("turn-on", args);
    await settle(cc);
    expect(bindingRow()).toMatchObject({ state: "bootstrapping", verification: 1 });
    await later(cc);
    await settle(cc);
    expect(bindingRow()).toMatchObject({
      state: "active",
      verification: 1,
      target_title: "LFCP Verify · Work",
    });
    expect(listsTitled("LFCP Verify · Work")).toHaveLength(1);
    await later(cc);
    await settle(cc);
    expect(c.event(rid)).toMatchObject({ state: "applied" });
    expect(c.rejected).toEqual([]);
    await cc.stop();
  });

  it("certification lost after the binding was prepared: rejected{uncertified}, nothing made", async () => {
    const c = replica();
    const gate = { current: CERTIFIED };
    const cc = client(c.port, gate);
    const args = await previewed(c, cc);
    const rid = c.ask("turn-on", args);
    await settle(cc);
    expect(bindingRow()?.state).toBe("bootstrapping");
    gate.current = UNCERTIFIED;
    await later(cc);
    await settle(cc);
    expect(c.event(rid)).toMatchObject({ state: "rejected", code: "uncertified" });
    expect(bindingRow()?.state).toBe("removed");
    expect(listsTitled("LFCP · Work 2")).toHaveLength(0);
    await cc.stop();
  });

  it("certification lost after the list and before the marker: the request stays open and the marker step continues once certified again", async () => {
    const c = replica();
    const run = process();
    const gate = { current: CERTIFIED };
    const cc = client(c.port, gate, run.p);
    const args = await previewed(c, cc);
    // The gate is withdrawn right after the list is created, before the marker.
    const createList = transport.createList.bind(transport);
    transport.createList = async (op) => {
      const made = await createList(op);
      gate.current = UNCERTIFIED;
      return made;
    };
    const rid = c.ask("turn-on", args);
    await settle(cc);
    await later(cc);
    await settle(cc);
    expect(listsTitled("LFCP · Work 2")).toHaveLength(1);
    expect(bindingRow()).toMatchObject({ state: "bootstrapping", bootstrap_step: "marker" });
    const markers = () =>
      [...store.items.values()].filter((i) => i.linkUrl === markerUrl(INSTANCE, XHEX));
    expect(markers()).toHaveLength(0);
    // Not failed: the request stays open, and a new Turn on is still refused.
    expect(c.event(rid)).toMatchObject({ state: "executing", code: "helper_unavailable" });
    const again = c.ask("turn-on", args);
    await settle(cc);
    expect(c.event(again)).toMatchObject({ state: "rejected", code: "not_permitted" });

    // Certification returns: the marker step continues, the binding is on.
    gate.current = CERTIFIED;
    for (let i = 0; i < 6; i++) await later(cc);
    expect(markers()).toHaveLength(1);
    expect(listsTitled("LFCP · Work 2")).toHaveLength(1);
    expect(bindingRow()).toMatchObject({ state: "active", bootstrap_step: "done" });
    expect(c.event(rid)).toMatchObject({ state: "applied" });
    expect(run.passes).toHaveLength(1);
    await cc.stop();
  });

  it("STOP set after the list and before the marker: the request stays open and the marker step continues once STOP is cleared", async () => {
    const c = replica();
    const run = process();
    const gate = { current: CERTIFIED };
    let stop = false;
    const cc = client(c.port, gate, run.p, false, () => stop);
    const args = await previewed(c, cc);
    const createList = transport.createList.bind(transport);
    transport.createList = async (op) => {
      const made = await createList(op);
      stop = true;
      return made;
    };
    const rid = c.ask("turn-on", args);
    await settle(cc);
    await later(cc);
    await settle(cc);
    const markers = () =>
      [...store.items.values()].filter((i) => i.linkUrl === markerUrl(INSTANCE, XHEX));
    expect(markers()).toHaveLength(0);
    expect(c.event(rid)).toMatchObject({ state: "executing", code: "helper_unavailable" });
    stop = false;
    for (let i = 0; i < 6; i++) await later(cc);
    expect(markers()).toHaveLength(1);
    expect(bindingRow()).toMatchObject({ state: "active", bootstrap_step: "done" });
    expect(c.event(rid)).toMatchObject({ state: "applied" });
    await cc.stop();
  });

  it("certification lost while X is read: rejected{uncertified}, nothing made", async () => {
    const c = replica();
    const gate = { current: CERTIFIED };
    const cc = client(c.port, gate);
    const args = await previewed(c, cc);
    duringRead = () => {
      gate.current = UNCERTIFIED;
    };
    const rid = c.ask("turn-on", args);
    await settle(cc);
    expect(c.event(rid)).toMatchObject({ state: "rejected", code: "uncertified" });
    expect(bindingRow()).toBeUndefined();
    expect(listsTitled("LFCP · Work 2")).toHaveLength(0);
    await cc.stop();
  });

  it("a preview replacing the approved one while X is read: snapshot_changed, nothing bound", async () => {
    const c = replica();
    const cc = client(c.port, { current: CERTIFIED });
    const args = await previewed(c, cc);
    const kept = storedPreview(db, XHEX);
    duringRead = () =>
      db
        .prepare("UPDATE meta SET value = ? WHERE key = ?")
        .run(
          JSON.stringify({ ...kept, rid: "later", preview: { ...kept?.preview, id: "pv-later" } }),
          `preview.${XHEX}`,
        );
    const rid = c.ask("turn-on", args);
    await settle(cc);
    expect(c.event(rid)).toMatchObject({ state: "rejected", code: "snapshot_changed" });
    expect(bindingRow()).toBeUndefined();
    expect(storedPreview(db, XHEX)?.preview.id).toBe("pv-later");
    await cc.stop();
  });

  it("the free name taken before the list is made: a new preview with the next free name, snapshot_changed", async () => {
    const c = replica();
    const cc = client(c.port, { current: CERTIFIED });
    const args = await previewed(c, cc);
    const rid = c.ask("turn-on", args);
    await settle(cc);
    expect(bindingRow()?.state).toBe("bootstrapping");
    new FakePerson(store).createList("LFCP · Work 2");
    await later(cc);
    expect(bindingRow()?.state).toBe("removed");
    expect(storedPreview(db, XHEX)).toMatchObject({ rid, preview: { list: "LFCP · Work 3" } });
    await later(cc);
    expect(c.entry()).toMatchObject({ state: "preview", list: "LFCP · Work 3" });
    await settle(cc);
    expect(c.event(rid)).toMatchObject({ state: "rejected", code: "snapshot_changed" });
    expect(listsTitled("LFCP · Work 2")).toHaveLength(1);
    expect(listsTitled("LFCP · Work 3")).toHaveLength(0);
    await cc.stop();
  });

  it("a section not paired, or bad args, is rejected{not_permitted}", async () => {
    const c = replica();
    const cc = client(c.port, { current: CERTIFIED });
    const args = await previewed(c, cc);
    const bad = c.ask("turn-on", { previewId: args.previewId });
    await settle(cc);
    expect(c.event(bad)).toMatchObject({ state: "rejected", code: "not_permitted" });
    db.prepare("DELETE FROM meta WHERE key = 'section.r0'").run();
    const unpaired = c.ask("turn-on", args);
    await settle(cc);
    expect(c.event(unpaired)).toMatchObject({ state: "rejected", code: "not_permitted" });
    await cc.stop();
  });

  it("an unknown outcome of the list: the binding shows needs-attention, the request failed", async () => {
    const c = replica();
    const cc = client(c.port, { current: CERTIFIED });
    const args = await previewed(c, cc);
    const rid = c.ask("turn-on", args);
    await settle(cc);
    transport.faults.loseNextResponse = 1;
    await later(cc);
    expect(c.event(rid)).toMatchObject({ state: "failed", code: "unresolved_work" });
    expect(bindingRow()).toMatchObject({ state: "bootstrapping", bootstrap_step: "list" });
    await later(cc);
    expect(c.entry()).toMatchObject({
      state: "needs-attention",
      needsAttention: { code: "bootstrap.list.unknown" },
    });
    expect(c.rejected).toEqual([]);
    await cc.stop();
  });

  it("a restart mid-way: the bootstrap goes on from its durable step", async () => {
    const c = replica();
    const cc = client(c.port, { current: CERTIFIED });
    const args = await previewed(c, cc);
    const rid = c.ask("turn-on", args);
    await settle(cc);
    await later(cc);
    expect(c.entry()?.state).toBe("turning-on");
    await cc.stop();
    // The host was gone before the bootstrap ran: a new one over the same store goes on.
    const run = process();
    const next = client(c.port, { current: CERTIFIED }, run.p);
    await settle(next);
    expect(bindingRow()?.state).toBe("active");
    expect(listsTitled("LFCP · Work 2")).toHaveLength(1);
    await later(next);
    expect(c.event(rid)).toMatchObject({ state: "applied" });
    expect(c.entry()?.state).toBe("on");
    await next.stop();
  });
});
