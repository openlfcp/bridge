// L0 of E-030b: the status fields of `bindings/<X>` (A§3.2, §3.5).

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type BridgeDatabase,
  bindingStatus,
  markCompleteCheck,
  nextGeneration,
  openBridgeDatabase,
} from "../src/index.js";
import { partlySynced } from "../src/needs-attention.js";

let dir: string;
let d: BridgeDatabase;
const now = "2026-11-19T10:00:00.000Z";
const open = () => openBridgeDatabase(join(dir, "bridge.sqlite"));
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "lfcp-bridge-status-"));
  d = open();
  d.prepare(
    "INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES ('i1', 'i', 'p', 'r', 'l', ?)",
  ).run(now);
  d.prepare(
    "INSERT INTO bindings (id, installation_id, resource_id, adapter, transport, state, created_at) VALUES ('b1', 'i1', 'R1', 'apple-reminders', 'eventkit', 'active', ?)",
  ).run(now);
});
afterEach(() => {
  if (d.open) d.close();
  rmSync(dir, { recursive: true, force: true });
});

/** An intent as `plan` writes it: prepared until the executor effects it. */
const intent = (id: string, direction = "to_apple", state = "prepared", reason?: string) => {
  d.prepare(
    `INSERT INTO intents (id, binding_id, task_id, installation_id, direction, kind, fields_json,
       basis_json, payload_json, operation_id, state, state_reason, created_at)
     VALUES (?, 'b1', ?, 'i1', ?, 'update', '[]', '{}', '{}', 'op', ?, ?, ?)`,
  ).run(id, `t-${id}`, direction, state, reason ?? null, now);
  return id;
};
/** The intent last finalized a field's base (bases.intent_id), as the reconciler writes it. */
const own = (id: string, field = "f") => {
  d.prepare(
    `INSERT OR REPLACE INTO bases (binding_id, task_id, field, intent_id, updated_at)
     VALUES ('b1', ?, ?, ?, ?)`,
  ).run(`t-${id}`, field, id, now);
};
describe("binding status fields (A§3.2, §3.5)", () => {
  it("count open intents per direction, unresolved refused and unconfirmed ones", () => {
    intent("o1", "to_apple");
    intent("o2", "to_lfcp", "effecting");
    intent("f1", "to_apple", "refused");
    intent("f2", "to_lfcp", "refused");
    own("f2");
    intent("f3", "to_lfcp", "refused");
    own("f3");
    d.prepare(
      "INSERT INTO intent_resolutions (intent_id, resolution, resolved_at) VALUES ('f2', 'dismissed', ?)",
    ).run(now);
    intent("u1", "to_apple", "quarantined", "unknown_outcome");
    intent("u2", "to_lfcp", "finalized");
    own("u2");
    markCompleteCheck(d, "b1", now);
    expect(bindingStatus(d, "b1")).toEqual({
      generation: 0,
      lastCompleteCheckAt: now,
      pending: { toApple: 1, toLfcp: 1 },
      refused: 2,
      unconfirmed: 2,
    });
    expect(bindingStatus(d, "nope")).toBeUndefined();
    expect(nextGeneration(d, "b1")).toBe(1);
    expect(bindingStatus(d, "b1")?.generation).toBe(1);
  });

  it("an obsolete refusal, all fields finalized by a newer accepted intent, is not counted", () => {
    intent("old", "to_lfcp", "refused");
    intent("new", "to_lfcp", "finalized");
    d.prepare(
      "UPDATE intents SET batch_status = 'accepted', task_id = 't-old' WHERE id = 'new'",
    ).run();
    own("old"); // the base was owned by the refused intent ...
    expect(bindingStatus(d, "b1")).toMatchObject({ refused: 1, unconfirmed: 0 });
    d.prepare("UPDATE bases SET intent_id = 'new' WHERE task_id = 't-old'").run(); // ... then the newer one
    expect(bindingStatus(d, "b1")).toMatchObject({ refused: 0, unconfirmed: 0 });
  });

  it("refused and partlySynced agree once a newer accepted intent owns all bases of a refusal", () => {
    intent("old", "to_lfcp", "refused");
    intent("new", "to_lfcp", "finalized");
    d.prepare(
      "UPDATE intents SET batch_status = 'accepted', task_id = 't-old' WHERE id = 'new'",
    ).run();
    own("old", "title");
    own("old", "notes");
    // While the refused intent owns its fields, both counters see it.
    expect(bindingStatus(d, "b1")?.refused).toBe(1);
    expect(partlySynced(d, "b1")).toBe(1);
    // The newer intent takes over every base of the old one.
    d.prepare("UPDATE bases SET intent_id = 'new' WHERE task_id = 't-old'").run();
    expect(bindingStatus(d, "b1")?.refused).toBe(0);
    expect(partlySynced(d, "b1")).toBe(0);
  });
});
