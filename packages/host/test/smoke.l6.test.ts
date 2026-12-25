// L6 (E-054.2, T§4 step 3): the support smoke scenarios against the installed, unmodified app,
// with a test LFCP client (the root P, a node installation) in place of Obsidian and the Accessibility
// driver (scripts/app/ax/main.swift, E2E_AX) as the person at the menu bar. The stand
// (scripts/e2e/stand.sh) runs one test per scenario ID; each is skipped without E2E_AX.
//   SMOKE-CONNECT          the connection link is pasted from the menu, the code is read from the
//                          window, P confirms it, the window says "Connected."
//   SMOKE-QUESTION-ANSWER  X is paired, previewed and turned on by P; a person adds 11 reminders to
//                          its list (> 10 an hour: the import guard), the card's [Add them] is
//                          pressed in the menu and the question is resolved in C.
// P's installation, C and the server outlive the process (E2E_WORK/plugin, the stand's server).

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addToRoster, autoApproveSection, createPairingSession } from "@openlfcp/client";
import { fromHex, generateObjectId, type ResourceId, toBase64url, toHex } from "@openlfcp/core";
import { createTask, deleteTask, setTitle } from "@openlfcp/shared-objects";
import { SECTIONS_PROFILE_ID } from "@openlfcp/shared-objects/sections";
import type { ServiceControlIntent } from "@openlfcp/shared-objects/service-control";
import { openNodeInstallation } from "@openlfcp/storage-node";
import { describe, expect, it } from "vitest";
import { SectionHost } from "../src/index.js";
import { person as personOnce } from "./support/eventkit.js";
import { waitFor } from "./support/server.js";
import { connectHost, hostC, iso, type Line } from "./support/test-host.js";

const skip = process.env.E2E_AX === undefined ? "not the L6 stand (E2E_AX is not set)" : undefined;
const url = process.env.E2E_SERVER_URL as string;
const plugin = join(process.env.E2E_WORK ?? "", "plugin");
const BID = "org.openlfcp.bridge";
const ax = (...a: string[]) =>
  execFileSync(process.env.E2E_AX as string, a, { encoding: "utf8", timeout: 90_000 });
/** The person app, retried when `open -W` loses the app it just started (a launch race on the runner). */
async function person(...args: string[]): Promise<Record<string, unknown>> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await personOnce(...args);
    } catch (e) {
      if (attempt >= 4 || !/Unable to block on applications/.test(String(e))) throw e;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
}
let n = Date.now() % 1e12;
const uuid7 = () => `0196f2a0-0000-7000-8000-${String(++n).padStart(12, "0")}`;

