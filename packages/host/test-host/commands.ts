// The test host's own commands, beside the shell's (docs/devel/test-host.md): lines on stdin whose
// `cmd` starts with "test-host." never reach the app channel (src/app/ipc.ts); the rest go through
// unchanged. Replies use the app channel's shape: {"v":1,"type":"reply","id","ok","result"|"error"}.
//
//   {"v":1,"id":"1","cmd":"test-host.raise-hold","section":"<64 hex>","titles":["Buy milk","Call Ann"]}
//
// raise-hold sets a real guard_mass_unlink hold (the reminders `titles` were deleted in Reminders:
// accept or recreate) on the binding of `section`, with its anomaly snapshot. The C client
// publishes it as an A§7.2 question in C.questions (kind unlink-deleted) within one tick, and an
// answer in C.answers is admitted through control_exec like any other. Raising it again with other
// titles is a change of the held set: the old question is superseded and a new one asked.
//
// No pass runs over such a binding, so the harness plays the one thing a pass does for an
// answer: the acceptance of the anomaly is consumed (A§7.1) a moment after it is recorded, which
// ends the answer as `applied`. A Restore ("recreate") needs a real pass and is not served.

import { snapshot } from "../src/db/acceptances.js";
import { Acceptances, type BridgeDatabase, Holds } from "../src/db/index.js";

export const COMMAND_PREFIX = "test-host.";
const RAISE_HOLD = `${COMMAND_PREFIX}raise-hold`;
const SECTION = /^[0-9a-f]{64}$/;
const CONSUME_MS = 200;

type Reply =
  | { readonly ok: true; readonly result: Record<string, unknown> }
  | { readonly ok: false; readonly code: string };

export class TestCommands {
  readonly #timer: NodeJS.Timeout;
  readonly #bindings = new Set<string>();

  constructor(private readonly db: BridgeDatabase) {
    this.#timer = setInterval(() => this.#consume(), CONSUME_MS);
    this.#timer.unref();
  }

  close(): void {
    clearInterval(this.#timer);
  }

  /** The reply line to a `test-host.*` command line, or undefined when the line is not one. */
  handle(line: string): string | undefined {
    let v: { id?: unknown; cmd?: unknown; section?: unknown; titles?: unknown };
    try {
      v = JSON.parse(line);
    } catch {
      return undefined;
    }
    if (typeof v?.cmd !== "string" || !v.cmd.startsWith(COMMAND_PREFIX)) return undefined;
    const r = v.cmd === RAISE_HOLD ? this.#raise(v.section, v.titles) : bad("unknown_command");
    return JSON.stringify({
      v: 1,
      type: "reply",
      id: typeof v.id === "string" ? v.id : null,
      ...(r.ok ? { ok: true, result: r.result } : { ok: false, error: { code: r.code } }),
    });
  }

  #raise(section: unknown, titles: unknown): Reply {
    if (typeof section !== "string" || !SECTION.test(section)) return bad("bad_section");
    if (
      !Array.isArray(titles) ||
      titles.length === 0 ||
      !titles.every((t) => typeof t === "string" && t !== "")
    )
      return bad("bad_titles");
    const installation = (
      this.db.prepare("SELECT id FROM installations ORDER BY created_at LIMIT 1").get() as
        | { id: string }
        | undefined
    )?.id;
    if (installation === undefined) return bad("not_connected");
    // The section need not be paired: a binding is bound for it, but no pass runs over it.
    const id =
      (
        this.db
          .prepare("SELECT id FROM bindings WHERE resource_id = ? AND state <> 'removed'")
          .get(section) as { id: string } | undefined
      )?.id ?? `test-host-${section.slice(0, 12)}`;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO bindings (id, installation_id, resource_id, adapter, transport, state, created_at)
         VALUES (?, ?, ?, 'apple-reminders', 'fake', 'pending_dry_run', ?)`,
      )
      .run(id, installation, section, new Date().toISOString());
    this.#bindings.add(id);
    const items = (titles as string[]).map((title) => ({
      taskId: `task:${title}`,
      field: "link",
      direction: "apple" as const,
      cause: "deleted_in_apple" as const,
      before: "linked",
      after: { title },
    }));
    const anomaly = snapshot(id, "guard_mass_unlink", "set", items);
    new Holds(this.db).set(id, "guard_mass_unlink", { unlinks: items.length, anomaly });
    return {
      ok: true,
      result: { binding: id, anomalyId: anomaly.anomalyId, snapshotHash: anomaly.effectSetHash },
    };
  }

  /** The pass that takes the accepted anomaly as it stood (A§7.1), for the bindings raised here. */
  #consume(): void {
    const acceptances = new Acceptances(this.db);
    try {
      for (const id of this.#bindings)
        for (const a of acceptances.pending(id)) acceptances.end(a.id, "consumed");
    } catch {
      // The database is closing.
    }
  }
}

const bad = (code: string): Reply => ({ ok: false, code });
