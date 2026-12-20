// The `pair-section` op of `C` (A§4.3, A§5.2, E11; PLAN §E-032): one Principal per section. The
// plugin writes `requests/<rid> = {op: pair-section, binding: X, args: {link}}` (J_X's link); the
// bridge:
//
// 1. admits it while fewer than 8 sections are taken (turned-off ones too: only Remove frees a
//    slot), else `rejected{capacity}`;
// 2. makes the section's installation D_X (`section-<id>`, journaled in meta `section.<rid>`);
//    reads I as J_X: live(I) (J_X included) + D_X + 1 in reserve ≤ 32, else `failed{capacity}`;
// 3. asks with `requestPairing`, kind 1, scope exactly [X], writes `pairing/<rid>` (D_X's full
//    descriptor, A§3.2) and then `request-ready`;
// 4. polls `completePairing` until X is `ready` for D_X: the installation is recorded (`ready`),
//    then `applied`.
//
// Every connection goes through the bridge's budget (one identity network per C); an unreachable
// server is `network`, a 429 `server_429` (ControlClient backs off with full jitter). A cancel
// before the consume drops the unapproved D_X (`drop`, ControlExec.dropUnapprovedDevice).
// The link is never journaled nor logged: it is read again from `requests[rid].args.link`.

import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  completePairing,
  genesisOwner,
  type IdentityNetwork,
  IdentityUnavailable,
  PairingLinkText,
  requestPairing,
  syncChain,
} from "@openlfcp/client";
import { fromBase64url, fromHex, type ResourceId, toBase64url, toHex } from "@openlfcp/core";
import { principalRef } from "@openlfcp/shared-objects";
import type {
  ServiceControlIntent,
  ServiceControlRequest,
} from "@openlfcp/shared-objects/service-control";
import { type NodeInstallation, openNodeInstallation } from "@openlfcp/storage-node";
import {
  deviceFingerprint,
  encodePrincipalDescriptor,
  pairingDeviceSigner,
  parsePairingUri,
} from "@openlfcp/wire";
import { BASE_LABEL } from "../app/connect.js";
import type { BridgeDatabase } from "../db/database.js";
import type { ConnectionBudget } from "../lfcp/budget.js";
import type { OpHandler, OpOutcome } from "./client.js";

/** E11: the sections one bridge connects, turned-off ones included. */
export const MAX_SECTIONS = 8;
const META = "section.";
/** W §17.4 rule 8: live Principals bound to one root in a Resource (wire's MAX_LIVE_BOUND). */
const MAX_LIVE_BOUND = 32;

type Entry = Parameters<OpHandler["run"]>[0]["entry"];
/** A pair-section entry is a request (an answer is never routed to an op). */
const requestOf = (entry: Entry) => {
  const r = entry as ServiceControlRequest;
  return { binding: r.binding, link: r.args?.link };
};

/** A section's pairing, journaled in meta `section.<rid>`: identifiers only, never the link. */
interface SectionPairing {
  readonly installation: string;
  /** X, hex. */
  readonly x: string;
  readonly operation?: string;
  readonly ready?: true;
}

function pairings(db: BridgeDatabase): (SectionPairing & { readonly rid: string })[] {
  const rows = db.prepare("SELECT key, value FROM meta WHERE key LIKE 'section.%'").all() as {
    key: string;
    value: string;
  }[];
  return rows.map((r) => ({
    ...(JSON.parse(r.value) as SectionPairing),
    rid: r.key.slice(META.length),
  }));
}

/**
 * Whether a Remove removed X's binding through this pairing's installation: Remove ends the
 * pairing (the plugin revokes the section's Principal, A§5.3), so a reconnect pairs anew (A§6.3).
 * A binding a failed Turn on dropped is not a Remove: the pairing stays.
 */
function spent(db: BridgeDatabase, p: SectionPairing): boolean {
  return (
    db
      .prepare(
        `SELECT 1 FROM bindings b JOIN lifecycle_ops o ON o.binding_id = b.id AND o.op = 'remove'
         WHERE b.installation_id = ? AND lower(b.resource_id) = ? AND b.state = 'removed'`,
      )
      .get(p.installation, p.x) !== undefined
  );
}

