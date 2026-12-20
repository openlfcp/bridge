// The base connection, the bridge's side (A§4.1, U М1; PLAN §E-031). The plugin opens
// `lfcp-bridge://connect?attempt&vault&c&root&j#link=<pairing link>` (or the person pastes it in
// the menu); the bridge:
//
// 1. already has an active base: the same root → `already-connected` with the base's C, another
//    root → `other-account` (a callback, an unauthenticated hint; nothing is requested);
// 2. otherwise journals the handshake (meta `connect.handshake`), makes a new installation and
//    asks with `requestPairing`, kind 1, scope exactly [C];
// 3. after `requested`: the code window (`pairing{state: code}`) and the callback `request-ready`;
// 4. polls `completePairing` until C is `ready` for it: the installation is recorded as the base
//    (meta `connect.base`) and the run process restarts, so that it opens C and writes `service`
//    there (what the plugin reads as `ready`). The plugin's [No], cancel or deadline revoke J:
//    `rejected`, the installation is discarded. From the consume on (A§4.4) the attempt is never
//    discarded: a newer link is answered as for a base while it goes on to `ready`.
//
// A newer link while the older J still waits supersedes the older attempt: its installation is
// kept (keys intact, meta `connect.superseded`) and polled until completePairing settles it,
// because the plugin's [Yes] may consume J at any moment (A§4.4: no cancel after the consume).
// rejected: its installation goes (there is no host-side expiry: the SDK settles J). approved (C
// ready): it becomes the base if none is yet. At most one base per root (A§4.1 step 3): the attempt
// whose completePairing first returns approved wins and is recorded together with the disposition
// of every rival (one transaction); the rivals are answered as for that base (already-connected{c},
// another root: other-account). A rival whose J is approved all the same is not rejected and its
// keys are not deleted (A§4.4: no cancel after A1): it goes on to ready (A4), then its service writes
// `lifecycle {op: uninstall}` in its C (SERVICE-CONTROL §7.2), the plugin revokes its Principal and
// only then its installation goes; the base stays the only one.
// A request whose answer was lost (the server unreachable) is looked up in the SDK's journal before
// its attempt is superseded; a link of a kept attempt again takes that attempt up instead of
// making a new installation.
//
// A restart between the request's ACK and the journaled operation: the operation is read back from
// the SDK's journal in the installation (the same Principal) and the attempt goes on.
//
// The first time the run process has its transport (TCC granted), `app-ready` (no secrets, no
// vault): a plugin with an attempt waiting for the app opens its link again (A§4.1 deferred handoff).
//
// The link is never written to the log, the journal or a reply: the secret is in its fragment. The
// SDK keeps it from the request on (its own journal, in the installation's state directory).

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  completePairing,
  OperationJournal,
  PairingLinkText,
  pairedResources,
  requestPairing,
  revocationStatus,
} from "@openlfcp/client";
import { fromHex, type ResourceId, toHex } from "@openlfcp/core";
import { type NodeInstallation, openNodeInstallation } from "@openlfcp/storage-node";
import { deviceFingerprint } from "@openlfcp/wire";
import type { BridgeDatabase } from "../db/database.js";
import type { ConnectionBudget } from "../lfcp/budget.js";
import { SectionHost } from "../lfcp/section-host.js";
import type { Event } from "./ipc.js";

/** A§4.1: the attempt's local deadline (the plugin's); the bridge waits a little longer. */
export const CONNECT_DEADLINE_MS = 35 * 60_000;
export const CONNECT_POLL_MS = 5000;
export const BASE_LABEL = "LFCP Bridge";

const HEX64 = /^[0-9a-f]{64}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;

export interface ConnectLink {
  readonly attempt: string;
  readonly vault: string;
  /** C, hex. */
  readonly c: string;
  /** The root, hex. */
  readonly root: string;
  /** The pairing link (the secret). */
  readonly link: string;
}

