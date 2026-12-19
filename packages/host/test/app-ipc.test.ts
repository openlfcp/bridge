// The shell ↔ host channel v1 (src/app/ipc.ts) and `run --app` (src/app/serve.ts): the commands
// pause/resume/answer/export/remove/shutdown/openURL, the events hello/status/reply, STOP only on
// pause, the URL never in a log line or a reply.

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCheck } from "../src/app/check.js";
import { type Event, encodeEvent, LineSplitter, MAX_LINE, parseCommand } from "../src/app/ipc.js";
import { AppHost, type AppHostOptions, EXIT_DEADLINE, serveApp } from "../src/app/serve.js";
import { bridgePaths } from "../src/config.js";
import { openBridgeDatabase } from "../src/db/database.js";
import { STOP_FILE, stopState } from "../src/db/stop.js";
import { EXIT, main } from "../src/index.js";
import { takeRunLock } from "../src/run/cli.js";
import type { RunningProcess, Runtime } from "../src/runtime.js";

const SECRET_URL = "lfcp-bridge://connect?c=abc#k=very-secret-link-key";

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "lfcp-app-ipc-"));
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

const line = (o: Record<string, unknown>) => JSON.stringify({ v: 1, ...o });

describe("parseCommand", () => {
  it("reads every command of v1", () => {
    const cases: [Record<string, unknown>, unknown][] = [
      [{ cmd: "pause" }, { cmd: "pause" }],
      [{ cmd: "resume" }, { cmd: "resume" }],
      [{ cmd: "check" }, { cmd: "check" }],
      [
        { cmd: "check", autostart: "requiresApproval" },
        { cmd: "check", autostart: "requiresApproval" },
      ],
      [
        { cmd: "retry", bindingId: "b1" },
        { cmd: "retry", bindingId: "b1" },
      ],
      [
        { cmd: "answer", questionId: "q1", choice: "stop_syncing" },
        { cmd: "answer", questionId: "q1", choice: "stop_syncing" },
      ],
      [
        { cmd: "export", path: "/Users/x/Desktop/d.zip" },
        { cmd: "export", path: "/Users/x/Desktop/d.zip" },
      ],
      [
        { cmd: "remove", bindingId: "b1" },
        { cmd: "remove", bindingId: "b1", ack: false },
      ],
      [
        { cmd: "remove", bindingId: "b1", ack: true },
        { cmd: "remove", bindingId: "b1", ack: true },
      ],
      [
        { cmd: "depart", op: "uninstall" },
        { cmd: "depart", op: "uninstall", ack: false, anyway: false },
      ],
      [
        { cmd: "depart", op: "disconnect", ack: true, anyway: true },
        { cmd: "depart", op: "disconnect", ack: true, anyway: true },
      ],
      [
        { cmd: "shutdown", reason: "update" },
        { cmd: "shutdown", reason: "update" },
      ],
      [
        { cmd: "shutdown", reason: "quit" },
        { cmd: "shutdown", reason: "quit" },
      ],
      [
        { cmd: "shutdown", reason: "logout" },
        { cmd: "shutdown", reason: "logout" },
      ],
      [
        { cmd: "openURL", url: SECRET_URL },
        { cmd: "openURL", url: SECRET_URL },
      ],
    ];
    for (const [input, command] of cases)
      expect(parseCommand(line({ id: "7", ...input }))).toEqual({
        ok: true,
        envelope: { id: "7", command },
      });
  });

  it("refuses what is not a v1 command line", () => {
    expect(parseCommand("not json")).toMatchObject({ ok: false, id: null, code: "bad_line" });
    expect(parseCommand("[1]")).toMatchObject({ ok: false, code: "bad_line" });
    expect(parseCommand(JSON.stringify({ v: 2, id: "1", cmd: "pause" }))).toMatchObject({
      ok: false,
      id: "1",
      code: "bad_line",
    });
    expect(parseCommand(line({ cmd: "pause" }))).toMatchObject({ ok: false, code: "bad_line" });
    expect(parseCommand(line({ id: "1", cmd: "fly" }))).toMatchObject({
      ok: false,
      id: "1",
      code: "unknown_command",
    });
    expect(
      parseCommand(`${line({ id: "1", cmd: "pause", pad: "x".repeat(MAX_LINE) })}`),
    ).toMatchObject({
      ok: false,
      code: "bad_line",
      detail: "line too long",
    });
  });

  it("refuses wrong arguments without repeating them", () => {
    const bad: Record<string, unknown>[] = [
      { cmd: "answer", questionId: "q1" },
      { cmd: "export" },
      { cmd: "retry" },
      { cmd: "retry", bindingId: 7 },
      { cmd: "check", autostart: 1 },
      { cmd: "remove", bindingId: "" },
      { cmd: "remove", bindingId: "b", ack: "yes" },
      { cmd: "depart", op: "reset" },
      { cmd: "depart", op: "uninstall", anyway: 1 },
      { cmd: "shutdown" },
      { cmd: "shutdown", reason: "pause" },
      { cmd: "openURL", url: "https://example.org/#k=very-secret-link-key" },
    ];
    for (const b of bad) {
      const r = parseCommand(line({ id: "9", ...b }));
      expect(r).toMatchObject({ ok: false, id: "9", code: "bad_arguments" });
      expect(JSON.stringify(r)).not.toContain("very-secret-link-key");
    }
  });
});

