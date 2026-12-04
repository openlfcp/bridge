// The base connection, the bridge's side (A§4.1, U М1; PLAN §E-031). The plugin opens
// `lfcp-bridge://connect?attempt&vault&c&root&j#link=<pairing link>` (or the person pastes it in
// the menu); the bridge:
//
// 1. already has an active base: the same root → `already-connected`, another root →
//    `other-account` (a callback, an unauthenticated hint; nothing is requested);
// 2. otherwise journals the handshake (meta `connect.handshake`), makes a new installation and
//    asks with `requestPairing`, kind 1, scope exactly [C];
// 3. after `requested`: the code window (`pairing{state: code}`) and the callback `request-ready`;
// 4. polls `completePairing` until C is `ready` for it: the installation is recorded as the base
//    (meta `connect.base`) and the run process restarts, so that it opens C and writes `service`
//    there (what the plugin reads as `ready`). The plugin's [No], cancel or deadline revoke J:
//    `rejected`, the installation is discarded.
//
// The first time the run process has its transport (TCC granted), `app-ready` (no secrets, no
// vault): a plugin with an attempt waiting for the app opens its link again (A§4.1 deferred handoff).
//
// The link is never written to the log, the journal or a reply: the secret is in its fragment. The
// SDK keeps it from the request on (its own journal, in the installation's state directory).

import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { completePairing, PairingLinkText, requestPairing } from "@openlfcp/client";
import { fromHex, type ResourceId, toHex } from "@openlfcp/core";
import { type NodeInstallation, openNodeInstallation } from "@openlfcp/storage-node";
import type { BridgeDatabase } from "../db/database.js";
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

/** `obsidian://openlfcp-bridge?vault&attempt&event` (A§4.1): no secrets, no code. */
export function callbackUrl(
  event: CallbackEvent,
  a?: { readonly vault: string; readonly attempt: string },
): string {
  const q =
    a === undefined
      ? ""
      : `vault=${encodeURIComponent(a.vault)}&attempt=${encodeURIComponent(a.attempt)}&`;
  return `obsidian://openlfcp-bridge?${q}event=${event}`;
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
}

export type ConnectResult =
  | "requested"
  | "waiting"
  | "already-connected"
  | "other-account"
  | "invalid-link"
  | "failed";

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

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.#queue.then(work, work);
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
    return this.#serial(async () => {
      const l = parseConnectLink(url);
      if (l === undefined) {
        this.#o.log("connect: not a connection link");
        this.#failed("invalid_link");
        return "invalid-link";
      }
      const base = this.#base();
      if (base !== undefined) {
        const event = base.root === l.root ? "already-connected" : "other-account";
        this.#o.log(`connect: ${event}`);
        this.#o.emit({ type: "callback", url: callbackUrl(event, l) });
        this.#failed(event === "already-connected" ? "already_connected" : "other_account");
        return event;
      }
      let h = this.#handshake();
      if (h !== undefined && h.attempt !== l.attempt) {
        // A newer attempt: the older one ends here, unless it was approved meanwhile.
        if ((await this.#poll(h)) === "connected") return this.#answerBase(l);
        this.#discard(this.#handshake());
        h = undefined;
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
    });
  }

  /** The base appeared while a newer link was handled: that link is answered as for a base. */
  #answerBase(l: ConnectLink): ConnectResult {
    const base = this.#base();
    const event = base?.root === l.root ? "already-connected" : "other-account";
    this.#o.emit({ type: "callback", url: callbackUrl(event, l) });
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
      const h = this.#handshake();
      if (h === undefined) return;
      if (h.operation === undefined) {
        if (this.#now() - h.createdAt > CONNECT_DEADLINE_MS || this.#link?.attempt !== h.attempt) {
          this.#discard(h);
          this.#failed("expired");
          return;
        }
        await this.#request(h);
        return;
      }
      await this.#poll(h);
    });
  }

  async #request(h: Handshake): Promise<ConnectResult> {
    if (h.operation !== undefined && h.code !== undefined) {
      // The same link again (Open LFCP Bridge again): the SDK resumes the journaled request.
      this.#requested(h);
      return "requested";
    }
    const link = this.#link;
    if (link?.attempt !== h.attempt) return "waiting";
    const node = await this.#node(h);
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
      case "unavailable":
        this.#o.log("connect: the server is not reachable; asking again");
        this.#o.emit({ type: "pairing", state: "waiting", reason: "network" });
        return "waiting";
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

  /** completePairing once: connected (C ready), rejected, or still waiting. */
  async #poll(h: Handshake): Promise<"connected" | "rejected" | "waiting"> {
    if (h.operation === undefined) return "waiting";
    const node = await this.#node(h);
    let outcome: "connected" | "rejected" | "expired" | "waiting" = "waiting";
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
        const principal = node.installation.signer.descriptor.principalId;
        this.#o.db.transaction(() => {
          this.#o.db
            .prepare(
              `INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT (id) DO NOTHING`,
            )
            .run(
              h.installation,
              join(this.#o.installations, h.installation),
              toHex(principal),
              h.root,
              BASE_LABEL,
              new Date(this.#now()).toISOString(),
            );
          this.#setMeta("connect.base", h.installation);
          this.#o.db.prepare("DELETE FROM meta WHERE key = 'connect.handshake'").run();
        })();
        outcome = "connected";
      } else if (r.kind === "waiting" && this.#now() - h.createdAt > CONNECT_DEADLINE_MS) {
        // Not consumed by the plugin's deadline: it revokes J; nothing is left here either.
        outcome = "expired";
      }
    } finally {
      node.close();
    }
    if (outcome === "rejected" || outcome === "expired") {
      this.#o.log(`connect: ${outcome}`);
      this.#discard(h);
      this.#failed(outcome);
      return "rejected";
    }
    if (outcome === "connected") {
      this.#o.log("connect: connected");
      this.#o.emit({ type: "pairing", state: "connected" });
      await this.#o.connected?.(h.installation);
    }
    return outcome;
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
    const recorded = this.#o.db
      .prepare("SELECT 1 FROM installations WHERE id = ?")
      .get(h.installation);
    if (recorded !== undefined) return;
    rmSync(join(this.#o.installations, h.installation), { recursive: true, force: true });
  }

  #base(): { readonly id: string; readonly root: string } | undefined {
    const id = this.#meta("connect.base");
    if (id === undefined) return undefined;
    return this.#o.db
      .prepare("SELECT id, root FROM installations WHERE id = ? AND status = 'active'")
      .get(id) as { id: string; root: string } | undefined;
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
