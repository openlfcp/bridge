// The run process on the real machine (D-010 r4 §2, PR 9b): what `lfcp-bridge run` opens.
//
// - every active installation: its storage-node state (the SDK's openNodeInstallation, with its
//   idle-session keep-alive and 429 upgrade probe), the Resource rows of its paired sections
//   (storePairedResources, for an installation paired before the SDK stored them), a SectionHost
//   on its coordinator (the URL of its paired sections, pairedResources), an AccessTracker (§5.3,
//   §5.9) whose revocation check is the SDK's revocationStatus, the person's root
//   (deviceIdentity) and its Principal;
// - the EventKit transport over the helper, supervised (PR 9, §8.2): helper.pid, an orphan
//   stopped, a ping (access.status) every 30 s, a restart reopens the transport; more than 3
//   restarts within 5 min → hold helper_unavailable on every binding until a person resumes;
//   a stall on one binding's list restarts the helper outside that budget, and a second one
//   within 5 min holds only that binding (helper_stall, the hang analysis G1);
// - the write gate by the manifests (A§9.1, src/artifact/write-gate.ts): checked before the
//   first start of the helper (before writes are turned on) and before every restart of it.
//
// `installationPorts` is the testable part (a live server in run.live.test.ts); the rest needs
// the helper app and is the owner's verification run (docs/devel/testing/verification-run.md).

import { execFileSync } from "node:child_process";
import { hostname } from "node:os";
import { join } from "node:path";
import type { RemindersTransport } from "@openlfcp/bridge-reminders";
import {
  EventKitTransport,
  type HelperLink,
  HelperProcess,
  type WireEvent,
} from "@openlfcp/bridge-transport-eventkit";
import {
  deviceIdentity,
  pairedResources,
  receiptOf,
  revocationStatus,
  storePairedResources,
} from "@openlfcp/client";
import { fromHex, type ResourceId, resourceId } from "@openlfcp/core";
import { principalRef } from "@openlfcp/shared-objects";
import { openNodeInstallation } from "@openlfcp/storage-node";
import type { ShellCode } from "../app/serve.js";
import { ManifestCache } from "../artifact/cache.js";
import type { GateDecision } from "../artifact/gate.js";
import { TRUSTED_MANIFEST_KEYS } from "../artifact/keys.js";
import { FEED_MANIFEST_FILE, refreshGate, WriteGate } from "../artifact/write-gate.js";
import { LIST_PREFIX, VERIFY_PREFIX } from "../bootstrap.js";
import type { BridgeConfig, BridgePaths } from "../config.js";
import {
  ControlClient,
  type ControlClientOptions,
  type ControlPort,
  type QuestionEvent,
} from "../control/client.js";
import { Departure } from "../control/depart-op.js";
import { ControlExec } from "../control/exec.js";
import { MAX_SECTIONS, pairSectionOp, sectionsTaken } from "../control/pair-section.js";
import { type PreviewSource, previewBindings, previewOp } from "../control/preview-op.js";
import { pickControl } from "../control/profile.js";
import { Questions } from "../control/questions.js";
import { removedLifecycle, removeOp } from "../control/remove-op.js";
import { retryHelperOp } from "../control/retry-helper.js";
import { resumeBindingOp, turnOffOp } from "../control/turn-off-op.js";
import { turnOnOp } from "../control/turn-on-op.js";
import { TryAgain } from "../db/attention.js";
import type { BridgeDatabase } from "../db/database.js";
import { Holds } from "../db/holds.js";
import { certificationTest } from "../db/instance-flags.js";
import { Journal } from "../db/journal.js";
import { stop, stopState } from "../db/stop.js";
import { errorCode } from "../diag/errors.js";
import { Runs } from "../executor/safe-mode.js";
import {
  FaultBoard,
  type LinkFaultKind,
  LOSE_NEXT_MARKER_ANSWER,
  LOSE_NEXT_WRITE_ANSWER,
  loseNextWriteAnswer,
  verificationWrite,
} from "../fault.js";
import { AccessTracker, metaAccessStore } from "../lfcp/access.js";
import { bridgeBudget, type ConnectionBudget } from "../lfcp/budget.js";
import { SectionHost, type SectionHostOptions } from "../lfcp/section-host.js";
import { sectionView } from "../reconcile/section-view.js";
import { DatabaseKV, type RunningProcess } from "../runtime.js";
import { HelperSupervisor } from "../supervisor.js";
import { BridgeProcess, type InstallationPorts } from "./process.js";

type PortsOptions = {
  readonly sectionHost?: Partial<SectionHostOptions>;
  readonly now?: () => number;
  readonly budget?: ConnectionBudget;
};

