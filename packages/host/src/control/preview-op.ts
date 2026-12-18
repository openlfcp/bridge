// The op `preview` of `C` (A§6.1): the dry run of a binding before any Reminders list or binding
// row exists. It reads the paired section's replica and the titles of the existing Reminders
// lists, computes the plan (preview.ts), keeps it durably (meta `preview.<X>`), and `C` shows it as
// `bindings/<X>` with state "preview": the plan's counts, a few example titles, the labels of the
// filter and of the exclusion reasons, and its planHash, which Turn on (E-034) checks for drift.
//
// - The request names X (its ResourceRef) and may name a filter (QB10): default, mine or all.
// - X must be a section this bridge paired (pair-section's installation ready and active) and must
//   have no binding yet; else rejected{not_permitted}.
// - A section not readable now (its replica not caught up) is `repeat: network`; Reminders lists
//   not readable now are `repeat: helper_unavailable` — the row runs again.
// - The preview is published whatever the write gate says, but Turn on is offered only on a
//   certified OS (A§9.1): `preview.turnOn` false and `preview.blocked` the gate's state otherwise
//   ("" when it is offered).
//   Both are read when it is published, so a later certification offers Turn on without a new
//   preview.
// - A new preview of X replaces the one kept; a binding row of X takes its `bindings/<X>` over.
// - The request is applied once `C` shows its preview (`bindings/<X>.preview.id`): the binding's
//   write limit may hold it back, and the person must not see `applied` over an older preview. A
//   request whose preview a later one replaced before it was shown is stale.
// - The list name takes at most SECTION_TITLE_MAX characters of the section title, so the entry
//   stays within §4 SC7's 4 KiB whatever the title; the plan, its hash and `C` share that name.

import { randomUUID } from "node:crypto";
import type { FilterMode } from "@openlfcp/bridge-reminders/adapter";
import { nextGeneration } from "../bootstrap.js";
import type { BridgeDatabase } from "../db/database.js";
import type { LfcpSectionView } from "../reconcile/section-view.js";
import type { OpHandler } from "./client.js";
import { sectionInstallation } from "./pair-section.js";
import { EXCLUSION_LABELS, type ExclusionReason, type Preview, preview } from "./preview.js";

/** The filters a request may name (QB10); `default` when it names none. */
const FILTERS: readonly FilterMode[] = ["default", "mine", "all"];
/** §4 SC7: at most five example titles in a preview, of at most 80 characters each. */
export const PREVIEW_TITLES = 5;
export const TITLE_MAX = 80;
/** The characters of the section title the list name takes (the entry's 4 KiB, §4 SC7). */
export const SECTION_TITLE_MAX = 80;

/** The section title as the list name takes it: trimmed, at most SECTION_TITLE_MAX characters. */
export function sectionTitle(t: string): string {
  return [...t.trim()].slice(0, SECTION_TITLE_MAX).join("").trim();
}

/** The section and the Reminders lists, as the op reads them. */
export interface PreviewSource {
  /**
   * The section X (hex) through the section's installation: opened if it is not yet, undefined
   * while its replica is not caught up (lfcp_live, §5.3).
   */
  section(
    installation: string,
    x: string,
  ): Promise<
    { readonly view: LfcpSectionView; readonly title: string; readonly me?: string } | undefined
  >;
  /** The titles of the Reminders lists; undefined when they cannot all be read now. */
  lists(): Promise<readonly string[] | undefined>;
}

/** A preview kept for X (meta `preview.<x>`). */
export interface StoredPreview {
  /** The installation owning the `C` it is published in. */
  readonly installation: string;
  /** The section's own installation (A§4.3). */
  readonly section: string;
  /** The request that made it (control_exec id); applied once `C` shows it. */
  readonly rid?: string;
  readonly preview: Preview;
}

const KEY = "preview.";