/** `lfcp-bridge://connect?…#link=…`, or undefined when it is not one. */
export function parseConnectLink(url: string): ConnectLink | undefined {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return undefined;
  }
  if (u.protocol !== "lfcp-bridge:" || u.hostname !== "connect") return undefined;
  const q = u.searchParams;
  const attempt = q.get("attempt") ?? "";
  const vault = q.get("vault") ?? "";
  const c = (q.get("c") ?? "").toLowerCase();
  const root = (q.get("root") ?? "").toLowerCase();
  if (!ID.test(attempt) || vault === "" || vault.length > 256) return undefined;
  if (!HEX64.test(c) || !HEX64.test(root)) return undefined;
  if (!u.hash.startsWith("#link=")) return undefined;
  let link: string;
  try {
    link = decodeURIComponent(u.hash.slice("#link=".length));
  } catch {
    return undefined;
  }
  return link.startsWith("lfcp://") ? { attempt, vault, c, root, link } : undefined;
}

export type CallbackEvent = "request-ready" | "app-ready" | "already-connected" | "other-account";

/**
 * `obsidian://openlfcp-bridge?vault&attempt[&c]&event` (A§4.1): no secrets, no code. `c` (hex):
 * `already-connected{c}`, the C of the active base.
 */
export function callbackUrl(
  event: CallbackEvent,
  a?: { readonly vault: string; readonly attempt: string },
  c?: string,
): string {
  const q =
    a === undefined
      ? ""
      : `vault=${encodeURIComponent(a.vault)}&attempt=${encodeURIComponent(a.attempt)}&`;
  return `obsidian://openlfcp-bridge?${q}${c === undefined ? "" : `c=${c}&`}event=${event}`;
}

/** The journaled handshake (meta `connect.handshake`): identifiers only, never the link. */
interface Handshake {
  readonly attempt: string;
  readonly vault: string;
  readonly c: string;
  readonly root: string;
  readonly installation: string;
  readonly createdAt: number;
  readonly operation?: string;
  readonly code?: string;
  /** A rival that reached ready asked (lifecycle uninstall) to be removed: its revocation is awaited (C's coordinator url). */
  readonly retiring?: string;
  /** The `service` fields written to its C, fixed with the first write so a retry resends the same payload. */
  readonly service?: Readonly<Record<string, unknown>>;
  /** The time of its `lifecycle uninstall`, fixed so that a resend after a restart is the same write. */
  readonly at?: string;
  /** `lifecycle uninstall` is in the rival's C. */
  readonly uninstalled?: boolean;
  /** Its J is consumed (approved): its own C gets ready and uninstall, no callback is sent for it. */
  readonly consumed?: boolean;
  /** Settled: only its installation is left to remove (a retry after a stop in between). */
  readonly settled?: boolean;
  /** A base was recorded meanwhile (another attempt's): this one only waits to be settled. */
  readonly lost?: boolean;
  /** Its callback (as a rival of the base) waits until the outcome of its J can be read. */
  readonly answer?: "current" | "other";
}

/** The attempts in flight when a base is recorded (#record). */
interface Rivals {
  readonly current: Handshake | undefined;
  readonly others: readonly Handshake[];
}

export type ConnectResult =
  | "requested"
  | "waiting"
  | "already-connected"
  | "other-account"
  | "invalid-link"
  | "failed";

type PollOutcome = "connected" | "rejected" | "retired" | "consumed" | "waiting" | "unsettled";

export interface BaseConnectOptions {
  readonly db: BridgeDatabase;
  /** The installations' directory (BridgePaths.installations). */
  readonly installations: string;
  readonly emit: (e: Event) => void;
  /** Never given the link. */
  readonly log: (line: string) => void;
  /** The base is recorded: the run process restarts to open C. */
  readonly connected?: (installation: string) => Promise<void> | void;
  readonly open?: (dir: string) => Promise<NodeInstallation>;
  readonly now?: () => number;
  /** A new installation's id (default: base-<random>). */
  readonly newId?: () => string;
  /** The `service` fields a rival's C gets before its removal (what the plugin reads as ready). */
  readonly service?: () => Readonly<Record<string, unknown>>;
  /** The SectionHost's tick of a rival's removal (default 1 s). */
  readonly sectionTickMs?: number;
  /** The bridge's connection budget (A§5.2): a rival's removal connects within it too. */
  readonly budget?: ConnectionBudget;
}

export class BaseConnect {
  readonly #o: BaseConnectOptions;
  readonly #now: () => number;
  #queue: Promise<unknown> = Promise.resolve();
  /** The link of the handshake not requested yet (the server unreachable): memory only. */
  #link: { readonly attempt: string; readonly text: string } | undefined;

  constructor(o: BaseConnectOptions) {
    this.#o = o;
    this.#now = o.now ?? Date.now;
  }

