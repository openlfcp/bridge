// The runtime client of `C` on the host (A§3.3–3.5; SERVICE-CONTROL-PROFILE-01 §6, §9, §10).
// Each tick reads the state readers see and:
//
// - takes `cancels` to control_exec (A§3.3) — before the requests, so a cancel seen with its
//   request makes the admission `cancelled`;
// - admits every new `requests/<rid>` and `answers/<aid>` through control_exec (A§3.4 steps 1–2:
//   author, generation, an answer's question and snapshotHash) before any effect, and runs the
//   accepted ones by their handler, which asks `effect()` before each effect (A§3.3, B19);
// - writes, in one unit per tick, `events` from control_exec (forward only), `questions` — one per
//   anomaly a hold asks about (questions.ts, A§7.2), `resolved` once its answer is applied, from `C`
//   or the menu alike, `superseded` once its hold is gone without one ("Resolved by itself":
//   `by: "vanished"`; another question of the same hold: its qid; answered outside `C`:
//   `"answered"`) —, `service` when it differs, `status` on a change, `bindings/<X>` on a
//   change but at most once a minute per binding (A§3.5) — only the fields that changed;
// - sends the heartbeat (`status.heartbeatAt`) and the bindings' progress (`lastCompleteCheckAt`,
//   `pending`) with every unit it writes to `C`, and, when it has written none for 3 hours, one
//   unit of them alone: there is no heartbeat of its own every 30 minutes (E28, A§3.5);
// - deletes, once an hour, what has been final for 7 days (§9). control_exec is never touched: an
//   id seen again after the cleanup is a duplicate (A§3.4 step 5).
//
// A v1 op without a handler here is `rejected{unsupported_op}` and is not in `service.protocol.ops`
// (A§3.5a): the ops come with their tasks (E-031…E-036).

import { randomUUID } from "node:crypto";
import { fromHex, generateObjectId, type PrincipalId, toBase64url } from "@openlfcp/core";
import { principalRef } from "@openlfcp/shared-objects";
import {
  EVENT_STATES,
  type ServiceControlAnswer,
  type ServiceControlIntent,
  type ServiceControlRequest,
  type ServiceControlValidation,
  serviceControlCleanup,
} from "@openlfcp/shared-objects/service-control";
import { isAttentionCode } from "../db/attention.js";
import type { BridgeDatabase } from "../db/database.js";
import { type ConnectionBudget, fullJitter } from "../lfcp/budget.js";
import { needsAttention, shownState } from "../needs-attention.js";
import { ControlExec, type ExecRow, eventOf } from "./exec.js";
import { QUESTION_KINDS, type Questions, reasonOfKind } from "./questions.js";
import { bindingStatus, openLifecycle } from "./status.js";

/** The longest the host stays silent in `C` while idle (E28): one unit of status and progress. */
export const HEARTBEAT_MS = 3 * 60 * 60_000;
export const BINDING_WRITE_MS = 60_000;
export const CLEANUP_EVERY_MS = 60 * 60_000;
/** The longest wait before a repeatable outcome (or a thrown handler) runs its row again. */
export const RETRY_MAX_MS = 5 * 60_000;

/** What the client needs of `C` open on the host (SectionHost.openControl). */
export interface ControlPort {
  /** The state readers see (§5); undefined while `C` is not synchronised. */
  state(): ServiceControlValidation | undefined;
  /** §2.4: the signer of the entry's current value when root or personal created it. */
  authorOf(container: "requests" | "answers", key: string): PrincipalId | undefined;
  /** One change; `rejected` when admission refuses it (nothing is sent). */
  commit(intents: readonly ServiceControlIntent[], operationId: string): Promise<{ kind: string }>;
  /** What became of a change `commit` left `queued`: `acknowledged`, `rejected`, or still `queued`. */
  settled?(operationId: string): Promise<{ kind: string }>;
  /** Changes of the state, to tick at once. */
  onChanged?(listener: () => void): () => void;
}

/**
 * A handler's outcome: final, a repeatable code (the event stays `executing`, A§3.3), or `wait` —
 * its effects are carried out by the next passes; the row stays `executing` and is looked at again
 * by the next tick.
 */
export type OpOutcome =
  | {
      readonly state: "applied" | "failed" | "rejected" | "stale";
      readonly code?: string;
      /** `events.detail` (A§6.3): `unresolved_work` counts, `markerRetired:false{reason}`. */
      readonly detail?: string;
    }
  | { readonly repeat: "network" | "helper_unavailable" | "server_429" }
  | { readonly wait: true }
  /** pair-section's steps (A§4.3): the row moves on and stays open. */
  | { readonly step: "request-ready" | "ready" };

type Entry = ServiceControlRequest | ServiceControlAnswer;
type Status = { readonly state: string; readonly message?: string };
type Refusal = { state: "rejected" | "stale" | "failed"; code: string } | undefined;

export interface OpHandler {
  /** Refusals in the admission transaction (A§3.4 step 1). */
  check?(entry: Entry, binding: string | undefined): Refusal;
  /** Plans the effects in the admission transaction; their ids (control_exec.effect_ids). */
  plan?(entry: Entry, binding: string | undefined, id: string): readonly string[];
  /** Carries the row out; `effect()` before each effect: false — do not start it. */
  run(x: { readonly row: ExecRow; readonly entry: Entry; effect(): boolean }): Promise<OpOutcome>;
}

