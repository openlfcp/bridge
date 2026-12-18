// L2 of E-033.2 against the Rust reference server (A§6.1, A§9.1), in the world of
// support/control-world.ts: the run process's wiring over a fake Reminders account.
//
// 1. P pairs X (pair-section, approved without the human), then asks for a preview of X: C shows
//    `bindings/<X>` with state preview, its planHash, counts and examples, before any binding row.
//    The host restarts over the same store (its section installation opened at the start, as
//    installationPorts opens it): the preview is still kept, the restarted host publishes the same
//    entry, and C still shows it.
// 2. The write gate says uncertified: the preview is published without Turn on.
// Skipped without LFCP_SERVER_BIN.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toBase64url } from "@openlfcp/core";
import { afterAll, describe, expect, it } from "vitest";
import { sectionInstallation } from "../src/control/pair-section.js";
import { previewBindings, storedPreview } from "../src/index.js";
import { CERTIFIED, paired, UNCERTIFIED, world } from "./support/control-world.js";
import { type LiveServer, serverSkip, startServer, waitFor } from "./support/server.js";

const skip = serverSkip();
const servers: LiveServer[] = [];
const dir = mkdtempSync(join(tmpdir(), "lfcp-bridge-preview-"));
afterAll(async () => {
  await Promise.all(servers.map((s) => s.dispose()));
  rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(skip !== undefined)("the preview op, live", { timeout: 300_000 }, () => {
  it("publishes bindings/<X> state preview before any binding row; kept across a host restart", async () => {
    const server = await startServer();
    servers.push(server);
    const w = await world(dir, server.url, "certified");
    const host = await w.start(CERTIFIED);
    await paired(w, host);
    const rid = await w.ask();
    await waitFor("preview applied", () => w.event(rid)?.state === "applied", 60_000);

    expect(host.db.prepare("SELECT count(*) AS n FROM bindings").get()).toEqual({ n: 0 });
    const kept = storedPreview(host.db, w.xHex)?.preview;
    if (kept === undefined) throw new Error("no preview kept");
    const entry = w.shown();
    expect(entry).toMatchObject({
      state: "preview",
      generation: 0,
      list: "LFCP · Work 2",
      filter: "default",
      preview: {
        id: kept.id,
        planHash: kept.planHash,
        list: "LFCP · Work 2",
        items: expect.arrayContaining(["Call the plumber", "Pay the rent"]),
        counts: { included: 2, excluded: 1, unassigned_no_due: 1 },
        excluded: [{ reason: "unassigned_no_due", title: "Someday" }],
        turnOn: true,
        blocked: "",
      },
    });
    expect((entry?.preview as { items?: string[] } | undefined)?.items).toHaveLength(2);
    await host.stop();

    // The host restarts over the same store: X's installation opened at the start, the preview
    // read back from the store, the same entry published, C showing it still.
    const again = await w.start(CERTIFIED);
    expect(storedPreview(again.db, w.xHex)?.preview).toEqual(kept);
    expect(previewBindings(again.db, "base", CERTIFIED)).toEqual([
      { resource: w.xHex, fields: entry },
    ]);
    const id = sectionInstallation(again.db, w.xHex) as string;
    expect(again.process.installation(id)).toBeDefined();
    await waitFor("C read by the restarted host", () => again.control.state() !== undefined);
    await new Promise((r) => setTimeout(r, 1_000));
    expect(again.control.state()?.bindings[toBase64url(w.X)]).toEqual(entry);
    expect(w.shown()).toEqual(entry);
    expect(w.event(rid)?.state).toBe("applied");
    await again.stop();
    await w.close();
  });

  it("an uncertified OS gate: the preview is published without Turn on", async () => {
    const server = await startServer();
    servers.push(server);
    const w = await world(dir, server.url, "uncertified");
    const host = await w.start(UNCERTIFIED);
    await paired(w, host);
    const rid = await w.ask();
    await waitFor("preview applied", () => w.event(rid)?.state === "applied", 60_000);
    const kept = storedPreview(host.db, w.xHex)?.preview;
    expect(w.shown()).toMatchObject({
      state: "preview",
      preview: {
        planHash: kept?.planHash,
        counts: { included: 2, excluded: 1 },
        turnOn: false,
        blocked: "uncertified",
      },
    });
    expect(host.db.prepare("SELECT count(*) AS n FROM bindings").get()).toEqual({ n: 0 });
    await host.stop();
    await w.close();
  });
});
