// SectionHost (D-010 §5, PR 3a): the bridge's shared-sections Resources on
// one coordinator, through one SyncClient — what the Obsidian plugin's
// runtime.ts does in #session / #openSectionNow, without Obsidian, and with
// the bridge's rules on top:
//
// - restore a section's replica from its checkpoint, or rebuild it empty
//   (keeping the actor sequence) when the checkpoint cannot be restored;
// - DataUnitApplier with every handler of the profile (apply, applyBatch,
//   exclude, has, reset), a debounced ProfileCheckpointer, the snapshot
//   binding (loading offered Snapshots: a joiner fetches only the tail) and
//   the guarded commit binding (§5.8);
// - the sync driver and the outbound queue; no snapshotPolicy, so the bridge
//   never publishes a Snapshot (a service device has no snapshot/publish);
// - commitGuarded is the only way to commit (r3 P2-5);
// - onNodesChanged of every section, subscribed before it is opened (§5.2);
// - lfcp_live from the connection's events (§5.3, R2-13).
//
// This is the bridge's own copy of the glue sdk-ts lacks (spike B-001 G2;
// the SDK's SectionHost is 505, after PR 8).

import {
  type BatchStatus,
  type CommitBinding,
  DataUnitApplier,
  dekResolver,
  isEngineTrap,
  OutboundQueue,
  ProfileCheckpointer,
  platformWebSocket,
  type Receipt,
  type ReconnectPolicy,
  type ServiceControlPort,
  type SnapshotBinding,
  SyncClient,
  type SyncEvent,
  serviceControlPort,
  serviceControlSignerFacts,
  startSyncDriver,
  type UpgradeProbe,
  type WebSocketFactory,
  type WriteAccess,
} from "@openlfcp/client";
import {
  type DataUnitId,
  LfcpError,
  type PrincipalId,
  type ResourceId,
  toHex,
} from "@openlfcp/core";
import type { AgreementKeyPair } from "@openlfcp/crypto";
import {
  SECTIONS_PROFILE_ID,
  SectionReplica,
  type SectionsNodesChanged,
  SharedSectionsDataProfile,
} from "@openlfcp/shared-objects/sections";
import {
  ServiceControlDataProfile,
  type ServiceControlSignerClass,
  serviceControlSignerClass,
} from "@openlfcp/shared-objects/service-control";
import type { LfcpStorage, SecretStore } from "@openlfcp/storage";
import { nodeUpgradeProbe } from "@openlfcp/storage-node";
import {
  type ControlState,
  controlRecordSigner,
  decodeControlRecord,
  type Signer,
} from "@openlfcp/wire";
import type { ControlPort } from "../control/client.js";
import type { ConnectionBudget } from "./budget.js";
import { type BasisCheck, type GuardedBinding, guardCommitBinding } from "./commit-guard.js";
import { type LiveChange, LiveTracker } from "./live.js";
import { LIVENESS, type LivenessOptions, LivenessProbe } from "./liveness.js";
import { cappedReconnect, type RestartableReconnect, restartableReconnect } from "./reconnect.js";

/** The outbound request timeout of the plugin (runtime.ts OUTBOUND_REQUEST_TIMEOUT). */
const OUTBOUND_REQUEST_TIMEOUT = { baseMs: 4000, maxMs: 60_000 } as const;

export interface SectionHostTimers {
  readonly setInterval: (fn: () => void, ms: number) => unknown;
  readonly clearInterval: (handle: unknown) => void;
  readonly now: () => number;
}

