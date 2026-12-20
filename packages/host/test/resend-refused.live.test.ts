// Try again on a refused change, against the Rust reference server (svc-17): the server refuses
// the bridge's import, title update and completion for good. The reference server checks a Data
// Unit's authority at the control head the unit names, and an older head is fine (ingest.rs), so a
// device whose access was cut while it was offline is not refused, and the SDK would not author
// without write access: a genuine write NACK cannot be provoked. The refusal is recorded as the
// SDK records a NACK (outbound items blocked "rejected", the receipts' rejection) before the
// changes are sent. Try again drops the refused units from the replica, and the
// resend reaches a second peer that never received the refused changes: the import as a Task, the
// update and the completion on the server's basis. Skipped without LFCP_SERVER_BIN.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BatchStatus,
  batchStatuses,
  connectionNetwork,
  fetchDeks,
  loadControlChain,
  queueControlRecord,
  queueKeyPackage,
  syncChain,
} from "@openlfcp/client";
import { dataEpoch, dataUnitId, fromHex, type ResourceId, toHex } from "@openlfcp/core";
import { complete, createTask, setTitle, type Task } from "@openlfcp/shared-objects";
import { sealKeyPackage, signControlRecord } from "@openlfcp/wire";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { retryHelperOp } from "../src/control/retry-helper.js";
import {
  type BridgeDatabase,
  bindingStatus,
  currentLfcp,
  deliver,
  openBridgeDatabase,
  SectionHost,
} from "../src/index.js";
import { installation, memory, ownedSection, sectionId, task } from "./support/lfcp.js";
import { type LiveServer, serverSkip, startServer, waitFor } from "./support/server.js";

const skip = serverSkip();
let server: LiveServer | undefined;
beforeAll(async () => {
  if (skip === undefined) server = await startServer();
}, 60_000);
afterAll(async () => {
  await server?.dispose();
});

const network = connectionNetwork({ now: () => Date.now() });

