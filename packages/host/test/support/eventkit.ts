// L3 (T§2): the bridge of ./bridge.ts on the real EventKit store — the helper app launched the way
// the bridge launches it (open + FIFOs, its own responsible process), backend eventkit, its write
// gate in verification mode: it writes only to "LFCP Verify · " lists. The binding's list is a new
// one of these; the person (scripts/l3/person) completes, reopens and deletes reminders in it as
// someone in Reminders would. Both apps need Reminders access: scripts/l3/tcc-grant.sh on a CI
// runner, a person's "Allow" on a Mac.
//
// Set by the L3 job (.github/workflows/l3.yml): L3_HELPER_APP and L3_PERSON_APP (the two apps),
// L3_HELPER_NO_TCC_APP (a copy of the helper without Reminders access, scripts/l3/no-tcc-helper.sh),
// REQUIRE_L3=1 (a missing setup fails instead of skipping: an L3 id is never skipped, T§4).

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AppleItem, ListRef } from "@openlfcp/bridge-reminders";
import { MemoryKV } from "@openlfcp/bridge-reminders/transport";
import {
  EventKitTransport,
  HelperProcess,
  type WriteMode,
} from "@openlfcp/bridge-transport-eventkit";
import { type FaultShot, loseNextWriteAnswer } from "../../src/fault.js";
import type { Journal } from "../../src/index.js";
import type { BridgeRig } from "./bridge.js";

const run = promisify(execFile);
const PREFIX = "LFCP Verify · ";
const HELPER = process.env.L3_HELPER_APP;
const PERSON = process.env.L3_PERSON_APP;
const NO_TCC = process.env.L3_HELPER_NO_TCC_APP;

/** Why the L3 tests do not run here (undefined: they do). With REQUIRE_L3=1 a reason is an error. */
export function l3Skip(): string | undefined {
  const why =
    process.platform !== "darwin"
      ? "not macOS"
      : HELPER === undefined || PERSON === undefined
        ? "L3_HELPER_APP and L3_PERSON_APP are not set"
        : undefined;
  if (why !== undefined && process.env.REQUIRE_L3 === "1") throw new Error(`L3 required: ${why}`);
  return why;
}

/**
 * One command of the person app, through LaunchServices; its JSON answer. The person app is a
 * separate process, so an item the helper just wrote can be unknown to its store for a moment:
 * "no reminder" / "no LFCP … list" answers are asked again for a few seconds.
 */