/** The hex of a ResourceRef (unpadded base64url of 32 bytes); undefined when it is not one. */
export function refHex(ref: string | null | undefined): string | undefined {
  if (ref == null || !/^[A-Za-z0-9_-]{43}$/.test(ref)) return undefined;
  const b = Buffer.from(ref, "base64url");
  return b.length === 32 ? b.toString("hex") : undefined;
}

export function storedPreview(db: BridgeDatabase, x: string): StoredPreview | undefined {
  const r = db.prepare("SELECT value FROM meta WHERE key = ?").get(`${KEY}${x}`) as
    | { value: string }
    | undefined;
  return r === undefined ? undefined : (JSON.parse(r.value) as StoredPreview);
}

/** The previews kept for the `C` of `installation`, by X (hex). */
export function storedPreviews(
  db: BridgeDatabase,
  installation: string,
): Map<string, StoredPreview> {
  const rows = db
    .prepare("SELECT key, value FROM meta WHERE key LIKE 'preview.%' ORDER BY key")
    .all() as { key: string; value: string }[];
  const out = new Map<string, StoredPreview>();
  for (const r of rows) {
    const p = JSON.parse(r.value) as StoredPreview;
    if (p.installation === installation) out.set(r.key.slice(KEY.length), p);
  }
  return out;
}

/** X has a binding that is not removed: its `bindings/<X>` is the binding's, not a preview's. */
const bound = (db: BridgeDatabase, x: string): boolean =>
  db
    .prepare("SELECT 1 FROM bindings WHERE lower(resource_id) = ? AND state <> 'removed'")
    .get(x) !== undefined;

const filterOf = (args: unknown): FilterMode | undefined => {
  const f = (args as { filter?: unknown } | undefined)?.filter;
  if (f === undefined) return "default";
  return FILTERS.find((m) => m === f);
};