export interface SectionHostOptions {
  /** The coordinator of the sections. */
  readonly url: string;
  readonly installation: { readonly signer: Signer; readonly agreement: AgreementKeyPair };
  readonly storage: LfcpStorage;
  readonly secrets: SecretStore;
  readonly timers?: SectionHostTimers;
  /** The sync driver's tick (default 1 s). */
  readonly tickMs?: number;
  /** The reconnect backoff (default cappedReconnect: 1 s doubling to 15 s, ±20 %); restartable. */
  readonly reconnect?: ReconnectPolicy;
  /** The liveness probe of the connection (default LIVENESS: PING after 15 s, dead after 5 s more). */
  readonly liveness?: LivenessOptions;
  readonly antiEntropyMs?: number;
  readonly webSocket?: WebSocketFactory;
  /**
   * Learns an upgrade refused with HTTP 429 (I18), which Node's WebSocket does not report: the
   * next attempt then waits at least its Retry-After (default the SDK's nodeUpgradeProbe).
   */
  readonly upgradeProbe?: UpgradeProbe;
  /** Checkpoints at most this often (default 2 s, as the plugin). */
  readonly checkpointIntervalMs?: number;
  /**
   * The bridge's budget of new connections (A§5.2, budget.ts): every connection of this host,
   * the first, a reconnect, one after a wake, waits for its slot, and a 429 backs off with full
   * jitter. None: connections are made as the reconnect policy says.
   */
  readonly budget?: ConnectionBudget;
}

/** A section's checkpoint could not be restored: its replica was rebuilt from the units. */
export interface RebuiltEvent {
  readonly resource: ResourceId;
  readonly error: unknown;
}

/** One guarded commit (§5.6 effect of a to_lfcp intent). */
export interface GuardedCommit {
  readonly resource: ResourceId;
  /** The exact intents of the durable intent (payload); copied for this call. */
  readonly intents: readonly unknown[];
  /** `brg1:<intent id>` (§3). */
  readonly operationId: string;
  /**
   * Runs inside the SDK's stage, between no merge and the write: true when the
   * section still matches the intent's basis (`fieldsMatch(replica, basis)`).
   */
  readonly check: (replica: SectionReplica) => true | false | string;
}

export interface GuardedCommitResult {
  readonly receipt: Receipt;
  /**
   * false: the operation had a receipt already (a retry after a crash), the
   * check was not run and nothing new was written (§5.8: correct).
   */
  readonly staged: boolean;
}

interface OpenedSection {
  readonly resource: ResourceId;
  readonly profile: SharedSectionsDataProfile;
  readonly checkpointer: ProfileCheckpointer;
  readonly guard: GuardedBinding<unknown>;
  readonly unsubscribe: () => void;
}

const defaultTimers: SectionHostTimers = {
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
  now: () => Date.now(),
};

/** Test access to the SyncClient (the bypass test). Not exported from the package. */
export const clientOf = new WeakMap<SectionHost, SyncClient>();

/** Test access to a section's profile (feeding remote changes offline). Not exported from the package. */
export function profileOf(
  host: SectionHost,
  resource: ResourceId,
): SharedSectionsDataProfile | undefined {
  return sectionsOf.get(host)?.get(toHex(resource))?.profile;
}
const sectionsOf = new WeakMap<SectionHost, Map<string, OpenedSection>>();

export class SectionHost {
  readonly #o: SectionHostOptions;
  readonly #timers: SectionHostTimers;
  readonly #client: SyncClient;
  readonly #sections = new Map<string, OpenedSection>();
  readonly #opening = new Map<string, Promise<OpenedSection>>();
  readonly #nodes = new Set<(resource: ResourceId, e: SectionsNodesChanged) => void>();
  readonly #events = new Set<(e: SyncEvent) => void>();
  readonly #rebuilt = new Set<(e: RebuiltEvent) => void>();
  readonly #live = new LiveTracker();
  readonly #batches = new Set<(resource: ResourceId, b: BatchStatus) => void>();
  readonly #reconnect: RestartableReconnect;
  readonly #probe: LivenessProbe;
  #stopDriver: (() => void) | null = null;
  #stopped = false;
  #started = false;
  /**
   * A connection waiting for its slot in the budget (a time on the budget's clock): made on the
   * first tick at or after it.
   */
  #slot: number | null = null;
  /** The last connection was lost to an upgrade refused with HTTP 429 (Check). */
  #refused429 = false;

