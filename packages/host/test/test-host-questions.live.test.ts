// L2 smoke of the test host's `test-host.raise-hold` (docs/devel/test-host.md), as E-026's tests of
// the plugin use it: the packed host as a child process against the Rust reference server; the
// plugin's devices P (root) and Q (a second device, opened on C as `secondDevice` says) see a real
// A§7.2 question in C.questions within a bounded time and answer it through control_exec:
//   - P's answer is applied; Q's answer to the same question is rejected{already_answered};
//   - the held set changes: its question is superseded, a new one is asked, and an answer to the
//     old one (stale) is rejected{snapshot_changed} while the new question stays open.
// Skipped without LFCP_SERVER_BIN.

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateResourceId, toHex } from "@openlfcp/core";
import { FINAL_EVENT_STATES } from "@openlfcp/shared-objects/service-control";
import { type NodeInstallation, openNodeInstallation } from "@openlfcp/storage-node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SectionHost } from "../src/index.js";
import { type LiveServer, serverSkip, startServer, waitFor } from "./support/server.js";
import {
  child,
  connectHost,
  iso,
  type Line,
  packTestHost,
  secondDevice,
} from "./support/test-host.js";

const skip = serverSkip();
let server: LiveServer | undefined;
let dir = "";
let entry = "";
beforeAll(async () => {
  if (skip !== undefined) return;
  dir = mkdtempSync(join(tmpdir(), "lfcp-bridge-test-host-q-"));
  server = await startServer();
  entry = packTestHost(join(dir, "pack"));
}, 180_000);
afterAll(async () => {
  await server?.dispose();
  if (dir !== "") rmSync(dir, { recursive: true, force: true });
});

type Question = { kind?: string; snapshotHash: string; resolved?: unknown; superseded?: unknown };
type Port = Awaited<ReturnType<SectionHost["openControl"]>>;

describe.skipIf(skip !== undefined)(
  "test-host.raise-hold, a child process",
  { timeout: 300_000 },
  () => {
    it("a guard question in C: answered once, a second answer refused, a stale one asks anew", async () => {
      const url = (server as LiveServer).url;
      mkdirSync(join(dir, "home"));
      const h = child({
        entry,
        url,
        state: join(dir, "state"),
        env: { ...process.env, HOME: join(dir, "home"), TMPDIR: dir },
      });
      let P: NodeInstallation | undefined;
      let q: Awaited<ReturnType<typeof secondDevice>> | undefined;
      let hostP: SectionHost | undefined;
      try {
        await waitFor(
          `the ready line (stderr: ${h.stderr.join("")})`,
          () => h.lines.some((l) => l.type === "test-host-ready"),
          60_000,
        );
        P = await openNodeInstallation(join(dir, "plugin"));
        const plugin = await connectHost({ h, P, url });
        hostP = plugin.hostP;
        const rootC: Port = plugin.rootC;
        q = await secondDevice({ P, C: plugin.C, dek: plugin.dek, url, dir: join(dir, "second") });
        const qC: Port = q.port;

        const section = toHex(generateResourceId());
        const raise = async (id: string, titles: string[]): Promise<Line> => {
          const r = await h.ask(id, { cmd: "test-host.raise-hold", section, titles });
          expect(r).toMatchObject({ ok: true });
          return r;
        };
        const questions = (port: Port) =>
          Object.entries((port.state()?.questions ?? {}) as Record<string, Question>);
        const open = (port: Port) => () =>
          questions(port).filter(([, x]) => x.resolved === undefined && x.superseded === undefined);
        /** The one open question, seen by `port` within a bound. */
        const asked = async (what: string, port: Port, not: string[] = []) => {
          await waitFor(what, () => open(port)().some(([id]) => !not.includes(id)), 30_000);
          const [qid, x] = open(port)().find(([id]) => !not.includes(id)) as [string, Question];
          return { qid, x };
        };
        let n = 0;
        const answer = async (port: Port, by: string, qid: string, hash: string) => {
          const aid = `0196f2a0-0000-7000-8000-${String(++n).padStart(12, "0")}`;
          const r = await port.commit(
            [
              {
                intent: "answer.create",
                aid,
                answer: { qid, snapshotHash: hash, choice: "accept", at: iso() },
              },
            ],
            `${by}:${aid}`,
          );
          expect(r).not.toMatchObject({ kind: "rejected" });
          await waitFor(
            `the outcome of ${by}'s answer`,
            () => {
              const s = rootC.state()?.events[aid]?.state;
              return s !== undefined && FINAL_EVENT_STATES.has(s as never);
            },
            60_000,
          );
          return rootC.state()?.events[aid];
        };

        // The question: real, in C, seen by both devices.
        const raised = await raise("r1", ["Buy milk", "Call Ann", "Pay rent", "Water plants"]);
        const q1 = await asked("P sees the question", rootC);
        expect(q1.x).toMatchObject({
          kind: "unlink-deleted",
          counts: { deleted_in_apple: 4 },
          options: ["accept", "recreate"],
          snapshotHash: (raised.result as { snapshotHash: string }).snapshotHash,
        });
        expect((await asked("Q sees the question", qC)).qid).toBe(q1.qid);

        // P's answer is applied; Q's, to the same question, has no second effect.
        expect(await answer(rootC, "P", q1.qid, q1.x.snapshotHash)).toMatchObject({
          state: "applied",
        });
        await waitFor("the question resolved", () =>
          questions(rootC).some(([id, x]) => id === q1.qid && x.resolved !== undefined),
        );
        expect(await answer(qC, "Q", q1.qid, q1.x.snapshotHash)).toMatchObject({
          state: "rejected",
          code: "already_answered",
        });

        // The held set changes under a question: it is superseded, a new one asked; a stale answer
        // to the old one is refused and the new question stays open.
        await raise("r2", ["Buy milk", "Call Ann", "Pay rent", "Water plants"]);
        const q2 = await asked("a question for the second hold", rootC, [q1.qid]);
        await raise("r3", ["Walk dog", "Feed cat", "Read book", "Fix bike", "Mail letter"]);
        const q3 = await asked("a new question after the change", rootC, [q1.qid, q2.qid]);
        expect(q3.x.snapshotHash).not.toBe(q2.x.snapshotHash);
        expect(await answer(qC, "Q", q2.qid, q2.x.snapshotHash)).toMatchObject({
          state: "rejected",
          code: "snapshot_changed",
        });
        expect(open(rootC)().map(([id]) => id)).toEqual([q3.qid]);
      } finally {
        await q?.host.stop();
        q?.Q.close();
        await hostP?.stop();
        P?.close();
        if (h.p.exitCode === null) h.p.kill("SIGTERM");
        await h.exited;
      }
    });
  },
);