export interface ControlClientOptions {
  readonly db: BridgeDatabase;
  /**
   * The installation owning this `C` (A§3: one `C` per bridge instance × root). Its bindings are
   * those of every installation of this bridge under the same root: the base (A§4.1) and each
   * section's own installation (A§4.3); another root's are not.
   */
  readonly installation: string;
  readonly port: ControlPort;
  readonly exec?: ControlExec;
  /** Handlers by op; their names are `service.protocol.ops`. */
  readonly ops?: Readonly<Record<string, OpHandler>>;
  /**
   * The questions of the holds (A§7.2), published in `C.questions`; their answers are carried out
   * by its handler unless `answer` is given.
   */
  readonly questions?: Questions;
  /** The handler of answers; without it (or `questions`) an answer is `rejected{unsupported_op}`. */
  readonly answer?: OpHandler;
  readonly questionKinds?: readonly string[];
  /** `service` (A§3.2) but `protocol`. */
  readonly service: () => Readonly<Record<string, unknown>>;
  readonly status: () => Status;
  readonly now?: () => number;
  readonly tickMs?: number;
  /**
   * The bridge's connection budget: after `server_429` a row waits full jitter (5 s…5 min,
   * growing with its 429s in a row) and never less than the budget's own backoff (A§5.2).
   */
  readonly budget?: ConnectionBudget;
  readonly random?: () => number;
  /**
   * `bindings/<X>` of the sections with no binding row yet (the preview op, A§6.1), X in hex. A
   * binding row of X takes its entry over; the same write limit applies, but a change of
   * `preview.turnOn` (the write gate, A§9.1) goes with the service's cert at once.
   */
  readonly previews?: () => readonly {
    readonly resource: string;
    readonly fields: Readonly<Record<string, unknown>>;
  }[];
  /**
   * `lifecycle` of this `C` (A§6.3 step 5: `{op: remove, bindings:[{binding, generation}]}`), the
   * plugin's cue to revoke; written when it differs, with the next unit. Undefined: none.
   */
  readonly lifecycle?: () => Readonly<Record<string, unknown>> | undefined;
  readonly onError?: (e: unknown) => void;
  /** A question written to `C`: asked, or gone (resolved or superseded) — the menu's IPC event. */
  readonly onQuestion?: (e: QuestionEvent) => void;
}

export interface QuestionEvent {
  readonly questionId: string;
  /** The binding's local id. */
  readonly bindingId: string;
  readonly kind: string;
  /** What the menu's card says (U П3), as `C.questions` holds it: counts, up to 5 examples. */
  readonly counts: Readonly<Record<string, number>>;
  readonly items: readonly string[];
  /** Its buttons (questions.ts); "Decide later" is the client's own. */
  readonly options: readonly string[];
  /** Who changed it, when not the person (U П3 "Anna deleted …"). */
  readonly actor?: string;
  readonly resolved: boolean;
}

type AskedQuestion = {
  readonly binding: string;
  readonly kind: string;
  readonly items?: readonly string[];
  readonly counts?: Readonly<Record<string, unknown>>;
  readonly options?: readonly string[];
  readonly actor?: string;
};

const iso = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}Z`;
/** Plain values compared as `C` holds them: uints may come back as bigints, keys in any order. */
const canon = (v: unknown): string =>
  JSON.stringify(v, (_, x) =>
    typeof x === "bigint"
      ? Number(x)
      : x !== null && typeof x === "object" && !Array.isArray(x)
        ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : 1)))
        : x,
  );
const plain = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
/**
 * `want` over what `C` holds: `service.put` replaces a field's value whole, so a nested map keeps
 * the keys it has that the host does not write (A§3.5a: unknown fields are kept).
 */
const keep = (have: unknown, want: unknown): unknown =>
  plain(have) && plain(want)
    ? {
        ...have,
        ...Object.fromEntries(Object.entries(want).map(([k, v]) => [k, keep(have[k], v)])),
      }
    : want;
/** True when `C` holds a needsAttention with a code this bridge does not know. */
const foreignAttention = (binding: unknown): boolean => {
  const a = plain(binding) ? binding.needsAttention : undefined;
  return plain(a) && typeof a.code === "string" && !isAttentionCode(a.code);
};
/**
 * The fields of `want` that `C` does not hold as they are, `undefined` when none: `*.put` replaces
 * a field's value whole, so a nested map keeps the keys it has that the host does not write
 * (A§3.5a: unknown fields are kept), and an unchanged field is not written again.
 */
const changedFields = (
  want: Readonly<Record<string, unknown>>,
  have: unknown,
): Record<string, unknown> | undefined => {
  const h = plain(have) ? have : {};
  const out = Object.fromEntries(
    Object.entries(want)
      .map(([k, v]) => [k, keep(h[k], v)] as const)
      // null deletes an optional field (needsAttention): written only while `C` holds one.
      .filter(([k, v]) =>
        v === null ? h[k] !== undefined : h[k] === undefined || canon(v) !== canon(h[k]),
      ),
  );
  return Object.keys(out).length === 0 ? undefined : out;
};
/**
 * Progress fields of a binding: they ride on every unit the host writes, whatever the binding's
 * write limit, and never make a unit of their own before the idle heartbeat (E28, A§3.5).
 */
const LAZY = new Set(["lastCompleteCheckAt", "pending"]);
/**
 * `bindings[X].state` of a binding row (A§6.1): its bootstrap, then its approval, is turning-on;
 * an active binding is on. needs-attention and partly-synced go over it (shownState).
 */
const V1_STATES: Readonly<Record<string, string>> = {
  bootstrapping: "turning-on",
  pending_dry_run: "turning-on",
  active: "on",
};
/** The kept `#unacked` of a queued change `C` later rejected. */
const REJECTED = "rejected";
type BindingRow = {
  id: string;
  r: string;
  g: number;
  state: string;
  list: string | null;
  filter: string;
};
/** What a menu request ended in, or its state when the host stopped first. */
export interface MenuOutcome {
  readonly state: string;
  readonly code?: string;
  /** `events.detail` (A§6.3: the `unresolved_work` counts, `markerRetired:false{reason}`). */
  readonly detail?: string;
}

/** The author of an answer given in the menu (IPC), the host's own. */
export const MENU_AUTHOR = "host:menu";
/** `bindings/<ref>` of a section's Resource ID in hex; undefined when it is not one. */
export const resourceRef = (hex: string) => {
  try {
    return /^[0-9a-f]{64}$/.test(hex) ? toBase64url(fromHex(hex)) : undefined;
  } catch {
    return undefined;
  }
};

export class ControlClient {
  readonly #o: ControlClientOptions;
  readonly #exec: ControlExec;
  readonly #answer: OpHandler | undefined;
  readonly #now: () => number;
  readonly #running = new Map<string, Promise<void>>();
  /** Menu requests waiting for their row's outcome (Remove's wait), by row id. */
  readonly #ends = new Map<string, (() => void)[]>();
  readonly #repeat = new Map<string, string>();
  /** A row to run again not before `at`, after `tries` repeatable outcomes in a row. */
  readonly #retry = new Map<string, { tries: number; at: number }>();
  readonly #bindingWritten = new Map<string, number>();
  /** The open questions the menu was told, by qid. */
  readonly #shown = new Map<string, QuestionEvent>();
  /**
   * When the host last wrote a unit to `C`, kept in `meta` so a restart does not forget it; before
   * its first, `status.heartbeatAt` stands in.
   */
  #wroteAt: number | undefined;
  /** Why the last unit to `C` failed; undefined once one is written (Check, E-008). */
  #writeError: string | undefined;
  /**
   * The last change `C` has not acknowledged yet: Check shows no healthy write meanwhile. Kept in
   * `meta` with a later rejection, so a restart neither forgets it nor shows it healthy.
   */
  #unacked: string | undefined;
  #queue: Promise<void> = Promise.resolve();
  #recovered = false;
  #cleanedAt = Number.NEGATIVE_INFINITY;
  #stop: (() => void)[] = [];
  #stopped = false;
  #stopping = false;