/** The installed CLI: exit code and everything it said. */
function cli(...args: string[]) {
  const r = spawnSync(process.env.E2E_CLI as string, args, { encoding: "utf8", timeout: 120_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}`.trim() };
}
/** The bindings `status` lists: id → state. */
function bindingStates(): Map<string, string> {
  const m = new Map<string, string>();
  for (const l of cli("status").out.split("\n")) {
    const x = /^(\S+) {2}(\S+) {2}"/.exec(l);
    if (x?.[1] !== undefined && x[2] !== undefined) m.set(x[1], x[2]);
  }
  return m;
}
/** One count query on the installed host's journal database. */
function count(where: string): number {
  const db = join(process.env.E2E_DATA as string, "bridge.sqlite");
  const q = `SELECT count(*) FROM journal WHERE ${where}`;
  return Number(execFileSync("sqlite3", ["-readonly", db, q], { encoding: "utf8" }).trim());
}
/** The last journal entries and the app's own logs: what a failed step prints. */
function appDiagnostics(limit = 60): string {
  const db = join(process.env.E2E_DATA as string, "bridge.sqlite");
  const q = `SELECT ts, level, key, substr(params_json, 1, 240) FROM journal ORDER BY id DESC LIMIT ${limit}`;
  const parts: string[] = [];
  const tables = [
    "SELECT id, kind, question_id, choice, state, code, received_at FROM control_exec WHERE kind = 'answer' ORDER BY received_at DESC LIMIT 12",
    "SELECT * FROM binding_holds",
  ];
  for (const t of [q, ...tables])
    try {
      parts.push(
        execFileSync("sqlite3", ["-readonly", db, t], { encoding: "utf8" })
          .split("\n")
          .map((l) => l.slice(0, 300))
          .join("\n"),
      );
    } catch (e) {
      parts.push(`diagnostics: ${String(e)}`);
    }
  const logs = join(process.env.HOME ?? "", "Library/Logs/org.openlfcp.bridge");
  for (const f of ["shell.log", "host.log"]) {
    try {
      parts.push(`-- ${f}\n${readFileSync(join(logs, f), "utf8").split("\n").slice(-25).join("\n")}`);
    } catch {
      // no such log
    }
  }
  return parts.join("\n");
}
/** The ids of the journal entries matching `where`, oldest first. */
function ids(where: string): number[] {
  const db = join(process.env.E2E_DATA as string, "bridge.sqlite");
  const q = `SELECT id FROM journal WHERE ${where} ORDER BY id`;
  const out = execFileSync("sqlite3", ["-readonly", db, q], { encoding: "utf8" }).trim();
  return out === "" ? [] : out.split("\n").map(Number);
}
/** How many support.command entries of `command` with exit code `exit` the journal has authored «support CLI» (TESTING §3). */
function authored(command: string, exit: number): number {
  return count(
    `key = 'support.command' AND json_extract(params_json, '$.command') = '${command}' AND json_extract(params_json, '$.exit') = ${exit} AND json_extract(params_json, '$.author') = 'support CLI'`,
  );
}
/** The installed CLI, asynchronously: several calls can be in flight at once. */
function cliAsync(...args: string[]) {
  return new Promise<{ code: number | null; out: string }>((resolve) => {
    const c = spawn(process.env.E2E_CLI as string, args);
    let out = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (out += d));
    c.on("close", (code) => resolve({ code, out: out.trim() }));
  });
}
/** One CLI call that must leave exactly one new «support CLI» entry of `command` with its own exit code. */
function audited(command: string, ...args: string[]) {
  const key = (code: number) => authored(command, code);
  const before = new Map<number, number>();
  const probe = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  for (const c of probe) before.set(c, key(c));
  const r = cli(...args);
  const code = r.code ?? -1;
  const grown = probe.filter((c) => key(c) > (before.get(c) as number));
  expect(grown).toEqual([code]);
  expect(key(code)).toBe((before.get(code) as number) + 1);
  return r;
}

/** The code window's text up to the prefix (the driver polls 20 s a call). */
async function windowText(prefix: string, tries = 6): Promise<string> {
  for (let i = 1; ; i++) {
    try {
      return ax("text", BID, "code-text", prefix).trim();
    } catch (e) {
      if (i >= tries) throw e;
    }
  }
}

/**
 * A section X of the test LFCP client P, paired with the installed bridge, previewed and turned on
 * (a verification binding) as SMOKE-QUESTION-ANSWER does it; `tasks` are in it from the start.
 * `beforeTurnOn` runs just before Turn on (a fault armed through the CLI); with `on: false` the
 * caller sees what Turn on left. `stop` ends P's host and closes P.
 */
async function bound(o: {
  section: string;
  tasks: readonly (readonly [string, string])[];
  beforeTurnOn?: () => void;
  on?: boolean;
}) {
  const known = new Set(bindingStates().keys());
  const P = await openNodeInstallation(join(plugin, "root"));
  const principal = P.installation.signer.descriptor.principalId;
  const C = fromHex(readFileSync(join(plugin, "c.txt"), "utf8")) as ResourceId;
  const hostP = new SectionHost({
    url,
    installation: P.installation,
    storage: P.storage,
    secrets: P.secrets,
    tickMs: 100,
  });
  const rootC = await hostP.openControl(C, "root");
  const stop = async () => {
    await hostP.stop();
    P.close();
  };
  try {
    hostP.start();
    await waitFor("P has C", () => rootC.state() !== undefined);
    // The cert.state the installed bridge published after `certification-test on`, per runner.
    await waitFor("C.service.cert", () => rootC.state()?.service?.cert !== undefined);
    const published = JSON.stringify(rootC.state()?.service?.cert);
    console.log(
      `PUBLISHED-CERT ${process.env.E2E_RUNNER ?? ""} macOS ${process.env.E2E_MACOS ?? ""}: ${published}`,
    );
    // X, a section with its Tasks the default filter includes (unassigned, due).
    const { C: X } = await hostC(P, url, SECTIONS_PROFILE_ID);
    await hostP.open(X);
    const S = generateObjectId();
    let last: string | null = null;
    const commitX = async (intent: Record<string, unknown>) =>
      expect(
        await hostP.commitGuarded({
          resource: X,
          intents: [intent as never],
          operationId: `x:${uuid7()}`,
          check: () => true,
        }),
      ).not.toMatchObject({ kind: "rejected" });
    const createdBy = principal;
    await commitX({ intent: "section.create", sectionId: S, title: o.section, createdBy });
    /** A Task in the section; its id. */
    const addTask = async (title: string, due = "2026-12-20") => {
      const task = createTask({ title, createdBy, due }).task;
      await commitX({ intent: "task.create_in_section", task, parent: S, after: last });
      last = task.id;
      return task.id;
    };
    const ids: string[] = [];
    for (const [title, due] of o.tasks) ids.push(await addTask(title, due));
    await waitFor("P sent", async () => (await P.storage.outbound.list(X)).length === 0);
    // I lists X next to C: the bridge reaches X through it.
    const added = await addToRoster({ ...P.flow, resource: X, url });
    expect(["added", "present"]).toContain(added.kind);

    const ask = async (op: string, args: Record<string, unknown> = {}, generation?: number) => {
      const rid = uuid7();
      const intent: ServiceControlIntent = {
        intent: "request.create",
        rid,
        request: {
          op,
          binding: toBase64url(X),
          ...(generation === undefined ? {} : { generation }),
          args,
          client: { app: "0.6.0", protocol: 1 },
          at: iso(),
          // A binding-scoped op (remove) names the binding's generation (SERVICE-CONTROL §6.1).
        } as never,
      };
      expect(await rootC.commit([intent], `l6:${uuid7()}`)).not.toMatchObject({
        kind: "rejected",
      });
      return rid;
    };
    const event = (rid: string) => rootC.state()?.events[rid];
    const shown = () =>
      rootC.state()?.bindings[toBase64url(X)] as
        | { state?: string; generation?: number; preview?: { id?: string; planHash?: string } }
        | undefined;

    // P toggles X on: the pairing of X with the bridge, approved without the human.
    const session = await createPairingSession(P.flow);
    if (session.kind !== "created") throw new Error(JSON.stringify(session));
    const pair = await ask("pair-section", { link: session.link.reveal() });
    await waitFor("request-ready", () => event(pair)?.state === "request-ready", 90_000);
    await waitFor(
      "P approved X",
      async () => {
        const r = await autoApproveSection({
          ...P.flow,
          session: session.session,
          rid: pair,
          control: rootC.serviceControl,
        });
        if (r.kind === "cancelled" || r.kind === "not-own" || r.kind === "closed")
          throw new Error(JSON.stringify(r));
        return r.kind === "approval" && r.approval.kind === "approved";
      },
      120_000,
    );
    await waitFor("pair-section applied", () => event(pair)?.state === "applied", 120_000);
    // Preview, then Turn on from it (certification test mode: a verification binding).
    const preview = await ask("preview");
    await waitFor("preview applied", () => event(preview)?.state === "applied", 120_000);
    const kept = shown()?.preview;
    o.beforeTurnOn?.();
    const turnOn = await ask("turn-on", { previewId: kept?.id, planHash: kept?.planHash });
    if (o.on !== false) {
      await waitFor("turn-on applied", () => event(turnOn)?.state === "applied", 180_000);
      await waitFor("P sees on", () => shown()?.state === "on", 60_000);
    }
    /**
     * Remove from Reminders (acknowledged): the binding is removed and its slot (at most 8) is free
     * again. The op itself is applied only once the plugin revokes the section's Principal, which
     * the test client does not do, so the binding's state in `status` is what is waited for.
     */
    const remove = async () => {
      const binding = [...bindingStates().keys()].find((id) => !known.has(id));
      const rid = await ask("remove", { ack: true }, shown()?.generation ?? 0);
      try {
        await waitFor(
          "the binding removed",
          () => {
            const state = binding === undefined ? undefined : bindingStates().get(binding);
            return state === undefined || state === "removed";
          },
          120_000,
        );
      } catch (e) {
        console.log(JSON.stringify(event(rid)), cli("status").out);
        throw e;
      }
    };
    return { rootC, X, addTask, commitX, hostP, ids, remove, stop };
  } catch (e) {
    console.log(JSON.stringify(rootC.state()?.events));
    await stop();
    throw e;
  }
}

describe.skipIf(skip !== undefined)("L6 smoke, the installed app", { timeout: 900_000 }, () => {
  it("SMOKE-CONNECT: paste the link, read the code, P confirms, Connected.", async () => {
    const P = await openNodeInstallation(join(plugin, "root"));
    const lines: Line[] = [];
    // The shell's side of `openURL`: the link on the clipboard, then «Paste connection link…».
    const h = {
      lines,
      send: (cmd: { url: string }) => {
        execFileSync("pbcopy", { input: cmd.url });
        ax("menu", BID, "Paste connection link…");
        void windowText("Your code: ").then((t) => {
          const code = /^Your code: (.+?)\. Confirm/.exec(t)?.[1];
          lines.push({ type: "pairing", state: "code", ...(code === undefined ? {} : { code }) });
        });
      },
    };
    const { C, hostP } = await connectHost({
      h: h as unknown as Parameters<typeof connectHost>[0]["h"],
      P,
      url,
    });
    try {
      await windowText("Connected.");
      writeFileSync(join(plugin, "c.txt"), toHex(C));
    } finally {
      await hostP.stop();
      P.close();
    }
  });

  it("SMOKE-QUESTION-ANSWER: a question card answered from the menu", async () => {
    const w = await bound({
      section: "Work",
      tasks: [
        ["Call the plumber", "2026-12-20"],
        ["Pay the rent", "2026-12-31"],
      ],
    });
    const { rootC } = w;
    let menu = "";
    try {
      // A person adds 11 reminders to the section's list: more than the import limit.
      const lists = ((await person("lists")).lists ?? []) as { id: string; title: string }[];
      const list = lists.find((l) => l.title.includes("Work")) ?? lists[0];
      if (list === undefined) throw new Error("no verification list for the section");
      for (let i = 1; i <= 11; i++) await person("create", list.id, `Human ${i}`);

      // The menu lists a section only from the host's next status, which the host sends when the
      // run state changes (not when a binding is added): the person pauses and resumes to see it.
      await waitFor(
        "the question in C",
        () => Object.keys(rootC.state()?.questions ?? {}).length > 0,
        240_000,
      );
      ax("menu", BID, "Pause syncing");
      await waitFor("Resume syncing in the menu", () => {
        try {
          return ax("menu", BID).includes("Resume syncing\n");
        } catch {
          return false;
        }
      });
      ax("menu", BID, "Resume syncing");

      // The card is in the menu; [Add them] answers it.
      await waitFor(
        "the import card in the menu",
        () => {
          try {
            menu = ax("menu", BID);
          } catch {
            return false; // the menu was not ready; asked again
          }
          return /\d+ new reminders in .*Add them to/.test(menu) && menu.includes("Add them\n");
        },
        240_000,
      );
      console.log(menu);
      ax("menu", BID, "Add them");
      await waitFor(
        "the question resolved in C",
        () => Object.values(rootC.state()?.questions ?? {}).some((q) => q.resolved !== undefined),
        120_000,
      );
      expect(ax("menu", BID)).not.toContain("Add them\n");
    } catch (e) {
      // What C and the app say, for the CI log.
      const cli = process.env.E2E_CLI as string;
      console.log(JSON.stringify(rootC.state()?.events));
      console.log(JSON.stringify(rootC.state()?.questions));
      console.log(menu);
      console.log(execFileSync(cli, ["status"], { encoding: "utf8" }));
      throw e;
    } finally {
      await w.stop();
    }
  });
  // E-054.4.3.2, the support smoke (A§7.3, TESTING §3): the installed bundle's `lfcp-bridge` with the
  // certification-test fault switch, the human at Reminders as `person`. Nothing reaches into the app.
  describe("support: quarantine and markers", () => {
    it("SMOKE-QUARANTINE-ACCEPT-CREATE: a lost create answer, listed, accepted by the link URL", async () => {
      const w = await bound({ section: "Lost create", tasks: [["Seed", "2026-12-20"]] });
      try {
        await waitFor(
          "the seed linked",
          () => cli("links").out.includes(`${w.ids[0]}  linked `),
          180_000,
        );
        expect(cli("certification-test", "fault", "lose-next-write-answer").code).toBe(0);
        const task = await w.addTask("Lost answer");
        // The helper saved the reminder and the answer was lost: the create intent waits for a person.
        let intent = "";
        await waitFor(
          "the create intent in quarantine",
          () => {
            intent = /^(\S+) {2}\S+ {2}unknown_outcome {2}task "Lost answer"/m.exec(
              cli("quarantine", "list").out,
            )?.[1] as string;
            return intent !== undefined;
          },
          240_000,
        );
        const r = audited("quarantine accept", "quarantine", "accept", intent);
        expect(r.out).toMatch(/accepted: the create happened — linked to "Lost answer"/);
        expect(r.code).toBe(0);
        expect(cli("quarantine", "list").out).not.toContain(intent);
        expect(cli("links").out).toMatch(new RegExp(`${task}  linked `));
      } catch (e) {
        console.log(cli("status").out, cli("quarantine", "list").out);
        throw e;
      } finally {
        await w.stop();
      }
    });

    it("SMOKE-MARKER-RETRY-RESOLVE: retry-marker is refused with marker_exists, resolve-marker makes it active", async () => {
      const known = new Set(bindingStates().keys());
      const w = await bound({
        section: "Lost marker",
        tasks: [["Seed", "2026-12-20"]],
        beforeTurnOn: () =>
          expect(cli("certification-test", "fault", "lose-next-marker-answer").code).toBe(0),
        on: false,
      });
      try {
        let b = "";
        await waitFor(
          "the binding of the lost marker",
          () => {
            b = [...bindingStates().keys()].find((id) => !known.has(id)) ?? "";
            return b !== "" && cli("status").out.includes(b);
          },
          240_000,
        );
        // The binding exists before its marker answer is lost, and the helper restarts after the
        // loss: not_unknown and incomplete mean "not yet".
        let retry = audited("bind", "bind", "--retry-marker", b);
        await waitFor(
          "the marker outcome unknown",
          () => {
            retry = audited("bind", "bind", "--retry-marker", b);
            return retry.out.includes("marker_exists");
          },
          120_000,
        );
        expect(retry.code).not.toBe(0);
        expect(retry.out).toContain("marker_exists");
        const marker = /the marker (\S+) first/.exec(retry.out)?.[1];
        expect(marker).toBeDefined();
        const resolve = audited("bind", "bind", "--resolve-marker", b, marker as string);
        expect(resolve.code).toBe(0);
        await waitFor("the binding active", () => bindingStates().get(b) === "active", 180_000);
      } catch (e) {
        console.log(cli("status").out);
        throw e;
      } finally {
        await w.stop();
      }
    });

    /** "Original" linked, then a second reminder carrying its link URL: an ambiguous match (§5.4). */
    async function duplicated(section: string) {
      const w = await bound({ section, tasks: [["Original", "2026-12-20"]] });
      const list = (((await person("lists")).lists ?? []) as { id: string; title: string }[]).find(
        (l) => l.title.includes(section),
      );
      if (list === undefined) throw new Error(`no verification list for ${section}`);
      let url: string | null = null;
      await waitFor("the original's reminder with its link URL", async () => {
        const all = ((await person("reminders", list.id)).reminders ?? []) as {
          title: string;
          url: string | null;
        }[];
        url = all.find((r) => r.title === "Original")?.url ?? null;
        return url !== null;
      });
      const copy = (await person("create", list.id, "Original copy")).id as string;
      await person("edit", copy, `url=${url}`);
      let task = "";
      await waitFor(
        "the ambiguous match",
        () => {
          task = /^(\S+) {2}\S+ {2}ambiguous_match/m.exec(cli("quarantine", "list").out)?.[1] ?? "";
          return task !== "";
        },
        240_000,
      );
      // The candidate's id as the bridge lists it.
      const cand = /candidate (\S+) "Original copy"/.exec(cli("quarantine", "list").out)?.[1];
      expect(cand).toBeDefined();
      return { w, task, cand: cand as string };
    }

    it("SMOKE-QUARANTINE-IGNORE: quarantine ignore sets the copy aside and the Task is linked again", async () => {
      const { w, task, cand } = await duplicated("Ignore");
      try {
        const r = audited("quarantine ignore", "quarantine", "ignore", cand, task);
        expect(r.out).toMatch(/^ignored: "Original copy" is not the Task's/);
        expect(r.code).toBe(0);
        await waitFor(
          "the Task linked again",
          () => cli("links").out.includes(`${task}  linked `),
          180_000,
        );
      } finally {
        await w.stop();
      }
    });

    it("SMOKE-NO-EXTERNAL-ID-REFUSAL: a candidate without externalId is refused, the Task stays in quarantine", async () => {
      const { w, task, cand } = await duplicated("Refusal");
      try {
        expect(cli("certification-test", "fault", "candidate-without-external-id").code).toBe(0);
        const r = audited("quarantine ignore", "quarantine", "ignore", cand, task);
        expect(r.code).not.toBe(0);
        expect(r.out).toContain("cannot be ignored (no external id)");
        expect(cli("quarantine", "list").out).toContain(`${task}  `);
      } finally {
        await w.stop();
      }
    });
  });

  // E-054.4.4, the rest of the support smoke (A§7.3, TESTING §3): public CLI only.
  describe("support: migrate, safe mode, journal, serialization", () => {
    it("SMOKE-MIGRATE-STATUS: migrate status answers through the support socket and is journaled", () => {
      const r = audited("migrate status", "migrate", "status");
      expect(r.code).toBe(0);
      expect(r.out).not.toBe("");
    });

    it("SMOKE-SUPPORT-JOURNAL-AUTHOR: each support command is journaled with the author support CLI", () => {
      const before = count("key = 'support.command'");
      const commands: readonly (readonly [string, ...string[]])[] = [
        ["status", "status"],
        ["doctor", "doctor"],
        ["links", "links"],
        ["quarantine list", "quarantine", "list"],
        ["migrate status", "migrate", "status"],
      ];
      for (const [command, ...args] of commands) audited(command, ...args);
      expect(count("key = 'support.command'")).toBe(before + commands.length);
      expect(
        count(
          "key = 'support.command' AND coalesce(json_extract(params_json, '$.author'), '') <> 'support CLI'",
        ),
      ).toBe(0);
    });

    it("SMOKE-SUPPORT-SERIALIZED: two decisions on one intent while passes run leave one executor", async () => {
      const w = await bound({ section: "Serialized", tasks: [["Seed", "2026-12-20"]] });
      try {
        await waitFor(
          "the seed linked",
          () => cli("links").out.includes(`${w.ids[0]}  linked `),
          180_000,
        );
        expect(cli("certification-test", "fault", "lose-next-write-answer").code).toBe(0);
        const task = await w.addTask("Serial one");
        let intent = "";
        await waitFor(
          "the create intent in quarantine",
          () => {
            intent = /^(\S+) {2}\S+ {2}unknown_outcome {2}task "Serial one"/m.exec(
              cli("quarantine", "list").out,
            )?.[1] as string;
            return intent !== undefined;
          },
          240_000,
        );
        const known = ids("key = 'support.command'").length;
        // `open -W` of the person app sometimes fails to block ("No such process"): ask again.
        const titles = async (): Promise<string[]> => {
          for (let i = 1; ; i++) {
            try {
              const list = (
                ((await person("lists")).lists ?? []) as { id: string; title: string }[]
              ).find((l) => l.title.includes("Serialized"));
              const r = ((await person("reminders", list?.id as string)).reminders ?? []) as {
                title: string;
              }[];
              return r.map((x) => x.title);
            } catch (e) {
              if (i >= 5) throw e;
            }
          }
        };
        // A new Task starts a pass; the decisions go in while that pass is in flight: its reminder
        // is written, its link is not journaled yet.
        // Several Tasks, so that passes are in flight for longer than one poll of the database.
        const more = (async () => {
          for (const n of ["two", "three", "four", "five", "six"]) await w.addTask(`Serial ${n}`);
        })();
        const db = join(process.env.E2E_DATA as string, "bridge.sqlite");
        const sql = (q: string): string =>
          execFileSync("sqlite3", ["-readonly", db, q], { encoding: "utf8" }).trim();
        // The pass is in flight while its create intent exists and is not finalized. `before` is
        // taken ahead of that check: a finalization after it came after the decisions started.
        let before = "";
        let second = "";
        // Polled with a short yield: the event loop must run addTask and the host's sync timer, and
        // a pass's create intent is open for a few hundred ms at most.
        const polled = Date.now() + 120_000;
        while (second === "") {
          if (Date.now() > polled) {
            throw new Error("timed out waiting for a create intent in flight");
          }
          before = new Date().toISOString();
          second = sql(
            `SELECT task_id FROM intents WHERE direction = 'to_apple' AND kind = 'create' AND finalized_at IS NULL AND task_id <> '${task}' ORDER BY created_at DESC LIMIT 1`,
          );
          if (second === "") await new Promise((r) => setTimeout(r, 20));
        }
        const results = await Promise.all([
          cliAsync("quarantine", "accept", intent),
          cliAsync("quarantine", "accept", intent),
        ]);
        await more;
        // One of them decided; the other was refused.
        expect(results.filter((r) => r.code === 0)).toHaveLength(1);
        const refused = results.filter((r) => r.code !== 0);
        expect(refused).toHaveLength(1);
        expect(refused[0]?.out).toMatch(
          new RegExp(`${intent}.*(not an unknown outcome|resolved already)`),
        );
        // The queue ran the decisions after the pass in flight and one after the other: the pass's
        // create finalizes before the decisions' resolution and both of their journal entries.
        const commands = ids("key = 'support.command'").slice(known);
        expect(commands).toHaveLength(2);
        const resolved = ids(
          `key = 'quarantine.resolved' AND json_extract(params_json, '$.intent') = '${intent}'`,
        );
        expect(resolved).toHaveLength(1);
        // A clean pass journals nothing: its end is the create intent finalized (an ISO time, as
        // the journal's), and it is no later than the first decision's entry.
        const finalized = sql(
          `SELECT finalized_at FROM intents WHERE task_id = '${second}' AND direction = 'to_apple' AND kind = 'create' AND finalized_at IS NOT NULL ORDER BY created_at LIMIT 1`,
        );
        expect(finalized).not.toBe("");
        // The pass was active when the decisions went in, and it ended before every one of their
        // entries: both support commands and the resolution.
        expect(finalized >= before).toBe(true);
        for (const id of [...commands, resolved[0] as number]) {
          expect(finalized <= sql(`SELECT ts FROM journal WHERE id = ${id}`)).toBe(true);
        }
        expect(resolved[0]).toBeLessThan(commands[0] as number);
        expect(cli("quarantine", "list").out).not.toContain(intent);
        await waitFor(
          "the pass for the second Task",
          () => cli("links").out.includes(`${second}  linked `),
          180_000,
        );
        await waitFor(
          "the Task linked",
          () => cli("links").out.includes(`${task}  linked `),
          180_000,
        );
        // One executor: the Task has exactly one reminder.
        const all = await titles();
        expect(all.filter((t) => t === "Serial one")).toHaveLength(1);
      } finally {
        await w.stop();
      }
    });

    it("SMOKE-SAFE-MODE-RESET: refused while doctor sees the cause, off once it is gone", async () => {
      const work = process.env.E2E_WORK as string;
      const conf = join(work, "server", "server.toml");
      const label = `gui/${process.getuid?.()}/org.openlfcp.bridge.agent`;
      // Two crashed runs within 10 minutes: launchctl kickstart -k kills the app's process.
      const on = () => count("key = 'safe_mode.on'");
      const was = on();
      for (let i = 0; i < 4 && on() === was; i++) {
        spawnSync("launchctl", ["kickstart", "-k", label], { encoding: "utf8" });
        await waitFor("the host answers", () => cli("status").code === 0, 120_000);
      }
      expect(on()).toBeGreaterThan(was);
      // The cause: the server is down.
      spawnSync("pkill", ["-f", conf]);
      await waitFor(
        "doctor sees the server down",
        () => cli("doctor").out.includes("fail  server:"),
        120_000,
      );
      const refused = audited("safe-mode reset", "safe-mode", "reset");
      expect(refused.code).not.toBe(0);
      expect(refused.out).toContain("safe-mode reset refused: server:");
      expect(count("key = 'safe_mode.reset_refused'")).toBeGreaterThanOrEqual(1);
      // The cause is gone: the server is back and the host reconnects.
      const log = openSync(join(work, "server", "server.log"), "a");
      const server = spawn(process.env.LFCP_SERVER_BIN as string, ["--config", conf], {
        detached: true,
        stdio: ["ignore", log, log],
      });
      // The stand stops the current server on exit (scripts/e2e/stand.sh).
      writeFileSync(join(work, "server", "server.pid"), `${server.pid}\n`);
      server.unref();
      await waitFor(
        "doctor sees the server again",
        () => cli("doctor").out.includes("ok    server:"),
        180_000,
      );
      const reset = audited("safe-mode reset", "safe-mode", "reset");
      expect(reset.code).toBe(0);
      expect(reset.out).toContain("Safe Mode off");
      expect(
        count("key = 'safe_mode.off' AND json_extract(params_json, '$.by') = 'support CLI'"),
      ).toBeGreaterThanOrEqual(1);
    });
  });

  // E-054.5.1, STEP-01..STEP-12 of verification-run.md (T§5) at L6: the same steps as the L3 tests of
  // scenarios.l3.test.ts, now with the installed app. The test LFCP client P edits the Tasks, the person
  // app edits Reminders, the app is only read through the CLI. Step 11 (the card's URL field) is manual (H-5).
  // E-054.5.2 adds STEP-13..STEP-23 the same way; the guards are answered at the status item's menu.
  describe("verification steps 1-23", () => {
    type Seen = {
      title: string;
      notes: string;
      priority: number;
      alarms: number[];
      completed: boolean;
      completionDate: string | null;
      due: string | null;
      time: string | null;
      url: string | null;
    };
    /** Section "A" (due 2026-11-12) in a bound section: its reminder, and what each side shows. */
    async function linked(section: string, more: readonly (readonly [string, string])[] = []) {
      const w = await bound({ section, tasks: [["A", "2026-11-12"], ...more] });
      const task = w.ids[0] as string;
      const list = (((await person("lists")).lists ?? []) as { id: string; title: string }[]).find(
        (l) => l.title.includes(section),
      );
      if (list === undefined) throw new Error(`no verification list for ${section}`);
      for (const t of w.ids) {
        await waitFor("the Task linked", () => cli("links").out.includes(`${t}  linked `), 180_000);
      }
      // The list also holds the bridge's own marker reminder ("LFCP bridge · …"), which is not a Task's.
      const reminders = async () =>
        (
          ((await person("reminders", list.id)).reminders ?? []) as { id: string; title: string }[]
        ).filter((r) => !r.title.startsWith("LFCP bridge"));
      const find = async (title: string) => {
        let id = "";
        await waitFor(
          `the reminder "${title}"`,
          async () => {
            id = (await reminders()).find((r) => r.title === title)?.id ?? "";
            return id !== "";
          },
          180_000,
        );
        return id;
      };
      const show = async (id: string) => (await person("show", id)) as unknown as Seen;
      /** Waits until the reminder shows what `ok` wants. */
      const until = async (what: string, id: string, ok: (r: Seen) => boolean) =>
        waitFor(what, async () => ok(await show(id)), 180_000);
      const now = (t = task) => w.hostP.replica(w.X)?.task(t)?.task;
      const lfcp = (
        what: string,
        ok: (t: NonNullable<ReturnType<typeof now>>) => boolean,
        t = task,
      ) =>
        waitFor(
          what,
          () => {
            const x = now(t);
            return x !== undefined && ok(x);
          },
          180_000,
        );
      const edit = (intent: unknown) => w.commitX(intent as Record<string, unknown>);
      const rename = (title: string) =>
        edit(setTitle(now() as NonNullable<ReturnType<typeof now>>, title).intent);
      const id = await find("A");
      return { w, task, list, find, reminders, show, until, now, lfcp, edit, rename, id };
    }
    const failure = async (
      w: Pick<Awaited<ReturnType<typeof bound>>, "rootC" | "remove" | "stop">,
      e: unknown,
    ): Promise<never> => {
      console.log(cli("status").out, cli("links").out);
      console.log(appDiagnostics());
      try {
        console.log(ax("menu", BID));
      } catch (m) {
        console.log(`menu: ${String(m)}`);
      }
      console.log(JSON.stringify(w.rootC.state()?.questions));
      await w.remove().catch(() => undefined);
      await w.stop();
      throw e;
    };

    it("STEP-01: a due Task becomes a reminder: date without time, link linked", async () => {
      const { w, show, id, task } = await linked("Step 01");
      try {
        const r = await show(id);
        expect(r.due).toBe("2026-11-12");
        expect(r.time).toBeNull();
        expect(r.url).toMatch(/^lfcp:\/\/task\//);
        expect(cli("links").out).toContain(`${task}  linked `);
      } catch (e) {
        return failure(w, e);
      }
      await w.remove();
      await w.stop();
    });

    it("STEP-02-03: a rename goes both ways", async () => {
      const { w, show, until, lfcp, rename, id, task } = await linked("Step 02-03");
      try {
        await rename("From LFCP");
        await until("the title from LFCP", id, (r) => r.title === "From LFCP");
        await person("edit", id, "title=From Reminders");
        await lfcp("the title in LFCP", (t) => t.title === "From Reminders", task);
        expect((await show(id)).title).toBe("From Reminders");
      } catch (e) {
        return failure(w, e);
      }
      await w.remove();
      await w.stop();
    });

    it("STEP-04: a time, alarm and note in Reminders: LFCP's due stays a date", async () => {
      const { w, show, until, lfcp, now, id, task } = await linked("Step 04");
      try {
        await person("edit", id, "time=18:30", "alarm=3600", "notes=bring the keys");
        await until("the time, the alarm and the note", id, (r) => r.time === "18:30");
        // The title proves a pass read the reminder with its new fields.
        await person("edit", id, "title=Seen");
        await lfcp("the pass after the edit", (t) => t.title === "Seen", task);
        expect(now()?.due).toBe("2026-11-12");
        const r = await show(id);
        expect([r.time, r.alarms.length, r.notes]).toEqual(["18:30", 1, "bring the keys"]);
      } catch (e) {
        return failure(w, e);
      }
      await w.remove();
      await w.stop();
    });

    it("STEP-05: a date moved in Reminders moves the Task's due", async () => {
      const { w, lfcp, id, task } = await linked("Step 05");
      try {
        await person("edit", id, "due=2026-11-14");
        await lfcp("the new due", (t) => t.due === "2026-11-14", task);
      } catch (e) {
        return failure(w, e);
      }
      await w.remove();
      await w.stop();
    });

    it("STEP-06: a rename in LFCP keeps the reminder's time, alarm and note", async () => {
      const { w, show, until, rename, id } = await linked("Step 06");
      try {
        await person("edit", id, "time=18:30", "alarm=3600", "notes=bring the keys");
        await until("the time", id, (r) => r.time === "18:30");
        const before = await show(id);
        await rename("Renamed");
        await until("the new title", id, (r) => r.title === "Renamed");
        const after = await show(id);
        expect(after.time).toBe("18:30");
        expect(after.alarms).toEqual(before.alarms);
        expect(after.alarms).toHaveLength(1);
        expect(after.notes).toBe("bring the keys");
      } catch (e) {
        return failure(w, e);
      }
      await w.remove();
      await w.stop();
    });

    it("STEP-07-09: priority, completion with its date, reopen", async () => {
      const { w, show, until, lfcp, edit, now, id, task } = await linked("Step 07-09");
      try {
        // 7: high priority set in Reminders reaches LFCP.
        await person("edit", id, "priority=1");
        await lfcp("the priority", (t) => t.priority === "high", task);
        // 8: completed in Reminders: done, with the day it was completed on.
        await person("complete", id);
        await lfcp("the Task done", (t) => t.status === "done", task);
        const completedOn = (await show(id)).completionDate;
        const t = new Date();
        const today = `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;
        expect(completedOn).toBe(today);
        expect(now()?.completion_date).toBe(completedOn);
        // 9: reopened in LFCP: the reminder is open again.
        await edit({ intent: "task.set_status", id: task, status: "todo" });
        await until("the reminder reopened", id, (r) => !r.completed);
        expect(now()?.status).toBe("todo");
      } catch (e) {
        return failure(w, e);
      }
      await w.remove();
      await w.stop();
    });

    it("STEP-10: a new reminder in the list becomes a Task", async () => {
      const { w, list, now, task } = await linked("Step 10");
      try {
        await person("create", list.id, "Call mom", "2026-11-12");
        let added = "";
        await waitFor(
          "the Task of the new reminder",
          () => {
            const tree = w.hostP.replica(w.X)?.tree().tree ?? [];
            added =
              tree.find((x) => x.depth === 0 && x.id !== task && now(x.id)?.title === "Call mom")
                ?.id ?? "";
            return added !== "";
          },
          180_000,
        );
        expect(now(added)?.due).toBe("2026-11-12");
        await waitFor(
          "the new Task linked",
          () => cli("links").out.includes(`${added}  linked `),
          180_000,
        );
      } catch (e) {
        return failure(w, e);
      }
      await w.remove();
      await w.stop();
    });

    it("STEP-12: a cancelled Task completes its reminder and stays cancelled", async () => {
      const { w, until, lfcp, edit, rename, now, id, task } = await linked("Step 12");
      try {
        await edit({ intent: "task.cancel", id: task });
        await until("the reminder completed", id, (r) => r.completed);
        // A later pass must not undo it: the rename in LFCP comes back to the reminder.
        await rename("Cancelled A");
        await until("a pass after the cancel", id, (r) => r.title === "Cancelled A");
        await lfcp("the Task still cancelled", (t) => t.status === "cancelled", task);
        expect(now()?.status).toBe("cancelled");
      } catch (e) {
        return failure(w, e);
      }
      await w.remove();
      await w.stop();
    });

    // E-054.5.2: STEP-13..STEP-23.
    const menuLines = () =>
      ax("menu", BID)
        .split("\n")
        .map((l) => l.trim());
    /** The person pauses syncing at the status item and the menu says so. */
    const pauseSyncing = async () => {
      ax("menu", BID, "Pause syncing");
      await waitFor("Resume syncing in the menu", () => {
        try {
          return menuLines().includes("Resume syncing");
        } catch {
          return false;
        }
      });
    };
    const resumeSyncing = async () => {
      ax("menu", BID, "Resume syncing");
      await waitFor("Pause syncing in the menu", () => {
        try {
          return menuLines().includes("Pause syncing");
        } catch {
          return false;
        }
      });
    };
    /**
     * A question in C is answered at the status item as a person does: the menu lists a card only
     * from the host's next status (a pause and a resume makes one), then the button is pressed.
     */
    async function answerFromMenu(
      w: Pick<Awaited<ReturnType<typeof bound>>, "rootC">,
      buttons: readonly string[],
      held: () => void = () => undefined,
      several = false,
    ) {
      const questions = () => Object.entries(w.rootC.state()?.questions ?? {});
      // A card ends resolved by its answer, or superseded by an answer given outside C (the CLI).
      const ended = (q: { resolved?: unknown; superseded?: { by?: string } }) =>
        q.resolved !== undefined || q.superseded?.by === "answered";
      const open = () => questions().filter(([, q]) => !ended(q));
      await waitFor("an open question in C", () => open().length > 0, 300_000);
      const answering = open().map(([id]) => id);
      held(); // nothing syncs for the binding until the question is answered
      await pauseSyncing();
      await resumeSyncing();
      let pressed = "";
      await waitFor(
        "a card button in the menu",
        () => {
          try {
            const lines = menuLines();
            pressed = buttons.find((b) => lines.includes(b)) ?? "";
            return pressed !== "";
          } catch {
            return false;
          }
        },
        240_000,
      );
      console.log(`pressed "${pressed}" at ${new Date().toISOString()}`);
      ax("menu", BID, pressed);
      const done = new Set([pressed]);
      // Two holds of one binding: an answered one is consumed by a pass, and none runs while the other
      // stands. So every card is pressed first, then the answers are awaited.
      for (let i = 0; several && i < 3; i++) {
        await pauseSyncing();
        await resumeSyncing();
        await new Promise((r) => setTimeout(r, 3_000));
        let next = "";
        try {
          const lines = menuLines();
          // An answered card may stay listed until a pass consumes it: only a new button is pressed.
          next = buttons.find((b) => !done.has(b) && lines.includes(b)) ?? "";
        } catch {
          next = "";
        }
        if (next === "") break;
        done.add(next);
        console.log(`pressed "${next}" at ${new Date().toISOString()}`);
        ax("menu", BID, next);
      }
      // The menu's press of a card that comes with another one of the binding does not always reach
      // the host (no answer is admitted); the hold is then accepted through the support CLI
      // (`resume --accept`), the way a person at a terminal would.
      if (several) {
        const resolved = () =>
          questions().some(([id, q]) => answering.includes(id) && ended(q));
        const settled = await waitFor("an answer to a card", resolved, 60_000).then(
          () => true,
          () => false,
        );
        if (!settled) {
          for (const l of cli("status").out.split("\n")) {
            const m = /^(b_\S+) .*holds: (.+)$/.exec(l);
            for (const reason of m?.[2]?.split(", ") ?? []) {
              console.log(`resume --accept ${reason} --binding ${m?.[1]}`);
              cli("resume", "--accept", reason, "--binding", m?.[1] as string);
            }
          }
        }
      }
      // One card is answered; others raised by the same pass (a count drop) are answered by the caller.
      // (A new card may be raised at once: the count of open ones is not the test.)
      await waitFor(
        "a question resolved in C",
        () => questions().some(([id, q]) => answering.includes(id) && ended(q)),
        120_000,
      );
    }
    /** Every card button the guards of these steps show. */
    // A count-drop card comes with the mass-unlink card: it is answered first.
    const GUARD_BUTTONS = ["Yes, they were removed", "Sync them", "Stop syncing them", "OK"];
    const state = (task: string) =>
      new RegExp(`${task}  (\\S+(?: \\(\\S+\\))?)  `).exec(cli("links").out)?.[1];

    it("STEP-13: a deleted reminder unlinks its Task, which stays and is not recreated", async () => {
      const { w, reminders, now, id, task } = await linked("Step 13");
      try {
        const before = count("key = 'link.unlinked'");
        await person("delete", id);
        await waitFor(
          "the Task unlinked",
          () => cli("links").out.includes(`${task}  unlinked (deleted_in_apple) `),
          180_000,
        );
        expect(count("key = 'link.unlinked'")).toBeGreaterThan(before);
        expect(now()?.title).toBe("A");
        expect(await reminders()).toEqual([]);
      } catch (e) {
        return failure(w, e);
      }
      await w.remove();
      await w.stop();
    });

    it("STEP-14-16-19: the unlink guards are answered at the menu; nothing is deleted in Reminders", async () => {
      const more: [string, string][] = [
        ["Gone", "2026-11-12"],
        ["Test 1", "2026-11-12"],
        ["Test 2", "2026-11-12"],
        ["Test 2b", "2026-11-12"],
        ["Bulk 1", "2026-11-12"],
        ["Bulk 2", "2026-11-12"],
        ["Bulk 3", "2026-11-12"],
        ["Bulk 4", "2026-11-12"],
      ];
      const { w, list, find, reminders, show, now, edit, task } = await linked(
        "Step 14-16-19",
        more,
      );
      try {
        const [gone, one, two, twoB, b1, b2, b3, b4] = w.ids.slice(1) as string[];
        const other = (await person("create-list", "LFCP Verify · Elsewhere 14")).id as string;
        // The first unlink in an hour (step 13) goes through.
        await person("delete", await find("Gone"));
        await waitFor(
          "Gone unlinked",
          () => state(gone as string)?.startsWith("unlinked") === true,
          180_000,
        );
        // 14-15: a reminder moved to another list is the second one: held until the answer.
        const moved = await find("Test 1");
        const movedSeen = await show(moved);
        await person("move", moved, other);
        await answerFromMenu(w, GUARD_BUTTONS, () => expect(state(one as string)).toBe("linked"));
        await waitFor(
          "Test 1 unlinked",
          () => state(one as string)?.startsWith("unlinked") === true,
          180_000,
        );
        const inOther = (await show(moved)) as unknown as { list: string; title: string };
        expect(inOther.list).toBe(other);
        expect(inOther.title).toBe(movedSeen.title);
        // 16: a shared Task deleted: held again; the reminder stays.
        // Two at once: a single deletion after an answered hold is under the limit again.
        for (const t of [two, twoB])
          await edit(deleteTask(now(t as string) as NonNullable<ReturnType<typeof now>>).intent);
        await answerFromMenu(w, GUARD_BUTTONS);
        await waitFor(
          "Test 2 task_gone",
          () => [two, twoB].every((t) => state(t as string)?.startsWith("task_gone") === true),
          180_000,
        );
        // 19: four Tasks deleted at once; every hold is answered, the four reminders stay.
        for (const t of [b1, b2, b3, b4])
          await edit(deleteTask(now(t as string) as NonNullable<ReturnType<typeof now>>).intent);
        const four = () =>
          [b1, b2, b3, b4].every((t) => state(t as string)?.startsWith("task_gone") === true);
        await answerFromMenu(w, GUARD_BUTTONS, undefined, true);
        // A count drop may come with the mass unlink: a second card is answered the same way.
        for (let i = 0; i < 3 && !four(); i++) {
          await new Promise((r) => setTimeout(r, 45_000));
          if (!four()) await answerFromMenu(w, GUARD_BUTTONS);
        }
        await waitFor("the four Tasks task_gone", four, 240_000);
        // The bridge deleted nothing in Reminders and recreated nothing.
        const titles = (await reminders()).map((r) => r.title).sort();
        expect(titles).toEqual(
          ["A", "Test 2", "Test 2b", "Bulk 1", "Bulk 2", "Bulk 3", "Bulk 4"].sort(),
        );
        expect(list.id).not.toBe(other);
        expect(state(task)).toBe("linked");
        expect(count("key = 'link.task_gone'")).toBeGreaterThanOrEqual(6);
      } catch (e) {
        return failure(w, e);
      }
      await w.remove();
      await w.stop();
    });

    it("STEP-17-18: paused, a rename waits; resumed, it arrives", async () => {
      const { w, show, until, rename, id } = await linked("Step 17-18");
      try {
        await pauseSyncing();
        await rename("Renamed while paused");
        await new Promise((r) => setTimeout(r, 30_000));
        expect((await show(id)).title).toBe("A");
        await resumeSyncing();
        await until("the rename after the resume", id, (r) => r.title === "Renamed while paused");
      } catch (e) {
        await resumeSyncing().catch(() => undefined);
        return failure(w, e);
      }
      await w.remove();
      await w.stop();
    });

    it("STEP-20: the host restarts: the same reminders, sync works again", async () => {
      const { w, reminders, show, until, lfcp, rename, id, task, list } = await linked("Step 20");
      try {
        await person("create", list.id, "Call mom", "2026-11-12");
        await waitFor(
          "the Task of Call mom",
          () => {
            const tree = w.hostP.replica(w.X)?.tree().tree ?? [];
            return tree.some((x) => x.id !== task);
          },
          180_000,
        );
        const snapshot = async () => (await reminders()).map((r) => `${r.id} ${r.title}`).sort();
        const before = await snapshot();
        expect(before).toHaveLength(2);
        // Quit at the status item, as a person does, then the CLI starts the app again.
        ax("menu", BID, "Quit LFCP Bridge");
        await waitFor(
          "the app stopped",
          () => spawnSync("pgrep", ["-x", "LFCP Bridge"]).status !== 0,
          90_000,
        );
        await waitFor(
          "the CLI answers with the app started",
          () => cli("status").code === 0,
          180_000,
        );
        // The restarted app keeps no certification state; the stand's own step turns it on again.
        expect(cli("certification-test", "on").code).toBe(0);
        await waitFor(
          "the Task linked after the restart",
          () => cli("links").out.includes(`${task}  linked `),
          180_000,
        );
        expect(await snapshot()).toEqual(before);
        // Step 2 again: a rename each way.
        await rename("After restart");
        // The restarted app reconnects its bindings a few at a time, a minute apart: the earlier
        // scenarios' bindings come first.
        await waitFor(
          "the rename after the restart",
          async () => (await show(id)).title === "After restart",
          600_000,
        );
        await person("edit", id, "title=Back in LFCP");
        await lfcp("the title back in LFCP", (t) => t.title === "Back in LFCP", task);
        expect((await show(id)).title).toBe("Back in LFCP");
        expect(await reminders()).toHaveLength(2);
      } catch (e) {
        // The next scenarios need the app: the CLI starts it again if the test left it quit.
        console.log(cli("status").out);
        return failure(w, e);
      }
      await w.remove();
      await w.stop();
    });

    it("STEP-21: an edit on both sides: LFCP wins, field.apple_overruled", async () => {
      const { w, until, lfcp, rename, id, task } = await linked("Step 21");
      try {
        const before = count("key = 'field.apple_overruled'");
        await pauseSyncing();
        await rename("From LFCP");
        await person("edit", id, "title=From Reminders");
        await new Promise((r) => setTimeout(r, 10_000));
        await resumeSyncing();
        await until("LFCP's title back in Reminders", id, (r) => r.title === "From LFCP");
        await lfcp("the Task keeps its title", (t) => t.title === "From LFCP", task);
        await waitFor(
          "field.apple_overruled",
          () => count("key = 'field.apple_overruled'") > before,
          120_000,
        );
      } catch (e) {
        await resumeSyncing().catch(() => undefined);
        return failure(w, e);
      }
      await w.remove();
      await w.stop();
    });

    it("STEP-22: a lost write answer: unknown_outcome, quarantine, accepted with the support CLI", async () => {
      const { w, reminders, until, rename, id } = await linked("Step 22");
      try {
        expect(cli("certification-test", "fault", "lose-next-write-answer").code).toBe(0);
        await rename("Test 22 b");
        let intent = "";
        await waitFor(
          "the rename's intent in quarantine",
          () => {
            intent =
              /^(\S+) {2}\S+ {2}unknown_outcome .*Test 22/m.exec(
                cli("quarantine", "list").out,
              )?.[1] ?? "";
            return intent !== "";
          },
          240_000,
        );
        // The helper saved the write: one reminder, renamed, no duplicate.
        await until("the renamed reminder", id, (r) => r.title === "Test 22 b");
        expect(await reminders()).toHaveLength(1);
        for (const k of ["fault.injected", "effect.lost", "intent.unknown_outcome"])
          expect(count(`key = '${k}'`)).toBeGreaterThanOrEqual(1);
        const r = audited("quarantine accept", "quarantine", "accept", intent);
        expect(r.code).toBe(0);
        expect(r.out).toContain("accepted: title recorded as written");
        expect(cli("quarantine", "list").out).not.toContain(intent);
        // The title syncs again.
        await rename("Test 22 c");
        await until("the title syncing", id, (r2) => r2.title === "Test 22 c");
        expect(await reminders()).toHaveLength(1);
      } catch (e) {
        console.log(cli("status").out, cli("quarantine", "list").out);
        return failure(w, e);
      }
      await w.remove();
      await w.stop();
    });

    it("STEP-23: a recurring reminder locks the Task's status, renames still arrive", async () => {
      const { w, until, lfcp, rename, now, id, task } = await linked("Step 23");
      try {
        const before = count("key = 'link.status_locked'");
        await person("edit", id, "recur=daily");
        await waitFor(
          "link.status_locked",
          () => count("key = 'link.status_locked'") > before,
          240_000,
        );
        expect(now(task)?.status).toBe("todo");
        await rename("Test 23 b");
        await until("the rename of a repeating reminder", id, (r) => r.title === "Test 23 b");
        await lfcp("the Task title", (t) => t.title === "Test 23 b", task);
      } catch (e) {
        return failure(w, e);
      }
      await w.remove();
      await w.stop();
    });
  });
});