/** Whether a section pairing's installation is under way or still active (not revoked, not removed). */
function holds(db: BridgeDatabase, p: SectionPairing): boolean {
  const s = (
    db.prepare("SELECT status FROM installations WHERE id = ?").get(p.installation) as
      | { status: string }
      | undefined
  )?.status;
  return (s === undefined || s === "active" || s === "frozen") && !spent(db, p);
}

/** E11: X has its Principal already (a pairing other than `rid` under way or active). */
function paired(db: BridgeDatabase, x: string, rid?: string): boolean {
  return pairings(db).some((p) => p.x === x && p.rid !== rid && holds(db, p));
}

/**
 * The installation of section X (hex) that pair-section recorded and is still active (A§4.3):
 * undefined while its pairing is under way, or after Remove ended it.
 */
export function sectionInstallation(db: BridgeDatabase, x: string): string | undefined {
  const hex = x.toLowerCase();
  return pairings(db).find(
    (p) =>
      p.x === hex &&
      p.ready === true &&
      !spent(db, p) &&
      db
        .prepare("SELECT 1 FROM installations WHERE id = ? AND status = 'active'")
        .get(p.installation) !== undefined,
  )?.installation;
}

/**
 * The sections taken (A§5.2): every binding not removed, paused ones too, and every section
 * pairing whose installation is under way or still active (a revoked one, after Remove, is not).
 */
export function sectionsTaken(db: BridgeDatabase): ReadonlySet<string> {
  const taken = new Set(
    (
      db.prepare("SELECT resource_id AS r FROM bindings WHERE state <> 'removed'").all() as {
        r: string;
      }[]
    ).map((b) => b.r.toLowerCase()),
  );
  for (const p of pairings(db)) if (holds(db, p)) taken.add(p.x);
  return taken;
}

export interface PairSectionOptions {
  readonly db: BridgeDatabase;
  /** The installation owning this C (its root is the section's). */
  readonly installation: string;
  /** The installations' directory (BridgePaths.installations). */
  readonly installations: string;
  readonly budget: ConnectionBudget;
  /** Writes intents to C in a tick's unit (ControlClient.write). */
  readonly write: (intents: readonly ServiceControlIntent[]) => Promise<void>;
  /** Whether C holds `pairing/<rid>` already. */
  readonly written: (rid: string) => boolean;
  /** The state of `events/<rid>` in C (a step is published before the next phase runs). */
  readonly published: (rid: string) => string | undefined;
  readonly open?: (dir: string, network: IdentityNetwork) => Promise<NodeInstallation>;
  /**
   * The installation is recorded: the running process opens it now, without a restart (A§4.3,
   * run/machine.ts). Called once D_X's storage is closed here, again when the row runs again
   * (idempotent); its failure does not fail the pairing — the next start opens it.
   */
  readonly opened?: (installation: string) => Promise<void>;
  readonly now?: () => number;
  readonly newId?: () => string;
}

export interface PairSection extends OpHandler {
  /**
   * A cancel before the consume (ControlExec.dropUnapprovedDevice): D_X and its journal go; false,
   * nothing dropped, once the pairing is recorded.
   */
  drop(rid: string): boolean;
}

