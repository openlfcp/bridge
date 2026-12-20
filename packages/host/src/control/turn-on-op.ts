// The op `turn-on` of `C` (A§6.1): the person approved the preview of X (its id and planHash); the
// host reads the section again, recomputes the plan, and binds X when it has not drifted.
//
// - X must be a section this bridge paired, with no binding yet; else rejected{not_permitted}. On
//   an OS the write gate does not certify, rejected{uncertified} (A§9.1): nothing is created.
// - The kept preview must be the one approved (same id and planHash), else
//   rejected{snapshot_changed}: a later preview replaced it.
// - Drift (checkDrift: older than an hour, another filter or list name, more than two pairs
//   differ): a new preview of X is kept and published, and once `C` shows it the request is
//   rejected{snapshot_changed} ("The tasks changed: +3" is the plugin's, from the counts). So is
//   the free list name taken before the list was made: the new preview has the next free name.
// - Otherwise the binding row is made (Bootstrap.prepare, the preview's free list name), `C` shows
//   it turning-on, then the bootstrap runs alone in the host's queue: the list, then the marker
//   (B16, B17), then the binding is active with strict limits for 24 h (E16, A§8) and its first
//   pass is asked. The request is applied once `C` shows the binding past turning-on.
// - The write gate is asked again before each effect of the bootstrap (A§6.2): lost before the
//   list, the request is rejected{uncertified} and nothing is made; lost after it, the request stays
//   open (executing, uncertified) and the marker step continues once the gate certifies again.
// - An unknown outcome of the list or the marker (an answer lost: crash, timeout) stays for a
//   person (E19): the binding shows needs-attention, the request is failed{unresolved_work}.
// - Effects are durable (control_exec.effect_started_at, the binding row and its bootstrap step):
//   a request run again after a restart takes the bootstrap up where it stopped.

import { randomUUID } from "node:crypto";
import { Bootstrap, type BootstrapTransport } from "../bootstrap.js";
import type { BridgeDatabase } from "../db/database.js";
import type { Journal } from "../db/journal.js";
import type { OpHandler, OpOutcome } from "./client.js";
import { sectionInstallation } from "./pair-section.js";
import { checkDrift, preview } from "./preview.js";
import {
  type PreviewSource,
  refHex,
  type StoredPreview,
  sectionTitle,
  storedPreview,
  type TurnOnGate,
} from "./preview-op.js";

/** The strict limits of a binding's first 24 h (E16, A§8). */
export const STRICT_MS = 24 * 60 * 60_000;

/** What the op needs of the run process (BridgeProcess). */
export interface TurnOnProcess {
  /** Runs `fn` alone in the host's queue, after the passes in flight (A§7.3). */
  exclusive<T>(fn: () => Promise<T>): Promise<T>;
  readonly transport: BootstrapTransport;
  /** The helper's write mode back to the gate's after the bootstrap's narrow one. */
  writesChanged(): Promise<void>;
  passInBackground(bindingId: string): unknown;
}

export interface TurnOnOptions {
  readonly db: BridgeDatabase;
  readonly journal: Journal;
  /** The installation owning this `C`. */
  readonly installation: string;
  readonly source: PreviewSource;
  /** The write gate's decision now (A§9.1). */
  readonly gate: () => TurnOnGate;
  /** The certification test mode: the write gate lets the verification binding through (A§9.4). */
  readonly certTest?: () => boolean;
  /** `bindings/<ref>` as `C` shows it: its state and its preview's id. */
  readonly shown: (ref: string) => { readonly state?: string; readonly preview?: string };
  readonly process: () => TurnOnProcess | undefined;
  /** This bridge's instance (the marker's url). */
  readonly instanceId: string;
  /** STOP is present (checked before every effect of the bootstrap). */
  readonly stopped?: () => boolean;
  readonly now?: () => number;
  readonly newId?: () => string;
}

interface Bound {
  readonly id: string;
  readonly state: string;
}

/** X's binding that is not removed. */
const bindingOf = (db: BridgeDatabase, x: string): Bound | undefined =>
  db
    .prepare("SELECT id, state FROM bindings WHERE lower(resource_id) = ? AND state <> 'removed'")
    .get(x) as Bound | undefined;