/**
 * The `service.cert.state` the instance publishes. The certification test mode certifies an OS the
 * manifest does not list (A§9.4, E23): the plugin blocks Turn on whenever the state is not
 * "certified", so every state except a code identity mismatch (A§9.1) and "withdrawn" ("uncertified",
 * "unavailable", any other or unknown state) is "certified" while the flag is on (`certTestMode`
 * tells the plugin why). Without the flag it is the gate's own state.
 */
export function publishedCertState(certTest: boolean, state: string): string {
  return certTest && state !== "mismatch" && state !== "withdrawn" ? "certified" : state;
}

/**
 * The ports of every active installation; close() closes their storage. Their sessions and
 * identity flows share `budget`, the bridge's connection budget (A§5.2) in the run process.
 */
export async function installationPorts(
  db: BridgeDatabase,
  o: PortsOptions = {},
): Promise<{ readonly ports: readonly InstallationPorts[]; close(): void }> {
  const rows = db
    .prepare("SELECT id, dir FROM installations WHERE status = 'active' ORDER BY created_at")
    .all() as { id: string; dir: string }[];
  const ports: InstallationPorts[] = [];
  const closers: (() => void)[] = [];
  const close = () => {
    for (const c of closers.reverse()) c();
  };
  try {
    for (const r of rows) {
      const opened = await openInstallationRow(db, r, o);
      closers.push(opened.close);
      if (opened.ports !== undefined) ports.push(opened.ports);
    }
  } catch (e) {
    close();
    throw e;
  }
  return { ports, close };
}

/**
 * The installations opened while the process runs (E-033.2: a section pair-section records; E-034,
 * E-036): `open(id)` opens the recorded installation and hands it to the running process, without
 * a restart — once (an open under way is shared, an open one is a no-op). After `releasing()` none
 * is opened; `close()` waits for the opens under way and closes the storage of those opened.
 */
export function runtimeInstallations(o: {
  readonly process: () => BridgeProcess | undefined;
  readonly open: (id: string) => Promise<{ readonly ports?: InstallationPorts; close(): void }>;
  readonly opened?: (id: string) => void;
}): { open(id: string): Promise<void>; releasing(): void; close(): Promise<void> } {
  const runtime: { close(): void }[] = [];
  const opening = new Map<string, Promise<void>>();
  let releasing = false;
  const open = (id: string): Promise<void> => {
    if (o.process()?.installation(id) !== undefined) return Promise.resolve();
    const pending = opening.get(id);
    if (pending !== undefined) return pending;
    const run = (async () => {
      const process = o.process();
      if (releasing || process === undefined) return;
      const opened = await o.open(id);
      if (opened.ports === undefined || releasing) {
        opened.close();
        return;
      }
      try {
        if (!(await process.addInstallation(opened.ports))) {
          opened.close();
          return;
        }
      } catch (e) {
        opened.close();
        throw e;
      }
      runtime.push(opened);
      o.opened?.(id);
    })().finally(() => opening.delete(id));
    opening.set(id, run);
    return run;
  };
  return {
    open,
    releasing: () => {
      releasing = true;
    },
    close: async () => {
      await Promise.allSettled([...opening.values()]);
      for (const r of runtime.splice(0)) r.close();
    },
  };
}

/**
 * The ports of one active installation, opened while the process runs: a section installation
 * pair-section recorded (A§4.3), without a restart. `ports` is undefined when the installation is
 * not active or has no paired section yet; close() closes its storage either way.
 */
export async function openInstallation(
  db: BridgeDatabase,
  id: string,
  o: PortsOptions = {},
): Promise<{ readonly ports?: InstallationPorts; close(): void }> {
  const r = db
    .prepare("SELECT id, dir FROM installations WHERE id = ? AND status = 'active'")
    .get(id) as { id: string; dir: string } | undefined;
  return r === undefined ? { close: () => {} } : openInstallationRow(db, r, o);
}

