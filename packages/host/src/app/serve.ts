// `lfcp-bridge run --app`: the host under LFCP Bridge.app (A§1, A§2.3, PLAN §E-004). Commands
// come on stdin, events and replies go to stdout (src/app/ipc.ts). Commands run one at a time, in
// order of arrival; none of them waits for the run process to start.
//
// | command          | here                                                                    |
// |------------------|-------------------------------------------------------------------------|
// | pause            | STOP (db/stop.ts): permanent until resume (A§6.3)                       |
// | resume           | STOP removed; a run process that could not start is tried again          |
// | shutdown{reason} | at once, even while the run process starts: no new effect (the process's |
// |                  | own stop gate), what is in flight finishes, exit 0. Never STOP — update, |
// |                  | quit and logout continue at the next start (A§6.3)                      |
// | openURL{url}     | lfcp-bridge://connect: the base connection (src/app/connect.ts), not     |
// |                  | awaited; its progress comes as pairing/callback events. Never logged     |
// | export{path}     | the diagnostics zip (src/diag/export.ts) at path: absolute, .zip         |
// | answer{questionId,choice} | the run process's answer (E-042): the same control_exec      |
// |                  | admission as an answer in `C`; ok with its state, or failed{code}       |
// | retry{bindingId} | the menu's [Try again] (E-008): op retry-helper through the same         |
// |                  | control_exec, with its limits (E-043); replied as answer                 |
// | check            | the Check window (src/app/check.ts): ok with result, one row per check   |
// | remove{bindingId,ack} | Remove from Reminders (A§6.3): op remove through the same          |
// |                  | control_exec, replied at its outcome (past the wait): failed{unresolved_ |
// |                  | work, data: counts} until a repeat with ack; ok{state, detail?: marker}  |
// | depart{op,ack,anyway} | Uninstall / Disconnect from Obsidian (control/depart-op.ts): replied at  |
// |                  | its admission, ok{op, state} or failed{unresolved_work, data: counts};    |
// |                  | its phases come as `departure` events (told again after a restart); a     |
// |                  | finished disconnect restarts the run process without the base installation|
// | codeIdentity     | the answer to a codeCheck event (the write gate, A§9.1): taken at once,  |
// |                  | never behind the queue (a start or a support command may be waiting on it)|
//
// stdin closing (the shell is gone) and SIGTERM/SIGINT are a shutdown too: a host without its
// shell would be an orphan that nobody can pause.
//
// The deadline (60 s from the shutdown, A§6.3) covers a start in progress and the stop. Past it
// the process exits at once with EXIT_DEADLINE, without releasing run.lock or closing
// bridge.sqlite under work that still runs: committed rows are durable (WAL, synchronous=FULL),
// an effect in flight stays `effecting` for the next start's recovery (§5.7), and the lock's pid
// is dead, so the next host takes it over.

import { isAbsolute } from "node:path";
import type { CodeIdentity } from "../artifact/gate.js";
import { UPDATE_BRIDGE_REASON } from "../control/profile.js";
import { resume, stop, stopState } from "../db/stop.js";
import { EXIT } from "../exit.js";
import type { RunningProcess } from "../runtime.js";
import type { CheckReport } from "./check.js";
import {
  type Command,
  type ErrorCode,
  type Event,
  encodeEvent,
  type HostState,
  LineSplitter,
  parseCommand,
  type SectionStatus,
} from "./ipc.js";
import { listenSupport, type PeerUid, type SupportIo } from "./support.js";

export const SHUTDOWN_WAIT_MS = 60_000;
/** The exit code when the shutdown deadline passed with work still running. */
export const EXIT_DEADLINE = 1;

/** Why the host ends: a shutdown command's reason, the shell gone, or a signal. */
export type EndReason = "update" | "quit" | "logout" | "stdin_closed" | "SIGTERM" | "SIGINT";

type RunProcess = RunningProcess;