describe.skipIf(skip !== undefined)(
  "Try again on refused changes, live",
  { timeout: 180_000 },
  () => {
    it("a refused import, update and completion reach a second peer after Try again", async () => {
      const url = (server as LiveServer).url;
      // A: the owner; C: a second peer of the person that only ever sees what the server has.
      const A = installation();
      const a = memory();
      const { R, dek } = await ownedSection(A, a.storage, a.secrets, url);
      const genesis = (await a.storage.control.records(R))[0]?.bytes as Uint8Array;
      const ch0 = await network.connect(A.signer, url);
      expect((await ch0.host(genesis)).kind).toBe("ack");
      ch0.close();
      const grants = new Map<string, Uint8Array>();
      const grantTo = async (who: ReturnType<typeof installation>, abilities: bigint[]) => {
        const chain = await loadControlChain(a.storage, R);
        if (chain?.kind !== "linear") throw new Error("no chain");
        const g = signControlRecord(
          { resourceId: R, controlSeq: chain.state.seq + 1n, prevControlId: chain.state.head },
          { type: "CAPABILITY_GRANT", subject: who.signer.descriptor, abilities, delegable: [] },
          A.signer,
        );
        await queueControlRecord(a.storage, g.bytes);
        grants.set(toHex(who.signer.descriptor.principalId), g.recordId);
        await queueKeyPackage(
          a.storage,
          (
            await sealKeyPackage({
              resourceId: R,
              epoch: dataEpoch(0n),
              controlHead: g.recordId,
              recipient: who.signer.descriptor,
              dek,
              signer: A.signer,
            })
          ).bytes,
        );
      };
      const B = installation();
      const C = installation();
      await grantTo(B, [1n, 2n]); // B may write
      await grantTo(C, [1n]);
      const hostA = new SectionHost({
        url,
        installation: A,
        ...a,
        tickMs: 100,
        reconnect: () => 500,
      });
      await hostA.open(R);
      const S = sectionId();
      const t1 = task("Buy milk", A);
      await hostA.commitGuarded({
        resource: R,
        intents: [
          {
            intent: "section.create",
            sectionId: S,
            title: "Inbox",
            createdBy: A.signer.descriptor.principalId,
          },
          { intent: "task.create_in_section", task: t1, parent: S, after: null },
        ],
        operationId: "brg1:a-1",
        check: () => true,
      });
      hostA.start();
      await waitFor("A sent", async () => (await a.storage.outbound.list(R)).length === 0);

      const open = async (who: ReturnType<typeof installation>, m = memory()) => {
        const ch = await network.connect(who.signer, url);
        const chain = await syncChain(m.storage, ch, R);
        await fetchDeks(m.storage, m.secrets, ch, chain, {
          signer: who.signer,
          agreement: who.agreement,
        });
        ch.close();
        const host = new SectionHost({
          url,
          installation: who,
          ...m,
          tickMs: 100,
          reconnect: () => 500,
        });
        await host.open(R);
        host.start();
        await waitFor(
          "live with the Task",
          () => host.isLive(R) && host.replica(R)?.task(t1.id) !== undefined,
        );
        return host;
      };
      const bMemory = memory();
      const hostC = await open(C);
      // B has the section, then goes offline and authors its changes.
      await (await open(B, bMemory)).stop();
      const hostB = new SectionHost({
        url,
        installation: B,
        ...bMemory,
        tickMs: 100,
        reconnect: () => 500,
      });
      await hostB.open(R);

      // The bridge's database: three delivered-then-refused to_lfcp intents.
      const dir = mkdtempSync(join(tmpdir(), "lfcp-bridge-resend-live-"));
      const db: BridgeDatabase = openBridgeDatabase(join(dir, "bridge.sqlite"));
      const stamp = () => new Date().toISOString();
      db.prepare(
        "INSERT INTO installations (id, dir, principal, root, label, created_at) VALUES ('i', 'd', 'p', 'r', 'l', ?)",
      ).run(stamp());
      db.prepare(
        "INSERT INTO bindings (id, installation_id, resource_id, adapter, transport, target_ref, state, created_at) VALUES ('b', 'i', ?, 'apple-reminders', 'fake', 'L', 'active', ?)",
      ).run(toHex(R), stamp());
      const current = currentLfcp(() => hostB.replica(R));
      const off = hostB.onBatch((_r, status: BatchStatus) => {
        deliver(db, status, { current });
      });
      let seq = 0;
      const seed = (
        kind: string,
        taskId: string,
        fields: string[],
        lfcp: Record<string, unknown>,
      ): { id: string; op: string } => {
        const id = `I${++seq}`;
        const op = `brg1:${id}`;
        db.prepare(
          `INSERT INTO intents (id, binding_id, task_id, installation_id, direction, kind, fields_json,
           basis_json, payload_json, operation_id, state, created_at)
         VALUES (?, 'b', ?, 'i', 'to_lfcp', ?, ?, '{}', '[]', ?, 'finalized', ?)`,
        ).run(id, taskId, kind, JSON.stringify(fields), op, `2026-12-0${seq}T00:00:00.000Z`);
        for (const f of fields)
          db.prepare(
            `INSERT INTO bases (binding_id, task_id, field, lfcp_proj_json, lfcp_shadow_json, apple_proj_json,
             intent_id, updated_at) VALUES ('b', ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (binding_id, task_id, field) DO UPDATE SET lfcp_proj_json = excluded.lfcp_proj_json,
             lfcp_shadow_json = excluded.lfcp_shadow_json, apple_proj_json = excluded.apple_proj_json,
             intent_id = excluded.intent_id`,
          ).run(
            taskId,
            f,
            JSON.stringify(lfcp[f]),
            JSON.stringify(lfcp[f]),
            JSON.stringify(lfcp[f]),
            id,
            stamp(),
          );
        return { id, op };
      };
      const imported = createTask({
        title: "Imported",
        createdBy: B.signer.descriptor.principalId,
      }).task;
      const commit = (intent: unknown, op: string) =>
        hostB.commitGuarded({
          resource: R as ResourceId,
          intents: [intent],
          operationId: op,
          check: () => true,
        });
      const base = hostB.replica(R)?.task(t1.id)?.task as Task;

      const imp = seed("create_task", imported.id, ["title"], { title: "Imported" });
      await commit(
        { intent: "task.create_in_section", task: imported, parent: S, after: t1.id },
        imp.op,
      );
      db.prepare(
        "INSERT INTO links (binding_id, task_id, origin, state, created_at, updated_at) VALUES ('b', ?, 'apple', 'linked', ?, ?)",
      ).run(imported.id, stamp(), stamp());
      const upd = seed("update_task", t1.id, ["title"], { title: "Buy oat milk" });
      await commit(setTitle(base, "Buy oat milk").intent, upd.op);
      const done = seed("update_task", t1.id, ["status"], { status: "open" });
      await commit(
        complete(hostB.replica(R)?.task(t1.id)?.task as Task, "2026-12-01").intent,
        done.op,
      );

      // The server's refusal of each change (a NACK AUTHORIZATION_FAILED) leaves it blocked
      // "rejected" in the outbound queue (sdk-ts OutboundQueue.onNack); the same state is written
      // here, so the real server never sees the three changes, and a peer never gets them.
      for (const item of await bMemory.storage.outbound.list(R)) {
        const r = await bMemory.storage.commit([
          {
            op: "update-outbound",
            itemId: item.itemId,
            blocked: { reason: "rejected", detail: "AUTHORIZATION_FAILED" },
          },
        ]);
        if (!r.ok) throw new Error(r.reason);
      }
      // ... and the receipts keep the rejection (SDK batch-status local marks).
      for (const status of await batchStatuses(bMemory.storage, R, null)) {
        const r = await bMemory.storage.commit([
          {
            op: "put-local-mark",
            key: `batch-status:${toHex(R)}:${status.operationId}`,
            value: JSON.stringify({
              accepted: [],
              unconfirmed: [],
              rejection: {
                code: "AUTHORIZATION_FAILED",
                unitIds: status.unitIds.map((u) => toHex(u)),
              },
            }),
          },
        ]);
        if (!r.ok) throw new Error(r.reason);
      }
      for (const status of await batchStatuses(bMemory.storage, R, null))
        deliver(db, status, { current });
      hostB.start();
      await waitFor("all three refused", () => bindingStatus(db, "b")?.refused === 3, 60_000);
      // Nothing of it reached A or C.
      expect(hostA.replica(R)?.task(imported.id)).toBeUndefined();
      expect(hostC.replica(R)?.task(imported.id)).toBeUndefined();
      expect(hostC.replica(R)?.task(t1.id)?.task?.title).toBe("Buy milk");

      // Try again: drop and roll back, then the resend (what the pass plans, authored here).
      const resent: string[] = [];
      const pass = async () => {
        expect(hostB.replica(R)?.task(imported.id)).toBeUndefined();
        expect(hostB.replica(R)?.task(t1.id)?.task?.title).toBe("Buy milk");
        expect(hostB.replica(R)?.task(t1.id)?.task?.status).toBe("todo");
        const i2 = seed("create_task", imported.id, ["title"], { title: "Imported" });
        await commit(
          { intent: "task.create_in_section", task: imported, parent: S, after: t1.id },
          i2.op,
        );
        const u2 = seed("update_task", t1.id, ["title"], { title: "Buy oat milk" });
        await commit(
          setTitle(hostB.replica(R)?.task(t1.id)?.task as Task, "Buy oat milk").intent,
          u2.op,
        );
        const d2 = seed("update_task", t1.id, ["status"], { status: "done" });
        await commit(
          complete(hostB.replica(R)?.task(t1.id)?.task as Task, "2026-12-01").intent,
          d2.op,
        );
        resent.push(i2.id, u2.id, d2.id);
        return { kind: "applied" };
      };
      const op = retryHelperOp({
        db,
        pass: (_binding, before) => {
          before();
          return pass();
        },
        resend: () => ({
          drop: (units) =>
            hostB.dropRejected(
              R,
              units.map((u) => dataUnitId(fromHex(u))),
            ),
          current,
        }),
      });
      const effectIds = op.plan?.({} as never, "b", "answer") ?? [];
      expect(effectIds).toHaveLength(3);
      expect(
        await op.run({
          row: { binding: "b", effectIds } as never,
          entry: {} as never,
          effect: () => true,
        }),
      ).toEqual({ state: "applied" });
      // Partly-synced until the resend is acknowledged.
      expect(resent).toHaveLength(3);

      // The peer that never got the refused changes receives them, authored on the server's basis.
      await waitFor(
        "C has the imported Task",
        () => hostC.replica(R)?.task(imported.id) !== undefined,
        60_000,
      );
      await waitFor(
        "C has the title and the completion",
        () =>
          hostC.replica(R)?.task(t1.id)?.task?.title === "Buy oat milk" &&
          hostC.replica(R)?.task(t1.id)?.task?.status === "done",
        60_000,
      );
      expect(hostC.replica(R)?.task(imported.id)?.task?.title).toBe("Imported");
      await waitFor("A has them too", () => hostA.replica(R)?.task(imported.id) !== undefined);
      await waitFor("the resend acknowledged", () => bindingStatus(db, "b")?.refused === 0, 60_000);
      expect(bindingStatus(db, "b")?.pending.toLfcp).toBe(0);

      off();
      await hostC.stop();
      await hostB.stop();
      await hostA.stop();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });
  },
);
