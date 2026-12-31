// The run process of lfcp-bridge (D-010 r4 §2, §5.1–§5.9, §7.6; PR 9b): the pieces of PRs 3–13
// in one loop.
//
// start:  Safe Mode (runs) → open the bound sections, start the SectionHosts → ownership check of
//         every binding (§6.5) → recover open intents (§5.7) → the helper's write mode → a full
//         pass of every binding → the triggers.
// a pass of one binding (one at a time per binding; a trigger during a pass runs it again after):
//         plan (PR 8, recorded in runs) → only an approved binding the write gate allows applies
//         (B16: a verification binding, or writesVerified) → LinkApplier checks the whole pass and
//         applies the link transitions (PR 12) → the "bases" / "shadow" decisions → the prepared
//         intents run (PR 7), with every due retry. Anything else stays a dry run.
// triggers (§5.1): a section's remote or rebuilt nodes, lfcp_live coming back, the transport's
//         change hint (EventKit: coarse) — debounced 400 ms, at most 3 s; wake → the ownership
//         check again, networkBack, a full pass; a timer: a full pass every 15 min.
// delivery (§5.9): every batch status of a section goes to deliver().
// stop:   the triggers off, the passes in flight finished, the process run closed.

import type { RemindersTransport } from "@openlfcp/bridge-reminders";
import type { BatchStatus, Receipt } from "@openlfcp/client";
import {
  type DataUnitId,
  dataUnitId,
  fromHex,
  type PrincipalId,
  type ResourceId,
  resourceId,
  toHex,
} from "@openlfcp/core";
import { legacyPendingBindings } from "../app/legacy-unbind.js";
import type { ControlPort } from "../control/client.js";
import { markCompleteCheck } from "../control/status.js";
import { TryAgain } from "../db/attention.js";
import type { BridgeDatabase } from "../db/database.js";
import { Holds } from "../db/holds.js";
import { certificationTest } from "../db/instance-flags.js";
import { Journal } from "../db/journal.js";
import { errorCode } from "../diag/errors.js";
import { Executor, type Gates, type Outcome } from "../executor/executor.js";
import { Runs } from "../executor/safe-mode.js";
import { type AccessChange, applyAccessHolds } from "../lfcp/access.js";
import { deliver, type ResendPort } from "../lfcp/delivery.js";
import type { LiveChange } from "../lfcp/live.js";
import type { GuardedCommit, GuardedCommitResult, RebuiltEvent } from "../lfcp/section-host.js";
import { OwnershipGuard } from "../ownership.js";
import { recordDecisions } from "../reconcile/bases.js";
import { bridgeHandler, currentLfcp } from "../reconcile/handler.js";
import { LinkApplier } from "../reconcile/links.js";
import { Pass } from "../reconcile/pass.js";
import type { LfcpReader } from "../reconcile/section-view.js";

/** What the process needs of a SectionHost (the real one, or a test's). */
export interface SectionHostPort extends LfcpReader {
  open(resource: ResourceId): Promise<void>;
  isOpen(resource: ResourceId): boolean;
  start(): void;
  stop(): Promise<void>;
  commitGuarded(c: GuardedCommit): Promise<GuardedCommitResult>;
  /** Drops refused own units and rolls the replica back (Try again on a partly-synced binding). */
  dropRejected?(resource: ResourceId, unitIds: readonly DataUnitId[]): Promise<void>;
  onNodesChanged(
    listener: (
      resource: ResourceId,
      e: { readonly origin: "local" | "remote" | "rebuild" },
    ) => void,
  ): () => void;
  onRebuilt(listener: (e: RebuiltEvent) => void): () => void;
  onLiveChange(listener: (c: LiveChange) => void): () => void;
  onBatch(listener: (resource: ResourceId, b: BatchStatus) => void): () => void;
  networkBack(): void;
  readonly connected: boolean;
  /** The last upgrade was refused with HTTP 429 (SectionHost.refused429). */
  readonly refused429?: boolean;
}

/** One installation of the bridge: its SectionHost, its access readiness, who it is. */
export interface InstallationPorts {
  readonly id: string;
  readonly host: SectionHostPort;
  receipt(resource: ResourceId, operationId: string): Promise<Receipt | undefined>;
  /** access_checked_now / offline_commit_allowed (§5.3; an AccessTracker). */
  readonly access: {
    accessCheckedNow(resource: ResourceId): boolean;
    offlineCommitAllowed(resource: ResourceId): boolean;
    /** Answers as they come (an AccessTracker): the process sets or lifts access_refused (§5.9). */
    onChange?(listener: (c: AccessChange) => void): () => void;
  };
  /** The person's root as a PrincipalRef, for the filter (deviceIdentity). */
  readonly me?: string;
  /** This installation's Principal: created_by of imported Tasks. */
  readonly createdBy?: PrincipalId;
  /** A blocked batch (§5.9): the access tracker asks revocationStatus. */
  readonly onBlocked?: (resourceHex: string) => void;
  /** The service resource `C` of this installation, open on its host (A§3.3–3.5). */
  readonly control?: ControlPort;
  /** A `C` with a profile newer than known is paired: not opened, its requests never run (A§3.5a). */
  readonly controlNewer?: boolean;
}