describe("codeIdentity: the shell's answer to codeCheck (A§9.1 (3)–(5), E-051b)", () => {
  const SHELL = "0c".repeat(20);
  const HELPER = { path: "Contents/MacOS/lfcp-reminders-helper", cdhash: "30".repeat(20) };
  const answer = { id: "s1", cmd: "codeIdentity", requestId: "c1", arch: "arm64", shell: SHELL };

  it("reads a pass, a failed signature check, and the shell's own error", () => {
    expect(parseCommand(line({ ...answer, valid: true, nested: [HELPER] }))).toEqual({
      ok: true,
      envelope: {
        id: "s1",
        command: {
          cmd: "codeIdentity",
          requestId: "c1",
          identity: {
            arch: "arm64",
            validity: { ok: true },
            runningShell: SHELL,
            nested: [HELPER],
          },
        },
      },
    });
    const invalid = parseCommand(
      line({ ...answer, valid: false, detail: "a sealed resource is missing", nested: [] }),
    );
    expect(invalid.ok && invalid.envelope.command).toMatchObject({
      identity: { validity: { ok: false, detail: "a sealed resource is missing" } },
    });
    const error = parseCommand(
      line({ id: "s2", cmd: "codeIdentity", requestId: "c2", error: "x" }),
    );
    expect(error.ok && error.envelope.command).toMatchObject({ identity: { error: "x" } });
  });

  it("refuses a wrong arch, cdhash or nested entry, or no requestId", () => {
    for (const [bad, field] of [
      [{ ...answer, arch: "arm64e", valid: true, nested: [] }, "arch"],
      [{ ...answer, shell: "XY", valid: true, nested: [] }, "shell"],
      [{ ...answer, valid: "yes", nested: [] }, "valid"],
      [{ ...answer, valid: true, nested: [{ path: "a", cdhash: "1" }] }, "nested"],
      [{ ...answer, requestId: "", valid: true, nested: [] }, "requestId"],
    ] as const)
      expect(parseCommand(line(bad))).toMatchObject({
        ok: false,
        code: "bad_arguments",
        detail: field,
      });
  });

  it("the start waits for the shell's answer, outside the queue; no answer → an error", async () => {
    const events: (Event & { v: number })[] = [];
    let identity: unknown;
    const host = new AppHost({
      home,
      version: "0.6.0-test",
      pid: 1,
      codeCheckWaitMs: 50,
      start: async (_down, shell) => {
        identity = await shell.identity([HELPER.path]);
        await shell.identity([]).catch((e: Error) => {
          identity = [identity, e.message];
        });
        return { stop: async () => {} };
      },
      sections: () => [],
      write: (l) => {
        const e = JSON.parse(l);
        events.push(e);
        // The shell answers the first check only.
        if (e.type === "codeCheck" && e.id === "c1")
          setImmediate(() =>
            host.input(
              `${line({ id: "s1", cmd: "codeIdentity", requestId: e.id, arch: "arm64", valid: true, shell: SHELL, nested: [HELPER] })}\n`,
            ),
          );
      },
      log: () => {},
    });
    await host.begin();
    expect(events.filter((e) => e.type === "codeCheck")).toEqual([
      { v: 1, type: "codeCheck", id: "c1", paths: [HELPER.path] },
      { v: 1, type: "codeCheck", id: "c2", paths: [] },
    ]);
    expect(identity).toEqual([
      { arch: "arm64", validity: { ok: true }, runningShell: SHELL, nested: [HELPER] },
      "the shell did not answer the code check",
    ]);
    expect(events.filter((e) => e.type === "status").map((e) => e.state)).toEqual([
      "starting",
      "running",
    ]);
  });
});