  constructor(options: SectionHostOptions) {
    this.#o = options;
    this.#timers = options.timers ?? defaultTimers;
    const { storage } = options;
    this.#reconnect = restartableReconnect(options.reconnect ?? cappedReconnect());
    this.#probe = new LivenessProbe(
      (url, protocols) => (options.webSocket ?? platformWebSocket())(url, protocols),
      () => this.#timers.now(),
      options.liveness ?? LIVENESS,
    );
    this.#client = new SyncClient({
      url: options.url,
      signer: options.installation.signer,
      agreement: options.installation.agreement,
      storage,
      secrets: options.secrets,
      outbound: new OutboundQueue({ storage, requestTimeout: OUTBOUND_REQUEST_TIMEOUT }),
      now: () => this.#timers.now(),
      reconnect: options.budget === undefined ? this.#reconnect.policy : (a) => this.#budgeted(a),
      ...(options.antiEntropyMs === undefined ? {} : { antiEntropyMs: options.antiEntropyMs }),
      webSocket: this.#probe.factory,
      upgradeProbe:
        options.budget === undefined
          ? (options.upgradeProbe ?? nodeUpgradeProbe())
          : options.budget.probe(options.upgradeProbe ?? nodeUpgradeProbe(), () => this.#stopped),
      // No snapshotPolicy: the bridge never publishes a Snapshot.
    });
    this.#client.on((e) => {
      if (e.type === "connection" && e.state === "READY") options.budget?.connected();
      this.#live.event(e);
      // The current connection failure: the last drop's, cleared once connected (Check).
      if (e.type === "connection" && (e.state === "DISCONNECTED" || e.state === "READY"))
        this.#refused429 = e.rateLimited !== undefined;
      if (e.type === "status" && e.event.kind === "batch")
        for (const l of this.#batches) l(e.resourceId, e.event);
      for (const l of this.#events) l(e);
    });
    clientOf.set(this, this.#client);
    sectionsOf.set(this, this.#sections);
  }

  get me(): PrincipalId {
    return this.#o.installation.signer.descriptor.principalId;
  }

  get url(): string {
    return this.#o.url;
  }

  /** The SDK's session events (connection, resource-state, batches, errors…). */
  onSyncEvent(listener: (e: SyncEvent) => void): () => void {
    this.#events.add(listener);
    return () => this.#events.delete(listener);
  }

  /** nodesChanged of every section, those opened later included (§5.2: subscribe first). */
  onNodesChanged(listener: (resource: ResourceId, e: SectionsNodesChanged) => void): () => void {
    this.#nodes.add(listener);
    return () => this.#nodes.delete(listener);
  }

  /** A checkpoint could not be restored and the replica was rebuilt (journal it). */
  onRebuilt(listener: (e: RebuiltEvent) => void): () => void {
    this.#rebuilt.add(listener);
    return () => this.#rebuilt.delete(listener);
  }

  /** lfcp_live changes (§5.3). */
  onLiveChange(listener: (c: LiveChange) => void): () => void {
    return this.#live.onChange(listener);
  }

  /** lfcp_live of `resource`: LIVE now, in the current generation of the connection. */
  isLive(resource: ResourceId): boolean {
    return this.#live.isLive(resource);
  }

  /** The current generation of the connection (§5.3). */
  get generation(): number {
    return this.#live.generation;
  }

  /** Batch status changes of committed operations (§5.9: delivery), from the SDK's status events. */
  onBatch(listener: (resource: ResourceId, b: BatchStatus) => void): () => void {
    this.#batches.add(listener);
    return () => this.#batches.delete(listener);
  }

  /**
   * The Mac woke up (the helper's `wake`, or a jump of the clock, §2.2): the
   * connection that looks open is not trusted. lfcp_live is reset (a new
   * generation), and the connection is dropped and made again at once, with
   * the backoff from its start; the Resources are LIVE again after it.
   */
  wake(): void {
    this.#live.wake();
    this.#reconnectNow();
  }

  /**
   * The network is back (or may be): the next connection attempt is made now,
   * and further ones wait as from the start (the plugin's networkBack). A
   * connection that is up is left alone.
   */
  networkBack(): void {
    this.#reconnect.restart();
    if (!this.#stopped && this.#started && this.#client.connectionState === "DISCONNECTED") {
      // A connection waiting out its backoff is planned again from now.
      if (this.#slot !== null) this.#o.budget?.release(this.#slot);
      this.#slot = null;
      this.#connect();
    }
  }

  /** Write access to `resource` as the SDK's validated Control state says (§6 SDK-SECTIONS-INTEGRATION-01). */
  canWrite(resource: ResourceId): Promise<WriteAccess> {
    return this.#client.canWrite(resource);
  }

  /** The connection is READY now. */
  get connected(): boolean {
    return this.#client.connectionState === "READY";
  }

  /** Not connected, and the last upgrade was refused with HTTP 429 (I18). */
  get refused429(): boolean {
    return this.#refused429 && !this.connected;
  }

  /** Drops the connection and reconnects at once (wake, a dead connection). */
  #reconnectNow(): void {
    this.#reconnect.restart();
    if (this.#stopped || !this.#started) return;
    void this.#client
      .stop()
      .then(() => {
        if (!this.#stopped) this.#connect();
      })
      .catch(() => undefined);
  }

  /**
   * The SDK's reconnect policy with a budget. A lost connection is made again by this host at
   * its slot (the SDK is told not to: null), so a 429 that comes meanwhile still holds it back.
   * The SDK asks the same policy when a Resource is refused for a while on a live connection: no
   * new connection, so no slot.
   */
  #budgeted(attempt: number): number | null {
    const d = this.#reconnect.policy(attempt);
    if (this.#client.connectionState !== "DISCONNECTED") return d;
    if (d !== null && !this.#stopped) this.#connect(d);
    return null;
  }

  /** Starts the session now, or on the first tick at its slot in the budget. */
  #connect(minDelay = 0): void {
    const budget = this.#o.budget;
    if (budget === undefined) {
      this.#client.start();
      return;
    }
    if (this.#slot !== null) return;
    this.#slot = budget.plan(minDelay);
    this.#due();
  }

  /** A connection whose slot has come is made, unless a 429 since moved its slot on. */
  #due(): void {
    const budget = this.#o.budget;
    if (budget === undefined || this.#slot === null || this.#stopped) return;
    this.#slot = budget.due(this.#slot);
    if (budget.now() < this.#slot) return;
    this.#slot = null;
    this.#client.start();
  }

  /** The replica of an open section, for reading (a plan reads it; it never writes it). */
  replica(resource: ResourceId): SectionReplica | undefined {
    return this.#sections.get(toHex(resource))?.profile.replica;
  }

  /** Whether `resource` is open here. */
  isOpen(resource: ResourceId): boolean {
    return this.#sections.has(toHex(resource));
  }

  /**
   * Opens a shared-sections Resource whose chain and keys are stored (by the
   * pairing): its replica from its checkpoint, on this session. Idempotent.
   */
  open(resource: ResourceId): Promise<void> {
    if (this.#stopped) return Promise.reject(new Error("the section host is stopped"));
    const key = toHex(resource);
    if (this.#sections.has(key)) return Promise.resolve();
    let p = this.#opening.get(key);
    if (p === undefined) {
      p = this.#openNow(resource).finally(() => this.#opening.delete(key));
      this.#opening.set(key, p);
    }
    return p.then(() => undefined);
  }

  async #openNow(resource: ResourceId): Promise<OpenedSection> {
    const { storage, secrets } = this.#o;
    const head = await storage.control.head(resource);
    if (head === undefined) throw new Error("no Control Chain of this Resource is stored here");
    const options = { resource, principal: this.me };
    const checkpoint = await storage.profileState.checkpoint(resource);
    let profile: SharedSectionsDataProfile;
    if (checkpoint === undefined)
      profile = new SharedSectionsDataProfile(SectionReplica.empty(options));
    else {
      if (checkpoint.dataProfile !== SECTIONS_PROFILE_ID)
        throw new LfcpError(
          "DATA_PROFILE_MISMATCH",
          `not a shared section: ${checkpoint.dataProfile}`,
        );
      try {
        profile = SharedSectionsDataProfile.restore(checkpoint, options);
      } catch (error) {
        // An engine trap is not a bad checkpoint: the process must stop (as the plugin).
        if (
          isEngineTrap(error) ||
          (error instanceof LfcpError && error.code === "DATA_PROFILE_MISMATCH")
        )
          throw error;
        // Rebuilt from the units; the actor sequence already used is kept (SOP §9).
        profile = new SharedSectionsDataProfile(
          SectionReplica.empty({ ...options, minSeq: checkpoint.actorSeq }),
        );
        this.#live.rebuilt(resource);
        for (const l of this.#rebuilt) l({ resource, error });
      }
    }
    const unsubscribe = profile.onNodesChanged((e) => {
      if (e.origin === "rebuild") this.#live.rebuilt(resource);
      for (const l of this.#nodes) l(resource, e);
    });
    const checkpointer = new ProfileCheckpointer(
      storage,
      { checkpoint: () => profile.checkpoint() },
      { minIntervalMs: this.#o.checkpointIntervalMs ?? 2000 },
    );
    const applier = new DataUnitApplier({
      storage,
      dek: dekResolver(storage, secrets, resource),
      handlers: [
        {
          dataProfile: profile.dataProfile,
          codecFor: (u) => profile.codecFor(u),
          apply: (u, v) => profile.apply(u, v as never),
          applyBatch: (units) => profile.applyBatch(units as never),
          exclude: (ids) => profile.exclude(ids),
          has: (id) => profile.has(id),
          reset: () => profile.reset(),
        },
      ],
    });
    const guard = guardCommitBinding(profile.commitBinding(this.me) as CommitBinding<unknown>);
    this.#client.open({
      resourceId: resource,
      applier,
      checkpointer,
      commit: guard.binding,
      snapshot: profile.snapshotBinding() as SnapshotBinding<unknown>,
    });
    const opened: OpenedSection = { resource, profile, checkpointer, guard, unsubscribe };
    this.#sections.set(toHex(resource), opened);
    return opened;
  }

  /**
   * Opens the service resource `C` (A§3.3–3.5) whose chain and keys are stored, as its service
   * device: the port the ControlClient reads and writes it through. No checkpoint and no Snapshot
   * of `C` (E-014): the replica is rebuilt from the units at each start; the state is read only
   * while `C` is LIVE. `serviceControl`: the same C as the SDK's approval flow takes it (A3 of
   * A§4.4, when the signer is the root).
   */
  async openControl(
    resource: ResourceId,
    signerClass: ServiceControlSignerClass = "service-device",
  ): Promise<ControlPort & { readonly serviceControl: ServiceControlPort }> {
    if (this.#stopped) throw new Error("the section host is stopped");
    const { storage, secrets } = this.#o;
    const first = (await storage.control.records(resource))[0];
    if (first === undefined) throw new Error("no Control Chain of C is stored here");
    const genesis = decodeControlRecord(first.bytes);
    if (genesis.body.type !== "GENESIS") throw new Error("C's chain does not start with a Genesis");
    const profile = new ServiceControlDataProfile({
      resource,
      root: genesis.body.owner.principalId,
      genesisSigner: controlRecordSigner(genesis),
      signerClassOf: (u) =>
        u.control === undefined
          ? "other"
          : serviceControlSignerClass(
              serviceControlSignerFacts(u.control as ControlState, u.actor),
            ),
    });
    this.#client.open({
      resourceId: resource,
      applier: new DataUnitApplier({
        storage,
        dek: dekResolver(storage, secrets, resource),
        handlers: [
          {
            dataProfile: profile.dataProfile,
            codecFor: (u) => profile.codecFor(u),
            apply: (u, v) => profile.apply(u as never, v as never),
            applyBatch: (units) => profile.applyBatch(units as never),
            exclude: (ids) => profile.exclude(ids),
            has: (id) => profile.has(id),
            reset: () => profile.reset(),
          },
        ],
      }),
      commit: profile.commitBinding(this.me, signerClass) as CommitBinding<unknown>,
    });
    const port = serviceControlPort({
      client: this.#client,
      profile,
      resource,
      synchronised: () => this.#live.isLive(resource),
    });
    // The units of the last queued change, for `settled` after its batch leaves the status.
    let queued: { readonly op: string; readonly ids: readonly DataUnitId[] } | undefined;
    const batchOf = async (operationId: string) =>
      (await this.#client.statusSnapshot(resource)).batches.find(
        (b) => b.operationId === operationId,
      );
    return {
      state: () => port.state() as ReturnType<ControlPort["state"]>,
      authorOf: (container, key) =>
        profile.replica
          .creatorsOf(container, key)
          .find((c) => c.writerClass === "root" || c.writerClass === "personal")?.signer,
      commit: async (intents, operationId) => {
        const r = await port.commit(intents, operationId);
        const ids = r.kind === "queued" ? (await batchOf(operationId))?.unitIds : undefined;
        if (ids !== undefined) queued = { op: operationId, ids };
        return r;
      },
      // A queued change: rejected by a NACK, or acknowledged once every unit is (as `commit`).
      settled: async (operationId) => {
        const batch = await batchOf(operationId);
        if (batch?.status === "rejected") return { kind: "rejected" };
        const ids = batch?.unitIds ?? (queued?.op === operationId ? queued.ids : undefined);
        if (ids === undefined || ids.length === 0) return { kind: "queued" };
        for (const u of ids)
          if (!(await this.#client.unitAcknowledged(resource, u))) return { kind: "queued" };
        return { kind: "acknowledged" };
      },
      onChanged: (l) => profile.onChanged(() => l()),
      serviceControl: port,
    };
  }

  /** Connects and starts the sync driver. */
  start(): void {
    if (this.#stopped) throw new Error("the section host is stopped");
    this.#started = true;
    this.#connect();
    // The liveness probe and a connection waiting for its slot run on the sync driver's timer,
    // after each tick.
    const timers = this.#timers;
    this.#stopDriver ??= startSyncDriver(
      this.#client,
      {
        now: () => timers.now(),
        setInterval: (fn, ms) =>
          timers.setInterval(() => {
            fn();
            this.#due();
            this.#probing();
          }, ms),
        clearInterval: (h) => timers.clearInterval(h),
      },
      this.#o.tickMs ?? 1000,
    );
  }

  /** A connection that answers nothing is dropped and made again (liveness.ts). */
  #probing(): void {
    if (!this.#probe.tick(this.#timers.now(), this.#client.connectionState === "READY"))
      this.#reconnectNow();
  }

  /**
   * The only way to commit on a section of the bridge (§5.8, r3 P2-5): the
   * check runs inside the SDK's stage, atomically with it. A failed check
   * throws BasisChangedError and writes nothing; a commit that already has a
   * receipt returns it without the check.
   */
  async commitGuarded(c: GuardedCommit): Promise<GuardedCommitResult> {
    const opened = this.#sections.get(toHex(c.resource));
    if (opened === undefined) throw new Error("the section is not open here");
    const check: BasisCheck = () => c.check(opened.profile.replica);
    const { result, staged } = await opened.guard.guarded(c.intents, check, (batch) =>
      this.#client.commit(c.resource, batch, { operationId: c.operationId }),
    );
    return { receipt: result, staged };
  }

  /**
   * Drops the section's own Data Units the server refused for good and rolls the replica back
   * to the server's state (SyncClient.dropRejected): a change authored afterwards no longer
   * builds on the refused one, so a peer that never received it applies the new one.
   */
  async dropRejected(resource: ResourceId, unitIds: readonly DataUnitId[]): Promise<void> {
    await this.#client.dropRejected(resource, unitIds);
  }

  /**
   * Stops the session and the driver, then flushes the checkpoints. Outbound
   * items stay queued. The SDK client is stopped first and always (its queue
   * drained: no message is handled after the flush), every section's
   * checkpoint is tried and every subscription freed, whatever fails; the
   * first error is then thrown (review PR 3a). A second stop does nothing.
   */
  async stop(): Promise<void> {
    if (this.#stopped) return;
    this.#stopped = true;
    this.#stopDriver?.();
    this.#stopDriver = null;
    // A connection still waiting for its slot is not made: the slot goes back to the budget.
    if (this.#slot !== null) this.#o.budget?.release(this.#slot);
    this.#slot = null;
    const errors: unknown[] = [];
    try {
      await Promise.allSettled([...this.#opening.values()]);
      try {
        await this.#client.stop();
      } catch (e) {
        errors.push(e);
      }
      for (const s of this.#sections.values()) {
        try {
          await s.checkpointer.flush(this.#timers.now());
        } catch (e) {
          errors.push(e);
        }
      }
    } finally {
      for (const s of this.#sections.values()) s.unsubscribe();
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "the section host stopped with errors");
  }
}