  constructor(o: ControlClientOptions) {
    this.#o = o;
    this.#exec = o.exec ?? new ControlExec(o.db);
    this.#answer = o.answer ?? o.questions?.handler((qid) => this.#o.port.state()?.questions[qid]);
    this.#now = o.now ?? Date.now;
    const kept = this.#meta(this.#unackedKey());
    if (kept === REJECTED) this.#writeError = "rejected";
    else this.#unacked = kept;
  }

  start(): void {
    const t = setInterval(() => void this.tick(), this.#o.tickMs ?? 5000);
    const off = this.#o.port.onChanged?.(() => void this.tick());
    this.#stop.push(
      () => clearInterval(t),
      () => off?.(),
    );
    void this.tick();
  }

  /** No tick starts after it; the ones and the runs in flight finish. */
  async stop(): Promise<void> {
    for (const s of this.#stop) s();
    this.#stop = [];
    this.#stopping = true;
    // The runs in flight end and their events are written; then nothing more.
    await this.#queue;
    await Promise.allSettled([...this.#running.values()]);
    await this.#queue;
    this.#stopped = true;
    // A menu request still open is answered with its state now (the row resumes at the next start).
    for (const id of [...this.#ends.keys()]) this.#ended(id);
  }

  /** Whether `qid` is a question of this `C`. */
  asked(qid: string): boolean {
    return this.#o.port.state()?.questions[qid] !== undefined;
  }

  /** The questions of `C` open now, as the menu was told them (replayed to a new listener). */
  openQuestions(): QuestionEvent[] {
    return [...this.#shown.values()];
  }

  /** A question asked or gone to `onQuestion`, once each way. */
  #tell(e: QuestionEvent): void {
    const shown = this.#shown.has(e.questionId);
    if (e.resolved ? !shown : shown) return;
    if (e.resolved) this.#shown.delete(e.questionId);
    else this.#shown.set(e.questionId, e);
    this.#o.onQuestion?.(e);
  }

  /** The menu's event of question `qid` of `C` (uints may come back as bigints). */
  #event(qid: string, q: AskedQuestion, resolved: boolean): QuestionEvent {
    const counts: Record<string, number> = {};
    for (const [k, v] of Object.entries(q.counts ?? {}))
      if (typeof v === "number" || typeof v === "bigint") counts[k] = Number(v);
    return {
      questionId: qid,
      bindingId: this.#local(q.binding) ?? q.binding,
      kind: q.kind,
      counts,
      items: [...(q.items ?? [])],
      options: [...(q.options ?? [])],
      ...(q.actor === undefined ? {} : { actor: q.actor }),
      resolved,
    };
  }

  /** The questions `C` holds, as the menu should see them: ones asked before or by others too. */
  #sync(s: ServiceControlValidation): void {
    for (const [qid, q] of Object.entries(s.questions))
      this.#tell(this.#event(qid, q, q.resolved !== undefined || q.superseded !== undefined));
    for (const [qid, e] of [...this.#shown])
      if (s.questions[qid] === undefined) this.#tell({ ...e, resolved: true });
  }

  /** The questions written in this unit, to `onQuestion`. */
  #told(s: ServiceControlValidation, intents: readonly ServiceControlIntent[]): void {
    const tell = (e: QuestionEvent) => this.#tell(e);
    for (const i of intents) {
      const q =
        i.intent === "question.create"
          ? (i.question as AskedQuestion)
          : i.intent === "question.resolve" || i.intent === "question.supersede"
            ? s.questions[i.qid]
            : undefined;
      if (q === undefined || !("qid" in i)) continue;
      tell(this.#event(i.qid, q, i.intent !== "question.create"));
    }
  }

  /**
   * One tick, after the one in flight. The status is read now, not when the tick runs: a brief
   * state (a helper restart, A§3.5) seen while an earlier write holds the queue is still published.
   */
  tick(): Promise<void> {
    const status = this.#o.status();
    this.#queue = this.#queue
      .then(() => (this.#stopped ? undefined : this.#tick(status)))
      .catch((e) => this.#o.onError?.(e));
    return this.#queue;
  }

  /**
   * Writes `intents` in a tick's unit, after the tick in flight, so the heartbeat and the bindings'
   * progress go with them (E28); rejects when they were not written.
   */
  write(intents: readonly ServiceControlIntent[]): Promise<void> {
    const run = this.#queue.then(() => {
      if (this.#stopped) throw new Error("the ControlClient is stopped");
      return this.#tick(this.#o.status(), intents);
    });
    this.#queue = run.catch((e) => this.#o.onError?.(e));
    return run;
  }

  /** The local id of a binding by its ResourceRef in `C`; the ref itself when none. */
  #local(ref: string | undefined): string | undefined {
    if (ref === undefined) return undefined;
    const rows = this.#bindings() as { id: string; r: string }[];
    return rows.find((b) => resourceRef(b.r) === ref)?.id ?? ref;
  }

  /** The live bindings under this `C`'s root (see `installation`). */
  #bindings(): unknown[] {
    return this.#o.db
      .prepare(
        `SELECT b.id, b.resource_id AS r, b.generation AS g, b.state, b.target_title AS list, b.filter_mode AS filter
           FROM bindings b JOIN installations i ON i.id = b.installation_id
          WHERE b.state <> 'removed'
            AND (b.installation_id = ?
              OR (i.root <> '' AND i.root = (SELECT root FROM installations WHERE id = ?)))
          ORDER BY b.id`,
      )
      .all(this.#o.installation, this.#o.installation);
  }

  async #tick(st: Status, extra: readonly ServiceControlIntent[] = []): Promise<void> {
    const s = this.#o.port.state();
    if (s === undefined) {
      if (extra.length > 0) throw new Error("C is not synchronised");
      // The host's own menu ops (Remove) do not need `C`: they go on, so their deadline and unbind run.
      for (const row of this.#exec.open())
        if (row.author === MENU_AUTHOR) this.#run(row, undefined);
      return;
    }
    this.#sync(s);
    await this.#settle();
    const now = this.#now();
    const at = iso(now);
    const cancels = new Set(Object.keys(s.cancels));
    if (!this.#recovered) {
      this.#exec.recover(cancels, at);
      this.#recovered = true;
    }
    for (const rid of cancels) this.#exec.cancel(rid, at);
    this.#noteSuperseded(s, at);
    this.#admit(s, at, cancels);
    for (const row of this.#exec.open()) this.#run(row, s);
    // A pair-section cancelled by this tick (before its consume) writes no `pairing/<rid>`.
    const queued = extra.filter(
      (i) => i.intent !== "pairing.create" || this.#exec.get(i.rid)?.state !== "cancelled",
    );
    const own = [...queued, ...this.#events(s, at), ...this.#ask(s, at)];
    let cleanup: ServiceControlIntent[][] = [];
    if (now - this.#cleanedAt >= CLEANUP_EVERY_MS) {
      this.#cleanedAt = now;
      const supersededAt = (qid: string) => this.#supersededAt(qid);
      cleanup = serviceControlCleanup(s, now, { supersededAt });
    }
    // Status and progress go with the tick's first unit: its own, or else the first cleanup's.
    const publish = this.#publish(s, now, at, own.length > 0 || cleanup.length > 0, st);
    const [first = [], ...rest] = own.length > 0 ? [own, ...cleanup] : cleanup;
    const intents = [...first, ...publish];
    if (intents.length > 0) {
      await this.#commit(intents, at);
      this.#told(s, intents);
    }
    // Each later unit carries the progress that became pending meanwhile (E28): it is published
    // against `C` as the previous unit left it. Without that state neither it nor the heartbeat
    // can be built, so the remaining deletions wait for the next tick that has it.
    for (const change of own.length > 0 ? cleanup : rest) {
      const now = this.#now();
      const s = this.#o.port.state();
      if (s === undefined) {
        this.#cleanedAt = Number.NEGATIVE_INFINITY;
        break;
      }
      await this.#commit([...change, ...this.#publish(s, now, iso(now), true, st)], at);
    }
    // The status read at the tick's call is gone by now: the current one goes next.
    const live = this.#o.status();
    if (!this.#stopping && (live.state !== st.state || live.message !== st.message))
      void this.tick();
  }

  /**
   * `superseded` holds no time (§2.1): the host records when it first saw it, durably, so the
   * cleanup (§9) can count the 7 days; the record goes once the question is gone.
   */
  #noteSuperseded(s: ServiceControlValidation, at: string): void {
    const prefix = `control_superseded:${this.#o.installation}:`;
    const db = this.#o.db;
    const put = db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)");
    for (const [qid, q] of Object.entries(s.questions))
      if (q.superseded !== undefined) put.run(prefix + qid, at);
    const keys = db
      .prepare("SELECT key FROM meta WHERE substr(key, 1, ?) = ?")
      .all(prefix.length, prefix) as { key: string }[];
    const del = db.prepare("DELETE FROM meta WHERE key = ?");
    for (const { key } of keys)
      if (s.questions[key.slice(prefix.length)] === undefined) del.run(key);
  }

  #supersededAt(qid: string): string | undefined {
    const row = this.#o.db
      .prepare("SELECT value FROM meta WHERE key = ?")
      .get(`control_superseded:${this.#o.installation}:${qid}`) as { value: string } | undefined;
    return row?.value;
  }

  #admit(s: ServiceControlValidation, at: string, cancels: ReadonlySet<string>): void {
    const unsupported = { state: "rejected" as const, code: "unsupported_op" };
    for (const [rid, r] of Object.entries(s.requests)) {
      if (this.#exec.get(rid) !== undefined) continue;
      const author = this.#o.port.authorOf("requests", rid);
      if (author === undefined) continue;
      const h = this.#o.ops?.[r.op];
      const binding = this.#local(r.binding);
      this.#exec.admit(
        {
          kind: "request",
          id: rid,
          op: r.op,
          ...(binding === undefined ? {} : { binding }),
          ...(r.generation === undefined ? {} : { generation: Number(r.generation) }),
          author: principalRef(author),
        },
        {
          cancelled: cancels.has(rid),
          check: () => (h === undefined ? unsupported : h.check?.(r, binding)),
          plan: () => h?.plan?.(r, binding, rid) ?? [],
          now: at,
        },
      );
    }
    for (const [aid, a] of Object.entries(s.answers)) {
      if (this.#exec.get(aid) !== undefined) continue;
      const author = this.#o.port.authorOf("answers", aid);
      if (author === undefined) continue;
      this.#admitAnswer(s, aid, a, principalRef(author), at);
    }
  }

  /** An answer from `C` or the menu, through the one admission of control_exec (A§3.4). */
  #admitAnswer(
    s: ServiceControlValidation,
    aid: string,
    a: ServiceControlAnswer,
    author: string,
    at: string,
  ): ExecRow {
    const q = s.questions[a.qid];
    const h = this.#answer;
    const binding = this.#local(q?.binding) ?? "";
    return this.#exec.admit(
      {
        kind: "answer",
        id: aid,
        questionId: a.qid,
        binding,
        generation: Number(q?.generation ?? -1),
        choice: a.choice,
        author,
      },
      {
        // §10: the first accepted answer wins, a later one is rejected{already_answered}; step 1:
        // the question it names, as it was asked (vectors: rejected{snapshot_changed}).
        check: () =>
          this.#exec.answerTo(a.qid) !== undefined ||
          q?.resolved !== undefined ||
          q?.superseded?.by === "answered"
            ? { state: "rejected", code: "already_answered" }
            : q === undefined ||
                q.superseded !== undefined ||
                q.resolved !== undefined ||
                q.snapshotHash !== a.snapshotHash
              ? { state: "rejected", code: "snapshot_changed" }
              : h === undefined
                ? { state: "rejected", code: "unsupported_op" }
                : h.check?.(a, binding),
        plan: () => h?.plan?.(a, binding, aid) ?? [],
        now: at,
      },
    ).row;
  }

  /**
   * The answer given in the menu (IPC `answer`, E-004): the same admission and handler as an
   * answer in `C`, under a host id; its question is resolved by the next unit. The outcome of
   * the row (control_exec).
   */
  async answer(qid: string, choice: string): Promise<{ state: string; code?: string }> {
    const s = this.#o.port.state();
    const q = s?.questions[qid];
    if (s === undefined || q === undefined) return { state: "rejected", code: "snapshot_changed" };
    const now = this.#now();
    const a: ServiceControlAnswer = { qid, snapshotHash: q.snapshotHash, choice, at: iso(now) };
    let row = this.#admitAnswer(s, generateObjectId({ now }), a, MENU_AUTHOR, iso(now));
    // Run as any open row is (#run), so one that a crash cut short is run again from control_exec.
    if (row.state === "accepted") {
      this.#run(row, s);
      await this.#running.get(row.id);
      row = this.#exec.get(row.id) ?? row;
    }
    void this.tick();
    return row.code === null ? { state: row.state } : { state: row.state, code: row.code };
  }

  /** The server accepted the uninstall record `at` into this `C` (kept across restarts). */
  lifecycleAcked(at: unknown): boolean {
    return at !== undefined && this.#meta(this.#lifecycleKey("acked")) === String(at);
  }

  #lifecycleKey(kind: "acked" | "queued"): string {
    return `control_lifecycle_${kind}:${this.#o.installation}`;
  }

  /** A queued write of the record was acknowledged, or one was accepted at once. */
  #lifecycleAccepted(): void {
    const queued = this.#meta(this.#lifecycleKey("queued"));
    if (queued === undefined) return;
    this.#setMeta(this.#lifecycleKey("acked"), queued);
    this.#setMeta(this.#lifecycleKey("queued"), undefined);
  }

  /** `lifecycle` of `C` as last read: a departure waits until it shows its record (A§6.3). */
  lifecycleShown(): Readonly<Record<string, unknown>> | undefined {
    return this.#o.port.state()?.lifecycle as Readonly<Record<string, unknown>> | undefined;
  }

  /** Whether `binding` (a local id) is one of this `C`'s. */
  owns(binding: string): boolean {
    return (this.#bindings() as BindingRow[]).some((b) => b.id === binding);
  }

  /**
   * The menu's [Try again] (IPC `retry`, E-008): op retry-helper on `binding` through the same
   * admission and handler as a request in `C` (its limits, A§7.2), under a host id. The outcome
   * of the row (control_exec).
   */
  retry(binding: string): Promise<{ state: string; code?: string }> {
    return this.#menuOp("retry-helper", binding, {});
  }

  /**
   * The menu's Remove from Reminders (IPC `remove`, A§6.3): op remove on `binding` through the
   * same admission and handler as a request in `C`; `ack` after `rejected{unresolved_work}`. A
   * menu request has no event in `C`: this waits for the row's outcome (past Remove's wait) and
   * returns its detail — the `unresolved_work` counts, or a marker that stayed.
   */
  remove(binding: string, ack: boolean): Promise<MenuOutcome> {
    return this.#menuOp("remove", binding, ack ? { ack: true } : {}, true);
  }

  #ended(id: string): void {
    const waiting = this.#ends.get(id) ?? [];
    this.#ends.delete(id);
    for (const w of waiting) w();
  }

  async #menuOp(
    op: string,
    binding: string,
    args: Readonly<Record<string, unknown>>,
    toEnd = false,
  ): Promise<MenuOutcome> {
    const s = this.#o.port.state();
    const b = (this.#bindings() as BindingRow[]).find((r) => r.id === binding);
    // A local op: it runs while `C` is unreadable too (the binding's row is the host's own).
    if (b === undefined) return { state: "rejected", code: "unknown_binding" };
    const now = this.#now();
    const id = generateObjectId({ now });
    const at = iso(now);
    const r = this.#menuRequest(op, b.r, b.g, at, args);
    const h = this.#o.ops?.[op];
    let row = this.#exec.admit(
      { kind: "request", id, op: r.op, binding, generation: b.g, author: MENU_AUTHOR },
      {
        check: () =>
          h === undefined ? { state: "rejected", code: "unsupported_op" } : h.check?.(r, binding),
        plan: () => h?.plan?.(r, binding, id) ?? [],
        now: at,
      },
    ).row;
    if (row.state === "accepted") {
      this.#run(row, s);
      await this.#running.get(row.id);
      row = this.#exec.get(row.id) ?? row;
    }
    void this.tick();
    // Each run of the row (a tick) may end it; the stop answers with the state it has then.
    while (toEnd && row.endedAt === null && !this.#stopped) {
      const id = row.id;
      await new Promise<void>((done) => this.#ends.set(id, [...(this.#ends.get(id) ?? []), done]));
      row = this.#exec.get(id) ?? row;
    }
    return {
      state: row.state,
      ...(row.code === null ? {} : { code: row.code }),
      ...(row.detail === null ? {} : { detail: row.detail }),
    };
  }

  /** A request of the menu, never in `C`, as its handler reads one. */
  #menuRequest(
    op: string,
    hex: string,
    generation: number,
    at: string,
    args: Readonly<Record<string, unknown>> = {},
  ): ServiceControlRequest {
    const binding = resourceRef(hex);
    return {
      op,
      ...(binding === undefined ? {} : { binding }),
      generation,
      args: { ...args },
      client: { app: MENU_AUTHOR, protocol: 1 },
      at,
    };
  }

  /**
   * Writing to `C` now (Check, E-008): the error of a later failed unit, or `unavailable` while
   * `C` is unreadable (the tick writes nothing then); `at`, the last unit written, is history.
   */
  writeState(): { readonly at?: number; readonly error?: string; readonly pending?: true } {
    const at = this.#lastWrite();
    const error = this.#o.port.state() === undefined ? "unavailable" : this.#writeError;
    return {
      ...(at === undefined ? {} : { at }),
      ...(error === undefined ? {} : { error }),
      ...(this.#unacked === undefined ? {} : { pending: true }),
    };
  }

  #run(row: ExecRow, s: ServiceControlValidation | undefined): void {
    if (this.#running.has(row.id) || this.#stopping) return;
    if ((this.#retry.get(row.id)?.at ?? Number.NEGATIVE_INFINITY) > this.#now()) return;
    const entry =
      row.kind === "request"
        ? (s?.requests[row.id] ?? this.#menuRequestOf(row))
        : s && this.#answerOf(row, s);
    const h = row.kind === "request" ? this.#o.ops?.[row.op ?? ""] : this.#answer;
    if (entry === undefined || h === undefined) return;
    const effect = () =>
      this.#exec.beforeEffect(row.id, this.#o.port.state()?.cancels[row.id] !== undefined) === "go";
    let waiting = false;
    const p = h
      .run({ row, entry, effect })
      .then((out) => {
        if ("repeat" in out) {
          this.#repeat.set(row.id, out.repeat);
          this.#backoff(row.id);
        } else if ("step" in out) {
          this.#repeat.delete(row.id);
          this.#retry.delete(row.id);
          this.#exec.advance(row.id, out.step);
        } else if ("wait" in out) {
          waiting = true;
          if (this.#exec.get(row.id)?.state === "accepted") this.#exec.advance(row.id, "executing");
        } else {
          this.#repeat.delete(row.id);
          this.#retry.delete(row.id);
          this.#exec.advance(row.id, out.state, out.code, undefined, out.detail);
        }
      })
      .catch((e) => {
        this.#backoff(row.id);
        this.#o.onError?.(e);
      })
      .finally(() => {
        this.#running.delete(row.id);
        // A waiting row asks for no tick of its own: the next one (the interval, a change of `C`)
        // looks at it again.
        this.#ended(row.id);
        if (!this.#stopped && !waiting) void this.tick();
      });
    this.#running.set(row.id, p);
  }

  /** The request of a menu row (`retry`, `remove`), again from control_exec: after a repeat, a restart. */
  #menuRequestOf(row: ExecRow): ServiceControlRequest | undefined {
    if (row.author !== MENU_AUTHOR || row.op === null || row.generation === null) return undefined;
    // A Remove goes on after its unbind (until `C` shows its lifecycle): a removed row too.
    const b =
      row.op === "remove"
        ? (this.#o.db
            .prepare("SELECT resource_id AS r FROM bindings WHERE id = ?")
            .get(row.binding) as { r: string } | undefined)
        : (this.#bindings() as BindingRow[]).find((r) => r.id === row.binding);
    return b === undefined
      ? undefined
      : this.#menuRequest(row.op, b.r, row.generation, row.receivedAt);
  }

  /**
   * The answer a row carries out: the one in `C`, or — a menu answer, never in `C` — the one
   * control_exec recorded, against the question of this `C` it names.
   */
  #answerOf(row: ExecRow, s: ServiceControlValidation): ServiceControlAnswer | undefined {
    const a = s.answers[row.id];
    if (a !== undefined) return a;
    const q = row.questionId === null ? undefined : s.questions[row.questionId];
    return row.author !== MENU_AUTHOR || q === undefined || row.questionId === null
      ? undefined
      : {
          qid: row.questionId,
          snapshotHash: q.snapshotHash,
          choice: row.choice ?? "",
          at: row.receivedAt,
        };
  }

  /**
   * The row stays open (`executing`) and runs again after tickMs, doubling up to RETRY_MAX_MS;
   * after a 429, full jitter (budget.ts), not before the budget's backoff.
   */
  #backoff(id: string): void {
    // Before its first effect too (A§3.3): no effect started, so a cancel still stops it.
    if (this.#exec.get(id)?.state === "accepted") this.#exec.advance(id, "executing");
    const tries = (this.#retry.get(id)?.tries ?? 0) + 1;
    const wait =
      this.#repeat.get(id) === "server_429"
        ? Math.max(
            fullJitter(tries, this.#o.random),
            (this.#o.budget?.quietUntil ?? 0) - this.#now(),
          )
        : Math.min(RETRY_MAX_MS, (this.#o.tickMs ?? 5000) * 2 ** (tries - 1));
    this.#retry.set(id, { tries, at: this.#now() + wait });
  }

  /** `events` from control_exec, forward only; an applied answer (`C` or menu) resolves its question. */
  #events(s: ServiceControlValidation, at: string): ServiceControlIntent[] {
    const out: ServiceControlIntent[] = [];
    for (const id of [...Object.keys(s.requests), ...Object.keys(s.answers)]) {
      const row = this.#exec.get(id);
      if (row === undefined) continue;
      const want = eventOf(row);
      const code = want.code ?? (want.state === "executing" ? this.#repeat.get(id) : undefined);
      const have = s.events[id];
      const behind =
        have === undefined || EVENT_STATES.indexOf(have.state) < EVENT_STATES.indexOf(want.state);
      const moved =
        have?.state === want.state && (have.code !== code || have.detail !== want.detail);
      if (behind || moved)
        out.push({
          intent: "event.put",
          id,
          state: want.state,
          ...(code === undefined ? {} : { code }),
          ...(want.detail === undefined ? {} : { detail: want.detail }),
          at,
        });
    }
    for (const [qid, q] of Object.entries(s.questions)) {
      if (q.resolved !== undefined || q.superseded !== undefined) continue;
      const row = this.#exec.answerTo(qid);
      // Resolved once its acceptance ended consumed (or none was needed); a vanished or changed
      // one is superseded (#ask), a pending one waits (A§7.1, T§R3-1a).
      const ended = row?.state === "applied" ? this.#o.questions?.settled(row.id) : "pending";
      if (row?.state === "applied" && (ended === undefined || ended === "consumed"))
        out.push({
          intent: "question.resolve",
          qid,
          resolved: { answerId: row.id, choice: row.choice ?? "", at },
        });
    }
    return out;
  }

  /**
   * `questions` (A§7.2): a question for each anomaly a hold asks about and `C` does not hold yet;
   * an open one whose hold is gone, with no answer the host accepted, is superseded.
   */
  #ask(s: ServiceControlValidation, at: string): ServiceControlIntent[] {
    const board = this.#o.questions;
    if (board === undefined) return [];
    const out: ServiceControlIntent[] = [];
    const asked = Object.entries(s.questions);
    const live = new Set<string>();
    const fresh = new Map<string, string>();
    const held = new Set<string>();
    const anomalies = new Set<string>();
    // A question asks about its anomaly as its kind and set: a count drop whose rechecks moved it
    // to the other side or changed its set (A§7.2) is another question — the old one is
    // superseded by it once it is asked.
    const key = (binding: string, anomalyId: string, kind: string, hash: string) =>
      `${binding}\u0000${anomalyId}\u0000${kind}\u0000${hash}`;
    const replaced = (q: { readonly superseded?: { readonly by: string } }) =>
      q.superseded !== undefined &&
      q.superseded.by !== "vanished" &&
      q.superseded.by !== "answered";
    for (const b of this.#bindings() as BindingRow[]) {
      const ref = resourceRef(b.r);
      if (ref === undefined) continue;
      // An anomaly still held stays asked, even while its question waits for a recheck (a count
      // drop after a wake, A§7.2): only its hold lifted ends it.
      for (const d of board.held(b.id)) {
        live.add(key(ref, d.anomalyId, d.kind, d.snapshotHash));
        anomalies.add(`${ref}\u0000${d.anomalyId}`);
        held.add(`${ref}\u0000${d.reason}`);
      }
      for (const d of board.of(b.id)) {
        if (
          asked.some(
            ([, q]) =>
              q.binding === ref &&
              q.anomalyId === d.anomalyId &&
              q.kind === d.kind &&
              q.snapshotHash === d.snapshotHash &&
              !replaced(q),
          )
        )
          continue;
        const qid = generateObjectId({ now: this.#now() });
        fresh.set(`${ref}\u0000${d.reason}`, qid);
        out.push({
          intent: "question.create",
          qid,
          question: {
            binding: ref,
            generation: b.g,
            kind: d.kind,
            anomalyId: d.anomalyId,
            snapshotHash: d.snapshotHash,
            items: [...d.items],
            counts: { ...d.counts },
            options: [...d.options],
            at,
          },
        });
      }
    }
    for (const [qid, q] of asked) {
      if (q.resolved !== undefined || q.superseded !== undefined) continue;
      if (live.has(key(q.binding, q.anomalyId, q.kind, q.snapshotHash))) continue;
      // An answer accepted here ends it by its acceptance's outcome: consumed resolves it
      // (#events); vanished is "Resolved by itself"; changed is asked again; an incomplete
      // Restore is answered.
      const row = this.#exec.answerTo(qid);
      const ended =
        row?.state === "applied" || row?.state === "failed" ? board.settled(row.id) : undefined;
      if (
        row !== undefined &&
        ended !== "vanished" &&
        ended !== "changed" &&
        ended !== "incomplete"
      )
        continue;
      const reason = reasonOfKind(q.kind) ?? "";
      const again = asked.find(
        ([id, o]) =>
          id !== qid &&
          o.binding === q.binding &&
          o.resolved === undefined &&
          o.superseded === undefined &&
          live.has(key(o.binding, o.anomalyId, o.kind, o.snapshotHash)) &&
          reasonOfKind(o.kind) === reason,
      )?.[0];
      const replacement = fresh.get(`${q.binding}\u0000${reason}`) ?? again;
      // A changed anomaly held again (A§7.1) is superseded by its new question: while that one
      // waits for its rechecks (a count drop), the old one stays open — rejected{snapshot_changed}.
      // So does one whose count drop moved to the other side, until that side's question is asked.
      if (
        replacement === undefined &&
        (((ended === "changed" || ended === "incomplete") &&
          held.has(`${q.binding}\u0000${reason}`)) ||
          (row === undefined && anomalies.has(`${q.binding}\u0000${q.anomalyId}`)))
      )
        continue;
      // A Restore carried out with an item left unrestored is answered, its event failed: not
      // "Resolved by itself", which only a confirmed disappearance of the anomaly is.
      const by =
        ended === "vanished"
          ? "vanished"
          : (replacement ??
            (ended === "incomplete" || (ended === undefined && board.answeredElsewhere(q.anomalyId))
              ? "answered"
              : "vanished"));
      out.push({ intent: "question.supersede", qid, by });
    }
    return out;
  }

  /**
   * `service`, `status` and `bindings/<X>` (A§3.5), only the fields that differ from `C`. A
   * binding's lifecycle fields go at once (at most once a minute per binding); its progress fields
   * (LAZY) ride on any unit the host writes, with the heartbeat. Progress and heartbeat alone make
   * a unit only when the host has written none for HEARTBEAT_MS: the budget of `C`'s history
   * (E28, A§3.5).
   */
  #publish(
    s: ServiceControlValidation,
    now: number,
    at: string,
    writing: boolean,
    st: Status,
  ): ServiceControlIntent[] {
    const out: ServiceControlIntent[] = [];
    const fresh: Record<string, unknown> = {
      ...this.#o.service(),
      protocol: {
        v: 1,
        ops: Object.keys(this.#o.ops ?? {}).sort(),
        questionKinds: [
          ...(this.#o.questionKinds ?? (this.#o.questions === undefined ? [] : QUESTION_KINDS)),
        ],
      },
    };
    const service = changedFields(fresh, s.service);
    if (service !== undefined) out.push({ intent: "service.put", fields: service });
    const lifecycle = this.#o.lifecycle?.();
    // An uninstall record shown in `C` is not yet one the server accepted (A§6.3): until the write
    // is acknowledged, it is put again (also after a restart that lost the unit in flight).
    const unconfirmed =
      lifecycle?.op === "uninstall" &&
      !this.lifecycleAcked(lifecycle.at) &&
      this.#unacked === undefined;
    const lifecycleFields =
      lifecycle && (unconfirmed ? { ...lifecycle } : changedFields(lifecycle, s.lifecycle));
    if (lifecycleFields !== undefined)
      out.push({ intent: "lifecycle.put", fields: lifecycleFields });
    const lazy: ServiceControlIntent[] = [];
    const rows = this.#bindings() as BindingRow[];
    const boundRefs = new Set(rows.map((b) => resourceRef(b.r)));
    for (const p of this.#o.previews?.() ?? []) {
      const ref = resourceRef(p.resource);
      if (ref === undefined || boundRefs.has(ref)) continue;
      const fields = changedFields(p.fields, s.bindings[ref]);
      if (fields === undefined) continue;
      // Turn on follows the gate as soon as `C` shows it (service.cert, A§9.1): not limited.
      const turnOn = (v: unknown) => (v as { preview?: { turnOn?: unknown } })?.preview?.turnOn;
      const gateMoved = turnOn(p.fields) !== turnOn(s.bindings[ref]);
      if (
        !gateMoved &&
        now - (this.#bindingWritten.get(ref) ?? Number.NEGATIVE_INFINITY) < BINDING_WRITE_MS
      )
        continue;
      this.#bindingWritten.set(ref, now);
      out.push({ intent: "binding.put", binding: ref, fields });
    }
    for (const b of rows) {
      const ref = resourceRef(b.r);
      const st = bindingStatus(this.#o.db, b.id);
      if (ref === undefined || st === undefined) continue;
      const checked = Date.parse(st.lastCompleteCheckAt ?? "");
      const attention = needsAttention(this.#o.db, b.id);
      const op = openLifecycle(this.#o.db, b.id);
      const fields = changedFields(
        {
          // needs-attention and partly-synced over the stored state (A§6.1, §7.2–7.3).
          state: shownState(this.#o.db, b.id, V1_STATES[b.state] ?? b.state),
          generation: st.generation,
          list: b.list ?? "",
          filter: b.filter,
          ...(Number.isNaN(checked) ? {} : { lastCompleteCheckAt: iso(checked) }),
          pending: st.pending,
          refused: st.refused,
          unconfirmed: st.unconfirmed,
          // A code the bridge does not know (a newer writer's) is kept, not deleted (A§3.5a).
          ...(attention === undefined
            ? foreignAttention(s.bindings[ref])
              ? {}
              : { needsAttention: null }
            : { needsAttention: { code: attention.code } }),
          // The phase of an open Turn off or Remove (A§6.3); gone when the op ends.
          lifecycle: op === undefined ? null : { op: op.op, phase: op.phase },
          // The preview it was turned on from (A§6.1): the binding's entry has none.
          preview: null,
        },
        s.bindings[ref],
      );
      if (fields === undefined) continue;
      const limited =
        now - (this.#bindingWritten.get(ref) ?? Number.NEGATIVE_INFINITY) < BINDING_WRITE_MS;
      if (s.bindings[ref] === undefined || Object.keys(fields).some((k) => !LAZY.has(k))) {
        if (!limited) {
          this.#bindingWritten.set(ref, now);
          out.push({ intent: "binding.put", binding: ref, fields });
          continue;
        }
        if (s.bindings[ref] === undefined) continue;
      }
      // Progress alone, or a limited binding's progress: a rider, not a transition.
      const progress = Object.fromEntries(Object.entries(fields).filter(([k]) => LAZY.has(k)));
      if (Object.keys(progress).length > 0)
        lazy.push({ intent: "binding.put", binding: ref, fields: progress });
    }
    const cur = s.status as
      | { state?: string; since?: string; heartbeatAt?: string; message?: string }
      | undefined;
    const changed = cur?.state !== st.state || cur?.message !== st.message;
    const wroteAt = this.#lastWrite() ?? Date.parse(cur?.heartbeatAt ?? "");
    const due = cur?.heartbeatAt === undefined || !(now - wroteAt < HEARTBEAT_MS);
    if (!(writing || changed || due || out.length > 0)) return out;
    out.push(...lazy);
    const status = changedFields(
      {
        state: st.state,
        since: changed || cur?.since === undefined ? at : cur.since,
        heartbeatAt: at,
      },
      cur,
    );
    const fields = {
      ...status,
      ...(cur?.message !== st.message ? { message: st.message ?? null } : {}),
    };
    if (Object.keys(fields).length > 0) out.push({ intent: "status.put", fields });
    return out;
  }

  /**
   * One unit; it carries the heartbeat, whatever else it holds (E28). `C` stores no write of the
   * value it holds, so a unit in the same second as the last one gets a later, sub-second value.
   */
  async #commit(intents: readonly ServiceControlIntent[], at: string): Promise<void> {
    const held = Date.parse(
      (this.#o.port.state()?.status as { heartbeatAt?: string } | undefined)?.heartbeatAt ?? "",
    );
    const beat =
      Number.isNaN(held) || Date.parse(at) > held
        ? at
        : new Date(Math.max(this.#now(), held + 1)).toISOString();
    const unit = intents.some((x) => x.intent === "status.put")
      ? intents.map((x) =>
          x.intent === "status.put" ? { ...x, fields: { ...x.fields, heartbeatAt: beat } } : x,
        )
      : [...intents, { intent: "status.put" as const, fields: { heartbeatAt: beat } }];
    const op = `brg-c:${randomUUID()}`;
    let r: { kind: string };
    try {
      r = await this.#o.port.commit(unit, op);
    } catch (e) {
      this.#writeError = "commit_failed";
      throw e;
    }
    if (r.kind === "rejected") {
      this.#writeError = "rejected";
      throw new Error(`C refused the change: ${JSON.stringify(r)}`);
    }
    this.#writeError = undefined;
    // Queued only here: healthy once `C` acknowledges it (#settle).
    this.#unacked = r.kind === "queued" ? op : undefined;
    this.#setMeta(this.#unackedKey(), this.#unacked);
    const put = unit.find((x) => x.intent === "lifecycle.put");
    const record =
      put && "fields" in put ? (put.fields as { op?: unknown; at?: unknown }) : undefined;
    if (record?.op === "uninstall" && record.at !== undefined)
      this.#setMeta(this.#lifecycleKey("queued"), String(record.at));
    if (r.kind !== "queued") this.#lifecycleAccepted();
    this.#wroteAt = this.#now();
    this.#setMeta(this.#wroteKey(), String(this.#wroteAt));
  }

  /** Check's view of the last queued change: acknowledged clears it, a rejection is the error. */
  async #settle(): Promise<void> {
    const op = this.#unacked;
    if (op === undefined || this.#o.port.settled === undefined) return;
    let r: { kind: string };
    try {
      r = await this.#o.port.settled(op);
    } catch {
      return;
    }
    if (this.#unacked !== op || r.kind === "queued") return;
    this.#unacked = undefined;
    if (r.kind === "rejected") this.#writeError = "rejected";
    else this.#lifecycleAccepted();
    this.#setMeta(this.#unackedKey(), r.kind === "rejected" ? REJECTED : undefined);
  }

  #unackedKey(): string {
    return `control_unacked:${this.#o.installation}`;
  }

  #meta(key: string): string | undefined {
    const row = this.#o.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
      | { value: string }
      | undefined;
    return row?.value;
  }

  /** Sets `key` in `meta`; `undefined` deletes it. */
  #setMeta(key: string, value: string | undefined): void {
    if (value === undefined) this.#o.db.prepare("DELETE FROM meta WHERE key = ?").run(key);
    else
      this.#o.db
        .prepare(
          "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
        )
        .run(key, value);
  }

  #wroteKey(): string {
    return `control_wrote_at:${this.#o.installation}`;
  }

  /** When the host last wrote a unit to `C`, across restarts; `undefined` before its first. */
  #lastWrite(): number | undefined {
    if (this.#wroteAt === undefined) {
      const value = this.#meta(this.#wroteKey());
      const t = Number(value);
      if (value !== undefined && Number.isFinite(t)) this.#wroteAt = t;
    }
    return this.#wroteAt;
  }
}
