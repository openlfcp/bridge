// L2: the recovery matrix of A§7.3 (shared with the runbook of E-061), one test per row, every
// command through support.sock as the bundle's lfcp-bridge runs it (test/support/socket.ts: the
// thin client, the host's queue, the run process's transport) on the harness's binding — a real
// section replica, FakeTransport, the real handler. A row's procedure steps that are a person's or
// the plugin's (delete a duplicate in Reminders, Remove from Reminders) are done on the fake.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AppleItem, ListRef } from "@openlfcp/bridge-reminders";
import { receiptOf } from "@openlfcp/client";
import { toBase64url, toHex } from "@openlfcp/core";
import { principalRef, setTitle } from "@openlfcp/shared-objects";
import { afterEach, describe, expect, it } from "vitest";
import { Bootstrap } from "../src/bootstrap.js";
import { bridgePaths } from "../src/config.js";
import { Attention, type AttentionCode } from "../src/db/attention.js";
import { Runs } from "../src/executor/safe-mode.js";
import {
  BINDING_WRITE_MS,
  BridgeProcess,
  ControlClient,
  EXIT,
  Holds,
  Journal,
  type PreviewSource,
  previewBindings,
  previewOp,
  removedLifecycle,
  storedPreview,
  turnOnOp,
} from "../src/index.js";
import { type MigrationPorts, Migrations } from "../src/migration.js";
import { attentionCodes } from "../src/needs-attention.js";
import { markerUrl, OwnershipGuard } from "../src/ownership.js";
import { sectionView } from "../src/reconcile/section-view.js";
import { helperReconnector } from "../src/run/machine.js";
import type { Runtime } from "../src/runtime.js";
import { HelperSupervisor } from "../src/supervisor.js";
import { type Bridge, bridge } from "./support/bridge.js";
import { replicaC } from "./support/replica-c.js";
import { type SupportHost, supportHost } from "./support/socket.js";

const INSTANCE = "1b2d3f4a-0000-4000-8000-000000000001";
const OTHER = "9f9f9f9f-0000-4000-8000-000000000009";

let b: Bridge;
let home: string | undefined;
let rt: Runtime | undefined;
let host: SupportHost | undefined;
/** The run process's server connection, as doctor's "server" check reads it. */
const server = { up: true };
let ports: MigrationPorts | undefined;
afterEach(async () => {
  if (host !== undefined) expect(host.transportsOpened()).toBe(0);
  await host?.close();
  host = undefined;
  ports = undefined;
  rt = undefined;
  server.up = true;
  await b?.close();
  if (home !== undefined) rmSync(home, { recursive: true, force: true });
  home = undefined;
});

/** The test's machine (one per test): the socket's host and the commands outside it share it. */
function runtime(): Runtime {
  if (rt !== undefined) return rt;
  home = mkdtempSync(join(tmpdir(), "lfcp-matrix-"));
  const paths = bridgePaths({ LFCP_BRIDGE_HOME: home, LFCP_BRIDGE_LOGS: join(home, "logs") }, home);
  rt = {
    paths,
    db: b.db,
    // doctor's helper: present (the data directory stands in for the app bundle).
    config: { bridgeInstanceId: INSTANCE, helperPath: home } as Runtime["config"],
    journal: new Journal(b.db),
    holds: new Holds(b.db),
    openTransport: async () => b.t as never,
    resolveSection: async () => undefined,
    launchctl: (() => {}) as never,
    node: "node",
    cli: "lfcp-bridge",
    ...(ports === undefined ? {} : { migrationPorts: async () => ports as MigrationPorts }),
    openInstallations: async () => ({
      ports: [
        {
          id: "i",
          host: b.host,
          receipt: (r, op) => receiptOf(b.storage, r, op),
          access: { accessCheckedNow: () => true, offlineCommitAllowed: () => true },
          me: principalRef(b.root),
          createdBy: b.root,
        },
      ],
      close: () => {},
    }),
    close: async () => {},
  };
  return rt;
}

/** Polls until `ok()` — the work goes on by itself, nobody asks for a pass. */
async function waitFor(what: string, ok: () => boolean, ms = 3_000): Promise<void> {
  const until = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > until) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/**
 * The host with a real run process (BridgeProcess) on the harness's binding: an approved
 * verification binding with this bridge's marker, so its effects are permitted. It looks at the
 * control state every 20 ms; the full pass every 15 min never comes in a test.
 */