async function openInstallationRow(
  db: BridgeDatabase,
  r: { readonly id: string; readonly dir: string },
  o: PortsOptions,
): Promise<{ readonly ports?: InstallationPorts; close(): void }> {
  const now = o.now ?? Date.now;
  const budget = o.budget;
  const closers: (() => void)[] = [];
  const close = () => {
    for (const c of closers.reverse()) c();
  };
  const network = budget?.identityNetwork();
  const node = await (network === undefined
    ? openNodeInstallation(r.dir)
    : openNodeInstallation(r.dir, { network }));
  closers.push(() => {
    node.close();
    network?.close?.();
  });
  try {
    // Idempotent: the rows of the ready paired sections an older pairing did not store.
    await storePairedResources(node);
    // The coordinator of the paired sections, whether or not each is ready (as before 0.6.0).
    const paired = await pairedResources(node);
    const url = paired[0]?.url;
    if (url === undefined) return { close };
    const host = new SectionHost({
      url,
      installation: node.installation,
      storage: node.storage,
      secrets: node.secrets,
      ...(budget === undefined ? {} : { budget }),
      ...o.sectionHost,
    });
    const access = new AccessTracker({
      source: host,
      store: metaAccessStore(db, r.id),
      checkRevocation: async (resource: ResourceId) => {
        const s = await revocationStatus({ ...node.flow, resource, url });
        return s.kind;
      },
      now,
    });
    closers.push(() => access.close());
    // C on the same coordinator, opened before the host starts (A§3.3–3.5).
    const { resource: C, newer } = pickControl(paired, url);
    const control = C === undefined ? undefined : await host.openControl(C);
    const me = node.installation.signer.descriptor.principalId;
    const root = (await deviceIdentity(node))?.root;
    return {
      ports: {
        id: r.id,
        host,
        receipt: (resource, op) => receiptOf(node.storage, resource, op),
        access,
        ...(root === undefined ? {} : { me: principalRef(root) }),
        createdBy: me,
        // §5.9: a blocked batch → the access tracker asks revocationStatus.
        onBlocked: (hex) => void access.refused(resourceId(fromHex(hex)), "blocked"),
        ...(control === undefined ? {} : { control }),
        ...(newer ? { controlNewer: true } : {}),
      },
      close,
    };
  } catch (e) {
    close();
    throw e;
  }
}