  /** Set at the host's shutdown: jobs not started yet never start (A§6.3). */
  #closed = false;

  /** No new connector work: the job running settles, the queued ones are skipped. */
  quiesce(): void {
    this.#closed = true;
  }

  #serial<T>(work: () => Promise<T>, skipped: T): Promise<T> {
    const guarded = async (): Promise<T> => (this.#closed ? skipped : work());
    const next = this.#queue.then(guarded, guarded);
    this.#queue = next.catch((e: unknown) => this.#o.log(`connect: ${(e as Error).name}`));
    return next;
  }

  /** At the host's start: the code of a handshake under way is shown again. */
  resume(): void {
    const h = this.#handshake();
    if (h?.code !== undefined) this.#o.emit({ type: "pairing", state: "code", code: h.code });
  }

  /** A `lfcp-bridge://connect` link (the URL handler, or Paste connection link…). */
  open(url: string): Promise<ConnectResult> {
    return this.#serial<ConnectResult>(async () => {
      const l = parseConnectLink(url);
      if (l === undefined) {
        this.#o.log("connect: not a connection link");
        this.#failed("invalid_link");
        return "invalid-link";
      }
      const base = this.#base();
      if (base !== undefined) {
        // A kept attempt whose J is consumed (or not known) gets no callback: it goes on through
        // its own C to ready and uninstall, or asks again.
        if (await this.#keptNotOpen(l.attempt)) return "waiting";
        const event = this.#answerBase(l, base);
        this.#failed(event === "already-connected" ? "already_connected" : "other_account");
        return event;
      }
      let h = await this.#current();
      let kept: Handshake | undefined;
      if (h !== undefined && h.attempt !== l.attempt) {
        // A newer attempt: the older one ends here while it is not consumed (A§4.4). Consumed, it
        // goes on to ready (connected meanwhile, or between A1 and A4): the newer link is answered
        // as for that base. Not known (the server not reachable): nothing ends, ask again later.
        // A request the server may have taken without telling us is looked up in the SDK's journal.
        if (h.operation === undefined) h = (await this.#recover(h)) ?? h;
        const was = await this.#poll(h);
        if (was === "connected" || was === "consumed") {
          // The link of a kept attempt whose J was consumed meanwhile is not answered (A§4.4).
          if (await this.#keptNotOpen(l.attempt)) return "waiting";
          return this.#answerBase(l, h);
        }
        // A shutdown began during the poll: the older attempt stays, nothing new starts (A§6.3).
        if (this.#closed) return "waiting";
        if (was === "unsettled") {
          this.#o.emit({ type: "pairing", state: "waiting", reason: "network" });
          return "waiting";
        }
        // The same attempt's link again after a newer one: that attempt is taken up, not remade.
        kept = this.#superseded().find((x) => x.attempt === l.attempt && x.lost !== true);
        if (was === "waiting" && h.operation !== undefined) {
          // J may be consumed at any moment: the older attempt stays, keys intact, and is polled.
          this.#supersede(h, kept);
        } else {
          this.#discard(this.#handshake());
          if (kept !== undefined) this.#supersede(undefined, kept);
        }
        h = kept;
      } else if (h === undefined) {
        kept = this.#superseded().find((x) => x.attempt === l.attempt && x.lost !== true);
        if (kept !== undefined) {
          this.#supersede(undefined, kept);
          h = kept;
        }
      }
      if (h === undefined) {
        h = {
          attempt: l.attempt,
          vault: l.vault,
          c: l.c,
          root: l.root,
          installation: this.#o.newId?.() ?? `base-${randomUUID().slice(0, 8)}`,
          createdAt: this.#now(),
        };
        this.#save(h);
        this.#o.log("connect: handshake journaled");
      }
      this.#link = { attempt: l.attempt, text: l.link };
      return this.#request(h);
    }, "failed");
  }

  /** The link's attempt is a kept one whose J is consumed, or cannot be told yet. */
  async #keptNotOpen(attempt: string): Promise<boolean> {
    const kept = this.#superseded().find((x) => x.attempt === attempt);
    return kept !== undefined && (await this.#jState(kept)) !== "open";
  }

  /** A link answered as for the base (or the consumed attempt) `base`: already-connected{c}. */
  #answerBase(
    l: { readonly vault: string; readonly attempt: string; readonly root: string },
    base: { readonly root: string; readonly c: string | undefined },
  ): "already-connected" | "other-account" {
    const event = base.root === l.root ? "already-connected" : "other-account";
    this.#o.log(`connect: ${event}`);
    this.#o.emit({
      type: "callback",
      url: callbackUrl(event, l, event === "already-connected" ? base.c : undefined),
    });
    return event;
  }

  /**
   * The periodic step: `app-ready` once TCC is granted the first time; a request the server did
   * not take is asked again; the outcome of a request is read (completePairing).
   */
  tick(tccGranted: boolean): Promise<void> {
    return this.#serial(async () => {
      if (tccGranted && this.#meta("connect.app_ready") === undefined) {
        this.#setMeta("connect.app_ready", new Date(this.#now()).toISOString());
        this.#o.log("connect: app-ready");
        this.#o.emit({ type: "callback", url: callbackUrl("app-ready") });
      }
      await this.#pollSuperseded();
      const h = await this.#current();
      if (h === undefined) return;
      if (h.operation === undefined) {
        if (this.#now() - h.createdAt > CONNECT_DEADLINE_MS || this.#link?.attempt !== h.attempt) {
          const found = await this.#recover(h);
          if (found !== undefined) {
            await this.#poll(found);
            return;
          }
          this.#discard(h);
          this.#failed("expired");
          return;
        }
        await this.#request(h);
        return;
      }
      await this.#poll(h);
    }, undefined);
  }

  async #request(h: Handshake): Promise<ConnectResult> {
    if (h.operation !== undefined && h.code !== undefined) {
      // The same link again (Open LFCP Bridge again): the SDK resumes the journaled request.
      this.#requested(h);
      return "requested";
    }
    const link = this.#link;
    if (link?.attempt !== h.attempt) return "waiting";
    if (this.#closed) return "waiting";
    const node = await this.#node(h);
    if (this.#closed) {
      node.close();
      return "waiting";
    }
    let r: Awaited<ReturnType<typeof requestPairing>>;
    try {
      r = await requestPairing({
        ...node.flow,
        link: new PairingLinkText(link.text),
        label: BASE_LABEL,
        kind: 1,
        scope: [fromHex(h.c) as ResourceId],
        platform: "macOS",
        requestedAt: new Date(this.#now()).toISOString().replace(/\.\d{3}Z$/, "Z"),
      });
    } finally {
      node.close();
    }
    switch (r.kind) {
      case "requested": {
        this.#link = undefined;
        const done = { ...h, operation: r.operation, code: r.fingerprint };
        this.#save(done);
        this.#requested(done);
        return "requested";
      }
      case "unavailable": {
        if (r.operation !== undefined) {
          // The request was submitted and its answer lost: the journaled operation is taken up
          // now, so a newer link finds an attempt that is submitted, not one to discard.
          const found = await this.#recover(h);
          if (found !== undefined) {
            this.#link = undefined;
            this.#requested(found);
            return "requested";
          }
        }
        this.#o.log("connect: the server is not reachable; asking again");
        this.#o.emit({ type: "pairing", state: "waiting", reason: "network" });
        return "waiting";
      }
      default:
        this.#o.log(`connect: request refused (${r.kind})`);
        this.#link = undefined;
        this.#discard(h);
        this.#failed(r.kind === "invalid-link" ? "invalid_link" : "refused");
        return "failed";
    }
  }

  #requested(h: Handshake): void {
    this.#o.log("connect: requested");
    this.#o.emit({ type: "pairing", state: "code", code: h.code as string });
    this.#o.emit({ type: "callback", url: callbackUrl("request-ready", h) });
  }

  /**
   * The journaled handshake. Without its operation and without its link (a restart after the
   * request was sent): the request the SDK journaled in the installation, if any, is taken up.
   */
  async #current(): Promise<Handshake | undefined> {
    const h = this.#handshake();
    if (h === undefined || h.operation !== undefined || this.#link?.attempt === h.attempt) return h;
    const found = await this.#recover(h);
    if (found === undefined) return h;
    this.#requested(found);
    return found;
  }

  /**
   * The request the SDK journaled in `h`'s installation (the server took it, the answer did not
   * reach us), if any: the operation is saved into the handshake.
   */
  async #recover(h: Handshake): Promise<Handshake | undefined> {
    if (!existsSync(join(this.#o.installations, h.installation))) return undefined;
    const node = await this.#node(h);
    let found: Handshake | undefined;
    try {
      const ops = await new OperationJournal(node.storage).list({ kind: "pairing-request" });
      const op = ops.filter((x) => x.status !== "abandoned").at(-1);
      if (op !== undefined)
        found = {
          ...h,
          operation: op.id,
          code: deviceFingerprint(node.installation.signer.descriptor.principalId),
        };
    } finally {
      node.close();
    }
    if (found === undefined) return undefined;
    this.#o.log("connect: the journaled request is taken up");
    if (this.#handshake()?.installation === h.installation) this.#save(found);
    else this.#saveSuperseded(found);
    return found;
  }

  /**
   * completePairing once: connected (C ready), rejected, consumed (approved, C not ready yet:
   * A§4.4 goes on), waiting (J active), or unsettled (not known now). `superseded`: an attempt
   * kept after a newer link. A rival of the base (another attempt is recorded) that is approved
   * goes on to ready and then retires its Principal and its installation; `consumed` until then.
   */
  async #poll(h: Handshake, superseded = false): Promise<PollOutcome> {
    if (h.operation === undefined) return "waiting";
    const node = await this.#node(h);
    if (h.retiring !== undefined) {
      // Already asked to be removed: completePairing no longer shows C ready; only the revocation.
      let gone = false;
      try {
        gone = await this.#retire(h, node);
      } finally {
        node.close();
      }
      if (!gone) return "consumed";
      this.#o.log("connect: a rival that was approved is removed");
      this.#settle(h);
      return "retired";
    }
    const base = this.#base();
    const rival = base !== undefined && base.id !== h.installation;
    let outcome: PollOutcome = "waiting";
    let rivals: Rivals | undefined;
    let retired = false;
    try {
      const r = await completePairing({
        ...node.flow,
        operation: h.operation,
        storeResources: true,
      });
      if (r.kind === "rejected") outcome = "rejected";
      else if (
        r.kind === "approved" &&
        r.certificate !== null &&
        r.candidates.some((x) => toHex(x.resource) === h.c && x.status === "ready")
      ) {
        if (rival) {
          // A4 is done: the rival is not the base. Its keys were never discarded; now it goes
          // through the removal path (self-retire), and only then its installation.
          retired = await this.#retire(h, node);
          outcome = retired ? "retired" : "consumed";
        } else {
          // A current request the SDK journaled but we have not read back is a rival all the same.
          const cur = this.#handshake();
          let unread = false;
          if (
            cur !== undefined &&
            cur.installation !== h.installation &&
            cur.operation === undefined
          ) {
            try {
              await this.#recover(cur);
            } catch {
              // Its installation cannot be opened now: it is kept and read again later (#pollSuperseded).
              unread = true;
            }
          }
          const principal = node.installation.signer.descriptor.principalId;
          rivals = this.#o.db.transaction(() => this.#record(h, toHex(principal), unread))();
          outcome = "connected";
        }
      } else if (r.kind === "approved") outcome = "consumed";
      if (outcome === "consumed" && (superseded || rival) && h.consumed !== true) {
        // Merged into the entry as it is now (#retire may have saved `retiring` meanwhile).
        const cur = this.#superseded().find((x) => x.installation === h.installation);
        if (cur !== undefined) this.#saveSuperseded({ ...cur, consumed: true });
      } else if (r.kind === "unknown" || r.kind === "unavailable") outcome = "unsettled";
      // A submitted request is settled only by the SDK (A§4.1: the deadline is the plugin's, J may
      // still be consumed while its revocation is pending): `waiting` is never turned into expired.
    } finally {
      node.close();
    }
    if (retired) {
      this.#o.log("connect: a rival that was approved is removed");
      this.#settle(h);
      return "retired";
    }
    if (outcome === "rejected") {
      this.#o.log(`connect: ${outcome}`);
      if (superseded || rival) {
        // Settled: the installation goes; the plugin has long moved to the newer attempt.
        this.#settle(h);
      } else {
        this.#discard(h);
        this.#failed(outcome);
      }
      return "rejected";
    }
    if (outcome === "connected" && rivals !== undefined) {
      this.#o.log("connect: connected");
      await this.#answerRivals(h, rivals);
      this.#o.emit({ type: "pairing", state: "connected" });
      await this.#o.connected?.(h.installation);
    }
    return outcome;
  }

  /**
   * In the caller's transaction: `won` is recorded as the base and, in the same commit, every
   * other attempt in flight (the current handshake, the kept ones) is marked as a rival (F5).
   */
  #record(won: Handshake, principal: string, unread = false): Rivals {
    this.#o.db
      .prepare(
        `INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
      )
      .run(
        won.installation,
        join(this.#o.installations, won.installation),
        principal,
        won.root,
        BASE_LABEL,
        new Date(this.#now()).toISOString(),
      );
    this.#setMeta("connect.base", won.installation);
    this.#setMeta("connect.base.c", won.c);
    const cur = this.#handshake();
    const others = this.#superseded().filter((x) => x.installation !== won.installation);
    const other = cur !== undefined && cur.installation !== won.installation ? cur : undefined;
    // Its request may be in the SDK journal, unreadable now: kept, and answered once it is read.
    const kept = other !== undefined && other.operation === undefined && unread;
    const current = kept ? undefined : other;
    // Not requested yet: no J exists, nothing to wait for.
    const waiting = kept || current?.operation !== undefined ? [other as Handshake] : [];
    // The callbacks still to send are recorded with the decision: a stop before they are sent
    // leaves them to #pollSuperseded.
    this.#saveAllSuperseded(
      [...others, ...waiting].map((x) => ({
        ...x,
        lost: true,
        ...(x === other
          ? { answer: "current" as const }
          : x.lost !== true
            ? { answer: "other" as const }
            : {}),
      })),
    );
    if (cur !== undefined)
      this.#o.db.prepare("DELETE FROM meta WHERE key = 'connect.handshake'").run();
    return { current, others };
  }

  /** The older attempt `h` (its J waits) is kept, keys intact, `then` (a kept one) takes its place. */
  #supersede(h: Handshake | undefined, then?: Handshake): void {
    this.#o.db.transaction(() => {
      const list = this.#superseded().filter((x) => x.installation !== then?.installation);
      this.#saveAllSuperseded(h === undefined ? list : [...list, h]);
      if (then === undefined)
        this.#o.db.prepare("DELETE FROM meta WHERE key = 'connect.handshake'").run();
      else this.#save(then);
    })();
    if (h !== undefined)
      this.#o.log("connect: the older attempt is kept until its request is settled");
  }

  async #pollSuperseded(): Promise<void> {
    for (const h of this.#superseded()) {
      // A base recorded in this very loop (by an earlier entry) turns the rest into rivals.
      try {
        let now = this.#superseded().find((x) => x.installation === h.installation);
        if (now !== undefined && now.operation === undefined && now.settled !== true) {
          // Kept while its journal could not be read: its request is taken up now, or it has none.
          const found = await this.#recover(now);
          now = this.#superseded().find((x) => x.installation === h.installation);
          if (found === undefined && now !== undefined) {
            if (now.answer !== undefined) {
              const base = this.#base();
              if (base?.c === undefined) continue;
              await this.#answerRival(now, { root: base.root, c: base.c }, now.answer);
            }
            this.#settle(now);
            continue;
          }
        }
        if (now?.answer !== undefined) {
          const base = this.#base();
          if (base?.c !== undefined) {
            // The answer stays recorded until the callback is sent or its J is known consumed.
            await this.#answerRival(now, { root: base.root, c: base.c }, now.answer);
            now = this.#superseded().find((x) => x.installation === h.installation);
          }
        }
        if (now?.settled === true) this.#settle(now);
        else if (now !== undefined) await this.#poll(now, true);
      } catch (e) {
        // One inaccessible attempt is kept and tried again on the next tick; the others go on.
        this.#o.log(`connect: a kept attempt is not reachable now: ${String(e)}`);
      }
    }
  }

  /**
   * `won` became the base (#record): the rivals are answered as for that base (A§4.1 step 3); the
   * installation of one that has no J goes at once, the others when their J is settled.
   */
  async #answerRivals(won: Handshake, r: Rivals): Promise<void> {
    const base = { root: won.root, c: won.c };
    if (r.current !== undefined) {
      await this.#answerRival(r.current, base, "current");
      if (r.current.operation === undefined) this.#removeInstallation(r.current);
    }
    for (const x of r.others) if (x.lost !== true) await this.#answerRival(x, base, "other");
  }

  /** A rival whose J is open is answered; consumed, it goes through its own C; not known, later. */
  async #answerRival(
    x: Handshake,
    base: { readonly root: string; readonly c: string },
    kind: "current" | "other",
  ): Promise<void> {
    const { answer: _recorded, ...bare } =
      this.#superseded().find((y) => y.installation === x.installation) ?? x;
    const state = await this.#jState(bare);
    if (state === "unknown") {
      this.#saveSuperseded({ ...bare, answer: kind });
      return;
    }
    if (state === "consumed") return;
    this.#answerBase(bare, base);
    this.#saveSuperseded(bare);
    if (kind === "current")
      this.#failed(x.root === base.root ? "already_connected" : "other_account");
  }

  /** The current outcome of `x`'s J: approved, still open (waiting or rejected), or not known. */
  async #jOutcome(x: Handshake): Promise<"approved" | "open" | "unknown"> {
    // No operation known: its request may be in the SDK journal. Unreadable now: not known.
    if (x.operation === undefined) {
      try {
        const found = await this.#recover(x);
        if (found === undefined) return "open";
        x = found;
      } catch {
        return "unknown";
      }
    }
    if (x.operation === undefined) return "open";
    let node: NodeInstallation;
    try {
      node = await this.#node(x);
    } catch {
      return "unknown";
    }
    try {
      const r = await completePairing({
        ...node.flow,
        operation: x.operation,
        storeResources: false,
      });
      if (r.kind === "approved") return "approved";
      return r.kind === "unknown" || r.kind === "unavailable" ? "unknown" : "open";
    } catch {
      return "unknown";
    } finally {
      node.close();
    }
  }

  /** J of `x`: consumed (A1 done: answered through its own C, no callback), open, or not known. */
  async #jState(x: Handshake): Promise<"consumed" | "open" | "unknown"> {
    if (x.consumed === true || x.retiring !== undefined) return "consumed";
    const j = await this.#jOutcome(x);
    if (j !== "approved") return j;
    // A request taken up from the journal was saved by #recover: keep its operation.
    const cur = this.#superseded().find((y) => y.installation === x.installation) ?? x;
    this.#saveSuperseded({ ...cur, consumed: true });
    return "consumed";
  }

  /** Settled: kept discoverable (`settled`) until the directory is gone, so a restart retries. */
  #settle(h: Handshake): void {
    this.#saveSuperseded({ ...h, settled: true });
    this.#removeInstallation(h);
    this.#dropSuperseded(h);
  }

  #superseded(): Handshake[] {
    const v = this.#meta("connect.superseded");
    return v === undefined ? [] : (JSON.parse(v) as Handshake[]);
  }

  #saveAllSuperseded(list: readonly Handshake[]): void {
    if (list.length === 0)
      this.#o.db.prepare("DELETE FROM meta WHERE key = 'connect.superseded'").run();
    else this.#setMeta("connect.superseded", JSON.stringify(list));
  }

  #saveSuperseded(h: Handshake): void {
    this.#saveAllSuperseded(
      this.#superseded().map((x) => (x.installation === h.installation ? h : x)),
    );
  }

  #dropSuperseded(h: Handshake): void {
    this.#saveAllSuperseded(this.#superseded().filter((x) => x.installation !== h.installation));
  }

  /**
   * A rival that reached ready is removed through the removal path of SERVICE-CONTROL §7.2: the
   * service of its own C writes `lifecycle {op: uninstall}`; the managing client then revokes the
   * Principal. Its installation (the keys) stays until the revocation is proven. True when it is.
   */
  async #retire(h: Handshake, node: NodeInstallation): Promise<boolean> {
    const resource = fromHex(h.c) as ResourceId;
    let r = h;
    if (r.retiring === undefined) {
      // After the revocation the paired list no longer shows C ready: the url is kept, and before
      // anything is published, so that a stop in between still reaches the revocation check.
      const c = (await pairedResources(node)).find((p) => toHex(p.resource) === h.c && p.ready);
      if (c === undefined) return false;
      r = {
        ...h,
        retiring: c.url,
        service: this.#o.service?.() ?? {},
        at: new Date(this.#now()).toISOString().replace(/\.\d{3}Z$/, "Z"),
      };
      this.#saveSuperseded(r);
    }
    const url = r.retiring as string;
    const proven = async () =>
      (await revocationStatus({ ...node.flow, resource, url })).kind === "revocation-proven";
    if (r.uninstalled !== true) {
      if (await proven()) return true;
      if (
        !(await this.#publishUninstall(
          node,
          resource,
          url,
          r.installation,
          r.at as string,
          r.service ?? {},
        ))
      )
        return false;
      this.#saveSuperseded({ ...r, uninstalled: true });
      this.#o.log("connect: a rival that was approved asks to be removed");
    }
    return proven();
  }

  /**
   * The service of the rival's own C first writes `service` (what the plugin reads as `ready`),
   * then `lifecycle {op: uninstall}` (SERVICE-CONTROL §7.2). False when it did not get through.
   */
  async #publishUninstall(
    node: NodeInstallation,
    resource: ResourceId,
    url: string,
    id: string,
    at: string,
    service: Readonly<Record<string, unknown>>,
  ): Promise<boolean> {
    const host = new SectionHost({
      url,
      installation: node.installation,
      storage: node.storage,
      secrets: node.secrets,
      tickMs: this.#o.sectionTickMs ?? 1000,
      ...(this.#o.budget === undefined ? {} : { budget: this.#o.budget }),
    });
    const port = await host.openControl(resource);
    const seen = async (done: (s: NonNullable<ReturnType<typeof port.state>>) => boolean) => {
      for (let i = 0; i < 100; i++) {
        const st = port.state();
        if (st !== undefined && done(st)) return true;
        await new Promise((ok) => setTimeout(ok, 100));
      }
      return false;
    };
    // Each write is acknowledged by the coordinator before the next step (a queued unit may never
    // arrive); the operation ids are fixed, so a retry after a restart resends the same writes.
    const written = async (intents: Parameters<typeof port.commit>[0], id: string) => {
      for (let i = 0; i < 100; i++) {
        const r = await port.commit(intents, id);
        if (r.kind === "acknowledged") return true;
        if (r.kind === "rejected") break;
        await new Promise((ok) => setTimeout(ok, 100));
      }
      return false;
    };
    try {
      host.start();
      if (!(await seen(() => true))) return false;
      if (!(await written([{ intent: "service.put", fields: service }], `brg-c:service:${id}`))) {
        this.#o.log("connect: a rival's service waits");
        return false;
      }
      if (
        !(await written(
          [{ intent: "lifecycle.put", fields: { op: "uninstall", at } }],
          `brg-c:uninstall:${id}`,
        ))
      ) {
        this.#o.log("connect: a rival's removal waits");
        return false;
      }
      return true;
    } finally {
      await host.stop();
    }
  }

  #failed(reason: string): void {
    this.#o.emit({ type: "pairing", state: "failed", reason });
  }

  async #node(h: Handshake): Promise<NodeInstallation> {
    const dir = join(this.#o.installations, h.installation);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return (this.#o.open ?? openNodeInstallation)(dir);
  }

  /** The handshake ends: its installation (never a recorded one) and the journal row go. */
  #discard(h: Handshake | undefined): void {
    this.#o.db.prepare("DELETE FROM meta WHERE key = 'connect.handshake'").run();
    if (h === undefined) return;
    this.#removeInstallation(h);
  }

  /** The installation of an attempt that is settled (never a recorded one). */
  #removeInstallation(h: Handshake): void {
    const recorded = this.#o.db
      .prepare("SELECT 1 FROM installations WHERE id = ?")
      .get(h.installation);
    if (recorded !== undefined) return;
    rmSync(join(this.#o.installations, h.installation), { recursive: true, force: true });
  }

  #base():
    | {
        readonly id: string;
        readonly root: string;
        readonly c: string | undefined;
      }
    | undefined {
    const id = this.#meta("connect.base");
    if (id === undefined) return undefined;
    const row = this.#o.db
      .prepare("SELECT id, root FROM installations WHERE id = ? AND status = 'active'")
      .get(id) as { id: string; root: string } | undefined;
    return row === undefined ? undefined : { ...row, c: this.#meta("connect.base.c") };
  }

  #handshake(): Handshake | undefined {
    const v = this.#meta("connect.handshake");
    return v === undefined ? undefined : (JSON.parse(v) as Handshake);
  }

  #save(h: Handshake): void {
    this.#setMeta("connect.handshake", JSON.stringify(h));
  }

  #meta(key: string): string | undefined {
    return (
      this.#o.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
        | { value: string }
        | undefined
    )?.value;
  }

  #setMeta(key: string, value: string): void {
    this.#o.db
      .prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }
}