describe("encodeEvent and LineSplitter", () => {
  it("puts v:1 on every event", () => {
    expect(JSON.parse(encodeEvent({ type: "hello", version: "0.6.0", pid: 1 }))).toEqual({
      v: 1,
      type: "hello",
      version: "0.6.0",
      pid: 1,
    });
    expect(
      JSON.parse(encodeEvent({ type: "needsAttention", bindingId: "b1", code: "safe_mode" })),
    ).toEqual({ v: 1, type: "needsAttention", bindingId: "b1", code: "safe_mode" });
    expect(
      JSON.parse(
        encodeEvent({
          type: "question",
          questionId: "q",
          bindingId: "b",
          kind: "guard_mass_unlink",
          counts: { unlinked: 12 },
          items: ["Milk"],
          options: ["accept", "recreate"],
          actor: "plugin",
        }),
      ),
    ).toEqual({
      v: 1,
      type: "question",
      questionId: "q",
      bindingId: "b",
      kind: "guard_mass_unlink",
      counts: { unlinked: 12 },
      items: ["Milk"],
      options: ["accept", "recreate"],
      actor: "plugin",
    });
  });

  it("splits chunks into lines, drops blank lines and CR, skips an overlong line once", () => {
    const lines: string[] = [];
    let overlong = 0;
    const s = new LineSplitter(
      (l) => lines.push(l),
      () => overlong++,
    );
    s.push('{"a":');
    s.push('1}\r\n\n{"b":2}\n{"c"');
    expect(lines).toEqual(['{"a":1}', '{"b":2}']);
    s.push(":3}\n");
    s.push("x".repeat(MAX_LINE + 1));
    s.push("still the same line\n");
    s.push('{"d":4}\n');
    expect(lines).toEqual(['{"a":1}', '{"b":2}', '{"c":3}', '{"d":4}']);
    expect(overlong).toBe(1);
  });
});

/** An AppHost over a fake run process, with what it wrote and logged. */
function harness(
  o: {
    failStart?: number;
    stopMs?: number;
    shutdownWaitMs?: number;
    /** The start waits for this before it returns. */
    startGate?: Promise<void>;
    home?: string;
    exportDiagnostics?: (path: string) => void;
    connect?: AppHostOptions["connect"];
    check?: AppHostOptions["check"];
    connectTickMs?: number;
    legacy?: AppHostOptions["legacy"];
    /** The run process's menu remove (A§6.3). */
    remove?: (bindingId: string, ack: boolean) => Promise<{ state: string; code?: string }>;
    /** The run process's departure (A§6.3): the replies, and the listener it is given. */
    depart?: NonNullable<RunningProcess["depart"]>;
    onDeparture?: RunningProcess["onDeparture"];
  } = {},
) {
  const events: (Event & { v: number })[] = [];
  const logs: string[] = [];
  const stops: string[] = [];
  const exits: number[] = [];
  let starts = 0;
  let stopsDone = 0;
  const host = new AppHost({
    home: o.home ?? home,
    version: "0.6.0-test",
    pid: 4242,
    exit: (code) => void exits.push(code),
    start: async () => {
      starts++;
      if (o.startGate) await o.startGate;
      if (starts <= (o.failStart ?? 0)) throw new Error("helper did not start");
      return {
        ...(o.remove === undefined ? {} : { remove: o.remove }),
        ...(o.depart === undefined ? {} : { depart: o.depart }),
        ...(o.onDeparture === undefined ? {} : { onDeparture: o.onDeparture }),
        stop: async (reason) => {
          stops.push(reason ?? "");
          if (o.stopMs) await new Promise((r) => setTimeout(r, o.stopMs));
          stopsDone++;
        },
      };
    },
    sections: () => [{ bindingId: "b1", title: "LFCP · Work", state: "active" }],
    write: (l) => events.push(JSON.parse(l)),
    log: (l) => logs.push(l),
    ...(o.shutdownWaitMs === undefined ? {} : { shutdownWaitMs: o.shutdownWaitMs }),
    ...(o.exportDiagnostics === undefined ? {} : { exportDiagnostics: o.exportDiagnostics }),
    ...(o.connect === undefined ? {} : { connect: o.connect }),
    ...(o.check === undefined ? {} : { check: o.check }),
    ...(o.connectTickMs === undefined ? {} : { connectTickMs: o.connectTickMs }),
    ...(o.legacy === undefined ? {} : { legacy: o.legacy }),
  });
  const send = async (cmd: Record<string, unknown>) => {
    host.input(`${line(cmd)}\n`);
    // Commands run one at a time on a promise chain: let it drain.
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  };
  const replies = () => events.filter((e) => e.type === "reply");
  const statuses = () => events.filter((e) => e.type === "status").map((e) => e.state);
  return {
    host,
    events,
    logs,
    stops,
    exits,
    send,
    replies,
    statuses,
    starts: () => starts,
    stopsDone: () => stopsDone,
  };
}