export async function person(...args: string[]): Promise<Record<string, unknown>> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await personOnce(...args);
    } catch (e) {
      if (attempt >= 5 || !/"error":"no (reminder|LFCP)/.test(String(e))) throw e;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

async function personOnce(...args: string[]): Promise<Record<string, unknown>> {
  const dir = mkdtempSync(join(tmpdir(), "lfcp-l3-person-"));
  try {
    const out = join(dir, "out.json");
    const err = join(dir, "err.txt");
    // LaunchServices sometimes loses the app before `open -W` can wait on it (kevent: No such
    // process); the command never ran then, so launching again is safe.
    for (let attempt = 1; ; attempt++) {
      try {
        await run(
          "open",
          [
            "-n",
            "-W",
            "-g",
            "-a",
            PERSON as string,
            "--stdout",
            out,
            "--stderr",
            err,
            "--args",
            ...args,
          ],
          { timeout: 60_000 },
        );
        break;
      } catch (e) {
        if (attempt >= 3 || !String(e).includes("Unable to block on applications")) throw e;
      }
    }
    const line = readFileSync(out, "utf8").trim().split("\n").pop() ?? "";
    const r = (line === "" ? {} : JSON.parse(line)) as Record<string, unknown>;
    if (r.ok !== true)
      throw new Error(`person ${args.join(" ")}: ${line || readFileSync(err, "utf8")}`);
    return r;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Cleanup: a list that is already gone (or not yet visible to the person app) is not an error. */
async function deleteListIfThere(id: string): Promise<void> {
  try {
    await person("delete-list", id);
  } catch (e) {
    if (!String(e).includes('"error":"no LFCP')) throw e;
  }
}

export type PersonEdit = "title" | "notes" | "priority" | "due" | "time" | "alarm" | "recur";

export interface EventKitRig extends BridgeRig {
  /** Someone in Reminders, on a reminder of the list (by its id). */
  readonly person: {
    complete(id: string): Promise<void>;
    reopen(id: string): Promise<void>;
    delete(id: string): Promise<void>;
    /**
     * Edits as in the Reminders card: title, notes, priority (0-9), due (a date; the time of day
     * stays), time ("HH:MM" on the due), alarm (seconds before), recur ("daily" | "none").
     */
    edit(id: string, set: Partial<Record<PersonEdit, string | number>>): Promise<void>;
    /** What the card holds that the helper's read does not show: the note text, as stored. */
    show(id: string): Promise<{
      /** The list it is in, and its title. */
      list: string;
      title: string;
      notes: string;
      priority: number;
      completed: boolean;
      alarms: number[];
      /** The local date of completion, or null. */
      completionDate: string | null;
    }>;
    /** Drags the reminder to another list (a `newList`): its id there. */
    move(id: string, list: string): Promise<string>;
    /** A new "LFCP Verify · " list besides the binding's, deleted with the rig: its id. */
    newList(title: string): Promise<string>;
    /** A new reminder in the binding's list, with a due date if given: its id. */
    create(title: string, due?: string): Promise<string>;
  };
  /**
   * The host's restart (verification step 20) or the supervisor's replacement of a killed helper:
   * the helper is closed and launched again, the transport reopened on the same state and scope.
   */
  restart(): Promise<void>;
  /**
   * Verification step 22: the next write `applies` accepts is saved by the real helper, its answer
   * dropped and the helper killed (src/fault.ts). Follow with `restart()`.
   */
  armLoseNextWriteAnswer(o: {
    applies: (op: string, body: Record<string, unknown>) => boolean;
    journal: Journal;
  }): void;
  /** The list's reminders, as the helper reads them now. */
  items(): Promise<readonly AppleItem[]>;
  /** The reminders of another list (e.g. one the person moved reminders to), as the helper reads them now. */
  itemsOf(list: string): Promise<readonly AppleItem[]>;
  /** Waits until the helper reads what `ok` expects (another process's save reaches it a little later). */
  until(ok: (items: readonly AppleItem[]) => boolean, what: string): Promise<readonly AppleItem[]>;
}

/** The helper launched as the bridge launches it, in write mode `writes`, on the lists `prefix`…. */
async function openHelper(writes: WriteMode, prefix: string): Promise<EventKitTransport> {
  const transport = new EventKitTransport({
    appPath: HELPER as string,
    launch: "open",
    backend: "eventkit",
    writes,
  });
  const status = await transport.open({
    installationKey: "l3",
    state: new MemoryKV(),
    scope: { listTitlePrefixes: [prefix], listIds: [] },
  });
  if (status.state !== "ok") {
    await transport.close();
    throw new Error(`EventKit transport: ${JSON.stringify(status)}`);
  }
  return transport;
}

/**
 * The helper copy without Reminders access, launched as the bridge launches it (E-034.3: Remove
 * without TCC). Its status is needs_human (tcc_not_determined or tcc_denied); it is open all the
 * same, as the bridge's helper is when the person withdrew the access. Throws with REQUIRE_L3=1 when the copy is not set.
 */
export async function noTccHelper(): Promise<EventKitTransport> {
  if (NO_TCC === undefined) throw new Error("L3 required: L3_HELPER_NO_TCC_APP is not set");
  const transport = new EventKitTransport({
    appPath: NO_TCC,
    launch: "open",
    backend: "eventkit",
    writes: "verification",
  });
  const status = await transport.open({
    installationKey: "l3-no-tcc",
    state: new MemoryKV(),
    scope: { listTitlePrefixes: [PREFIX], listIds: [] },
  });
  // The copy must have run and answered without Reminders access: a helper that did not start
  // (`unavailable`) is not the precondition this test is about.
  if (
    status.state !== "needs_human" ||
    (status.reason !== "tcc_not_determined" && status.reason !== "tcc_denied")
  ) {
    await transport.close();
    throw new Error(`the helper copy without TCC: ${JSON.stringify(status)}`);
  }
  return transport;
}

const stampNow = () => new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

/** Waits until `read` gives what `ok` expects (another process's save reaches it a little later). */
async function until<T>(read: () => Promise<T>, ok: (v: T) => boolean, what: string): Promise<T> {
  const end = Date.now() + 30_000;
  for (;;) {
    const now = await read();
    if (ok(now)) return now;
    if (Date.now() > end)
      throw new Error(`EventKit did not show ${what} in 30 s: ${JSON.stringify(now)}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

export interface EventKitAccount extends BridgeRig {
  /** The title of the section to bind: "LFCP · <section>" is the taken `list`. */
  readonly section: string;
  readonly transport: EventKitTransport;
  /** The reminders of a list, once the helper reads what `ok` expects. */
  until(
    list: string,
    ok: (items: readonly AppleItem[]) => boolean,
    what: string,
  ): Promise<readonly AppleItem[]>;
}

/**
 * The account of a binding being turned on (A§6.1, L3): the helper in bootstrap mode on the
 * "LFCP · " lists, and a list "LFCP · L3 <title> <time>" already there, so the name the preview
 * takes first is taken. Closing it deletes every list of that title (the person app deletes
 * "LFCP · L3 " lists).
 */
export async function eventKitAccount(title: string): Promise<EventKitAccount> {
  const transport = await openHelper("bootstrap", "LFCP · ");
  const section = `L3 ${title} ${stampNow()}`;
  const list = await transport.createList({ opKey: randomUUID(), title: `LFCP · ${section}` });
  return {
    id: transport.id,
    transport,
    list,
    section,
    until: (id, ok, what) =>
      until(async () => (await transport.snapshot(id as ListRef)).items, ok, what),
    async close() {
      try {
        const { lists } = await transport.lists();
        for (const l of lists) if (l.title.startsWith(list.title)) await deleteListIfThere(l.id);
      } finally {
        await transport.close();
      }
    },
  };
}

/** A new "LFCP Verify · <title> <time>" list and the transport to it, open. */
export async function eventKitRig(title: string): Promise<EventKitRig> {
  const fault: {
    shot: FaultShot;
    applies: (op: string, body: Record<string, unknown>) => boolean;
    journal?: Journal;
  } = { shot: { armed: false }, applies: () => false };
  const transport = new EventKitTransport({
    appPath: HELPER as string,
    launch: "open",
    backend: "eventkit",
    writes: "verification",
    // The fault wraps every link; it fires only once armed (armLoseNextWriteAnswer).
    link: async () =>
      loseNextWriteAnswer(
        await HelperProcess.start({
          appPath: HELPER as string,
          launch: "open",
          backend: "eventkit",
        }),
        {
          shot: fault.shot,
          applies: (op, body) => fault.applies(op, body),
          journal: {
            append: (...a: Parameters<Journal["append"]>) => fault.journal?.append(...a),
          } as unknown as Journal,
        },
      ),
  });
  const ctx = {
    installationKey: "l3",
    state: new MemoryKV(),
    scope: { listTitlePrefixes: [PREFIX], listIds: [] as ListRef[] },
  };
  const status = await transport.open(ctx);
  if (status.state !== "ok") {
    await transport.close();
    throw new Error(`EventKit transport: ${JSON.stringify(status)}`);
  }
  const list = await transport.createList({
    opKey: randomUUID(),
    title: `${PREFIX}${title} ${stampNow()}`,
  });
  ctx.scope = { listTitlePrefixes: [PREFIX], listIds: [list.id] };
  transport.setWriteScope(ctx.scope);
  const items = async () => (await transport.snapshot(list.id)).items;
  const extra: string[] = [];
  return {
    id: transport.id,
    transport,
    list,
    // Its writes are not verified on a runner: the binding is a verification one (D-010 §7.6).
    verification: true,
    person: {
      complete: async (id) => void (await person("complete", id)),
      reopen: async (id) => void (await person("reopen", id)),
      delete: async (id) => void (await person("delete", id)),
      edit: async (id, set) =>
        void (await person("edit", id, ...Object.entries(set).map(([k, v]) => `${k}=${v}`))),
      show: async (id) => {
        const r = await person("show", id);
        return {
          list: String(r.list),
          title: String(r.title),
          notes: String(r.notes),
          priority: Number(r.priority),
          completed: r.completed === true,
          alarms: r.alarms as number[],
          completionDate: r.completionDate === null ? null : String(r.completionDate),
        };
      },
      move: async (id, to) => String((await person("move", id, to)).id),
      newList: async (title) => {
        const id = String((await person("create-list", `${PREFIX}${title} ${stampNow()}`)).id);
        extra.push(id);
        return id;
      },
      create: async (title, due) =>
        (await person("create", list.id, title, ...(due === undefined ? [] : [due]))).id as string,
    },
    items,
    itemsOf: async (id) => (await transport.snapshot(id as ListRef)).items,
    until: (ok, what) => until(items, ok, what),
    async restart() {
      await transport.close();
      const reopened = await transport.open(ctx);
      if (reopened.state !== "ok") throw new Error(`reopen: ${JSON.stringify(reopened)}`);
    },
    armLoseNextWriteAnswer(o) {
      fault.applies = o.applies;
      fault.journal = o.journal;
      fault.shot.armed = true;
    },
    async close() {
      try {
        await deleteListIfThere(list.id);
        for (const id of extra) await deleteListIfThere(id);
      } finally {
        await transport.close();
      }
    },
  };
}