export type WriteModeTransport = RemindersTransport & {
  setWriteMode?: (mode: "off" | "bootstrap" | "verification" | "verified") => Promise<void>;
};

export interface BridgeProcessOptions {
  readonly db: BridgeDatabase;
  readonly transport: WriteModeTransport;
  readonly installations: readonly InstallationPorts[];
  /** This bridge's instance id (config.json): its ownership markers (§6.5). */
  readonly instanceId: string;
  /** The write gate by the manifests (A§9.1, E-051): normal bindings write only when true. */
  readonly writesVerified: () => boolean;
  /** STOP is set (§7.3). */
  readonly stopped: () => boolean;
  /**
   * The app's host is shutting down (src/app/serve.ts), possibly before stop() can be called (the
   * start, with its first pass, still runs): no effect starts. Only the executor's gate reads it.
   */
  readonly shuttingDown?: () => boolean;
  readonly timeZone?: string;
  readonly now?: () => number;
  readonly debounceMs?: number;
  readonly maxDelayMs?: number;
  readonly fullEveryMs?: number;
  /**
   * How often the control state (STOP, holds, acceptances) is looked at (default 2 s): a change
   * by `stop` / `resume` / `resume --accept` from another process wakes a full pass.
   */
  readonly controlEveryMs?: number;
  /**
   * How many times the helper stalled on `binding`'s list so far (run/machine.ts ListStalls): a
   * pass during which it grew did not recover a [Try again] of helper_stall (A§7.2).
   */
  readonly stallsOf?: (binding: string) => number;
  /**
   * Holds lifted by a person since the last look (helper_unavailable: the supervisor resumes);
   * `lifts` names each one's binding (helper_stall: that list's stalls are forgotten).
   */
  readonly onHoldsLifted?: (
    reasons: ReadonlySet<string>,
    lifts: readonly { readonly binding: string; readonly reason: string }[],
  ) => void;
  readonly timers?: {
    setTimeout(fn: () => void, ms: number): unknown;
    clearTimeout(h: unknown): void;
    setInterval(fn: () => void, ms: number): unknown;
    clearInterval(h: unknown): void;
  };
}

export type PassOutcome =
  | {
      readonly kind: "dry";
      readonly runId: string;
      readonly why: "pending_dry_run" | "gate" | "user_off";
    }
  | { readonly kind: "refused"; readonly runId: string; readonly reason: string }
  | { readonly kind: "held"; readonly runId: string; readonly holds: readonly string[] }
  | {
      readonly kind: "applied";
      readonly runId: string;
      readonly outcomes: readonly Outcome[];
      readonly recorded: number;
    }
  | { readonly kind: "skipped"; readonly reason: string };

interface BindingRow {
  id: string;
  installation_id: string;
  resource_id: string;
  state: string;
  verification: number;
}

/** The outcomes of a pass's effects that leave nothing to redo (a complete check, A§3.5). */
const CLEAN: ReadonlySet<Outcome["kind"]> = new Set(["finalized", "superseded", "skipped"]);

const defaultTimers = {
  setTimeout: (fn: () => void, ms: number) => {
    const h = setTimeout(fn, ms);
    h.unref?.();
    return h;
  },
  clearTimeout: (h: unknown) => clearTimeout(h as NodeJS.Timeout),
  setInterval: (fn: () => void, ms: number) => {
    const h = setInterval(fn, ms);
    h.unref?.();
    return h;
  },
  clearInterval: (h: unknown) => clearInterval(h as NodeJS.Timeout),
};

export class BridgeProcess {
  readonly #o: BridgeProcessOptions;
  readonly #now: () => number;
  readonly #timers: NonNullable<BridgeProcessOptions["timers"]>;
  readonly #journal: Journal;
  readonly #holds: Holds;
  readonly #runs: Runs;
  readonly #ownership: OwnershipGuard;
  readonly #executor: Executor;
  readonly #links: LinkApplier;
  /** Every open installation: those of the start, and each one opened since (addInstallation). */
  readonly #installations: Map<string, InstallationPorts>;
  readonly #running = new Map<string, Promise<PassOutcome>>();
  readonly #again = new Set<string>();
  /**
   * Work an applying pass does once it reads Reminders (a partly-synced Try again's reconsidered
   * changes), with the request's order: only a pass whose read starts after it may run it.
   */
  readonly #before = new Map<string, { readonly run: () => void; readonly at: number }>();
  /** Orders the `#before` requests against the reads of the passes. */
  #seq = 0;
  readonly #scheduled = new Map<string, { handle: unknown; first: number }>();
  /** The rechecks of a held count drop (A§7.2), one waiting per binding. */
  readonly #rechecks = new Map<string, unknown>();
  /** The pass triggers: off first at stop. */
  #triggers: (() => void)[] = [];
  /** Delivery and access: on from before the SDK starts until after it stopped (§5.2, §5.9). */
  #lifecycle: (() => void)[] = [];
  #interval: unknown;
  #control: unknown;
  #controlSeen = "";
  #holdsSeen = new Set<string>();
  /** start() has subscribed to the installations and started their hosts. */
  #subscribed = false;
  /** start() has made its full pass: triggers before it are covered by that pass. */
  #ready = false;
  #runId: string | undefined;
  #stopping = false;
  /** A command of the host's queue runs (exclusive): passes asked meanwhile start after it. */
  #gate: Promise<void> | undefined;
  /** The commands in exclusive(): stop() waits for them. */
  readonly #commands = new Set<Promise<void>>();
  /** The mode follow-ups of the control looks still on their way to a pass: idle() waits for them. */
  readonly #following = new Set<Promise<void>>();