export function previewOp(o: {
  readonly db: BridgeDatabase;
  /** The installation owning this `C`. */
  readonly installation: string;
  readonly source: PreviewSource;
  /** The preview id `C` shows in `bindings/<ref>` (its `preview.id`), if any. */
  readonly shown: (ref: string) => string | undefined;
  /** The certification test mode: the list is a verification binding's (A§9.4). */
  readonly certTest?: () => boolean;
  readonly now?: () => number;
  readonly newId?: () => string;
}): OpHandler {
  const now = o.now ?? Date.now;
  const newId = o.newId ?? randomUUID;
  const refusal = (ref: string | null | undefined, args: unknown) => {
    const x = refHex(ref);
    if (x === undefined || filterOf(args) === undefined) return "not_permitted";
    if (sectionInstallation(o.db, x) === undefined) return "not_permitted";
    if (bound(o.db, x)) return "not_permitted";
    return undefined;
  };
  return {
    // A binding row of X makes `binding` its local id, not a ref: refused as bound.
    check: (entry, binding) => {
      const code = refusal(binding, (entry as { args?: unknown }).args);
      return code === undefined ? undefined : { state: "rejected", code };
    },
    run: async ({ row, entry, effect }) => {
      const args = (entry as { args?: unknown }).args;
      const code = refusal(row.binding, args);
      if (code !== undefined) return { state: "rejected", code };
      const x = refHex(row.binding) as string;
      const kept = storedPreview(o.db, x);
      // Kept by an earlier run of this row: applied once `C` shows it (the write limit).
      if (kept?.rid === row.id)
        return o.shown(row.binding as string) === kept.preview.id
          ? { state: "applied" }
          : { wait: true };
      // Its preview kept, then replaced by a later request's before `C` showed it.
      if (row.effectStartedAt !== null) return { state: "stale", code: "stale_generation" };
      const section = sectionInstallation(o.db, x) as string;
      const read = await o.source.section(section, x);
      if (read === undefined || !read.view.live) return { repeat: "network" };
      const lists = await o.source.lists();
      if (lists === undefined) return { repeat: "helper_unavailable" };
      const p = preview({
        id: newId(),
        now: now(),
        filter: filterOf(args) as FilterMode,
        ...(read.me === undefined ? {} : { me: read.me }),
        tasks: read.view.tasks,
        unreadable: read.view.unreadable,
        section: sectionTitle(read.title),
        existingLists: lists,
        verification: o.certTest?.() === true,
      });
      // Bound or revoked while it was read: nothing is kept.
      if (refusal(row.binding, args) !== undefined)
        return { state: "stale", code: "stale_generation" };
      if (!effect()) return { state: "stale", code: "stale_generation" };
      const next: StoredPreview = {
        installation: o.installation,
        section,
        rid: row.id,
        preview: p,
      };
      o.db
        .prepare(
          "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        )
        .run(`${KEY}${x}`, JSON.stringify(next));
      return { wait: true };
    },
  };
}

const title = (t: string): string => {
  const c = [...t];
  return c.length <= TITLE_MAX ? t : `${c.slice(0, TITLE_MAX - 1).join("")}…`;
};

/** Whether Turn on is offered: the write gate's decision when the preview is published (A§9.1). */
export interface TurnOnGate {
  readonly writes: boolean;
  readonly state: string;
}

/**
 * The `bindings/<X>` of a preview (A§3.5, §6.1): the required fields of a binding not yet turned
 * on, and `preview` — its id, planHash, filter and list; `items`, the included examples; `counts`,
 * included, excluded and each exclusion reason; and, for the UI, the filter's label, the labels of
 * the reasons, the excluded examples (`items` and these at most five titles together), and whether
 * Turn on is offered. `generation` is the one Turn on will give the binding (nextGeneration): one
 * past a removed binding of X, so the plugin does not take the preview for the binding it revoked.
 */
export function previewFields(
  p: Preview,
  gate: TurnOnGate,
  generation = 0,
): Record<string, unknown> {
  const included = p.examples.included.slice(0, PREVIEW_TITLES).map(title);
  const excluded = p.examples.excluded
    .slice(0, Math.max(0, PREVIEW_TITLES - included.length))
    .map((e) => ({ reason: e.reason, title: title(e.title) }));
  // Every reason, 0 when none: `C` keeps the keys of a nested map the host does not write, so a
  // later preview without a reason must still overwrite its count.
  const reasons = (Object.keys(EXCLUSION_LABELS) as ExclusionReason[]).sort();
  return {
    state: "preview",
    generation,
    list: p.list,
    filter: p.filter,
    pending: { toApple: 0, toLfcp: 0 },
    refused: 0,
    unconfirmed: 0,
    preview: {
      id: p.id,
      planHash: p.planHash,
      filter: p.filter,
      list: p.list,
      items: included,
      counts: {
        included: p.counts.included,
        excluded: p.counts.excluded,
        ...Object.fromEntries(reasons.map((r) => [r, p.counts.byReason[r] ?? 0])),
      },
      filterLabel: p.filterLabel,
      labels: Object.fromEntries(reasons.map((r) => [r, EXCLUSION_LABELS[r]])),
      excluded,
      createdAt: new Date(p.createdAt).toISOString().replace(/\.\d{3}Z$/, "Z"),
      turnOn: gate.writes,
      // Always written, "" when Turn on is offered, for the same reason.
      blocked: gate.writes ? "" : gate.state,
    },
  };
}

/** The previews of the `C` of `installation` to publish: those of the sections not bound yet. */
export function previewBindings(
  db: BridgeDatabase,
  installation: string,
  gate: TurnOnGate,
): { readonly resource: string; readonly fields: Record<string, unknown> }[] {
  return [...storedPreviews(db, installation)]
    .filter(([x]) => !bound(db, x))
    .map(([x, s]) => ({
      resource: x,
      fields: previewFields(s.preview, gate, nextGeneration(db, x)),
    }));
}
