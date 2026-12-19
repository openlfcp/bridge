// historyBytes (support/c-year.ts) on a small server state: C's units count fully, and only the
// latest Snapshot per (resource, publisher) counts, ordered as the server's put_snapshot does
// (epoch DESC, seq DESC, snapshot_id DESC). Runs in milliseconds, with no server binary.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ResourceId } from "@openlfcp/core";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { historyBytes } from "./support/c-year.js";

const C = Buffer.alloc(32, 0xc1);
const OTHER = Buffer.alloc(32, 0xd2);
const rid = (b: Buffer) => new Uint8Array(b) as unknown as ResourceId;
const id = (n: number) => Buffer.alloc(32, n);

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fixture(
  units: Array<[Buffer, number]>,
  snaps: Array<{ id: number; res?: Buffer; pub: number; epoch: number; seq: number; size: number }>,
): string {
  const dir = mkdtempSync(join(tmpdir(), "lfcp-c-history-"));
  dirs.push(dir);
  mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, "server.sqlite3"));
  db.exec(`
    CREATE TABLE data_units (unit_id BLOB PRIMARY KEY, resource_id BLOB NOT NULL, bytes BLOB NOT NULL);
    CREATE TABLE snapshots (snapshot_id BLOB PRIMARY KEY, resource_id BLOB NOT NULL, epoch INTEGER NOT NULL,
      publisher BLOB NOT NULL, seq INTEGER NOT NULL, control_head BLOB NOT NULL, bytes BLOB NOT NULL);`);
  const u = db.prepare("INSERT INTO data_units VALUES (?, ?, ?)");
  units.forEach(([res, size], i) => {
    u.run(id(100 + i), res, Buffer.alloc(size));
  });
  const s = db.prepare("INSERT INTO snapshots VALUES (?, ?, ?, ?, ?, ?, ?)");
  for (const x of snaps)
    s.run(id(x.id), x.res ?? C, x.epoch, id(x.pub), x.seq, id(0), Buffer.alloc(x.size));
  db.close();
  return dir;
}

// Each test writes a SQLite file under tmpdir; the first also loads better-sqlite3. Both can exceed 5 s on a loaded machine.
describe("historyBytes", { timeout: 30_000 }, () => {
  it("counts all units and only the latest Snapshot of each publisher", () => {
    const dir = fixture(
      [
        [C, 100],
        [C, 200],
        [OTHER, 5000],
      ],
      [
        // publisher 1: latest by (epoch, seq) is epoch 1 seq 1 (size 70), not the larger seq 9 of epoch 0
        { id: 1, pub: 1, epoch: 0, seq: 9, size: 1000 },
        { id: 2, pub: 1, epoch: 1, seq: 1, size: 70 },
        { id: 3, pub: 1, epoch: 0, seq: 2, size: 900 },
        // publisher 2: same epoch, latest by seq
        { id: 4, pub: 2, epoch: 0, seq: 1, size: 800 },
        { id: 5, pub: 2, epoch: 0, seq: 3, size: 30 },
        // another resource's Snapshot does not count
        { id: 6, res: OTHER, pub: 1, epoch: 0, seq: 1, size: 7000 },
      ],
    );
    expect(historyBytes(dir, rid(C))).toEqual({ units: 300, snapshots: 100, total: 400 });
  });

  it("breaks a tie on (epoch, seq) by the larger snapshot_id, as the server does", () => {
    const dir = fixture(
      [],
      [
        { id: 7, pub: 1, epoch: 0, seq: 4, size: 10 },
        { id: 9, pub: 1, epoch: 0, seq: 4, size: 20 },
        { id: 8, pub: 1, epoch: 0, seq: 4, size: 40 },
      ],
    );
    expect(historyBytes(dir, rid(C))).toEqual({ units: 0, snapshots: 20, total: 20 });
  });

  it("is zero for a resource with nothing stored", () => {
    expect(historyBytes(fixture([], []), rid(C))).toEqual({ units: 0, snapshots: 0, total: 0 });
  });
});