export function pairSectionOp(o: PairSectionOptions): PairSection {
  const now = o.now ?? Date.now;
  const network = o.budget.identityNetwork();
  const open = o.open ?? ((dir, network) => openNodeInstallation(dir, { network }));
  const meta = (rid: string) =>
    (
      o.db.prepare("SELECT value FROM meta WHERE key = ?").get(META + rid) as
        | { value: string }
        | undefined
    )?.value;
  const load = (rid: string) => {
    const v = meta(rid);
    return v === undefined ? undefined : (JSON.parse(v) as SectionPairing);
  };
  /** The slot, taken in the admission transaction (two requests of one tick never share one). */
  const reserve = (rid: string, x: string) =>
    o.db
      .prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO NOTHING")
      .run(
        META + rid,
        JSON.stringify({ installation: o.newId?.() ?? `section-${randomUUID().slice(0, 8)}`, x }),
      );
  /** Updates the journal; false when a cancel dropped it meanwhile (it is never restored). */
  const save = (rid: string, p: SectionPairing) =>
    o.db.prepare("UPDATE meta SET value = ? WHERE key = ?").run(JSON.stringify(p), META + rid)
      .changes > 0;
  /** A cancel dropped the journal while this run was in flight: what it made since goes too. */
  const cancelled = (p: SectionPairing): OpOutcome => {
    rmSync(join(o.installations, p.installation), { recursive: true, force: true });
    return { wait: true };
  };
  /** false when the pairing is recorded already (consumed, A§4.4): then nothing is dropped. */
  const drop = (rid: string): boolean => {
    const p = load(rid);
    if (p?.ready) return false;
    o.db.prepare("DELETE FROM meta WHERE key = ?").run(META + rid);
    if (p === undefined) return true;
    const recorded = o.db.prepare("SELECT 1 FROM installations WHERE id = ?").get(p.installation);
    if (recorded === undefined)
      rmSync(join(o.installations, p.installation), { recursive: true, force: true });
    return true;
  };
  const failed = (rid: string, code: string): OpOutcome => {
    drop(rid);
    return { state: "failed", code };
  };
  /** Not reachable now: a 429 (the budget's backoff runs) or the network. */
  const unreachable = (): OpOutcome => ({
    repeat: o.budget.quietUntil > now() ? "server_429" : "network",
  });
  const root = () =>
    (
      o.db.prepare("SELECT root FROM installations WHERE id = ?").get(o.installation) as
        | { root: string }
        | undefined
    )?.root ?? "";

  /** live(I) as J_X sees it (A§5.2): undefined when I is not readable now. */
  async function liveRoom(node: NodeInstallation, text: string): Promise<boolean | undefined> {
    const link = parsePairingUri(text);
    let channel: Awaited<ReturnType<typeof node.flow.network.connect>>;
    try {
      channel = await node.flow.network.connect(
        pairingDeviceSigner(link),
        link.endpoints[0] as string,
      );
    } catch {
      // Refused (a 429: the budget's probe says so) or unreachable.
      return undefined;
    }
    try {
      const chain = await syncChain(node.flow.storage, channel, link.identityResourceId);
      const live = chain.state.liveBound.get(toHex(genesisOwner(chain))) ?? 0;
      return live + 1 + 1 <= MAX_LIVE_BOUND;
    } catch (e) {
      if (e instanceof IdentityUnavailable) return undefined;
      // A refused session: requestPairing says why (not-a-session).
      return true;
    } finally {
      channel.close();
    }
  }

  async function step(
    row: { readonly id: string; readonly state: string },
    p: SectionPairing,
    node: NodeInstallation,
    link: string,
  ): Promise<OpOutcome> {
    const rid = row.id;
    if (p.operation === undefined) {
      let room: boolean | undefined;
      try {
        room = await liveRoom(node, link);
      } catch {
        return failed(rid, "not_permitted");
      }
      if (room === undefined) return unreachable();
      if (!room) return failed(rid, "capacity");
      const r = await requestPairing({
        ...node.flow,
        link: new PairingLinkText(link),
        label: BASE_LABEL,
        kind: 1,
        scope: [fromHex(p.x) as ResourceId],
        platform: "macOS",
        requestedAt: new Date(now()).toISOString().replace(/\.\d{3}Z$/, "Z"),
      });
      if (r.kind === "unavailable") return unreachable();
      if (r.kind !== "requested") return failed(rid, "not_permitted");
      p = { ...p, operation: r.operation };
      if (!save(rid, p)) return cancelled(p);
    }
    // A restart between a phase's commit and the row's step: the step is taken and published
    // before the next phase (A§3.3: request-ready, then ready).
    if (o.written(rid) && row.state !== "request-ready") return { step: "request-ready" };
    if (o.written(rid) && o.published(rid) !== "request-ready") return { wait: true };
    if (!o.written(rid)) {
      const D = node.installation.signer.descriptor;
      await o.write([
        {
          intent: "pairing.create",
          rid,
          pairing: {
            descriptor: toBase64url(encodePrincipalDescriptor(D)),
            principal: principalRef(D.principalId),
            fp: deviceFingerprint(D.principalId),
          },
        },
      ]);
      if (load(rid) === undefined) return cancelled(p);
      return { step: "request-ready" };
    }
    const operation = p.operation as string;
    const r = await completePairing({ ...node.flow, operation, storeResources: true });
    if (r.kind === "rejected") return failed(rid, "not_permitted");
    if (r.kind === "unknown" || r.kind === "unavailable") return unreachable();
    if (
      r.kind !== "approved" ||
      r.certificate === null ||
      !r.candidates.some((c) => toHex(c.resource) === p.x && c.status === "ready")
    )
      // After the consume the SDK takes a 429 on D_X's own connection for an approval without a
      // certificate or a candidate not reached: the budget saw it, ControlClient backs off.
      return r.kind === "approved" && o.budget.quietUntil > now()
        ? { repeat: "server_429" }
        : { wait: true };
    const recorded = o.db.transaction(() => {
      if (!save(rid, { ...p, ready: true })) return false;
      o.db
        .prepare(
          `INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO NOTHING`,
        )
        .run(
          p.installation,
          join(o.installations, p.installation),
          toHex(node.installation.signer.descriptor.principalId),
          root(),
          BASE_LABEL,
          new Date(now()).toISOString(),
        );
      return true;
    })();
    if (!recorded) return cancelled(p);
    return { step: "ready" };
  }

  /** The recorded installation to the running process; a failure waits for the next run or start. */
  const opening = async (p: SectionPairing) => {
    try {
      await o.opened?.(p.installation);
    } catch {
      // Opened by the next run of the row, or by the next start (installationPorts).
    }
  };

  return {
    drop,
    check(entry) {
      const { binding, link } = requestOf(entry);
      if (binding === undefined || typeof link !== "string" || !link.startsWith("lfcp://"))
        return { state: "rejected", code: "not_permitted" };
      let x: string;
      try {
        x = toHex(fromBase64url(binding));
      } catch {
        return { state: "rejected", code: "not_permitted" };
      }
      const taken = sectionsTaken(o.db);
      if (taken.size >= MAX_SECTIONS && !taken.has(x))
        return { state: "rejected", code: "capacity" };
      // E11: one Principal per section; a second D_X for X is never made.
      return paired(o.db, x) ? { state: "rejected", code: "not_permitted" } : undefined;
    },
    plan(entry, _binding, rid) {
      reserve(rid, toHex(fromBase64url(requestOf(entry).binding as string)));
      return [];
    },
    async run({ row, entry, effect }) {
      if (!effect()) return { wait: true };
      let p = load(row.id);
      if (p?.ready) {
        await opening(p);
        // A restart after the installation was recorded: ready is taken and published first.
        if (row.state !== "ready") return { step: "ready" };
        return o.published(row.id) === "ready" ? { state: "applied" } : { wait: true };
      }
      if (p === undefined) {
        const x = toHex(fromBase64url(requestOf(entry).binding as string));
        if (paired(o.db, x, row.id)) return { state: "failed", code: "not_permitted" };
        reserve(row.id, x);
        p = load(row.id) as SectionPairing;
      }
      const dir = join(o.installations, p.installation);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const node = await open(dir, network);
      let out: OpOutcome;
      try {
        out = await step(row, p, node, requestOf(entry).link as string);
      } catch (e) {
        if (e instanceof IdentityUnavailable) return unreachable();
        throw e;
      } finally {
        node.close();
      }
      // Recorded by this run: D_X's storage is closed here, the running process opens it.
      const recorded = load(row.id);
      if (recorded?.ready) await opening(recorded);
      return out;
    },
  };
}