/** The shell's code checks (A§9.1 (3)–(5)) for `paths`, bundle-relative Mach-O files. */
export interface ShellCode {
  identity(paths: readonly string[]): Promise<CodeIdentity>;
}

/** How long the host waits for the shell's codeIdentity (its checks read the whole bundle). */
export const CODE_CHECK_WAIT_MS = 60_000;

/** The base connection (src/app/connect.ts, BaseConnect). */
export interface Connector {
  open(url: string): Promise<unknown>;
  /** Periodic: tccGranted — the run process's transport works. */
  tick(tccGranted: boolean): Promise<void>;
  /** At the start: what was under way is shown again. */
  resume(): void;
  /** At the shutdown: queued work never starts; what runs settles. */
  quiesce?(): void;
}

/** The unbind of 0.5's bindings (src/app/legacy-unbind.ts, LegacyUnbind). */
export interface LegacyHook {
  tick(process: RunProcess | undefined): Promise<void>;
  /** At the start: a notice not yet confirmed is shown again. */
  resume(): void;
  seen(): void;
}

export const CONNECT_TICK_MS = 5000;

/** Runs one support command (commands.ts) with the run process of the moment, if any. */
export type SupportRun = (
  argv: readonly string[],
  io: SupportIo,
  process: RunProcess | undefined,
) => Promise<number>;

export interface AppHostOptions {
  /** The bridge's directory (STOP lives there). */
  readonly home: string;
  readonly version: string;
  readonly pid: number;
  /**
   * Starts the run process (Runtime.startProcess). `shuttingDown` turns true at the shutdown: the
   * executor starts no effect from then on, also inside the start's own first pass.
   */
  readonly start: (shuttingDown: () => boolean, shell: ShellCode) => Promise<RunProcess>;
  /** The bindings for the status event. */
  readonly sections: () => readonly SectionStatus[];
  /** One line to stdout (without "\n"). */
  readonly write: (line: string) => void;
  /** One line to the log (stderr). Never given a URL or task data. */
  readonly log: (line: string) => void;
  readonly shutdownWaitMs?: number;
  /** Ends the process at the deadline (default process.exit); tests record it. */
  readonly exit?: (code: number) => void;
  /** The support commands (support.sock); without it they are refused. */
  readonly support?: SupportRun;
  /** Export diagnostics… (A§11): writes the zip at path; without it export is not_implemented. */
  readonly exportDiagnostics?: (path: string) => void;
  readonly codeCheckWaitMs?: number;
  /**
   * The base connection, given the events' writer and `restart` (the run process again: a new
   * base installation opens its C there).
   */
  readonly connect?: (emit: (e: Event) => void, restart: () => Promise<void>) => Connector;
  readonly connectTickMs?: number;
  /** 0.5's bindings, given the events' writer (E-036); without it nothing is unbound. */
  readonly legacy?: (emit: (e: Event) => void) => LegacyHook;
  /** The Check window's rows (src/app/check.ts); without it check is not_implemented. */
  readonly check?: (process: RunProcess | undefined, autostart?: string) => Promise<CheckReport>;
}

/** A safe detail for a failed command: the error's code, never its message (paths, values). */
function failure(e: unknown): string {
  const code = (e as { code?: unknown }).code;
  return typeof code === "string" && /^[A-Z0-9_]{1,32}$/.test(code) ? code : "error";
}