  constructor(options: BridgeProcessOptions) {
    this.#o = options;
    this.#now = options.now ?? Date.now;
    this.#timers = options.timers ?? defaultTimers;
    this.#journal = new Journal(options.db, this.#now);
    this.#holds = new Holds(options.db, this.#now);
    this.#runs = new Runs(options.db, this.#now);
    this.#installations = new Map(options.installations.map((i) => [i.id, i]));
    this.#ownership = new OwnershipGuard(
      options.db,
      this.#holds,
      this.#journal,
      options.transport,
      options.instanceId,
    );
    const inst = (installationId: string) => this.#installations.get(installationId);
    const gates: Gates = {
      // STOP, or this process stopping (shutdown{update|quit|logout}, SIGTERM): no effect and no
      // retry starts after stop() — not even inside the pass in flight (A§6.3). Not persistent:
      // what is left stays prepared for the next start's recovery (§5.7).
      stopped: () => options.stopped() || this.#stopping || options.shuttingDown?.() === true,
      safeMode: () => this.#runs.safeMode() !== undefined,
      ownershipChecked: (b) => this.#ownership.isChecked(b),
      accessCheckedNow: (i, R) => inst(i)?.access.accessCheckedNow(R) ?? false,
      offlineCommitAllowed: (i, R) => inst(i)?.access.offlineCommitAllowed(R) ?? false,
      connected: (i) => inst(i)?.host.connected ?? false,
      writes: () => options.writesVerified(),
    };
    this.#executor = new Executor({
      db: options.db,
      transport: options.transport,
      lfcp: {
        commitGuarded: (c) => this.#hostOf(c.resource).commitGuarded(c),
        receipt: (r, op) => this.#installationOf(r).receipt(r, op),
      },
      gates,
      handler: bridgeHandler({ timeZone: this.#timeZone(), now: this.#now }),
      // §7.6, B16: an approved binding writes only if it is a verification binding, or writesVerified.
      effects: { enabled: true, permit: (i) => this.#writable(i.bindingId) },
      now: this.#now,
    });
    this.#links = new LinkApplier({ db: options.db, transport: options.transport, now: this.#now });
  }

  get executor(): Executor {
    return this.#executor;
  }

  /** The transport of this process: the only one the host opens (A§7.3, no second executor). */
  get transport(): WriteModeTransport {
    return this.#o.transport;
  }