/** macOS's version (sw_vers), for the write gate (A§9.3); "" elsewhere. */
export function macOSVersion(): string {
  try {
    return execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

/**
 * The EventKit transport over the supervised helper: its capability writesVerified is the write
 * gate's decision when it is made (the executor reads the gate itself, through Gates.writes).
 */
export function eventKitTransportFor(
  writes: boolean,
  o: { readonly appPath: string; readonly link: () => Promise<HelperLink> },
): EventKitTransport {
  return new EventKitTransport({
    appPath: o.appPath,
    writes: "off",
    writesVerified: writes,
    link: o.link,
  });
}

/**
 * The helper came back — the supervisor restarted it, or a person's resume gave it a fresh
 * budget (review PR 9b #33): the transport is opened on the new helper (scope and write mode as
 * they were), then `after` (a full pass: ownership, the open intents settled, the effects). One
 * at a time; a failure is journaled and does not block the next one. A resume whose helper does
 * not start or whose hello fails goes to `resumeFailed` (the hold back, the try failed); one
 * whose helper answers to `resumed`.
 */
export function helperReconnector(o: {
  readonly supervisor: { resume(): Promise<void> };
  readonly reopen: () => Promise<unknown>;
  readonly after?: () => Promise<unknown>;
  readonly journal?: Journal;
  readonly resumed?: () => void;
  readonly resumeFailed?: (e: unknown) => void;
}): { restarted(): Promise<void>; resume(): Promise<void> } {
  let chain: Promise<void> = Promise.resolve();
  const step = (work: () => Promise<void>) => {
    chain = chain.then(work).catch((e) => {
      o.journal?.append("error", "helper.reconnect_failed", {
        params: { code: errorCode(e) },
      });
    });
    return chain;
  };
  const reconnect = async () => {
    await o.reopen();
    await o.after?.();
  };
  return {
    restarted: () => step(reconnect),
    resume: () =>
      step(async () => {
        // Recovered when Reminders answers (A§7.2): the helper launched and its hello done.
        try {
          await o.supervisor.resume();
          await o.reopen();
        } catch (e) {
          o.resumeFailed?.(e);
          throw e;
        }
        o.resumed?.();
        await o.after?.();
      }),
  };
}

/**
 * The helper's "stalled" event (a store call passed the helper's deadline; it answered
 * eventkit_timeout and went on with a new store, R-001 live run 2): journal it and restart the
 * helper, so nothing of the stuck call stays around. Other events are not this handler's.
 */
export function helperStallHandler(o: {
  readonly journal: Journal;
  /** `budget` false: the stall is tied to a binding (its list), not to the helper as a whole. */
  readonly restart: (reason: string, o: { readonly budget: boolean }) => Promise<void>;
  /**
   * The hang analysis G1, G5: a stall that names a list is that list's. Its bindings (pending or
   * active, bound to the list) get the hold helper_stall at the second stall on the list within
   * `windowMs`, and such restarts do not count toward the shared restart budget. Without it (or for
   * a list no binding has), a stall counts toward the budget as before.
   */
  readonly lists?: {
    readonly bindingsOf: (list: string) => readonly string[];
    readonly holds: Holds;
    readonly stalls: ListStalls;
  };
}): (e: WireEvent) => void {
  return (e) => {
    if (e.event !== "stalled") return;
    const op = typeof e.op === "string" ? e.op : "a store call";
    const list = typeof e.list === "string" ? e.list : undefined;
    const after = typeof e.timeoutS === "number" ? ` after ${e.timeoutS} s` : "";
    o.journal.append("error", "helper.stalled", {
      params: {
        op,
        ...(list === undefined ? {} : { list }),
        text: `The Reminders helper gave up on ${op}${list === undefined ? "" : ` (list ${list})`}${after}: its outcome is unknown. Restarting the helper.`,
      },
    });
    const bindings = list === undefined || o.lists === undefined ? [] : o.lists.bindingsOf(list);
    // An item ref without a list (items.update, items.remove) may be any binding's.
    if (list === undefined) o.lists?.stalls.recordUnlisted();
    if (list !== undefined && o.lists !== undefined && bindings.length > 0) {
      const stalls = o.lists.stalls.record(list);
      if (stalls >= 2)
        for (const b of bindings)
          if (o.lists.holds.set(b, "helper_stall", { op, list, stalls }))
            o.journal.append("error", "helper.stall_hold", {
              bindingId: b,
              params: { op, list, stalls },
            });
    }
    void o
      .restart(`the helper stalled on ${op}`, { budget: bindings.length === 0 })
      .catch(() => {});
  };
}

/** Stalls per list within a window (default 5 min, the restart window); clear() on a resume. */
export class ListStalls {
  readonly #at = new Map<string, number[]>();
  /** Every stall on a list since the start, clear() or not: a pass sees one during itself. */
  readonly #total = new Map<string, number>();
  #unlisted = 0;
  constructor(
    private readonly windowMs = 5 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records a stall on `list`; returns how many it had within the window, this one included. */
  record(list: string): number {
    const t = this.now();
    const recent = [...(this.#at.get(list) ?? []).filter((x) => t - x < this.windowMs), t];
    this.#at.set(list, recent);
    this.#total.set(list, (this.#total.get(list) ?? 0) + 1);
    return recent.length;
  }

  /** Records a stall that names no list (an item-ref operation): it may be any list's. */
  recordUnlisted(): void {
    this.#unlisted++;
  }

  /** How many stalls `list` had since the start, with every stall that named no list. */
  total(list: string): number {
    return (this.#total.get(list) ?? 0) + this.#unlisted;
  }

  /** A person tried `list` again (A§7.2): its recent stalls are forgotten, no other list's. */
  clear(list: string): void {
    this.#at.delete(list);
  }
}

/** The menu's commands and Check's `C` row across the `C`s (one per installation). */
export function menuRouting(
  controls: readonly ControlClient[],
): Required<Pick<RunningProcess, "answer" | "retry" | "remove" | "controlWrites">> {
  return {
    // The menu's answer goes to the `C` that asked the question.
    answer: async (qid, choice) =>
      (await controls.find((c) => c.asked(qid))?.answer(qid, choice)) ?? {
        state: "rejected",
        code: "snapshot_changed",
      },
    // [Try again] goes to the `C` of the binding.
    retry: async (bindingId) =>
      (await controls.find((c) => c.owns(bindingId))?.retry(bindingId)) ?? {
        state: "rejected",
        code: "unknown_binding",
      },
    // Remove from Reminders goes to the `C` of the binding (A§6.3).
    remove: async (bindingId, ack) =>
      (await controls.find((c) => c.owns(bindingId))?.remove(bindingId, ack)) ?? {
        state: "rejected",
        code: "unknown_binding",
      },
    // Check's `C` row: the failure of any `C`, else the latest write.
    controlWrites: () => {
      const all = controls.map((c) => c.writeState());
      if (all.length === 0) return undefined;
      const error = all.find((w) => w.error !== undefined)?.error;
      const at = Math.max(...all.map((w) => w.at ?? 0));
      const pending = all.some((w) => w.pending);
      return {
        ...(at > 0 ? { at } : {}),
        ...(error === undefined ? {} : { error }),
        ...(pending ? { pending } : {}),
      };
    },
  };
}

/**
 * What the preview op reads (E-033.2): the section through its own installation, opened here if
 * pair-section's open failed, and the titles of the Reminders lists.
 */
export function previewSourceOf(o: {
  readonly process: () => BridgeProcess | undefined;
  /** Opens a section installation pair-section recorded (runtimeInstallations' open). */
  readonly open: (id: string) => Promise<void>;
  readonly transport: () => Pick<RemindersTransport, "lists"> | undefined;
}): PreviewSource {
  return {
    section: async (id, x) => {
      await o.open(id);
      const ports = o.process()?.installation(id);
      if (ports === undefined) return undefined;
      const R = resourceId(fromHex(x));
      await ports.host.open(R);
      const view = sectionView(ports.host, R);
      if (view === undefined) return undefined;
      return {
        view,
        title: ports.host.replica(R)?.snapshot().title.value ?? "",
        ...(ports.me === undefined ? {} : { me: ports.me }),
      };
    },
    lists: async () => {
      const l = await o
        .transport()
        ?.lists()
        .catch(() => undefined);
      return l?.complete === true ? l.lists.map((x) => x.title) : undefined;
    },
  };
}

/**
 * The runtime client of an installation's `C` (E-030c) with its ops: pair-section (E-032), whose
 * D_X connects through the bridge's budget and is opened by the running process once recorded;
 * preview (E-033.2), whose kept previews offer Turn on by the write gate's decision when
 * published; retry-helper. Not started.
 */
export function hostControl(o: {
  readonly db: BridgeDatabase;
  readonly ports: InstallationPorts & { readonly control: ControlPort };
  /** Where pair-section makes the section installations. */
  readonly installations: string;
  readonly budget: ConnectionBudget;
  readonly journal: Journal;
  /** Opens a section installation pair-section recorded (runtimeInstallations' open). */
  readonly openSection: (id: string) => Promise<void>;
  readonly source: PreviewSource;
  /** The write gate's last decision (A§9.1). */
  readonly decision: () => Pick<GateDecision, "writes" | "state" | "artifactSliceId">;
  readonly service: {
    readonly instance: string;
    readonly label: string;
    readonly app: string;
    readonly macos: string;
  };
  readonly status: ControlClientOptions["status"];
  readonly process: () => BridgeProcess | undefined;
  /** STOP is present: Turn on's bootstrap makes no effect (B16). */
  readonly stopped?: () => boolean;
  readonly onQuestion?: ControlClientOptions["onQuestion"];
  /** Tests: the client's tick, jitter and clock. */
  readonly tickMs?: number;
  readonly random?: () => number;
  readonly now?: () => number;
}): ControlClient {
  const { db, journal } = o;
  const control = o.ports.control;
  const sections = () => sectionsTaken(db).size;
  // pair-section (E-032): its D_X connects through the bridge's budget; a cancel before the
  // consume drops it.
  const pair = pairSectionOp({
    db,
    installation: o.ports.id,
    installations: o.installations,
    budget: o.budget,
    write: (intents) => client.write(intents),
    written: (rid) => control.state()?.pairing[rid] !== undefined,
    published: (rid) => control.state()?.events[rid]?.state,
    opened: (id) =>
      o.openSection(id).catch((e) => {
        journal.append("error", "installation.open_failed", {
          params: { installation: id, code: errorCode(e) },
        });
        throw e;
      }),
  });
  // Turn off / Turn on of a binding (A§6.3).
  const toggle = {
    db,
    journal,
    shown: (ref: string) => {
      const st = (control.state()?.bindings[ref] as { state?: unknown } | undefined)?.state;
      return typeof st === "string" ? st : undefined;
    },
    pass: (b: string) => o.process()?.passInBackground(b),
    ...(o.now === undefined ? {} : { now: o.now }),
  };
  const client: ControlClient = new ControlClient({
    db,
    installation: o.ports.id,
    port: control,
    exec: new ControlExec(db, { dropUnapprovedDevice: (row) => pair.drop(row.id) }),
    budget: o.budget,
    ...(o.tickMs === undefined ? {} : { tickMs: o.tickMs }),
    ...(o.random === undefined ? {} : { random: o.random }),
    ...(o.now === undefined ? {} : { now: o.now }),
    service: () => ({
      instance: o.service.instance,
      kind: "reminders",
      label: o.service.label,
      platform: "macos",
      app: o.service.app,
      artifactSliceId: o.decision().artifactSliceId ?? "",
      macos: o.service.macos,
      cert: {
        state: publishedCertState(certificationTest(db), o.decision().state),
        manifestSeq: 0,
        certTestMode: certificationTest(db),
      },
      capacity: {
        sections: sections(),
        max: MAX_SECTIONS,
        devicesFree: Math.max(0, MAX_SECTIONS - sections()),
      },
    }),
    status: o.status,
    // The kept previews (E-033.2); Turn on offered by the gate's decision when published.
    previews: () =>
      previewBindings(db, o.ports.id, {
        writes: o.decision().writes || certificationTest(db),
        state: o.decision().state,
      }),
    // The removed bindings whose Principal the plugin revokes (A§6.3 step 5).
    lifecycle: () => removedLifecycle(db, o.ports.id, (o.now ?? Date.now)()),
    ops: {
      "pair-section": pair,
      preview: previewOp({
        db,
        certTest: () => certificationTest(db),
        installation: o.ports.id,
        source: o.source,
        shown: (ref) =>
          (control.state()?.bindings[ref] as { preview?: { id?: unknown } } | undefined)?.preview
            ?.id as string | undefined,
      }),
      "turn-on": turnOnOp({
        db,
        journal,
        installation: o.ports.id,
        source: o.source,
        gate: () => ({ writes: o.decision().writes, state: o.decision().state }),
        certTest: () => certificationTest(db),
        shown: (ref) => {
          const b = control.state()?.bindings[ref] as
            | { state?: unknown; preview?: { id?: unknown } }
            | undefined;
          return {
            ...(typeof b?.state === "string" ? { state: b.state } : {}),
            ...(typeof b?.preview?.id === "string" ? { preview: b.preview.id } : {}),
          };
        },
        process: () => o.process(),
        instanceId: o.service.instance,
        ...(o.stopped === undefined ? {} : { stopped: o.stopped }),
      }),
      "turn-off": turnOffOp(toggle),
      "resume-binding": resumeBindingOp(toggle),
      remove: removeOp({
        db,
        journal,
        process: () => o.process(),
        instanceId: o.service.instance,
        ...(o.stopped === undefined ? {} : { stopped: o.stopped }),
        published: (ref, generation) =>
          (
            (
              control.state()?.lifecycle as {
                bindings?: { binding?: string; generation?: unknown }[];
              }
            )?.bindings ?? []
          ).some((x) => x.binding === ref && Number(x.generation) === generation),
        ...(o.now === undefined ? {} : { now: o.now }),
      }),
      "retry-helper": retryHelperOp({
        db,
        pass: (b, before) => o.process()?.passInBackground(b, before),
        resend: (b) => o.process()?.resendPort(b),
        lifted: (reason, binding) => o.process()?.holdLifted(reason, binding),
      }),
    },
    questions: new Questions(db),
    ...(o.onQuestion === undefined ? {} : { onQuestion: o.onQuestion }),
    onError: (e) => journal.append("error", "control.failed", { params: { code: errorCode(e) } }),
  });
  return client;
}

export async function machineProcess(o: {
  readonly db: BridgeDatabase;
  readonly config: BridgeConfig;
  readonly paths: BridgePaths;
  /** The verification run's fault injection (LFCP_BRIDGE_FAULT, src/fault.ts); off by default. */
  readonly fault?: LinkFaultKind;
  /**
   * Under LFCP Bridge.app (A§2.1–2.2): the app bundle, whose Contents/MacOS/lfcp-reminders-helper
   * is spawned `direct`, so that Reminders access is the app's (launchd → shell → node → helper).
   */
  readonly appBundle?: string;
  /** The app's host is shutting down: no effect starts, also during the start (BridgeProcess). */
  readonly shuttingDown?: () => boolean;
  /** The shell of LFCP Bridge.app (its code checks, A§9.1 (3)–(5)) and this build's version. */
  readonly app?: { readonly shell: ShellCode; readonly version: string };
}): Promise<RunningProcess & { readonly process: BridgeProcess; readonly gate: WriteGate }> {
  const { db, config, paths } = o;
  const journal = new Journal(db);
  const holds = new Holds(db);
  const appPath = o.appBundle ?? config.helperPath ?? paths.helperApp;
  let current: HelperLink | undefined;
  let transport: EventKitTransport | undefined;
  const lists = (
    db
      .prepare(
        "SELECT target_ref FROM bindings WHERE state <> 'removed' AND target_ref IS NOT NULL",
      )
      .all() as { target_ref: string }[]
  ).map((r) => r.target_ref);
  const openCtx = {
    installationKey: config.bridgeInstanceId,
    state: new DatabaseKV(db, "eventkit", config.bridgeInstanceId),
    scope: { listTitlePrefixes: [LIST_PREFIX, VERIFY_PREFIX], listIds: lists as never[] },
  };
  const macOS = macOSVersion();
  // Checked before every start of the helper: a restart may find other code on disk (A§9.1).
  const gate = new WriteGate({
    db,
    cache: new ManifestCache(db, TRUSTED_MANIFEST_KEYS),
    journal,
    ...(o.app === undefined ? {} : { shell: o.app.shell }),
    ...(o.appBundle === undefined ? {} : { appBundle: o.appBundle }),
    version: o.app?.version ?? "",
    feedManifestPath: join(paths.home, FEED_MANIFEST_FILE),
    trustedKeys: TRUSTED_MANIFEST_KEYS,
    macOS,
  });
  let helperStarts = 0;
  // LFCP_BRIDGE_FAULT (verification run, step 22): one shot for the whole run.
  // The board is also armed by the support CLI in certification test mode (src/fault.ts).
  const faults = new FaultBoard();
  const applies = verificationWrite(db);
  if (o.fault !== undefined) {
    faults.arm(o.fault);
    journal.append("warn", "fault.armed", { params: { fault: o.fault } });
  }
  const stalls = new ListStalls();
  const supervisor = new HelperSupervisor({
    pidFile: paths.helperPid,
    start: async () => {
      await gate.check(helperStarts++ === 0 ? "start" : "helper");
      // onUnmatched (transport-eventkit #18 on main): a helper line that answers nothing goes to
      // the journal. Passed as a variable: on a base without the option it is simply unused.
      const options = {
        appPath,
        ...(o.appBundle === undefined ? {} : { launch: "direct" as const }),
        onUnmatched: (line: string) =>
          journal.append("warn", "helper.unmatched", { params: { line: line.slice(0, 200) } }),
      };
      const link = await HelperProcess.start(options);
      // The transport's link: with the verification run's fault, its next verification write
      // loses its answer (src/fault.ts). The supervisor pings and closes the helper itself.
      current = loseNextWriteAnswer(
        loseNextWriteAnswer(link, {
          shot: faults.shot(LOSE_NEXT_WRITE_ANSWER),
          applies,
          journal,
        }),
        {
          shot: faults.shot(LOSE_NEXT_MARKER_ANSWER),
          applies: () => true,
          journal,
          fault: LOSE_NEXT_MARKER_ANSWER,
        },
      );
      const supervised = {
        pid: link.ready.pid,
        ping: async () => {
          const r = await link.request("access.status", {}, { timeoutMs: 10_000 });
          if (r.ok !== true) throw new Error("no answer");
        },
        close: () => link.close(),
        onExit: (cb: (code: number | null) => void) => link.onExit(cb),
      };
      link.onEvent(
        helperStallHandler({
          journal,
          restart: (reason, r) => supervisor.restartNow(reason, supervised, r),
          lists: {
            bindingsOf: (list) =>
              (
                db
                  .prepare(
                    "SELECT id FROM bindings WHERE target_ref = ? AND state IN ('pending_dry_run','active')",
                  )
                  .all(list) as { id: string }[]
              ).map((b) => b.id),
            holds,
            stalls,
          },
        }),
      );
      return supervised;
    },
    // "Reconnecting to Reminders…" goes to `C` now, not at its next poll: a first restart may be
    // over between two (A§3.5, §7.2).
    onRestarting: () => {
      for (const c of controls) void c.tick();
    },
    onRestart: () => {
      void reconnector.restarted();
    },
    onUnavailable: (reason) => holdUnavailable(reason),
  });
  /** The helper does not answer: every binding held (a [Try again] before it failed, A§7.2). */
  const holdUnavailable = (reason: string) => {
    const bound = db
      .prepare("SELECT id FROM bindings WHERE state IN ('pending_dry_run','active')")
      .all() as { id: string }[];
    for (const b of bound)
      if (holds.set(b.id, "helper_unavailable", { reason }))
        journal.append("error", "helper.unavailable", { bindingId: b.id, params: { reason } });
  };
  let opened: Awaited<ReturnType<typeof installationPorts>> | undefined;
  let process: BridgeProcess | undefined;
  const reconnector = helperReconnector({
    supervisor,
    reopen: async () => {
      if (transport === undefined) throw new Error("no transport yet");
      return transport.open(openCtx);
    },
    after: async () => process?.passAll(),
    journal,
    // [Try again] (A§7.2): the helper answers — the try did not fail; it did not start — it did.
    resumed: () => new TryAgain(db).recovered("", "helper_unavailable"),
    resumeFailed: (e) => holdUnavailable(`the helper did not start again: ${errorCode(e)}`),
  });
  let stopRefresh: (() => void) | undefined;
  const controls: ControlClient[] = [];
  const questionListeners = new Set<(e: QuestionEvent) => void>();
  // The section installations pair-section records while the process runs (E-033.2).
  const runtime = runtimeInstallations({
    process: () => process,
    open: (id) => openInstallation(db, id, { budget: bridgeBudget }),
    opened: (id) => journal.append("info", "installation.opened", { params: { installation: id } }),
  });
  const openSection = runtime.open;
  const previewSource = previewSourceOf({
    process: () => process,
    open: openSection,
    transport: () => transport,
  });
  const release = async () => {
    runtime.releasing();
    await Promise.allSettled(controls.map((c) => c.stop()));
    stopRefresh?.();
    await transport?.close().catch(() => {});
    await supervisor.stop().catch(() => {});
    await runtime.close();
    opened?.close();
  };
  try {
    await supervisor.start();
    transport = eventKitTransportFor(gate.decision.writes, {
      appPath,
      link: async () => {
        if (current === undefined) throw new Error("the helper is not running");
        return current;
      },
    });
    await transport.open(openCtx);
    opened = await installationPorts(db, { budget: bridgeBudget });
    const started = new BridgeProcess({
      db,
      transport,
      installations: opened.ports,
      instanceId: config.bridgeInstanceId,
      // The gate's last decision: checked again before every start of the helper.
      writesVerified: () => gate.decision.writes,
      stopped: () => stopState(paths.home) !== undefined,
      ...(o.shuttingDown === undefined ? {} : { shuttingDown: o.shuttingDown }),
      // resume --accept helper_unavailable: the supervisor gets a fresh budget (review PR 9b #28).
      stallsOf: (binding) => {
        const r = db.prepare("SELECT target_ref FROM bindings WHERE id = ?").get(binding) as
          | { target_ref: string | null }
          | undefined;
        return r?.target_ref == null ? 0 : stalls.total(r.target_ref);
      },
      onHoldsLifted: (reasons, lifts) => {
        if (reasons.has("helper_unavailable")) void reconnector.resume();
        // A person looked at the list: its stalls start counting again from zero, the other
        // lists' stay (A§7.2: helper_stall is the binding's).
        for (const l of lifts ?? []) {
          if (l.reason !== "helper_stall") continue;
          const r = db.prepare("SELECT target_ref FROM bindings WHERE id = ?").get(l.binding) as
            | { target_ref: string | null }
            | undefined;
          if (r?.target_ref != null) stalls.clear(r.target_ref);
        }
      },
    });
    process = started;
    await started.start();
    // The runtime client of C (E-030c); its ops come with E-031…E-036.
    for (const p of opened.ports) {
      const control = p.control;
      if (control === undefined) continue;
      const client = hostControl({
        db,
        ports: { ...p, control },
        installations: paths.installations,
        budget: bridgeBudget,
        journal,
        openSection,
        source: previewSource,
        decision: () => gate.decision,
        service: {
          instance: config.bridgeInstanceId,
          label: hostname(),
          app: o.app?.version ?? "",
          macos: macOS,
        },
        // The global status (A§3.5, UX П4): Safe Mode stops every binding; the helper restarting
        // within its budget is "Reconnecting to Reminders…" (A§7.2), without buttons; its budget
        // spent, "Reminders isn't responding" with [Try again] (the bindings' retry-helper).
        status: () =>
          new Runs(db).safeMode() !== undefined
            ? { state: "stopped", message: "safe_mode" }
            : supervisor.state === "restarting"
              ? { state: "reconnecting" }
              : supervisor.state === "unavailable"
                ? { state: "unavailable", message: "helper_unavailable" }
                : { state: "running" },
        process: () => process,
        stopped: () => stopState(paths.home) !== undefined,
        onQuestion: (e) => {
          for (const l of questionListeners) l(e);
        },
      });
      controls.push(client);
      client.start();
    }
    // A§9.2: a withdrawal published while the helper keeps running turns writes off too.
    stopRefresh = refreshGate({
      gate,
      changed: () => started.writesChanged(),
      onError: (e) =>
        journal.append("error", "cert.refresh_failed", { params: { code: errorCode(e) } }),
    });
  } catch (e) {
    await process?.stop("failed to start").catch(() => {});
    await release();
    throw e;
  }
  const running = process;
  // Uninstall / Disconnect (A§6.3): an open departure goes on from its row.
  const routing = menuRouting(controls);
  const departure = new Departure({
    db,
    journal,
    remove: routing.remove,
    published: (at) =>
      controls.every((c) => {
        const l = c.lifecycleShown();
        // Shown in the replica is not enough: the server must have acknowledged the write
        // (A§6.3); that acknowledgement is kept across restarts.
        return l?.op === "uninstall" && l.at === at && c.lifecycleAcked(at);
      }),
    stop: () => stop(paths.home, "Uninstall"),
  });
  departure.resume();
  return {
    process: running,
    gate,
    transport: running.transport,
    faults,
    exclusive: (fn) => running.exclusive(fn),
    writesChanged: () => running.writesChanged(),
    connected: () => running.connected(),
    refused429: () => running.refused429(),
    ...routing,
    depart: (op, a) => departure.depart(op, a),
    onDeparture: (l) => departure.onDeparture(l),
    updateRequired: () => opened.ports.some((p) => p.controlNewer === true),
    onQuestion: (l) => {
      questionListeners.add(l);
      // The questions already open (asked before, or readable once `C` loaded) go first.
      for (const e of controls.flatMap((c) => c.openQuestions())) l(e);
      return () => questionListeners.delete(l);
    },
    // The helper and the storage are released whatever stop() says (review PR 9b #26).
    async stop(reason = "exit") {
      try {
        const departing = departure.stop();
        await Promise.allSettled(controls.map((c) => c.stop()));
        await departing;
        await running.stop(reason);
      } finally {
        await release();
      }
    },
  };
}