const approved = (args: unknown): { previewId: string; planHash: string } | undefined => {
  const a = args as { previewId?: unknown; planHash?: unknown } | undefined;
  return typeof a?.previewId === "string" && typeof a.planHash === "string"
    ? { previewId: a.previewId, planHash: a.planHash }
    : undefined;
};

const argsOf = (entry: unknown): unknown => (entry as { args?: unknown }).args;

type RunArgs = Parameters<OpHandler["run"]>[0];

export function turnOnOp(o: TurnOnOptions): OpHandler {
  const now = o.now ?? Date.now;
  const newId = o.newId ?? randomUUID;
  const refusal = (ref: string | null | undefined, args: unknown) => {
    const x = refHex(ref);
    if (x === undefined || approved(args) === undefined) return "not_permitted";
    if (sectionInstallation(o.db, x) === undefined) return "not_permitted";
    if (bindingOf(o.db, x) !== undefined) return "not_permitted";
    if (!o.gate().writes && o.certTest?.() !== true) return "uncertified";
    return undefined;
  };
  const keep = (x: string, p: StoredPreview) =>
    o.db
      .prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      )
      .run(`preview.${x}`, JSON.stringify(p));

  /** The kept preview is the one the request approved (its id and planHash). */
  const isApproved = (kept: StoredPreview, entry: unknown): boolean => {
    const want = approved(argsOf(entry));
    return kept.preview.id === want?.previewId && kept.preview.planHash === want.planHash;
  };

  /**
   * X read again and its plan recomputed: drift (or `force`, the free name taken) keeps a new
   * preview for `C`; otherwise the binding row is made and `C` shows it turning-on.
   */
  const recompute = async (
    { row, entry, effect }: RunArgs,
    ref: string,
    x: string,
    kept: StoredPreview,
    force: boolean,
  ): Promise<OpOutcome> => {
    const section = sectionInstallation(o.db, x) as string;
    const read = await o.source.section(section, x);
    if (read === undefined || !read.view.live) return { repeat: "network" };
    const lists = await o.source.lists();
    const p = o.process();
    if (lists === undefined || p === undefined) return { repeat: "helper_unavailable" };
    const at = now();
    const current = preview({
      id: newId(),
      now: at,
      filter: kept.preview.filter,
      ...(read.me === undefined ? {} : { me: read.me }),
      tasks: read.view.tasks,
      unreadable: read.view.unreadable,
      section: sectionTitle(read.title),
      existingLists: lists,
      verification: o.certTest?.() === true,
    });
    const code = refusal(ref, argsOf(entry));
    // Certification lost while X was read: nothing is made yet (A§9.1).
    if (code === "uncertified") return { state: "rejected", code };
    if (code !== undefined) return { state: "stale", code: "stale_generation" };
    if (!effect()) return { state: "stale", code: "stale_generation" };
    // A later preview replaced the approved one while X was read.
    const again = storedPreview(o.db, x);
    if (again === undefined || !isApproved(again, entry))
      return { state: "rejected", code: "snapshot_changed" };
    if (force || !checkDrift(kept.preview, current, at).ok) {
      keep(x, { installation: o.installation, section, rid: row.id, preview: current });
      return { wait: true };
    }
    const made = new Bootstrap({
      db: o.db,
      journal: o.journal,
      transport: p.transport,
      instanceId: o.instanceId,
      stopped: o.stopped ?? (() => false),
      now,
    }).prepare({
      installationId: section,
      resourceId: x,
      section: sectionTitle(read.title),
      listName: kept.preview.list,
      filter: kept.preview.filter,
      ...(o.certTest?.() === true ? { verification: true } : {}),
    });
    if (made.state === "refused") return { state: "failed", code: "not_permitted" };
    return { wait: true };
  };

  /** The binding's bootstrap, after `C` showed it turning-on; applied once `C` shows it on. */
  const bootstrap = async (run: RunArgs, ref: string, x: string, b: Bound): Promise<OpOutcome> => {
    const shown = o.shown(ref).state;
    if (b.state === "active")
      return shown === undefined || shown === "preview" || shown === "turning-on"
        ? { wait: true }
        : { state: "applied" };
    const unknown = o.db
      .prepare("SELECT 1 FROM bootstrap_ops WHERE binding_id = ? AND state = 'unknown_outcome'")
      .get(b.id);
    if (unknown !== undefined) return { state: "failed", code: "unresolved_work" };
    // `C` shows turning-on before the first effect (A§6.1); its write limit may hold it back.
    if (b.state === "bootstrapping" && shown !== "turning-on") return { wait: true };
    const p = o.process();
    if (p === undefined) return { repeat: "helper_unavailable" };
    const r = await p.exclusive(async () => {
      const boot = new Bootstrap({
        db: o.db,
        journal: o.journal,
        transport: p.transport,
        instanceId: o.instanceId,
        stopped: o.stopped ?? (() => false),
        certified: () => o.gate().writes,
        now,
      });
      try {
        return await boot.resume(b.id);
      } finally {
        await p.writesChanged();
      }
    });
    switch (r.state) {
      case "pending_dry_run": {
        const at = now();
        const strict = new Date(at + STRICT_MS).toISOString();
        o.db
          .prepare(
            "UPDATE bindings SET state = 'active', approved_at = ?, strict_until = ? WHERE id = ? AND state = 'pending_dry_run'",
          )
          .run(new Date(at).toISOString(), strict, b.id);
        o.db.prepare("DELETE FROM meta WHERE key = ?").run(`preview.${x}`);
        o.journal.append("info", "binding.approved", {
          bindingId: b.id,
          params: {
            text: "Turned on: the bridge synchronizes this list (strict limits for 24 h).",
            strictUntil: strict,
          },
        });
        p.passInBackground(b.id);
        return { wait: true };
      }
      case "unknown_outcome":
        return { state: "failed", code: "unresolved_work" };
      case "refused":
        // Nothing was created (the binding is removed) when the helper could not be read: the
        // request runs again from the approved preview.
        if (r.reason === "transport" || r.reason === "incomplete")
          return { repeat: "helper_unavailable" };
        // The free name was taken meanwhile: a new preview with the next free name.
        if (r.reason === "list_exists") {
          const kept = storedPreview(o.db, x);
          if (kept === undefined) return { state: "failed", code: "snapshot_changed" };
          return recompute(run, ref, x, kept, true);
        }
        // Certification lost: before the list nothing was made (the binding is removed). After it
        // the binding stays bootstrapping at its step and the request stays open: it runs again
        // (with backoff) and the marker step continues once the gate certifies again.
        if (r.reason === "uncertified" && bindingOf(o.db, x) === undefined)
          return { state: "rejected", code: "uncertified" };
        // STOP is a pause: a retained binding keeps the request open the same way.
        if ((r.reason === "uncertified" || r.reason === "stop") && bindingOf(o.db, x) !== undefined)
          return { repeat: "helper_unavailable" };
        return { state: "failed", code: "not_permitted" };
    }
  };

  return {
    check: (entry, binding) => {
      const code = refusal(binding, argsOf(entry));
      return code === undefined ? undefined : { state: "rejected", code };
    },
    run: async (run) => {
      const { row, entry } = run;
      const ref = row.binding;
      const x = refHex(ref);
      if (ref === null || x === undefined) return { state: "rejected", code: "not_permitted" };
      const kept = storedPreview(o.db, x);
      // Drift: the new preview this request kept, final once `C` shows it.
      if (kept?.rid === row.id)
        return o.shown(ref).preview === kept.preview.id
          ? { state: "rejected", code: "snapshot_changed" }
          : { wait: true };
      const b = bindingOf(o.db, x);
      // This request's binding: X had none when its first effect began.
      if (b !== undefined && row.effectStartedAt !== null) return bootstrap(run, ref, x, b);
      const code = refusal(ref, argsOf(entry));
      if (code !== undefined) return { state: "rejected", code };
      if (kept === undefined || !isApproved(kept, entry))
        return { state: "rejected", code: "snapshot_changed" };
      return recompute(run, ref, x, kept, false);
    },
  };
}