async function runningHost(
  o: { onHoldsLifted?: (reasons: ReadonlySet<string>) => void } = {},
): Promise<BridgeProcess> {
  b.db.prepare("UPDATE bindings SET verification = 1, state = 'active'").run();
  ownMarker();
  const p = new BridgeProcess({
    db: b.db,
    transport: b.t,
    installations: [
      {
        id: "i",
        // lfcp_live (§5.3): the offline host never is; LFCP counts as caught up here.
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
    writesVerified: () => false,
    stopped: () => false,
    timeZone: "UTC",
    debounceMs: 5,
    maxDelayMs: 20,
    controlEveryMs: 20,
    ...(o.onHoldsLifted === undefined ? {} : { onHoldsLifted: o.onHoldsLifted }),
  });
  host = await supportHost(runtime(), b.t, {
    process: async () => {
      await p.start();
      return {
        stop: (why) => p.stop(why),
        transport: p.transport,
        exclusive: (fn) => p.exclusive(fn),
        connected: () => server.up,
      };
    },
  });
  return p;
}

/** The bootstrap of this machine (bind, unbind: the host's own operations, not support.sock's). */
const bootstrap = () =>
  new Bootstrap({
    db: b.db,
    journal: new Journal(b.db),
    transport: b.t,
    instanceId: INSTANCE,
    stopped: () => false,
  });

/**
 * The plugin's Remove from Reminders as the host carries it out (A§6.3 steps 3–4: `unbind` 0.5,
 * the binding `removed`). Steps 1–2 and 5–6 (user_off, unresolved work, the plugin's revocation)
 * are E-034's; the old binding's end state is the one A§7.3 names.
 */
async function removeFromReminders(binding: string) {
  const r = await bootstrap().unbind(binding);
  expect(r.refused).toBeUndefined();
  return r;
}

/**
 * The plugin's Turn on after Remove (A§6.3, B17), through the host's own ops: a preview, then the
 * approved turn-on of the section, on a run process over the same fake Reminders. Returns the new
 * binding row (A§6.1: the new list takes the first free name).
 */
async function turnOnAgain() {
  const t0 = Date.parse("2026-12-18T10:00:00Z");
  let now = t0;
  const x = toHex(b.R);
  // The section's pairing as pair-section records it (A§4.3), for the installation that reads it.
  b.db
    .prepare("INSERT INTO meta (key, value) VALUES (?, ?)")
    .run(`section.matrix`, JSON.stringify({ installation: "i", x, operation: "op1", ready: true }));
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
  await proc.start();
  try {
    const c = replicaC(t0, toBase64url(b.R));
    const gate = { writes: true, state: "certified" } as const;
    const source: PreviewSource = {
      section: async () => {
        const view = sectionView(b.host, b.R);
        return view === undefined
          ? undefined
          : { view: { ...view, live: true }, title: "Inbox", me: principalRef(b.root) };
      },
      lists: async () => (await b.t.lists()).lists.map((l) => l.title),
    };
    const journal = new Journal(b.db);
    const cc = new ControlClient({
      db: b.db,
      installation: "i",
      port: c.port,
      lifecycle: () => removedLifecycle(b.db, "i", now),
      previews: () => previewBindings(b.db, "i", gate),
      ops: {
        preview: previewOp({
          db: b.db,
          installation: "i",
          source,
          shown: (r) => c.shown(r).preview,
          now: () => now,
        }),
        "turn-on": turnOnOp({
          db: b.db,
          journal,
          installation: "i",
          source,
          gate: () => gate,
          shown: (r) => c.shown(r),
          process: () => proc,
          instanceId: INSTANCE,
          now: () => now,
        }),
      },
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
    const until = async (ok: () => boolean, what: string) => {
      for (let i = 0; i < 20 && !ok(); i++) {
        now += BINDING_WRITE_MS;
        await cc.tick();
        await new Promise((r) => setTimeout(r, 0));
        await proc.idle();
      }
      if (!ok()) throw new Error(`no ${what}`);
    };
    const pv = c.ask("preview");
    await until(() => c.event(pv)?.state === "applied", "preview");
    const kept = storedPreview(b.db, x)?.preview;
    const on = c.ask("turn-on", { previewId: kept?.id, planHash: kept?.planHash });
    await until(() => c.event(on)?.state === "applied", "turn-on applied");
    await proc.idle();
    return b.db
      .prepare("SELECT * FROM bindings WHERE resource_id = ? AND state <> 'removed'")
      .get(x) as { id: string; state: string; target_ref: string; target_title: string };
  } finally {
    await proc.stop().catch(() => {});
  }
}
const bindingState = (id: string) =>
  (b.db.prepare("SELECT state FROM bindings WHERE id = ?").get(id) as { state: string }).state;

/**
 * Every command that went through support.sock and was not a usage error, with the runbook section
 * (the `##` heading, backticks dropped) whose state it ran on, as the runbook (E-061) is checked.
 */
const executed: { readonly section: string; readonly command: string }[] = [];
let section = "";
/** The runbook section the test's state belongs to: the commands that follow are credited to it. */
const inSection = (name: string) => {
  section = name;
};

/** `lfcp-bridge <argv>` through support.sock; the host starts at the first call of a test. */
async function lfcpBridge(...argv: string[]) {
  host ??= await supportHost(runtime(), b.t, { connected: () => server.up });
  const answer = await host.call(...argv);
  if (answer.code !== EXIT.USAGE) executed.push({ section, command: argv.join(" ") });
  return answer;
}

/** The state before the command is the one E-043 defines: the binding shows this code (`status`'s source). */
const shows = (code: AttentionCode, binding = "b") =>
  expect(attentionCodes(b.db, binding)).toContain(code);

const reminders = () => b.reminders(b.list.id).filter((r) => !r.completed);
const intentState = (id: string) =>
  b.db.prepare("SELECT state, state_reason FROM intents WHERE id = ?").get(id) as {
    state: string;
    state_reason: string | null;
  };
const openConflicts = () =>
  (
    b.db.prepare("SELECT count(*) AS n FROM conflicts WHERE resolved_at IS NULL").get() as {
      n: number;
    }
  ).n;
const holdsOf = (binding: string) => new Holds(b.db).of(binding).map((h) => h.reason);
const resource = () =>
  (b.db.prepare("SELECT resource_id FROM bindings WHERE id = 'b'").get() as { resource_id: string })
    .resource_id;
/** This bridge's ownership marker in the bound list (§6.5), as a bind leaves it. */
const ownMarker = () =>
  b.person.create(b.list.id, "LFCP bridge · не удалять", {
    url: markerUrl(INSTANCE, resource()),
    completed: true,
  });

describe("A§7.3 recovery matrix through support.sock (L2)", () => {
  it("unknown_outcome (update): quarantine list → quarantine accept <intent>; the intent is done, the conflict closed", async () => {
    b = await bridge();
    inSection("unknown_outcome (update, completion, restore_url)");
    const task = await b.task("Buy milk");
    await b.sync();
    b.t.faults.loseNextResponse = 1;
    await b.edit(setTitle(b.now(task.id), "Buy bread"));
    const s = await b.sync();
    await b.e.settle("b");
    const intent = (s.prepared[0] as { id: string }).id;
    expect(intentState(intent)).toEqual({ state: "quarantined", state_reason: "unknown_outcome" });
    shows("unknown_outcome");
    const list = await lfcpBridge("quarantine", "list");
    expect(list.out).toContain(`${intent}  b  unknown_outcome`);
    expect(list.out).toContain(`lfcp-bridge quarantine accept ${intent}`);
    expect(list.out).toContain(`lfcp-bridge quarantine redo ${intent}`);
    expect((await lfcpBridge("quarantine", "accept", intent)).code).toBe(EXIT.OK);
    expect(openConflicts()).toBe(0);
    expect((await lfcpBridge("quarantine", "list")).out).toBe("nothing in quarantine");
    await b.sync();
    expect(reminders().map((r) => r.title)).toEqual(["Buy bread"]);
  });

  it("unknown_outcome (create): quarantine accept <intent> finds the reminder by its link → linked", async () => {
    b = await bridge();
    inSection("unknown_outcome (create)");
    b.t.faults.loseNextResponse = 1;
    const task = await b.task("Call Bob");
    const s = await b.sync();
    await b.e.settle("b");
    const intent = (s.prepared[0] as { id: string }).id;
    expect(intentState(intent).state_reason).toBe("unknown_outcome");
    shows("unknown_outcome");
    const r = await lfcpBridge("quarantine", "accept", intent);
    expect(r.code).toBe(EXIT.OK);
    expect(r.out).toContain('the create happened — linked to "Call Bob"');
    await b.sync();
    expect(b.link(task.id)?.state).toBe("linked");
    expect(b.reminders().filter((x) => x.title === "Call Bob")).toHaveLength(1);
  });

  it("ambiguous_match / shared_item: list shows the candidates; one without externalId refuses the link until the person removes it; then link", async () => {
    b = await bridge();
    inSection("ambiguous_match, shared_item");
    const task = await b.task("Buy milk");
    await b.sync();
    const original = reminders()[0] as AppleItem;
    const copy = b.person.create(b.list.id, "Buy milk (copy)", { url: original.linkUrl as string });
    await b.sync();
    expect(b.link(task.id)?.state).toBe("quarantine");
    shows("ambiguous_match");
    // The copy has no stable externalId (as a reminder not yet synced to iCloud).
    const find = b.t.find.bind(b.t);
    b.t.find = async (q, sc) => {
      const r = await find(q, sc);
      return {
        ...r,
        items: r.items.map((i) =>
          i.ref.id === copy.ref.id ? { ...i, ref: { id: i.ref.id } } : i,
        ) as typeof r.items,
      };
    };
    const list = await lfcpBridge("quarantine", "list");
    expect(list.out).toContain(`lfcp-bridge quarantine link ${original.ref.id} ${task.id}`);
    expect(list.out).toContain(`lfcp-bridge quarantine ignore ${copy.ref.id} ${task.id}`);
    const refused = await lfcpBridge("quarantine", "link", original.ref.id, task.id);
    expect(refused.code).toBe(EXIT.NEEDS_PERSON);
    expect(refused.err).toContain("cannot be ignored (no external id)");
    expect(b.link(task.id)?.state).toBe("quarantine");
    // The procedure: the person deletes the duplicate in Reminders, then lists again.
    b.person.delete(copy.ref);
    expect((await lfcpBridge("quarantine", "list")).out).not.toContain(copy.ref.id);
    expect((await lfcpBridge("quarantine", "link", original.ref.id, task.id)).code).toBe(EXIT.OK);
    expect((await lfcpBridge("quarantine", "list")).out).toBe("nothing in quarantine");
    expect(b.link(task.id)?.state).toBe("linked");
  });

  it("shared_item: two tasks claim one reminder → ignore it for the other task, link it for the owner → both linked", async () => {
    b = await bridge();
    inSection("ambiguous_match, shared_item");
    const milk = await b.task("Buy milk");
    const tea = await b.task("Buy tea");
    await b.sync();
    // Tea's link claims milk's reminder: one reminder, two links (the E-043 fixture).
    b.db
      .prepare(
        `UPDATE links SET (rem_url, rem_external_id, rem_id_cache) =
           (SELECT rem_url, rem_external_id, rem_id_cache FROM links WHERE task_id = ?) WHERE task_id = ?`,
      )
      .run(milk.id, tea.id);
    await b.sync();
    shows("shared_item");
    const rid = reminders().find((r) => r.title === "Buy milk")?.ref.id as string;
    const list = (await lfcpBridge("quarantine", "list")).out;
    // The two claims: two entries with the same reminder.
    expect(list.match(new RegExp(`reminder ${rid}\\b.*\\(shared_item\\)`, "g"))).toHaveLength(2);
    expect(list).toContain(`lfcp-bridge quarantine ignore ${rid} ${tea.id}`);
    const links = (await lfcpBridge("links", "--binding", "b")).out;
    expect(links.match(/quarantine \(shared_item\)/g)).toHaveLength(2);
    // The owner is milk: ignore the reminder for tea, then link it for milk.
    const ignored = await lfcpBridge("quarantine", "ignore", rid, tea.id);
    expect(ignored.code).toBe(EXIT.OK);
    const linked = await lfcpBridge("quarantine", "link", rid, milk.id);
    expect(linked.code).toBe(EXIT.OK);
    await b.sync();
    expect((await lfcpBridge("quarantine", "list")).out).toBe("nothing in quarantine");
    const after = (await lfcpBridge("links", "--binding", "b")).out;
    expect(after).not.toContain("quarantine");
    expect(after.match(/\blinked\b/g)?.length).toBeGreaterThanOrEqual(2);
    expect(b.link(milk.id)?.state).toBe("linked");
    expect(b.link(tea.id)?.state).toBe("linked");
    expect(attentionCodes(b.db, "b")).not.toContain("shared_item");
  });

  it("import_ambiguous: links → resume --accept import_ambiguous --binding <b> releases the vanished import, lifts the hold, the import goes on", async () => {
    b = await bridge();
    inSection("import_ambiguous");
    // R2-9 (4): a pending import whose reminder vanished; a new reminder waits behind it.
    const first = b.person.create(b.list.id, "First");
    const plan = await b.pass.dryRun("b");
    if (plan.kind !== "planned") throw new Error(plan.kind);
    const [create] = b.e.prepare("b", { intents: plan.plan.intents, unlinks: 0 }) ?? [];
    if (create === undefined) throw new Error("no create_task prepared");
    b.person.delete(first.ref);
    b.person.create(b.list.id, "Second");
    expect((await b.sync()).plan.holds).toEqual(["import_ambiguous"]);
    const tasksTitled = (t: string) => b.order().filter((id) => b.now(id).title === t);
    const p = await runningHost();
    await p.idle();
    expect(holdsOf("b")).toEqual(["import_ambiguous"]);
    shows("import_ambiguous");
    expect(tasksTitled("Second")).toEqual([]);
    const links = await lfcpBridge("links", "--binding", "b");
    expect(links.code).toBe(EXIT.OK);
    const r = await lfcpBridge("resume", "--accept", "import_ambiguous", "--binding", "b");
    expect(r.code).toBe(EXIT.OK);
    expect(r.out).toBe(
      "hold import_ambiguous lifted and accepted on b: 1 pending import(s) without a reminder released; the next pass goes through",
    );
    // Owner Q-3 (revising R2-8): the link is the tombstone unlinked, its create_task superseded.
    expect(b.link(create.taskId)).toMatchObject({
      state: "unlinked",
      state_reason: "import_released",
    });
    expect(
      b.db.prepare("SELECT state, state_reason FROM intents WHERE id = ?").get(create.id),
    ).toEqual({ state: "superseded", state_reason: "import_released" });
    // The next pass on the fake does not set the hold again; Second is imported.
    await waitFor("the import after the acceptance", () => tasksTitled("Second").length === 1);
    await p.idle();
    expect(holdsOf("b")).toEqual([]);
    expect(tasksTitled("Second")).toHaveLength(1);
    expect(tasksTitled("First")).toEqual([]);
  });

  it("bootstrap.list.unknown: bind --resolve-list <b> <listId> continues the bootstrap", async () => {
    b = await bridge();
    inSection("bootstrap.list.unknown");
    const boot = new Bootstrap({
      db: b.db,
      journal: new Journal(b.db),
      transport: b.t,
      instanceId: INSTANCE,
      stopped: () => false,
    });
    b.t.faults.loseNextResponse = 1;
    const r = await boot.bind({ installationId: "i", resourceId: "lfcp1:work", section: "Work" });
    expect(r).toMatchObject({ state: "unknown_outcome", step: "list" });
    const id = (r as { bindingId: string }).bindingId;
    shows("bootstrap.list.unknown", id);
    const made = [...b.store.lists.values()].find((l) => l.title === "LFCP · Work");
    const doctor = await lfcpBridge("doctor");
    expect(doctor.out).toContain(`binding ${id}: bootstrap waits for a person: unknown list`);
    // The supported source of the id: doctor names the lists that carry the binding's title.
    expect(doctor.out).toContain(`lists titled "LFCP · Work": ${made?.id}`);
    const done = await lfcpBridge("bind", "--resolve-list", id, made?.id as string);
    expect(done.code).toBe(EXIT.OK);
    expect(done.out).toContain(`bound: binding ${id}, list "LFCP · Work" (${made?.id})`);
    expect(b.db.prepare("SELECT state, target_ref FROM bindings WHERE id = ?").get(id)).toEqual({
      state: "pending_dry_run",
      target_ref: made?.id,
    });
  });

  it("bootstrap.list.unknown: bind --resolve-list <b> none is refused while a list with that title exists; once it is gone the list is created again", async () => {
    b = await bridge();
    inSection("bootstrap.list.unknown");
    b.t.faults.loseNextResponse = 1;
    const r = await bootstrap().bind({
      installationId: "i",
      resourceId: "lfcp1:work",
      section: "Work",
    });
    expect(r).toMatchObject({ state: "unknown_outcome", step: "list" });
    const id = (r as { bindingId: string }).bindingId;
    shows("bootstrap.list.unknown", id);
    const made = [...b.store.lists.values()].find((l) => l.title === "LFCP · Work");
    const refused = await lfcpBridge("bind", "--resolve-list", id, "none");
    expect(refused.code).not.toBe(EXIT.OK);
    expect(refused.err).toContain("list_exists");
    b.person.deleteList(made?.id as unknown as ListRef);
    const done = await lfcpBridge("bind", "--resolve-list", id, "none");
    expect(done.code).toBe(EXIT.OK);
    expect([...b.store.lists.values()].filter((l) => l.title === "LFCP · Work")).toHaveLength(1);
  });

  /** An unknown marker outcome on the harness's section, bound anew; the marker was written. */
  async function markerUnknown() {
    b = await bridge();
    inSection("bootstrap.marker.unknown");
    // The section of the harness, bound anew (the harness's own binding removed first).
    await removeFromReminders("b");
    const R = resource();
    const boot = new Bootstrap({
      db: b.db,
      journal: new Journal(b.db),
      transport: b.t,
      instanceId: INSTANCE,
      stopped: () => false,
    });
    const apply = b.t.apply.bind(b.t);
    const recover = b.t.recover.bind(b.t);
    let first = true;
    b.t.apply = async (op) => {
      if (op.kind === "marker_create" && first) {
        first = false;
        b.t.faults.loseNextResponse = 1;
      }
      return apply(op);
    };
    b.t.recover = async () => ({ state: "unknown" }) as never;
    const r = await boot.bind({ installationId: "i", resourceId: R, section: "Work" });
    expect(r).toMatchObject({ state: "unknown_outcome", step: "marker" });
    b.t.apply = apply;
    b.t.recover = recover;
    const id = (r as { bindingId: string }).bindingId;
    const marker = b.reminders().find((x) => x.linkUrl === markerUrl(INSTANCE, R)) as AppleItem;
    shows("bootstrap.marker.unknown", id);
    return { id, marker };
  }

  it("bootstrap.marker.unknown: bind --retry-marker <b> refuses with the marker ids; bind --resolve-marker <b> <id> → bootstrap finished, pending_dry_run", async () => {
    const { id, marker } = await markerUnknown();
    const retry = await lfcpBridge("bind", "--retry-marker", id);
    expect(retry.code).toBe(EXIT.NEEDS_PERSON);
    expect(retry.err).toContain("marker_exists");
    expect(retry.err).toContain(marker.ref.id);
    const done = await lfcpBridge("bind", "--resolve-marker", id, marker.ref.id);
    expect(done.code).toBe(EXIT.OK);
    expect(bindingState(id)).toBe("pending_dry_run");
    // The activation is not available here: the app's support socket does not take the 0.5
    // dry-run and approve, so the binding stays pending_dry_run (the runbook says so).
    for (const cmd of ["dry-run", "approve"])
      expect((await lfcpBridge(cmd, id)).code).toBe(EXIT.USAGE);
    expect(bindingState(id)).toBe("pending_dry_run");
    expect((await lfcpBridge("status")).out).toContain(`${id}  pending_dry_run  "LFCP · Work"`);
  });

  it("bootstrap.marker.unknown: bind --resolve-marker <b> none, once the marker is deleted, writes it again", async () => {
    const { id, marker } = await markerUnknown();
    expect((await lfcpBridge("bind", "--resolve-marker", id, "none")).err).toContain(
      "marker_exists",
    );
    b.person.delete(marker.ref);
    const done = await lfcpBridge("bind", "--resolve-marker", id, "none");
    expect(done.code).toBe(EXIT.OK);
    expect(bindingState(id)).toBe("pending_dry_run");
    expect(b.reminders().filter((x) => x.linkUrl === marker.linkUrl)).toHaveLength(1);
  });

  it("bind decisions: the 0.5 syntax (--binding <b>) is still accepted; binding a section is not a support command", async () => {
    b = await bridge();
    inSection("bootstrap.list.unknown");
    const boot = new Bootstrap({
      db: b.db,
      journal: new Journal(b.db),
      transport: b.t,
      instanceId: INSTANCE,
      stopped: () => false,
    });
    b.t.faults.loseNextResponse = 1;
    const id = (
      (await boot.bind({ installationId: "i", resourceId: "lfcp1:work", section: "Work" })) as {
        bindingId: string;
      }
    ).bindingId;
    const made = [...b.store.lists.values()].find((l) => l.title === "LFCP · Work");
    const done = await lfcpBridge("bind", "--binding", id, "--resolve-list", made?.id as string);
    expect(done.code).toBe(EXIT.OK);
    for (const argv of [
      ["bind", "Work"],
      ["bind", "--binding", id],
      ["bind", "--retry-marker"],
    ])
      expect((await lfcpBridge(...argv)).code).toBe(EXIT.USAGE);
  });

  it("ownership_lost: doctor names it, no other bridge → Remove from Reminders → the old binding is removed", async () => {
    b = await bridge();
    inSection("ownership_lost");
    const marker = ownMarker();
    const guard = new OwnershipGuard(b.db, new Holds(b.db), new Journal(b.db), b.t, INSTANCE);
    expect((await guard.check("b", resource())).state).toBe("ok");
    b.person.delete(marker.ref);
    expect((await guard.check("b", resource())).state).toBe("lost");
    shows("ownership_lost");
    const doctor = await lfcpBridge("doctor");
    expect(doctor.code).toBe(EXIT.NEEDS_PERSON);
    expect(doctor.out).toContain("fail  binding b: this bridge's marker is gone (ownership_lost)");
    // B16: no other bridge marks the section.
    expect(doctor.out).not.toContain("another bridge");
    // Remove is the plugin's, never support.sock's.
    expect((await lfcpBridge("unbind", "b")).code).toBe(EXIT.USAGE);
    expect(bindingState("b")).toBe("active");
    const removed = await removeFromReminders("b");
    expect(removed.retired).toBe(false); // the marker is gone: nothing to retire
    expect(bindingState("b")).toBe("removed");
    expect((await lfcpBridge("status")).out).not.toContain("b  active");
    // On again (B17): the plugin's Turn on makes a new binding, active, on a new list that takes
    // the free name (the old list is left as it is).
    const fresh = await turnOnAgain();
    expect(fresh.state).toBe("active");
    expect(fresh.id).not.toBe("b");
    expect(fresh.target_title).toBe("LFCP · Inbox 2");
    expect(bindingState("b")).toBe("removed");
  });

  it("foreign_bridge: doctor names the other instance; the person deletes its marker; the next check lifts the hold", async () => {
    b = await bridge();
    inSection("foreign_bridge");
    ownMarker();
    const foreign = b.person.create(b.list.id, "LFCP bridge · не удалять", {
      url: markerUrl(OTHER, resource()),
      completed: true,
    });
    const guard = new OwnershipGuard(b.db, new Holds(b.db), new Journal(b.db), b.t, INSTANCE);
    expect((await guard.check("b", resource())).state).toBe("foreign");
    expect(holdsOf("b")).toEqual(["foreign_bridge"]);
    shows("foreign_bridge");
    const doctor = await lfcpBridge("doctor");
    expect(doctor.out).toContain(`fail  binding b: another bridge marks this section (${OTHER})`);
    b.person.delete(foreign.ref);
    // doctor is read-only: with the marker gone the persisted hold is still there.
    const before = (await lfcpBridge("doctor")).out;
    expect(before).not.toContain("another bridge");
    expect(before).toContain("holds: foreign_bridge");
    // The next pass's ownership check (0.5 code) lifts it.
    expect((await guard.check("b", resource())).state).toBe("ok");
    expect(holdsOf("b")).toEqual([]);
    const after = (await lfcpBridge("doctor")).out;
    expect(after).not.toContain("another bridge");
    expect(after).not.toContain("holds: foreign_bridge");
  });

  /** A migration of section Home from installation i, as the ports leave it (catching up, not live). */
  async function startMigration(o: { live: boolean; revoked?: () => boolean }) {
    b = await bridge();
    inSection("migration");
    ports = {
      pair: async () => ({ id: "i2", dir: "/new", principal: "p2", root: "r", label: "Mac" }),
      catchUp: async (_i, rs) =>
        rs.map((r) => ({ resourceId: r, live: o.live, connectedAt: new Date().toISOString() })),
      closeOld: async () => {},
      revocationStatus: async () => (o.revoked?.() ? "revocation-proven" : "active"),
    };
    const started = await new Migrations({
      db: b.db,
      journal: new Journal(b.db),
      ports,
    }).add("i", ["Home"]);
    expect(started.state).toBe("started");
    // E-043: the binding is held (migration) until the new installation is the owner.
    if (!o.live) shows("migration");
    return (started as { migration: { id: string } }).migration.id;
  }

  it("migration (catching_up): migrate status → migrate resume / migrate abort <id>; the migration ends aborted", async () => {
    const id = await startMigration({ live: false });
    expect((await lfcpBridge("migrate", "status")).out).toMatch(
      new RegExp(`^${id} {2}catching_up {2}i -> i2`),
    );
    const resumed = await lfcpBridge("migrate", "resume", id);
    expect(resumed.code).toBe(EXIT.OK);
    expect(resumed.out).toContain(`lfcp-bridge migrate resume ${id}`);
    const aborted = await lfcpBridge("migrate", "abort", id);
    expect(aborted.code).toBe(EXIT.NEEDS_PERSON);
    expect(aborted.out).toMatch(new RegExp(`^${id} {2}aborted`));
    expect((await lfcpBridge("migrate", "status")).out).toMatch(new RegExp(`^${id} {2}aborted`));
  });

  it("migration (catching_up): migrate resume and migrate abort without an id take the only unfinished migration", async () => {
    const id = await startMigration({ live: false });
    const resumed = await lfcpBridge("migrate", "resume");
    expect(resumed.code).toBe(EXIT.OK);
    expect(resumed.out).toContain(`lfcp-bridge migrate resume ${id}`);
    const aborted = await lfcpBridge("migrate", "abort");
    expect(aborted.code).toBe(EXIT.NEEDS_PERSON);
    expect(aborted.out).toMatch(new RegExp(`^${id} {2}aborted`));
    // Nothing unfinished any more.
    const none = await lfcpBridge("migrate", "abort");
    expect(none.code).toBe(EXIT.NOT_FOUND);
    expect(none.err).toContain("migrate abort: no migration under way");
  });

  it("migration (awaiting_revocation): abort is refused; revoke the old device in the plugin, then migrate resume <id> finishes", async () => {
    let revoked = false;
    const id = await startMigration({ live: true, revoked: () => revoked });
    const waiting = await lfcpBridge("migrate", "resume", id);
    expect(waiting.out).toContain(`revoke the old device (installation i) in the plugin`);
    expect((await lfcpBridge("migrate", "status")).out).toMatch(
      new RegExp(`^${id} {2}awaiting_revocation `),
    );
    const refused = await lfcpBridge("migrate", "abort", id);
    expect(refused.code).toBe(EXIT.NEEDS_PERSON);
    expect(refused.err).toContain("after switching only forward");
    // Not revoked yet: resume keeps the phase and asks again.
    expect((await lfcpBridge("migrate", "resume", id)).out).toContain("revoke the old device");
    revoked = true; // the plugin's revocation of the old device
    const done = await lfcpBridge("migrate", "resume", id);
    expect(done.code).toBe(EXIT.OK);
    expect(done.out).toMatch(new RegExp(`^${id} {2}done `));
    expect((await lfcpBridge("migrate", "abort", id)).err).toContain(`migration ${id} is done`);
  });

  it("list_missing: doctor names the gone list → Remove from Reminders → the old binding is removed; on again: a new binding and list", async () => {
    b = await bridge();
    inSection("list_missing");
    const old = b.list.id;
    b.person.deleteList(old as ListRef);
    // E-043: the bridge raises list_missing when it finds the list gone.
    new Attention(b.db).raise("b", "list_missing");
    shows("list_missing");
    const doctor = await lfcpBridge("doctor");
    expect(doctor.code).toBe(EXIT.NEEDS_PERSON);
    expect(doctor.out).toContain(`fail  binding b: its list "`);
    expect(doctor.out).toContain("is gone");
    expect((await lfcpBridge("unbind", "b")).code).toBe(EXIT.USAGE);
    expect(bindingState("b")).toBe("active");
    await removeFromReminders("b");
    expect(bindingState("b")).toBe("removed");
    // On again (B17): the plugin's Turn on makes a new binding, active, on a new list.
    const fresh = await turnOnAgain();
    expect(fresh.state).toBe("active");
    expect(fresh.id).not.toBe("b");
    expect(fresh.target_ref).not.toBe(old);
    expect((await lfcpBridge("doctor")).out).not.toContain("is gone");
  });

  it("helper_unavailable: the restart budget spent → doctor → resume --binding <b> --accept helper_unavailable; the supervisor starts the helper again and the blocked write goes", async () => {
    b = await bridge();
    inSection("helper_unavailable (after three failed Try again)");
    const task = await b.task("Buy milk");
    await b.sync();
    // The helper as the supervisor sees it (machine.ts wires the same pieces).
    let helperUp = true;
    const helper = () => ({
      pid: undefined,
      ping: async () => {
        if (!helperUp) throw new Error("no answer");
      },
      close: async () => {},
      onExit: () => () => {},
    });
    const supervisor = new HelperSupervisor({
      pidFile: join(runtime().paths.home, "helper.pid"),
      start: async () => {
        if (!helperUp) throw new Error("the helper does not start");
        return helper();
      },
      maxRestarts: 1,
      backoffBaseMs: 0,
      sleep: async () => {},
      pingEveryMs: 3_600_000,
      onUnavailable: (reason) => {
        new Holds(b.db).set("b", "helper_unavailable", { reason });
        b.t.setStatus({ state: "unavailable", reason: "helper_crashed" });
      },
    });
    let p: BridgeProcess | undefined;
    const reconnector = helperReconnector({
      supervisor,
      reopen: async () => b.t.setStatus({ state: "ok" }),
      after: async () => p?.passAll(),
    });
    let resumes = 0;
    p = await runningHost({
      onHoldsLifted: (reasons) => {
        if (reasons.has("helper_unavailable")) {
          resumes++;
          void reconnector.resume();
        }
      },
    });
    await supervisor.start();
    await lfcpBridge("status"); // the run process is up
    // The helper dies and does not come back: the budget is spent.
    helperUp = false;
    await supervisor.pingNow();
    expect(supervisor.state).toBe("unavailable");
    expect(holdsOf("b")).toEqual(["helper_unavailable"]);
    // E-043: the third failed [Try again] within 24 hours raises needs-attention with this code.
    new Attention(b.db).raise("b", "helper_unavailable");
    shows("helper_unavailable");
    await b.edit(setTitle(b.now(task.id), "Buy bread"));
    p.schedule("b");
    await new Promise((r) => setTimeout(r, 50));
    await p.idle();
    expect(reminders().map((r) => r.title)).toEqual(["Buy milk"]);
    expect((await lfcpBridge("doctor")).out).toContain("fail  reminders access");
    // The person fixed what kept it down (or it was transient), then:
    helperUp = true;
    const r = await lfcpBridge("resume", "--binding", "b", "--accept", "helper_unavailable");
    expect(r.code).toBe(EXIT.OK);
    expect(r.out).toContain("hold helper_unavailable lifted and accepted on b");
    // With no hold left the command is a no-op: it prints so and exits 0.
    const again = await lfcpBridge("resume", "--binding", "b", "--accept", "helper_unavailable");
    expect([again.code, again.out]).toEqual([EXIT.OK, "no hold helper_unavailable on b"]);
    // Nobody asks for a pass: the run process sees the lifted hold, the supervisor starts the
    // helper with a fresh budget, the transport answers again and the rename is written.
    await waitFor("the rename written", () => reminders()[0]?.title === "Buy bread");
    expect(resumes).toBe(1);
    expect(supervisor.state).toBe("running");
    expect(holdsOf("b")).toEqual([]);
    await supervisor.stop();
  });

  it("safe_mode: doctor → fix the cause → safe-mode reset; the write it blocked goes by itself at the next pass", async () => {
    b = await bridge();
    inSection("safe_mode");
    const task = await b.task("Buy milk");
    await b.sync();
    // Safe Mode, as two crashed runs within 10 minutes leave it (executor/safe-mode.ts).
    b.db.prepare("INSERT INTO meta (key, value) VALUES ('safe_mode', ?)").run(
      JSON.stringify({
        since: new Date().toISOString(),
        reason: "two crashed runs",
        // E-047: the one automatic try is spent, so needs-attention shows safe_mode.
        autoTried: new Date().toISOString(),
      }),
    );
    // The cause: no server. (Only a flag: nothing it changes wakes a pass by itself.)
    server.up = false;
    const p = await runningHost();
    expect(new Runs(b.db).safeMode()).toBeDefined();
    shows("safe_mode");
    // An edit in LFCP and its pass: Safe Mode lets no effect run.
    await b.edit(setTitle(b.now(task.id), "Buy bread"));
    p.schedule("b");
    await new Promise((r) => setTimeout(r, 50));
    await p.idle();
    expect(reminders().map((r) => r.title)).toEqual(["Buy milk"]);
    const doctor = await lfcpBridge("doctor");
    expect(doctor.out).toContain("fail  server");
    const refused = await lfcpBridge("safe-mode", "reset");
    expect(refused.code).toBe(EXIT.NEEDS_PERSON);
    expect(refused.err).toContain("safe-mode reset refused: server");
    expect(new Runs(b.db).safeMode()).toBeDefined();
    await new Promise((r) => setTimeout(r, 60));
    expect(reminders().map((r) => r.title)).toEqual(["Buy milk"]);
    // The network comes back.
    server.up = true;
    const reset = await lfcpBridge("safe-mode", "reset");
    expect(reset).toMatchObject({ code: EXIT.OK, out: "Safe Mode off: the next pass runs" });
    expect(new Runs(b.db).safeMode()).toBeUndefined();
    // Nobody asks for a pass: the run process sees the control change and writes the rename.
    await waitFor("the rename written", () => reminders()[0]?.title === "Buy bread");
  });

  it("unknown_outcome: quarantine redo <intent> writes the change again with a new operation key", async () => {
    b = await bridge();
    inSection("unknown_outcome (update, completion, restore_url)");
    const task = await b.task("Buy milk");
    await b.sync();
    b.t.faults.loseNextResponse = 1;
    await b.edit(setTitle(b.now(task.id), "Buy bread"));
    const s = await b.sync();
    await b.e.settle("b");
    const intent = (s.prepared[0] as { id: string }).id;
    shows("unknown_outcome");
    const redo = await lfcpBridge("quarantine", "redo", intent);
    expect(redo.code).toBe(EXIT.OK);
    expect(openConflicts()).toBe(0);
    expect((await lfcpBridge("quarantine", "list")).out).toBe("nothing in quarantine");
    await b.sync();
    expect(reminders().map((r) => r.title)).toEqual(["Buy bread"]);
  });

  it("unknown_outcome (create): several reminders carry the link → accept is refused; quarantine link <reminder> <intent> picks one", async () => {
    b = await bridge();
    inSection("unknown_outcome (create)");
    b.t.faults.loseNextResponse = 1;
    const task = await b.task("Call Bob");
    const s = await b.sync();
    await b.e.settle("b");
    const intent = (s.prepared[0] as { id: string }).id;
    const made = b.reminders().filter((x) => x.title === "Call Bob");
    expect(made).toHaveLength(1);
    const copy = b.person.create(b.list.id, "Call Bob (copy)", { url: made[0]?.linkUrl as string });
    shows("unknown_outcome");
    expect((await lfcpBridge("links")).code).toBe(EXIT.OK);
    const refused = await lfcpBridge("quarantine", "accept", intent);
    expect(refused.code).toBe(EXIT.NEEDS_PERSON);
    expect(refused.err).toContain("several reminders carry this Task's link");
    expect(refused.err).toContain(`lfcp-bridge quarantine link <reminder> ${intent}`);
    const linked = await lfcpBridge("quarantine", "link", made[0]?.ref.id as string, intent);
    expect(linked.code).toBe(EXIT.OK);
    await b.sync();
    expect(b.link(task.id)?.state).toBe("linked");
    expect(copy.ref.id).not.toBe(made[0]?.ref.id);
  });

  it("ambiguous_match: quarantine ignore <reminder> <link> leaves the other reminder linked", async () => {
    b = await bridge();
    inSection("ambiguous_match, shared_item");
    const task = await b.task("Buy milk");
    await b.sync();
    const original = reminders()[0] as AppleItem;
    const copy = b.person.create(b.list.id, "Buy milk (copy)", { url: original.linkUrl as string });
    await b.sync();
    expect(b.link(task.id)?.state).toBe("quarantine");
    shows("ambiguous_match");
    const ignored = await lfcpBridge("quarantine", "ignore", copy.ref.id, task.id);
    expect(ignored.code).toBe(EXIT.OK);
    expect((await lfcpBridge("quarantine", "list")).out).toBe("nothing in quarantine");
    expect(b.link(task.id)?.state).toBe("linked");
  });

  it("every command is journaled with the author support CLI", async () => {
    b = await bridge();
    inSection("start");
    await lfcpBridge("status");
    await lfcpBridge("links");
    const entries = (
      b.db
        .prepare("SELECT params_json FROM journal WHERE key = 'support.command' ORDER BY id")
        .all() as { params_json: string }[]
    ).map((r) => JSON.parse(r.params_json));
    expect(entries).toEqual([
      { command: "status", exit: EXIT.OK, author: "support CLI" },
      { command: "links", exit: EXIT.OK, author: "support CLI" },
    ]);
  });

  // E-061: docs/support/runbook.md is the runbook of this matrix. Each `lfcp-bridge …` line in the
  // code blocks of a section, with <placeholders> for ids, must have gone through support.sock in
  // that section's state above (a usage error does not count): the commands that start every case
  // (before the first `##`) may have run anywhere. A command nothing runs there fails here.
  it("every command of the support runbook was executed through support.sock in its section", () => {
    const doc = readFileSync(
      fileURLToPath(new URL("../../../docs/support/runbook.md", import.meta.url)),
      "utf8",
    );
    const parts = doc.split(/^## /m);
    const sections = [
      { name: "start", body: parts[0] ?? "" },
      ...parts.slice(1).map((p) => ({
        name: (p.split("\n")[0] ?? "").replace(/`/g, ""),
        body: p,
      })),
    ];
    const unrun: string[] = [];
    let total = 0;
    for (const { name, body } of sections) {
      const lines = [...body.matchAll(/```sh\n([\s\S]*?)```/g)]
        .flatMap((m) => (m[1] ?? "").split("\n"))
        .map((l) => l.trim())
        .filter((l) => l.startsWith("lfcp-bridge "));
      for (const l of lines) {
        total++;
        const re = new RegExp(
          `^${l
            .slice("lfcp-bridge ".length)
            .split(/\s+/)
            .map((t) => (/^<.+>$/.test(t) ? "\\S+" : t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
            .join(" ")}$`,
        );
        const ran = executed.some(
          (e) =>
            (name === "start" || name === "How the commands run" || e.section === name) &&
            re.test(e.command),
        );
        if (!ran) unrun.push(`${name}: ${l}`);
      }
    }
    expect(total).toBeGreaterThanOrEqual(20);
    expect(unrun).toEqual([]);
  });
});