/** An outcome's `events.detail` (JSON of an object) as the reply carries it; else nothing. */
function detailOf(detail: string | undefined): Record<string, unknown> | undefined {
  if (detail === undefined) return undefined;
  try {
    const v: unknown = JSON.parse(detail);
    return typeof v === "object" && v !== null && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export class AppHost {
  readonly #o: AppHostOptions;
  readonly #splitter: LineSplitter;
  #process: RunProcess | undefined;
  #starting: Promise<void> | undefined;
  /** A restart's stop of the run process in progress: the shutdown waits for it too. */
  #stopping: Promise<void> | undefined;
  #state: HostState = "starting";
  #reason: string | undefined;
  #queue: Promise<void> = Promise.resolve();
  /** The support command running now: the shutdown waits for it, within its deadline. */
  #active: Promise<void> | undefined;
  /** A connector-triggered restart holds the queue: a shutdown never waits behind it. */
  #restarting = false;
  #ending: EndReason | undefined;
  #codeSeq = 0;
  readonly #codeWaits = new Map<string, (r: CodeIdentity | Error) => void>();
  readonly #connect: Connector | undefined;
  readonly #legacy: LegacyHook | undefined;
  #connectTimer: ReturnType<typeof setInterval> | undefined;
  /** The connector's work in flight (open, tick): the shutdown waits for it (A§6.3). */
  readonly #connecting = new Set<Promise<unknown>>();
  #ended!: (r: EndReason) => void;
  /** Resolves when the host has shut down in time (the process exits with 0 then). */
  readonly ended: Promise<EndReason>;

  constructor(o: AppHostOptions) {
    this.#o = o;
    this.#connect = o.connect?.(
      (e) => this.#emit(e),
      () => this.#restartProcess(),
    );
    this.#legacy = o.legacy?.((e) => this.#emit(e));
    this.ended = new Promise((r) => {
      this.#ended = r;
    });
    this.#splitter = new LineSplitter(
      (line) => {
        const code = parseCommand(line);
        if (code.ok && code.envelope.command.cmd === "codeIdentity") {
          this.#ok(code.envelope.id);
          const c = code.envelope.command;
          const wait = this.#codeWaits.get(c.requestId);
          this.#codeWaits.delete(c.requestId);
          wait?.("error" in c.identity ? new Error(c.identity.error) : c.identity);
          return;
        }
        // A support command may hold the queue for long: a shutdown never waits behind it — its
        // reply, the stop of effects and the deadline start at once (review #35-3).
        if (this.#active !== undefined || this.#restarting) {
          const parsed = parseCommand(line);
          if (parsed.ok && parsed.envelope.command.cmd === "shutdown") {
            this.#ok(parsed.envelope.id);
            this.#shutdown(parsed.envelope.command.reason);
            return;
          }
        }
        void this.#enqueue(() => this.#line(line));
      },
      () => this.#emit({ type: "reply", id: null, ok: false, error: { code: "bad_line" } }),
    );
  }

  /** hello, then the run process (not awaited by commands). */
  async begin(): Promise<void> {
    this.#emit({ type: "hello", version: this.#o.version, pid: this.#o.pid });
    this.#status();
    this.#legacy?.resume();
    this.#connect?.resume();
    if (this.#connect !== undefined || this.#legacy !== undefined) {
      this.#connectTimer = setInterval(
        () => void this.#connectTick(),
        this.#o.connectTickMs ?? CONNECT_TICK_MS,
      );
    }
    await this.#startProcess();
    void this.#connectTick();
  }

  #connectTick(): Promise<void> {
    if (this.#ending !== undefined) return Promise.resolve();
    const granted = this.#process?.transport?.status().state === "ok";
    const legacy = this.#legacy;
    if (legacy !== undefined)
      void this.#track(
        legacy.tick(this.#process).catch((e: unknown) => {
          this.#o.log(`app: unbind of 0.5 bindings failed: ${failure(e)}`);
        }),
      );
    if (this.#connect === undefined) return Promise.resolve();
    return this.#track(
      this.#connect.tick(granted).catch((e: unknown) => {
        this.#o.log(`app: connect failed: ${failure(e)}`);
      }),
    );
  }

  /** Remembers a connector job until it settles; the shutdown awaits the set. */
  #track<T>(job: Promise<T>): Promise<T> {
    const done = job.then(
      () => undefined,
      () => undefined,
    );
    this.#connecting.add(done);
    void done.then(() => this.#connecting.delete(done));
    return job;
  }

  /** The run process stopped and started again, in the queue (a new base installation). */
  #restartProcess(): Promise<void> {
    this.#restarting = true;
    return this.#enqueue(async () => {
      try {
        await this.#restartInQueue();
      } finally {
        this.#restarting = false;
      }
    });
  }

  async #restartInQueue(): Promise<void> {
    {
      await this.#starting;
      if (this.#ending !== undefined) return;
      const p = this.#process;
      this.#process = undefined;
      const stopping = (async () => {
        try {
          await p?.stop("restart: connected");
        } catch (e) {
          this.#o.log(`app: run process stopped with an error: ${failure(e)}`);
        }
      })();
      this.#stopping = stopping;
      await stopping;
      if (this.#stopping === stopping) this.#stopping = undefined;
      if (this.#ending !== undefined) return;
      await this.#startProcess();
    }
  }

  /** The shell's code checks: a codeCheck event, answered by codeIdentity (or the deadline). */
  readonly shell: ShellCode = {
    identity: (paths) =>
      new Promise((resolve, reject) => {
        const id = `c${++this.#codeSeq}`;
        const timer = setTimeout(() => {
          this.#codeWaits.delete(id);
          reject(new Error("the shell did not answer the code check"));
        }, this.#o.codeCheckWaitMs ?? CODE_CHECK_WAIT_MS);
        this.#codeWaits.set(id, (r) => {
          clearTimeout(timer);
          if (r instanceof Error) reject(r);
          else resolve(r);
        });
        this.#emit({ type: "codeCheck", id, paths });
      }),
  };

  /** Bytes from stdin. */
  input(chunk: string): void {
    this.#splitter.push(chunk);
  }

  /**
   * A support command (A§7.3): in the one queue of commands, serialized with the passes. It waits
   * for a start in progress outside the queue (pause and shutdown never wait behind it).
   */
  async support(argv: readonly string[], io: SupportIo): Promise<number> {
    await this.#starting;
    let code: number = EXIT.INTERNAL;
    await this.#enqueue(async () => {
      const run = this.#o.support;
      if (this.#ending !== undefined || run === undefined) {
        io.err(
          run === undefined ? "support commands are not available" : "the bridge is shutting down",
        );
        code = EXIT.STOPPED;
        return;
      }
      const p = this.#process;
      const job = () => run(argv, io, p);
      const active = (async () => {
        try {
          code = p?.exclusive === undefined ? await job() : await p.exclusive(job);
        } catch (e) {
          this.#o.log(`app: support command failed: ${failure(e)}`);
          io.err("internal error (lfcp-bridge log)");
          code = EXIT.INTERNAL;
        }
      })();
      this.#active = active;
      try {
        await active;
      } finally {
        this.#active = undefined;
      }
      // stop / resume change the state the menu shows.
      this.#settle();
      this.#status();
    });
    return code;
  }

  /** stdin closed, or a signal: at once, not behind the queue. */
  end(why: EndReason): Promise<EndReason> {
    this.#shutdown(why);
    return this.ended;
  }

  #enqueue(job: () => Promise<void>): Promise<void> {
    this.#queue = this.#queue.then(job, job).catch((e: unknown) => {
      this.#o.log(`app: internal error: ${failure(e)}`);
    });
    return this.#queue;
  }

  #emit(e: Event): void {
    this.#o.write(encodeEvent(e));
  }

  #status(): void {
    let sections: readonly SectionStatus[] = [];
    try {
      sections = this.#o.sections();
    } catch (e) {
      this.#o.log(`app: sections unavailable: ${failure(e)}`);
    }
    this.#emit({
      type: "status",
      state: this.#state,
      ...(this.#reason === undefined ? {} : { reason: this.#reason }),
      sections,
    });
  }

  #settle(): void {
    if (this.#ending !== undefined || this.#process === undefined) return;
    this.#state = stopState(this.#o.home) === undefined ? "running" : "paused";
    // A§3.5a: a `C` newer than this bridge knows is never run; the shell says to update.
    this.#reason = this.#process.updateRequired?.() === true ? UPDATE_BRIDGE_REASON : undefined;
  }

  /** Starts the run process once at a time; a shutdown during it stops what it brings. */
  #startProcess(): Promise<void> {
    if (this.#ending !== undefined || this.#process !== undefined) return Promise.resolve();
    if (this.#starting !== undefined) return this.#starting;
    this.#state = "starting";
    this.#reason = undefined;
    const run = (async () => {
      try {
        const p = await this.#o.start(() => this.#ending !== undefined, this.shell);
        if (this.#ending !== undefined) {
          // Started after the shutdown: stop it at once (bounded by the shutdown's deadline).
          this.#o.log("app: run process started after shutdown; stopping it");
          this.#process = p;
          return;
        }
        this.#process = p;
        p.onQuestion?.((q) => this.#emit({ type: "question", ...q }));
        p.onDeparture?.((e) => {
          this.#emit({ type: "departure", ...e });
          // The base installation is retired: the process opens the active ones only.
          if (e.op === "disconnect" && e.state === "done") void this.#restartProcess();
        });
        this.#o.log("app: run process started");
        this.#settle();
      } catch (e) {
        if (this.#ending !== undefined) return;
        // Not fatal: the shell shows it, the person can resume (try again) or quit.
        this.#state = "unavailable";
        this.#reason = "start_failed";
        this.#o.log(`app: run process failed to start: ${(e as Error).message}`);
      } finally {
        this.#starting = undefined;
      }
      this.#status();
    })();
    this.#starting = run;
    return run;
  }

  async #line(line: string): Promise<void> {
    const parsed = parseCommand(line);
    if (!parsed.ok) {
      this.#fail(parsed.id, parsed.code, parsed.detail);
      return;
    }
    const { id, command } = parsed.envelope;
    if (this.#ending !== undefined) {
      this.#fail(id, "shutting_down");
      return;
    }
    try {
      this.#run(id, command);
    } catch (e) {
      this.#o.log(`app: ${command.cmd} failed: ${failure(e)}`);
      this.#fail(id, "failed", failure(e));
    }
  }

  #fail(
    id: string | null,
    code: ErrorCode,
    detail?: string,
    data?: Readonly<Record<string, unknown>>,
  ): void {
    this.#emit({
      type: "reply",
      id,
      ok: false,
      error: {
        code,
        ...(detail === undefined ? {} : { detail }),
        ...(data === undefined ? {} : { data }),
      },
    });
  }

  #ok(id: string, result?: Record<string, unknown>): void {
    this.#emit({ type: "reply", id, ok: true, ...(result === undefined ? {} : { result }) });
  }

  /** Synchronous: nothing here waits for the run process. */
  #run(id: string, c: Command): void {
    switch (c.cmd) {
      case "pause":
        stop(this.#o.home, "Pause syncing (menu)");
        this.#o.log("app: paused (STOP written)");
        this.#ok(id);
        this.#settle();
        this.#status();
        return;
      case "resume":
        resume(this.#o.home);
        this.#o.log("app: resumed (STOP removed)");
        this.#ok(id);
        if (this.#process === undefined) {
          if (this.#starting === undefined) {
            void this.#startProcess();
            this.#status();
          }
        } else {
          this.#settle();
          this.#status();
        }
        return;
      case "openURL": {
        const connect = this.#connect !== undefined && c.url.startsWith("lfcp-bridge://connect");
        this.#o.log(`app: openURL received${connect ? " (connect)" : ""}`);
        // Not awaited: the request goes to the server (BaseConnect serializes its own steps).
        if (connect && this.#connect !== undefined) {
          void this.#track(this.#connect.open(c.url)).catch(() => undefined);
        }
        this.#ok(id, { handled: connect });
        return;
      }
      case "export":
        if (this.#o.exportDiagnostics === undefined) {
          this.#fail(id, "not_implemented", c.cmd);
          return;
        }
        if (!isAbsolute(c.path) || !c.path.endsWith(".zip")) {
          this.#fail(id, "bad_arguments", "path");
          return;
        }
        // Synchronous: the reads see one state of bridge.sqlite. The path is never logged.
        this.#o.exportDiagnostics(c.path);
        this.#o.log("app: diagnostics exported");
        this.#ok(id, { path: c.path });
        return;
      case "legacyNoticeSeen":
        this.#legacy?.seen();
        this.#ok(id);
        return;
      case "codeIdentity":
        // Taken before the queue (the constructor); a late one is only acknowledged.
        this.#ok(id);
        return;
      case "answer":
      case "retry":
      case "remove": {
        const p = this.#process;
        const run =
          c.cmd === "answer"
            ? p?.answer?.bind(p, c.questionId, c.choice)
            : c.cmd === "retry"
              ? p?.retry?.bind(p, c.bindingId)
              : p?.remove?.bind(p, c.bindingId, c.ack);
        if (run === undefined) {
          this.#fail(id, "not_implemented", c.cmd);
          return;
        }
        // Not behind the queue's wait: the admission is synchronous in the run process.
        run().then(
          (r: { state: string; code?: string; detail?: string }) => {
            // The outcome's detail (remove): the counts of unresolved work, a marker that stayed.
            const data = detailOf(r.detail);
            if (r.state === "rejected" || r.state === "stale" || r.state === "failed")
              this.#fail(id, "failed", r.code ?? r.state, data);
            else this.#ok(id, { state: r.state, ...(data === undefined ? {} : { detail: data }) });
          },
          (e) => this.#fail(id, "failed", failure(e)),
        );
        return;
      }
      case "depart": {
        const r = this.#process?.depart?.(c.op, { ack: c.ack, anyway: c.anyway });
        if (r === undefined) this.#fail(id, "not_implemented", c.cmd);
        else if (r.state === "rejected")
          this.#fail(id, "failed", r.code ?? r.state, detailOf(r.detail));
        else this.#ok(id, { op: r.op ?? c.op, state: r.state });
        return;
      }
      case "check":
        if (this.#o.check === undefined) {
          this.#fail(id, "not_implemented", c.cmd);
          return;
        }
        this.#o.check(this.#process, c.autostart).then(
          (report) => this.#ok(id, { ...report }),
          (e) => this.#fail(id, "failed", failure(e)),
        );
        return;
      case "shutdown":
        this.#ok(id);
        this.#shutdown(c.reason);
        return;
    }
  }

  #shutdown(why: EndReason): void {
    if (this.#ending !== undefined) return;
    this.#ending = why;
    if (this.#connectTimer !== undefined) clearInterval(this.#connectTimer);
    this.#connect?.quiesce?.();
    this.#state = "stopping";
    this.#reason = why;
    this.#status();
    this.#o.log(`app: shutting down (${why})`);
    const deadline = setTimeout(() => {
      this.#o.log("app: shutdown deadline passed with work still running; exiting");
      (this.#o.exit ?? ((code: number) => process.exit(code)))(EXIT_DEADLINE);
    }, this.#o.shutdownWaitMs ?? SHUTDOWN_WAIT_MS);
    void (async () => {
      // A start in progress is waited for (it cannot be cancelled midway); its effects are already
      // held by the shuttingDown signal given to it. What it brought is stopped after it. A
      // restart's stop in progress is waited for too (the process it stops is no longer #process).
      await this.#stopping;
      await this.#starting;
      const p = this.#process;
      this.#process = undefined;
      try {
        await p?.stop(`shutdown: ${why}`);
      } catch (e) {
        this.#o.log(`app: run process stopped with an error: ${failure(e)}`);
      }
      // Without a run process nothing above waited for it; it never rejects.
      await this.#active;
      // The connector's open and tick in flight finish before bridge.sqlite closes and run.lock
      // is released; none starts now (#connectTick and openURL refuse once #ending is set). A
      // job may start another one's tracking only before #ending, so the set only shrinks here.
      while (this.#connecting.size > 0) await Promise.all([...this.#connecting]);
      clearTimeout(deadline);
      this.#ended(why);
    })();
  }
}

export interface AppIo {
  /** stdin: commands. */
  readonly input: NodeJS.ReadableStream;
  /** stdout: one line (without "\n"). */
  readonly write: (line: string) => void;
}

const SIGNALS = ["SIGTERM", "SIGINT"] as const;

/**
 * Runs the host for the shell until shutdown: run.lock as `run`, then AppHost over stdio. A held
 * run.lock is not served: the shell sees the host exit and restarts it with its back-off.
 */
export async function serveApp(o: {
  readonly home: string;
  readonly version: string;
  readonly lock: () => (() => void) | { readonly held: number };
  readonly start: AppHostOptions["start"];
  readonly sections: AppHostOptions["sections"];
  readonly io: AppIo;
  readonly log: (line: string) => void;
  /** Tests leave the process's signal handlers alone. */
  readonly signals?: boolean;
  readonly shutdownWaitMs?: number;
  readonly exit?: (code: number) => void;
  readonly exportDiagnostics?: AppHostOptions["exportDiagnostics"];
  readonly connect?: AppHostOptions["connect"];
  readonly legacy?: AppHostOptions["legacy"];
  readonly check?: AppHostOptions["check"];
  /** support.sock (src/app/support.ts) and its commands. */
  readonly support?: {
    readonly path: string;
    readonly uid: number;
    readonly peerUid: PeerUid | undefined;
    readonly run: SupportRun;
  };
}): Promise<EndReason | { readonly held: number }> {
  const lock = o.lock();
  if (typeof lock !== "function") {
    o.log(`run --app: another lfcp-bridge run is running (pid ${lock.held})`);
    return lock;
  }
  const host = new AppHost({
    home: o.home,
    version: o.version,
    pid: process.pid,
    start: o.start,
    sections: o.sections,
    write: o.io.write,
    log: o.log,
    ...(o.shutdownWaitMs === undefined ? {} : { shutdownWaitMs: o.shutdownWaitMs }),
    ...(o.exit === undefined ? {} : { exit: o.exit }),
    ...(o.support === undefined ? {} : { support: o.support.run }),
    ...(o.exportDiagnostics === undefined ? {} : { exportDiagnostics: o.exportDiagnostics }),
    ...(o.connect === undefined ? {} : { connect: o.connect }),
    ...(o.legacy === undefined ? {} : { legacy: o.legacy }),
    ...(o.check === undefined ? {} : { check: o.check }),
  });
  // Not fatal: the menu works without it; support sees the log line.
  const server =
    o.support === undefined
      ? undefined
      : await listenSupport({
          path: o.support.path,
          uid: o.support.uid,
          peerUid: o.support.peerUid,
          run: (argv, io) => host.support(argv, io),
          log: o.log,
        }).catch((e: unknown) => {
          o.log(`run --app: support socket unavailable: ${failure(e)} ${(e as Error).message}`);
          return undefined;
        });
  const onData = (chunk: Buffer | string) => host.input(String(chunk));
  const onEnd = () => void host.end("stdin_closed");
  const onSignal = (s: NodeJS.Signals) => void host.end(s as EndReason);
  o.io.input.setEncoding?.("utf8");
  o.io.input.on("data", onData);
  o.io.input.on("end", onEnd);
  if (o.signals !== false) for (const s of SIGNALS) process.on(s, onSignal);
  try {
    await host.begin();
    return await host.ended;
  } finally {
    o.io.input.off("data", onData);
    o.io.input.off("end", onEnd);
    o.io.input.pause();
    if (o.signals !== false) for (const s of SIGNALS) process.off(s, onSignal);
    await server?.close();
    lock();
  }
}