  /** Every installation connected to its server; undefined without installations. */
  connected(): boolean | undefined {
    const all = [...this.#installations.values()];
    return all.length === 0 ? undefined : all.every((i) => i.host.connected);
  }

  /** Some installation's server refused its upgrade with HTTP 429 (Check, E-008). */
  refused429(): boolean {
    return [...this.#installations.values()].some((i) => i.host.refused429 === true);
  }

  /**
   * Runs `fn` alone, serialized with the passes (A§7.3, the host's one command queue): it starts
   * after the passes in flight, and a pass asked meanwhile starts after it. The host's queue
   * calls it one command at a time.
   */
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.#stopping) throw new Error("the run process is stopping");
    // The passes to wait for are the ones asked before this gate closes, taken now: a pass asked
    // from here on waits for this gate, and waiting for it would wait for this command (review #35-1).
    const before = [...this.#running.values()];
    let open!: () => void;
    const gate = new Promise<void>((r) => {
      open = r;
    });
    const previous = this.#gate;
    this.#gate = gate;
    const run = (async () => {
      await previous;
      await Promise.allSettled(before);
      return fn();
    })();
    // stop() waits for it as for a pass (review #35-2).
    const done = run.then(
      () => {},
      () => {},
    );
    this.#commands.add(done);
    try {
      return await run;
    } finally {
      this.#commands.delete(done);
      if (this.#gate === gate) this.#gate = undefined;
      open();
    }
  }

  /** The open installation `id` (its host, its access), undefined when it is not open here. */
  installation(id: string): InstallationPorts | undefined {
    return this.#installations.get(id);
  }

  /**
   * Opens an installation while the process runs (a section pair-section recorded, A§4.3): it is
   * subscribed and its host started as at the start, its bound sections opened and passed. False
   * when it is open already; throws once the process stops (the caller closes its storage).
   */
  async addInstallation(inst: InstallationPorts): Promise<boolean> {
    if (this.#stopping) throw new Error("the run process is stopping");
    if (this.#installations.has(inst.id)) return false;
    this.#installations.set(inst.id, inst);
    // Before start() subscribes: the start opens it with the others.
    if (!this.#subscribed) return true;
    const mine = this.#bindings().filter((b) => b.installation_id === inst.id);
    try {
      for (const b of mine) {
        const R = resourceId(fromHex(b.resource_id));
        if (!inst.host.isOpen(R)) await inst.host.open(R);
      }
    } catch (e) {
      // Not registered when it failed: the caller closes its storage, and a retry opens it anew.
      this.#installations.delete(inst.id);
      await inst.host.stop().catch(() => {});
      throw e;
    }
    // stop() came meanwhile: the host is not started, its storage is the caller's to close.
    if (this.#stopping) {
      this.#installations.delete(inst.id);
      await inst.host.stop().catch(() => {});
      throw new Error("the run process is stopping");
    }
    this.#subscribeInstallation(inst);
    inst.host.start();
    if (this.#ready) for (const b of mine) this.#background(this.pass(b.id), b.id);
    return true;
  }

  /** Starts the process: see the header. */
  async start(): Promise<void> {
    seedInstanceId(this.#o.db, this.#o.instanceId, this.#journal);
    const started = this.#runs.start();
    this.#runId = started.runId;
    for (const b of this.#bindings()) {
      const host = this.#installations.get(b.installation_id)?.host;
      const R = resourceId(fromHex(b.resource_id));
      if (host !== undefined && !host.isOpen(R)) await host.open(R);
    }
    // Subscribed before any exchange starts (§5.2): a batch status of a stored operation can come
    // at once, and SectionHost does not replay it (review PR 9b #25). Triggers until the full
    // pass below are covered by it.
    this.#subscribe();
    for (const i of this.#installations.values()) i.host.start();
    this.#subscribed = true;
    await this.#ownership.checkAll();
    // §5.7 at the start, without sending: the passes below send what is still wanted (#31).
    for (const b of this.#bindings()) await this.#executor.settle(b.id);
    await this.#writeMode();
    this.#ready = true;
    await this.passAll();
    this.#interval = this.#timers.setInterval(
      () => this.#background(this.passAll()),
      this.#o.fullEveryMs ?? 15 * 60_000,
    );
    this.#controlSeen = this.#controlState();
    this.#holdsSeen = this.#holdKeys();
    this.#control = this.#timers.setInterval(
      () => this.#lookAtControl(),
      this.#o.controlEveryMs ?? 2000,
    );
  }

  /**
   * Stops it: no new pass; the ones in flight finish; the sections stop, delivery still
   * listening until they have (review PR 9b #25); the run is closed. A pass or a section that
   * failed makes the run's outcome "failed: …" and stop() rejects with them (review PR 9b #26).
   */
  async stop(reason = "exit"): Promise<void> {
    this.#stopping = true;
    for (const u of this.#triggers) u();
    this.#triggers = [];
    if (this.#interval !== undefined) this.#timers.clearInterval(this.#interval);
    if (this.#control !== undefined) this.#timers.clearInterval(this.#control);
    for (const sc of this.#scheduled.values()) this.#timers.clearTimeout(sc.handle);
    this.#scheduled.clear();
    for (const h of this.#rechecks.values()) this.#timers.clearTimeout(h);
    this.#rechecks.clear();
    this.#again.clear();
    this.#before.clear();
    const errors: unknown[] = [];
    // A support command in flight finishes first (its own failure is its caller's); the passes
    // gated behind it then run, without effects (#stopping).
    await Promise.all([...this.#commands]);
    for (const r of await Promise.allSettled([...this.#running.values()]))
      if (r.status === "rejected") errors.push(r.reason);
    for (const i of this.#installations.values())
      try {
        await i.host.stop();
      } catch (e) {
        errors.push(e);
      }
    for (const u of this.#lifecycle) u();
    this.#lifecycle = [];
    if (this.#runId !== undefined)
      this.#runs.end(
        this.#runId,
        errors.length === 0
          ? reason
          : `failed: ${errors.map((e) => (e instanceof Error ? e.message : String(e))).join("; ")}`,
      );
    if (errors.length > 0) throw new AggregateError(errors, "the run process did not stop cleanly");
  }

  /** A full pass of every binding (start, rebuild, the timer, wake). */
  /** The write gate's decision changed (A§9.2): the helper's own write mode follows it. */
  async writesChanged(): Promise<void> {
    if (this.#ready && !this.#stopping) await this.#writeMode();
  }

  async passAll(): Promise<readonly PassOutcome[]> {
    return Promise.all(this.#bindings().map((b) => this.pass(b.id)));
  }

  /**
   * One pass of a binding, after the one in flight (one at a time per binding). A pass asked
   * while one runs makes it run once more after it.
   */
  pass(bindingId: string): Promise<PassOutcome> {
    if (this.#stopping) return Promise.resolve({ kind: "skipped", reason: "stopping" });
    const current = this.#running.get(bindingId);
    if (current !== undefined) {
      this.#again.add(bindingId);
      return current;
    }
    const gate = this.#gate;
    const p = (
      gate === undefined ? this.#passNow(bindingId) : gate.then(() => this.#passNow(bindingId))
    ).finally(() => {
      this.#running.delete(bindingId);
      // The follow-up pass is nobody's to await: its failure is journaled, not left to end the host.
      if (this.#again.delete(bindingId) && !this.#stopping) {
        this.#background(this.pass(bindingId), bindingId);
      }
    });
    this.#running.set(bindingId, p);
    return p;
  }

  /**
   * A pass nobody awaits (a control op): its failure is journaled, not left to end the host.
   * `before` runs in the binding's next applying pass once it has read the list, so a pass
   * skipped, failed or dry before that leaves its work for the next one. A pass whose read began
   * before the request does not run it: its snapshot may predate what the person saw.
   */
  passInBackground(bindingId: string, before?: () => void): Promise<PassOutcome | undefined> {
    if (before !== undefined) this.#before.set(bindingId, { run: before, at: ++this.#seq });
    const p = this.pass(bindingId);
    this.#background(p, bindingId);
    // Its outcome for a caller that waits (a skipped pass is asked again); never its failure.
    return p.catch(() => undefined);
  }

  /** A trigger: the binding's pass after debounceMs of quiet, at most maxDelayMs after the first. */
  schedule(bindingId: string): void {
    if (this.#stopping || !this.#ready) return;
    const now = this.#now();
    const s = this.#scheduled.get(bindingId);
    const first = s?.first ?? now;
    if (s !== undefined) this.#timers.clearTimeout(s.handle);
    const wait = Math.max(
      0,
      Math.min(this.#o.debounceMs ?? 400, first + (this.#o.maxDelayMs ?? 3000) - now),
    );
    const handle = this.#timers.setTimeout(() => {
      this.#scheduled.delete(bindingId);
      this.#background(this.pass(bindingId), bindingId);
    }, wait);
    this.#scheduled.set(bindingId, { handle, first });
  }

  /** Every pass scheduled or running is done (tests, a clean stop). */
  async idle(): Promise<void> {
    await Promise.all([...this.#following]);
    while (this.#running.size > 0 || this.#scheduled.size > 0) {
      await Promise.allSettled([...this.#running.values()]);
      if (this.#running.size === 0 && this.#scheduled.size > 0)
        await new Promise((r) => setTimeout(r, 5));
    }
  }

  // ------------------------------------------------------------------ a pass

  async #passNow(bindingId: string): Promise<PassOutcome> {
    const b = this.#binding(bindingId);
    if (b === undefined) return { kind: "skipped", reason: "no_binding" };
    const inst = this.#installations.get(b.installation_id);
    if (inst === undefined) return { kind: "skipped", reason: "installation_not_open" };
    // The helper stalls on this binding's list (hang analysis G1): no pass reads it until a person
    // accepts the hold; the other bindings go on.
    if (this.#holds.has(b.id, "helper_stall")) return { kind: "skipped", reason: "helper_stall" };
    // Reminders does not answer (the helper is down, no access): a pass would only fail on its
    // first read, and a pass asked in the background (a control look, a timer) must not reject.
    // The transport coming back runs it: access_changed, or the helper reconnect's full pass.
    if (this.#o.transport.status().state !== "ok")
      return { kind: "skipped", reason: "transport_not_ready" };
    // §6.5: ownership on every pass, before any transition or effect (review PR 9b #23); an
    // incomplete search leaves the binding unchecked, so the executor writes nothing.
    await this.#ownership.check(b.id, b.resource_id);
    // An answer lost while running (B19): settled now, not at the next start (review PR 9b #27) —
    // this binding's only, and without sending: a not_started intent goes after the plan and the
    // link transitions, which may supersede it (review PR 9b #31).
    if (this.#o.transport.status().state === "ok") await this.#executor.settle(b.id);
    // Turned off (A§6.3): planning is dry, nothing is delivered; Turn on's first pass is a normal one.
    const off = this.#holds.has(b.id, "user_off");
    const apply = b.state === "active" && this.#writable(b.id) && !off;
    const stalls = this.#o.stallsOf?.(b.id) ?? 0;
    const pass = new Pass({
      db: this.#o.db,
      transport: this.#o.transport,
      lfcp: inst.host,
      me: async () => inst.me,
      ...(inst.createdBy === undefined ? {} : { createdBy: async () => inst.createdBy }),
      timeZone: this.#timeZone(),
      now: this.#now,
    });
    // Once the list is read: a snapshot that fails, or a dry pass, leaves the work for the next
    // pass (A§7.2); a request made after this read began waits for a read of its own.
    const readAt = ++this.#seq;
    const checkedAt = this.#now();
    const r = await pass.plan(b.id, apply ? "apply" : "dry", () => {
      const before = this.#before.get(b.id);
      if (!apply || before === undefined || before.at > readAt) return;
      // A standing hold stops this pass before it delivers anything (LinkApplier): the work
      // stays for the pass after the hold is accepted, or the refusal would vanish undelivered.
      if (this.#holds.of(b.id).some((h) => h.reason !== "import_ambiguous")) return;
      this.#before.delete(b.id);
      before.run();
    });
    if (r.kind !== "planned") return { kind: "refused", runId: r.runId, reason: r.reason };
    if (!apply) {
      this.#stallFree(b.id, stalls);
      return {
        kind: "dry",
        runId: r.runId,
        why: b.state === "pending_dry_run" ? "pending_dry_run" : off ? "user_off" : "gate",
      };
    }
    const applied = await this.#links.apply(b.id, r.plan, {
      executor: this.#executor,
      guards: r.guards,
      countDrop: r.countDrop,
      runId: r.runId,
      complete: r.complete,
    });
    if (applied.kind === "held") {
      this.#stallFree(b.id, stalls);
      if (applied.holds.includes("guard_count_drop")) this.#recheck(b.id);
      return { kind: "held", runId: r.runId, holds: applied.holds };
    }
    const recorded = recordDecisions(this.#o.db, r.plan, this.#now);
    const outcomes: Outcome[] = [];
    for (const i of applied.prepared) outcomes.push(await this.#executor.run(i.id));
    // This binding's queue only: another binding's waits for its own plan and transitions.
    for (const o of await this.#executor.runDue(b.id)) outcomes.push(o);
    this.#stallFree(b.id, stalls);
    // A complete check (A§3.5): the whole list and the whole section read, and every effect of the
    // pass carried out without an error. Its time is the read's start, so "Up to date" (≤ 75 min)
    // never claims more than was seen; the control client publishes it as lastCompleteCheckAt.
    if (r.complete && outcomes.every((o) => CLEAN.has(o.kind)))
      markCompleteCheck(this.#o.db, b.id, new Date(checkedAt).toISOString());
    return { kind: "applied", runId: r.runId, outcomes, recorded };
  }

  /**
   * The pass ended without a stall on the list (its read and its effects, `before` the helper's
   * stall count at its start): a [Try again] of helper_stall before it did not fail (A§7.2).
   */
  #stallFree(bindingId: string, before: number): void {
    if ((this.#o.stallsOf?.(bindingId) ?? 0) !== before) return;
    if (this.#holds.has(bindingId, "helper_stall")) return;
    new TryAgain(this.#o.db, this.#now).recovered(bindingId, "helper_stall");
  }

  // ------------------------------------------------------------------ gates and lookups

  /**
   * The one predicate for the helper's write mode and the host's write gate (A§9.4, E23): the
   * certification test mode is on and a verification binding exists. Then the helper writes only
   * to the verification lists, whatever writesVerified says.
   */
  #certificationMode(): boolean {
    return certificationTest(this.#o.db) && this.#bindings().some((b) => b.verification === 1);
  }

  /** The write gate (§7.6, B16): a verification binding, or writesVerified (not in the test mode). */
  #writable(bindingId: string): boolean {
    const b = this.#binding(bindingId);
    if (b === undefined) return false;
    // A binding of 0.5 waits for its unbind (E-036): it neither applies nor delivers meanwhile.
    if (legacyPendingBindings(this.#o.db).has(bindingId)) return false;
    if (b.verification === 1) return true;
    return !this.#certificationMode() && this.#o.writesVerified();
  }

  /** The helper's write mode for synchronization: verification in the test mode, else verified, else verification if any, else off. */
  async #writeMode(): Promise<void> {
    const anyVerification = this.#bindings().some((b) => b.verification === 1);
    await this.#o.transport.setWriteMode?.(
      this.#certificationMode()
        ? "verification"
        : this.#o.writesVerified()
          ? "verified"
          : anyVerification
            ? "verification"
            : "off",
    );
  }

  #bindings(): BindingRow[] {
    return this.#o.db
      .prepare(
        "SELECT id, installation_id, resource_id, state, verification FROM bindings WHERE state IN ('pending_dry_run','active') ORDER BY id",
      )
      .all() as BindingRow[];
  }

  #binding(id: string): BindingRow | undefined {
    return this.#o.db
      .prepare(
        "SELECT id, installation_id, resource_id, state, verification FROM bindings WHERE id = ? AND state IN ('pending_dry_run','active')",
      )
      .get(id) as BindingRow | undefined;
  }

  #installationOf(resource: ResourceId): InstallationPorts {
    const hex = toHex(resource);
    const b = this.#bindings().find((x) => x.resource_id === hex);
    const inst = b === undefined ? undefined : this.#installations.get(b.installation_id);
    if (inst === undefined) throw new Error(`no open installation for section ${hex}`);
    return inst;
  }

  /**
   * What a resend of the binding's refused changes needs (`resendRefused`): its section's SDK
   * client (drop + rollback) and replica. Undefined when the binding or its host is unknown,
   * or the host has no `dropRejected`.
   */
  resendPort(bindingId: string): ResendPort | undefined {
    const b = this.#bindings().find((x) => x.id === bindingId);
    const host = b === undefined ? undefined : this.#installations.get(b.installation_id)?.host;
    if (b === undefined || host?.dropRejected === undefined) return undefined;
    const resource = resourceId(fromHex(b.resource_id));
    const dropRejected = host.dropRejected.bind(host);
    return {
      drop: (units) =>
        dropRejected(
          resource,
          units.map((u) => dataUnitId(fromHex(u))),
        ),
      current: currentLfcp(() => host.replica(resource)),
    };
  }

  #hostOf(resource: ResourceId): SectionHostPort {
    return this.#installationOf(resource).host;
  }

  #timeZone(): string {
    return this.#o.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  }

  // ------------------------------------------------------------------ triggers

  #ofResource(r: ResourceId | null): BindingRow[] {
    if (r === null) return this.#bindings();
    const hex = toHex(r);
    return this.#bindings().filter((b) => b.resource_id === hex);
  }

  #subscribe(): void {
    for (const inst of this.#installations.values()) this.#subscribeInstallation(inst);
    const t = this.#o.transport;
    this.#triggers.push(
      // EventKit's hint is coarse: every binding.
      t.onChange(() => {
        for (const b of this.#bindings()) this.schedule(b.id);
      }),
      t.onSystem((e) => {
        if (e === "wake") this.#background(this.#wake());
        else if (e === "access_changed") for (const b of this.#bindings()) this.schedule(b.id);
      }),
    );
  }

  /** One installation's delivery, access and pass triggers. */
  #subscribeInstallation(inst: InstallationPorts): void {
    const ofResource = (r: ResourceId | null) => this.#ofResource(r);
    const h = inst.host;
    this.#lifecycle.push(
      h.onBatch((r, status) => {
        deliver(this.#o.db, status, {
          current: currentLfcp(() => h.replica(r)),
          now: this.#now,
          ...(inst.onBlocked === undefined ? {} : { onBlocked: inst.onBlocked }),
        });
      }),
      ...(inst.access.onChange === undefined
        ? []
        : [
            inst.access.onChange((c) => {
              applyAccessHolds(this.#o.db, inst.id, c.resource, c.answer);
              for (const b of ofResource(c.resource)) this.schedule(b.id);
            }),
          ]),
    );
    this.#triggers.push(
      // Own commits change nothing to plan: their bases come with finalize.
      h.onNodesChanged((r, e) => {
        if (e.origin !== "local") for (const b of ofResource(r)) this.schedule(b.id);
      }),
      h.onRebuilt((e) => {
        if (this.#ready)
          for (const b of ofResource(e.resource)) this.#background(this.pass(b.id), b.id);
      }),
      // LIVE again: conclusions from LFCP absence are possible now.
      h.onLiveChange((c) => {
        if (c.live) for (const b of ofResource(c.resource)) this.schedule(b.id);
      }),
    );
  }

  /** STOP, the holds and the acceptances, as one string: a change is a person's command. */
  #controlState(): string {
    const holds = this.#o.db
      .prepare("SELECT binding_id, reason FROM binding_holds ORDER BY binding_id, reason")
      .all() as { binding_id: string; reason: string }[];
    const accepted = [
      ...(this.#o.db
        .prepare("SELECT key FROM meta WHERE key LIKE 'hold_accepted_at:%' ORDER BY key")
        .all() as { key: string }[]),
      ...(this.#o.db
        .prepare("SELECT id FROM acceptances WHERE state = 'pending' ORDER BY id")
        .all() as { id: string }[]),
    ];
    // A command's sequence: a stop and a resume between two looks is still seen.
    const seq = this.#o.db.prepare("SELECT value FROM meta WHERE key = 'control_seq'").get() as
      | { value: string }
      | undefined;
    return JSON.stringify([this.#o.stopped(), holds, accepted, seq?.value ?? "0"]);
  }

  #holdKeys(): Set<string> {
    return new Set(
      (
        this.#o.db.prepare("SELECT binding_id, reason FROM binding_holds").all() as {
          binding_id: string;
          reason: string;
        }[]
      ).map((h) => `${h.binding_id}\u0000${h.reason}`),
    );
  }

  /**
   * `stop` / `resume` / `resume --accept` run as other processes (review PR 9b #28): when the
   * control state changed, the lifted holds go to onHoldsLifted (helper_unavailable → the
   * supervisor resumes) and every binding gets a full pass — its gates and ownership checked again.
   */
  #lookAtControl(): void {
    if (this.#stopping) return;
    // Q12 (E-047): the one automatic try out of Safe Mode, an hour after it came on.
    if (this.#runs.autoExit()) this.#background(this.passAll());
    const now = this.#controlState();
    if (now === this.#controlSeen) return;
    this.#controlSeen = now;
    const holds = this.#holdKeys();
    const lifts = this.#liftsSince(holds);
    this.#holdsSeen = holds;
    if (lifts.length > 0) this.#o.onHoldsLifted?.(new Set(lifts.map((l) => l.reason)), lifts);
    // The flag of certification test mode (A§9.4) changes in another process: the helper's write
    // mode follows it before the passes, which would otherwise run in the previous mode.
    this.#background(this.#followModeThenPassAll());
  }

  /**
   * The helper's write mode follows the flag, then every binding passes. It waits for the host's
   * command in flight (a Turn on bootstrap holds the helper in its own mode) before it moves the mode.
   */
  async #followModeThenPassAll(): Promise<void> {
    const done = (async () => {
      await this.#gate;
      await this.writesChanged();
      await this.passAll();
    })();
    const settled = done.then(
      () => {},
      () => {},
    );
    this.#following.add(settled);
    try {
      await done;
    } finally {
      this.#following.delete(settled);
    }
  }

  /** The holds seen at the last look that `holds` no longer has. */
  #liftsSince(holds: ReadonlySet<string>): { binding: string; reason: string }[] {
    const lifts: { binding: string; reason: string }[] = [];
    for (const k of this.#holdsSeen) {
      if (holds.has(k)) continue;
      const [binding, reason] = k.split("\u0000") as [string, string];
      lifts.push({ binding, reason });
    }
    return lifts;
  }

  /**
   * A [Try again] in this process lifted `reason` (control/retry-helper.ts): delivered now, not by
   * the next look at the control state, which misses a hold set and lifted between two looks.
   */
  holdLifted(reason: string, binding?: string): void {
    if (this.#stopping) return;
    // Holds lifted since the last look otherwise (support's resume --accept) go along with it.
    const holds = this.#holdKeys();
    const lifts = this.#liftsSince(holds);
    if (binding !== undefined && !lifts.some((l) => l.binding === binding && l.reason === reason))
      lifts.push({ binding, reason });
    this.#holdsSeen = holds;
    // Seen: the next look does not take the same lift for another command.
    this.#controlSeen = this.#controlState();
    this.#o.onHoldsLifted?.(new Set([reason, ...lifts.map((l) => l.reason)]), lifts);
    // The flag may have changed with the hold lifted: the next look skips that sequence.
    this.#background(this.#followModeThenPassAll());
  }

  /**
   * A pass nobody awaits (a timer, a trigger, wake, a [Try again], Safe Mode's auto exit): its rejection (an ownership lookup timing out
   * on a stalled helper) is journaled as pass.failed and the host keeps running; an unhandled
   * rejection would end it. The stall handler sets the hold back, which counts a try as failed.
   */
  #background(p: Promise<unknown>, bindingId?: string): void {
    p.catch((e: unknown) => {
      try {
        this.#journal.append("error", "pass.failed", {
          ...(bindingId === undefined ? {} : { bindingId }),
          params: { code: errorCode(e) },
        });
      } catch {
        // The journal itself is gone (the database closed in stop): nothing left to tell.
      }
    });
  }

  /**
   * A§7.2: a held count drop is looked at again every RECHECK_MS (three times in its first 30
   * minutes); its question waits for those rechecks (Questions.of).
   */
  #recheck(bindingId: string): void {
    if (this.#stopping || this.#rechecks.has(bindingId)) return;
    const handle = this.#timers.setTimeout(() => {
      this.#rechecks.delete(bindingId);
      this.#background(this.pass(bindingId), bindingId);
    }, RECHECK_MS);
    this.#rechecks.set(bindingId, handle);
  }

  /** wake (§2.2, §5.3, §6.5): ownership unchecked until checked again; the network back; a full pass. */
  async #wake(): Promise<void> {
    // A count drop seen before the sleep is asked only after a recheck after it (A§7.2).
    markWake(this.#o.db, this.#now());
    this.#ownership.reset();
    for (const i of this.#installations.values()) i.host.networkBack();
    await this.#ownership.checkAll();
    await this.passAll();
  }
}

/** The interval of a held count drop's rechecks (A§7.2: up to 3 in 30 minutes). */
export const RECHECK_MS = 10 * 60_000;

/** The host saw a wake at `now` (meta `last_wake_at`, Questions.of). */
export function markWake(db: BridgeDatabase, now: number): void {
  db.prepare(
    "INSERT INTO meta (key, value) VALUES ('last_wake_at', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
  ).run(new Date(now).toISOString());
}

/**
 * One bridge instance id for markers (config.json, §6.5) and task links' `b` (meta, PR 8): the
 * config's goes to meta. A different one already there is replaced only while no link carries it.
 */
export function seedInstanceId(db: BridgeDatabase, instanceId: string, journal?: Journal): void {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'bridge_instance_id'").get() as
    | { value: string }
    | undefined;
  if (row?.value === instanceId) return;
  const links = (db.prepare("SELECT count(*) AS n FROM links").get() as { n: number }).n;
  if (row !== undefined && links > 0) {
    journal?.append("warn", "bridge.instance_mismatch", {
      params: { meta: row.value, config: instanceId },
    });
    return;
  }
  db.prepare(
    "INSERT INTO meta (key, value) VALUES ('bridge_instance_id', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
  ).run(instanceId);
}

/**
 * A person's command for a running process (stop, resume, resume --accept): the run process
 * notices it at its next look at the control state, however short the command was.
 */
export function bumpControl(db: BridgeDatabase): void {
  db.prepare(
    "INSERT INTO meta (key, value) VALUES ('control_seq', '1') ON CONFLICT (key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)",
  ).run();
}