describe("AppHost", () => {
  it("says hello first, then starting, then running with the sections", async () => {
    const h = harness();
    await h.host.begin();
    expect(h.events[0]).toEqual({ v: 1, type: "hello", version: "0.6.0-test", pid: 4242 });
    expect(h.statuses()).toEqual(["starting", "running"]);
    expect(h.events.at(-1)).toMatchObject({
      sections: [{ bindingId: "b1", title: "LFCP · Work", state: "active" }],
    });
  });

  it("0.5's bindings (E-036): resume at the start, a tick with the run process, legacyNoticeSeen", async () => {
    const calls: string[] = [];
    const h = harness({
      connectTickMs: 5,
      legacy: (emit) => ({
        resume: () => {
          calls.push("resume");
          emit({ type: "legacy05", lists: 2 });
        },
        tick: async (p) => void calls.push(p === undefined ? "tick:none" : "tick"),
        seen: () => void calls.push("seen"),
      }),
    });
    await h.host.begin();
    expect(calls[0]).toBe("resume");
    expect(h.events.find((e) => e.type === "legacy05")).toEqual({
      v: 1,
      type: "legacy05",
      lists: 2,
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(calls).toContain("tick");
    await h.send({ id: "9", cmd: "legacyNoticeSeen" });
    expect(calls).toContain("seen");
    expect(h.replies().at(-1)).toEqual({ v: 1, type: "reply", id: "9", ok: true });
  });

  it("pause writes STOP and reports paused; resume removes it", async () => {
    const h = harness();
    await h.host.begin();
    await h.send({ id: "1", cmd: "pause" });
    expect(stopState(home)).toMatchObject({ reason: "Pause syncing (menu)" });
    expect(h.replies().at(-1)).toEqual({ v: 1, type: "reply", id: "1", ok: true });
    expect(h.statuses().at(-1)).toBe("paused");
    await h.send({ id: "2", cmd: "resume" });
    expect(stopState(home)).toBeUndefined();
    expect(h.statuses().at(-1)).toBe("running");
  });

  it("starts paused when STOP is already there", async () => {
    const h = harness();
    await h.send({ id: "0", cmd: "pause" }); // before begin: queued, writes STOP
    await h.host.begin();
    expect(h.statuses().at(-1)).toBe("paused");
  });

  for (const reason of ["update", "quit", "logout"] as const)
    it(`shutdown{${reason}} stops the run process and ends without STOP`, async () => {
      const h = harness();
      await h.host.begin();
      await h.send({ id: "5", cmd: "shutdown", reason });
      expect(await h.host.ended).toBe(reason);
      expect(h.stops).toEqual([`shutdown: ${reason}`]);
      expect(existsSync(join(home, STOP_FILE))).toBe(false);
      expect(h.replies()).toEqual([{ v: 1, type: "reply", id: "5", ok: true }]);
      expect(h.statuses().at(-1)).toBe("stopping");
      await h.send({ id: "6", cmd: "pause" });
      expect(h.replies().at(-1)).toMatchObject({
        id: "6",
        ok: false,
        error: { code: "shutting_down" },
      });
      expect(existsSync(join(home, STOP_FILE))).toBe(false);
    });

  it("stdin closing ends it like a shutdown, without STOP", async () => {
    const h = harness();
    await h.host.begin();
    expect(await h.host.end("stdin_closed")).toBe("stdin_closed");
    expect(h.stops).toEqual(["shutdown: stdin_closed"]);
    expect(existsSync(join(home, STOP_FILE))).toBe(false);
  });

  it("past the deadline it exits with EXIT_DEADLINE and does not report a clean end", async () => {
    const h = harness({ stopMs: 5_000, shutdownWaitMs: 20 });
    await h.host.begin();
    let ended = false;
    void h.host.ended.then(() => {
      ended = true;
    });
    await h.send({ id: "1", cmd: "shutdown", reason: "update" });
    await new Promise((r) => setTimeout(r, 60));
    expect(h.exits).toEqual([EXIT_DEADLINE]);
    expect(ended).toBe(false);
    expect(h.logs).toContain("app: shutdown deadline passed with work still running; exiting");
  });

  it("a shutdown during a start that hangs is not queued behind it; the deadline still holds", async () => {
    const h = harness({ startGate: new Promise(() => {}), shutdownWaitMs: 30 });
    void h.host.begin();
    await h.send({ id: "1", cmd: "shutdown", reason: "update" });
    expect(h.replies()).toEqual([{ v: 1, type: "reply", id: "1", ok: true }]);
    expect(h.statuses()).toEqual(["starting", "stopping"]);
    await new Promise((r) => setTimeout(r, 60));
    expect(h.exits).toEqual([EXIT_DEADLINE]);
  });

  it("stdin closing during a start: what the start brings is stopped, then the end", async () => {
    let release!: () => void;
    const h = harness({
      startGate: new Promise<void>((r) => {
        release = r;
      }),
    });
    void h.host.begin();
    const ended = h.host.end("stdin_closed");
    expect(h.statuses()).toEqual(["starting", "stopping"]);
    await h.send({ id: "2", cmd: "pause" });
    expect(h.replies().at(-1)).toMatchObject({ id: "2", error: { code: "shutting_down" } });
    release();
    expect(await ended).toBe("stdin_closed");
    expect(h.stops).toEqual(["shutdown: stdin_closed"]);
    expect(h.exits).toEqual([]);
    expect(existsSync(join(home, STOP_FILE))).toBe(false);
  });

  it("commands do not wait for a start in progress", async () => {
    const h = harness({ startGate: new Promise(() => {}) });
    void h.host.begin();
    await h.send({ id: "1", cmd: "pause" });
    await h.send({ id: "2", cmd: "openURL", url: SECRET_URL });
    expect(h.replies().map((r) => [r.id, r.ok])).toEqual([
      ["1", true],
      ["2", true],
    ]);
  });

  it("a command that throws gets reply failed (its code, no message) and the queue goes on", async () => {
    const h = harness({ home: join(home, "missing", "dir") });
    await h.host.begin();
    await h.send({ id: "1", cmd: "pause" });
    await h.send({ id: "2", cmd: "openURL", url: SECRET_URL });
    expect(h.replies()).toEqual([
      { v: 1, type: "reply", id: "1", ok: false, error: { code: "failed", detail: "ENOENT" } },
      { v: 1, type: "reply", id: "2", ok: true, result: { handled: false } },
    ]);
    expect(h.logs.join("\n")).not.toContain(home);
  });

  it("a run process that failed to start is unavailable; resume tries again", async () => {
    const h = harness({ failStart: 1 });
    await h.host.begin();
    expect(h.events.at(-1)).toMatchObject({
      type: "status",
      state: "unavailable",
      reason: "start_failed",
    });
    await h.send({ id: "1", cmd: "resume" });
    expect(h.starts()).toBe(2);
    expect(h.statuses().at(-1)).toBe("running");
  });

  it("acknowledges openURL and never writes the URL to a log line or a reply", async () => {
    const h = harness();
    await h.host.begin();
    await h.send({ id: "u", cmd: "openURL", url: SECRET_URL });
    expect(h.replies().at(-1)).toEqual({
      v: 1,
      type: "reply",
      id: "u",
      ok: true,
      result: { handled: false },
    });
    const everything = JSON.stringify(h.events) + h.logs.join("\n");
    expect(everything).not.toContain("very-secret-link-key");
    expect(everything).not.toContain("lfcp-bridge://");
  });

  it("hands lfcp-bridge://connect to the connector, ticks it, restarts the run process", async () => {
    const opened: string[] = [];
    const ticks: boolean[] = [];
    let resumed = 0;
    let restart: (() => Promise<void>) | undefined;
    const h = harness({
      connect: (emit, r) => {
        restart = r;
        return {
          open: async (url) => {
            opened.push(url);
            emit({ type: "pairing", state: "code", code: "ABCD-1234" });
          },
          tick: async (granted) => void ticks.push(granted),
          resume: () => void resumed++,
        };
      },
    });
    await h.host.begin();
    expect(resumed).toBe(1);
    expect(ticks).toEqual([false]);
    await h.send({ id: "1", cmd: "openURL", url: SECRET_URL });
    await h.send({ id: "2", cmd: "openURL", url: "lfcp-bridge://other" });
    expect(opened).toEqual([SECRET_URL]);
    expect(h.replies().map((r) => (r.ok ? r.result : r.error))).toEqual([
      { handled: true },
      { handled: false },
    ]);
    expect(h.events).toContainEqual({ v: 1, type: "pairing", state: "code", code: "ABCD-1234" });
    expect(h.logs.join("\n")).not.toContain("very-secret-link-key");
    await restart?.();
    expect(h.stops).toEqual(["restart: connected"]);
    expect(h.starts()).toBe(2);
    h.host.input(`${line({ id: "3", cmd: "shutdown", reason: "quit" })}\n`);
    expect(await h.host.ended).toBe("quit");
  });

  it("a shutdown during a restart's stop waits for that stop", async () => {
    let restart: (() => Promise<void>) | undefined;
    const h = harness({
      stopMs: 50,
      connect: (_emit, r) => {
        restart = r;
        return { open: async () => {}, tick: async () => {}, resume: () => {} };
      },
    });
    await h.host.begin();
    const restarting = restart?.();
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    expect(h.stops).toEqual(["restart: connected"]);
    expect(await h.host.end("quit")).toBe("quit");
    expect(h.stopsDone()).toBe(1);
    await restarting;
    expect(h.starts()).toBe(1);
    expect(h.exits).toEqual([]);
  });

  it("a shutdown waits for a connector tick in flight, and starts no new one", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let ticks = 0;
    let settled = false;
    const h = harness({
      connectTickMs: 5,
      connect: () => ({
        open: async () => {},
        tick: async () => {
          if (++ticks === 1) {
            await gate;
            settled = true;
          }
        },
        resume: () => {},
      }),
    });
    const begun = h.host.begin();
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    let ended = false;
    void h.host.end("quit").then(() => {
      ended = true;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(ended).toBe(false);
    expect(ticks).toBe(1);
    release();
    expect(await h.host.ended).toBe("quit");
    expect(settled).toBe(true);
    await begun;
    expect(ticks).toBe(1);
  });

  it("export writes the zip at an absolute .zip path; the path is never logged (A§11)", async () => {
    const written: string[] = [];
    const h = harness({
      exportDiagnostics: (p) => {
        if (p.includes("fail")) throw Object.assign(new Error(p), { code: "EACCES" });
        written.push(p);
      },
    });
    await h.host.begin();
    await h.send({ id: "1", cmd: "export", path: "/Users/someone/Desktop/diag.zip" });
    await h.send({ id: "2", cmd: "export", path: "Desktop/diag.zip" });
    await h.send({ id: "3", cmd: "export", path: "/Users/someone/Desktop/diag.txt" });
    await h.send({ id: "4", cmd: "export", path: "/Users/someone/fail/diag.zip" });
    expect(written).toEqual(["/Users/someone/Desktop/diag.zip"]);
    expect(h.replies()).toEqual([
      {
        v: 1,
        type: "reply",
        id: "1",
        ok: true,
        result: { path: "/Users/someone/Desktop/diag.zip" },
      },
      { v: 1, type: "reply", id: "2", ok: false, error: { code: "bad_arguments", detail: "path" } },
      { v: 1, type: "reply", id: "3", ok: false, error: { code: "bad_arguments", detail: "path" } },
      { v: 1, type: "reply", id: "4", ok: false, error: { code: "failed", detail: "EACCES" } },
    ]);
    expect(h.logs.join("\n")).not.toContain("someone");
  });

  it("answer/retry (a run process without them), export, check, remove: not implemented", async () => {
    const h = harness();
    await h.host.begin();
    await h.send({ id: "a", cmd: "answer", questionId: "q", choice: "later" });
    await h.send({ id: "t", cmd: "retry", bindingId: "b1" });
    await h.send({ id: "c", cmd: "check" });
    await h.send({ id: "e", cmd: "export", path: "/tmp/x.zip" });
    await h.send({ id: "r", cmd: "remove", bindingId: "b1" });
    expect(h.replies().map((r) => [r.id, !r.ok && r.error.code])).toEqual([
      ["a", "not_implemented"],
      ["t", "not_implemented"],
      ["c", "not_implemented"],
      ["e", "not_implemented"],
      ["r", "not_implemented"],
    ]);
  });

  it("remove goes to the run process's op remove; unresolved work fails until ack (A§6.3)", async () => {
    const calls: [string, boolean][] = [];
    const h = harness({
      remove: async (b, ack) => {
        calls.push([b, ack]);
        return ack ? { state: "executing" } : { state: "rejected", code: "unresolved_work" };
      },
    });
    await h.host.begin();
    await h.send({ id: "r1", cmd: "remove", bindingId: "b1" });
    await h.send({ id: "r2", cmd: "remove", bindingId: "b1", ack: true });
    expect(calls).toEqual([
      ["b1", false],
      ["b1", true],
    ]);
    expect(h.replies()).toEqual([
      {
        v: 1,
        type: "reply",
        id: "r1",
        ok: false,
        error: { code: "failed", detail: "unresolved_work" },
      },
      { v: 1, type: "reply", id: "r2", ok: true, result: { state: "executing" } },
    ]);
  });

  it("depart replies at its admission, tells the phases as departure events, restarts after a disconnect", async () => {
    let tell: ((e: { op: "disconnect"; state: "removing" | "done" }) => void) | undefined;
    const h = harness({
      depart: (op, a) =>
        a.ack === true
          ? { state: "removing", op }
          : { state: "rejected", code: "unresolved_work", detail: '{"effecting":2}' },
      onDeparture: (l) => {
        tell = l;
        return () => {};
      },
    });
    await h.host.begin();
    await h.send({ id: "d1", cmd: "depart", op: "disconnect" });
    await h.send({ id: "d2", cmd: "depart", op: "disconnect", ack: true });
    expect(h.replies()).toEqual([
      {
        v: 1,
        type: "reply",
        id: "d1",
        ok: false,
        error: { code: "failed", detail: "unresolved_work", data: { effecting: 2 } },
      },
      { v: 1, type: "reply", id: "d2", ok: true, result: { op: "disconnect", state: "removing" } },
    ]);
    tell?.({ op: "disconnect", state: "removing" });
    expect(h.starts()).toBe(1);
    tell?.({ op: "disconnect", state: "done" });
    for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    expect(h.events.filter((e) => e.type === "departure")).toEqual([
      { v: 1, type: "departure", op: "disconnect", state: "removing" },
      { v: 1, type: "departure", op: "disconnect", state: "done" },
    ]);
    // The base installation is retired: the process starts again; the host runs on, no STOP.
    expect(h.starts()).toBe(2);
    expect(h.exits).toEqual([]);
    expect(existsSync(join(home, STOP_FILE))).toBe(false);
  });

  it("check replies with every row; injected failures show as each row's error", async () => {
    const fail = (code: string) => () => ({ state: "error" as const, code });
    const h = harness({
      check: () =>
        runCheck({
          tcc: fail("tcc_denied"),
          signature: () => ({ state: "error", code: "nested-cdhash", artifactSliceId: "s1" }),
          server: fail("server_429"),
          clock: fail("clock_behind"),
          manifest: () => ({ state: "error", code: "withdrawn", certTestMode: false }),
          autostart: () => {
            throw new Error("SMAppService");
          },
          control: fail("commit_failed"),
        }),
    });
    await h.host.begin();
    await h.send({ id: "k", cmd: "check" });
    expect(h.replies()).toEqual([
      {
        v: 1,
        type: "reply",
        id: "k",
        ok: true,
        result: {
          tcc: { state: "error", code: "tcc_denied" },
          signature: { state: "error", code: "nested-cdhash", artifactSliceId: "s1" },
          server: { state: "error", code: "server_429" },
          clock: { state: "error", code: "clock_behind" },
          manifest: { state: "error", code: "withdrawn", certTestMode: false },
          autostart: { state: "error", code: "probe_failed" },
          control: { state: "error", code: "commit_failed" },
        },
      },
    ]);
  });

  it("answers a bad line with a reply, and goes on", async () => {
    const h = harness();
    await h.host.begin();
    h.host.input("{oops\n");
    await h.send({ id: "x", cmd: "teleport" });
    await h.send({ id: "y", cmd: "pause" });
    expect(h.replies().map((r) => [r.id, r.ok ? "ok" : r.error.code])).toEqual([
      [null, "bad_line"],
      ["x", "unknown_command"],
      ["y", "ok"],
    ]);
  });
});

describe("serveApp and main run --app", () => {
  it("is refused while another run holds run.lock", async () => {
    const release = takeRunLock(home);
    expect(typeof release).toBe("function");
    const logs: string[] = [];
    const r = await serveApp({
      home,
      version: "t",
      lock: () => takeRunLock(home),
      start: async () => ({ stop: async () => {} }),
      sections: () => [],
      io: { input: new PassThrough(), write: () => {} },
      log: (l) => logs.push(l),
      signals: false,
    });
    expect(r).toEqual({ held: process.pid });
    (release as () => void)();
  });

  it("runs over stdio through main: hello, status, shutdown{update}, exit 0, no STOP", async () => {
    const paths = bridgePaths(
      { LFCP_BRIDGE_HOME: home, LFCP_BRIDGE_LOGS: join(home, "logs") },
      home,
    );
    const db = openBridgeDatabase(paths.database);
    const stops: string[] = [];
    const rt = {
      paths,
      db,
      config: { bridgeInstanceId: "i-test" },
      startProcess: async () => ({ stop: async (why?: string) => void stops.push(why ?? "") }),
      close: async () => db.close(),
    } as unknown as Runtime;
    const input = new PassThrough();
    const out: string[] = [];
    const err: string[] = [];
    const done = main(["run", "--app"], {
      out: (l) => err.push(l),
      err: (l) => err.push(l),
      runtime: async () => rt,
      app: { input, write: (l) => out.push(l) },
      // Never the machine's ~/Library/LaunchAgents (test/first-run-05.test.ts covers the retirement).
      launchAgent05: { path: join(home, "no-agent.plist"), home, launchctl: () => {} },
    });
    for (let i = 0; i < 50 && out.length < 3; i++) await new Promise((r) => setTimeout(r, 5));
    expect(existsSync(join(home, "run.lock"))).toBe(true);
    input.write(`${line({ id: "1", cmd: "openURL", url: SECRET_URL })}\n`);
    input.write(`${line({ id: "2", cmd: "shutdown", reason: "update" })}\n`);
    expect(await done).toBe(EXIT.OK);
    const events = out.map((l) => JSON.parse(l));
    expect(events.map((e) => e.type)).toEqual([
      "hello",
      "status",
      "status",
      "reply",
      "pairing",
      "reply",
      "status",
    ]);
    expect(events[2]).toMatchObject({ state: "running", sections: [] });
    // The base connection is wired: a link it cannot read fails at once, without the secret.
    expect(events[3]).toMatchObject({ ok: true, result: { handled: true } });
    expect(events[4]).toEqual({ v: 1, type: "pairing", state: "failed", reason: "invalid_link" });
    expect(events[6]).toMatchObject({ state: "stopping", reason: "update" });
    expect(stops).toEqual(["shutdown: update"]);
    expect(existsSync(join(home, STOP_FILE))).toBe(false);
    expect(existsSync(join(home, "run.lock"))).toBe(false);
    expect(err.join("\n")).not.toContain("very-secret-link-key");
  });
});

describe("the deadline in a real process", () => {
  let child: ChildProcess | undefined;
  afterEach(() => {
    // Never leave the fixture running, whatever the test did.
    if (child !== undefined && child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    child = undefined;
  });

  it("a stop that never ends: exit EXIT_DEADLINE after the deadline, run.lock kept, no STOP", async () => {
    // The fixture from src/ (esbuild, a few ms): independent of dist/ and of any earlier build.
    const bundle = join(home, "fixture.mjs");
    await build({
      entryPoints: [fileURLToPath(new URL("./fixtures/app-deadline.ts", import.meta.url))],
      outfile: bundle,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node24",
      logLevel: "silent",
    });
    const data = join(home, "data");
    const c = spawn(process.execPath, [bundle, data, "300"], { stdio: "pipe" });
    child = c;
    let out = "";
    let err = "";
    c.stdout.on("data", (d) => {
      out += d;
    });
    c.stderr.on("data", (d) => {
      err += d;
    });
    const exited = new Promise<number | null>((r) => c.on("exit", r));
    for (let i = 0; i < 300 && !out.includes('"state":"running"'); i++)
      await new Promise((r) => setTimeout(r, 10));
    expect(out, err).toContain('"state":"running"');
    const t0 = Date.now();
    c.stdin.write(`${line({ id: "1", cmd: "shutdown", reason: "update" })}\n`);
    // stdin stays open, as the shell keeps it: only the deadline can end this process.
    const code = await Promise.race([
      exited,
      new Promise<"timeout">((r) => setTimeout(() => r("timeout"), 5_000)),
    ]);
    expect(code, err).toBe(EXIT_DEADLINE);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250);
    expect(err).toContain("app: shutdown deadline passed with work still running; exiting");
    expect(err).not.toContain("fixture: ended");
    // Not released under work that still ran: its pid is dead now, the next host takes it over.
    expect(readFileSync(join(data, "run.lock"), "utf8").trim()).toBe(String(c.pid));
    expect(typeof takeRunLock(data)).toBe("function");
    expect(existsSync(join(data, STOP_FILE))).toBe(false);
  }, 15_000);
});
