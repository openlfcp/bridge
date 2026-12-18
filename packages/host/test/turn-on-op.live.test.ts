// L2 of E-033.3 against the Rust reference server (A§6.1, A§9.1, E16), in the world of
// support/control-world.ts: the run process's wiring over a fake Reminders account that already
// has a list "LFCP · Work", so the preview's free name is "LFCP · Work 2". The C client runs on a
// fast clock so the binding's write limit (once a minute, A§3.5) takes seconds.
//
// 1. Preview → Turn on: C shows turning-on, then on; the list is made under the free name with the
//    included Tasks as reminders, and the binding is active with strict limits for 24 h.
// 2. Drift: three Tasks added after the preview; Turn on is rejected{snapshot_changed} once C shows
//    the new preview, and nothing is created.
// 3. An uncertified OS gate: the preview has no Turn on, and Turn on is rejected{uncertified}.
// 4. The answer to the list's creation is lost: the binding shows needs-attention.
// Skipped without LFCP_SERVER_BIN.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fromHex, resourceId } from "@openlfcp/core";
import { afterAll, describe, expect, it } from "vitest";
import { setCertificationTest } from "../src/db/instance-flags.js";
import { STRICT_MS, storedPreview } from "../src/index.js";
import { sectionView } from "../src/reconcile/section-view.js";
import { bumpControl } from "../src/run/process.js";
import {
  CERTIFIED,
  type Gate,
  type Host,
  paired,
  UNAVAILABLE,
  UNCERTIFIED,
  type World,
  world,
} from "./support/control-world.js";
import { type LiveServer, serverSkip, startServer, waitFor } from "./support/server.js";

const skip = serverSkip();
const servers: LiveServer[] = [];
const dir = mkdtempSync(join(tmpdir(), "lfcp-bridge-turn-on-"));
afterAll(async () => {
  await Promise.all(servers.map((s) => s.dispose()));
  rmSync(dir, { recursive: true, force: true });
});

/** The client's clock: twenty times as fast, the binding's write limit in three seconds. */
const fast = () => {
  const t0 = Date.now();
  return () => t0 + (Date.now() - t0) * 20;
};

/** A host over a new world, X paired and previewed; the args of its Turn on. */
async function previewed(name: string, gate: Gate) {
  const server = await startServer();
  servers.push(server);
  const w = await world(dir, server.url, name);
  const host = await w.start(gate, { now: fast() });
  const section = await paired(w, host);
  const rid = await w.ask();
  await waitFor("preview applied", () => w.event(rid)?.state === "applied", 60_000);
  const kept = storedPreview(host.db, w.xHex)?.preview;
  if (kept === undefined) throw new Error("no preview kept");
  return { w, host, section, args: { previewId: kept.id, planHash: kept.planHash } };
}

const bindingOf = (host: Host, w: World) =>
  host.db.prepare("SELECT * FROM bindings WHERE resource_id = ?").get(w.xHex) as
    | Record<string, unknown>
    | undefined;
const listsTitled = (w: World, title: string) =>
  [...w.store.lists.values()].filter((l) => l.title === title);

describe.skipIf(skip !== undefined)("the turn-on op, live", { timeout: 300_000 }, () => {
  it("preview → Turn on: turning-on, then on; the list under the free name, active with strict 24 h", async () => {
    const { w, host, args } = await previewed("happy", CERTIFIED);
    expect(w.shown()).toMatchObject({ state: "preview", list: "LFCP · Work 2" });
    const seen = new Set<unknown>();
    const watch = setInterval(() => seen.add(w.shown()?.state), 50);
    const rid = await w.ask("turn-on", args);
    try {
      await waitFor("turn-on applied", () => w.event(rid)?.state === "applied", 120_000);
      await waitFor("P sees on", () => w.shown()?.state === "on", 30_000);
      // The watcher may not have sampled it yet.
      seen.add(w.shown()?.state);
    } finally {
      clearInterval(watch);
    }
    expect([...seen]).toEqual(["preview", "turning-on", "on"]);
    expect(w.shown()).toMatchObject({ state: "on", list: "LFCP · Work 2", filter: "default" });
    expect(w.shown()?.preview).toBeUndefined();
    const b = bindingOf(host, w);
    expect(b).toMatchObject({ state: "active", bootstrap_step: "done" });
    expect(Date.parse(String(b?.strict_until)) - Date.parse(String(b?.approved_at))).toBe(
      STRICT_MS,
    );
    const [list] = listsTitled(w, "LFCP · Work 2");
    expect(b?.target_ref).toBe(list?.id);
    expect(listsTitled(w, "LFCP · Work")).toHaveLength(1);
    // The first pass makes the included Tasks reminders of the new list.
    const titles = () =>
      [...w.store.items.values()]
        .filter((i) => i.list === list?.id && !i.linkUrl?.startsWith("lfcp://bridge/"))
        .map((i) => i.title)
        .sort();
    await waitFor("reminders", () => titles().length === 2, 60_000);
    expect(titles()).toEqual(["Call the plumber", "Pay the rent"]);
    await host.stop();
    await w.close();
  });

  it("drift: rejected{snapshot_changed} once C shows the new preview; nothing created", async () => {
    const { w, host, section, args } = await previewed("drift", CERTIFIED);
    for (const t of ["Water the plants", "Book the dentist", "Renew the passport"])
      await w.add(t, "2026-12-24");
    // The bridge's replica of X has them.
    const ports = host.process.installation(section);
    await waitFor(
      "X caught up",
      () => sectionView(ports?.host as never, resourceId(fromHex(w.xHex)))?.tasks.length === 6,
      60_000,
    );
    const rid = await w.ask("turn-on", args);
    await waitFor("turn-on final", () => w.event(rid)?.state === "rejected", 60_000);
    expect(w.event(rid)).toMatchObject({ state: "rejected", code: "snapshot_changed" });
    const next = storedPreview(host.db, w.xHex)?.preview;
    expect(next?.id).not.toBe(args.previewId);
    expect(w.shown()).toMatchObject({
      state: "preview",
      preview: { id: next?.id, planHash: next?.planHash, counts: { included: 5 } },
    });
    expect(bindingOf(host, w)).toBeUndefined();
    expect(listsTitled(w, "LFCP · Work 2")).toHaveLength(0);
    await host.stop();
    await w.close();
  });

  it("an uncertified OS gate: the preview without Turn on, Turn on rejected{uncertified}", async () => {
    const { w, host, args } = await previewed("uncertified", UNCERTIFIED);
    expect(w.shown()).toMatchObject({
      state: "preview",
      preview: { turnOn: false, blocked: "uncertified" },
    });
    const rid = await w.ask("turn-on", args);
    await waitFor("turn-on final", () => w.event(rid)?.state === "rejected", 60_000);
    expect(w.event(rid)).toMatchObject({ state: "rejected", code: "uncertified" });
    expect(bindingOf(host, w)).toBeUndefined();
    expect(listsTitled(w, "LFCP · Work 2")).toHaveLength(0);
    await host.stop();
    await w.close();
  });

  it("an uncertified OS gate without the mode: C shows cert.certTestMode false (A§9.4)", async () => {
    const { w, host } = await previewed("cert-mode-off", UNCERTIFIED);
    expect(host.control.state()?.service).toMatchObject({
      cert: { state: "uncertified", certTestMode: false },
    });
    expect(w.shown()).toMatchObject({ preview: { turnOn: false, blocked: "uncertified" } });
    await host.stop();
    await w.close();
  });

  it("certification test mode on an uncertified OS: C shows certTestMode, Verify list, verification binding, Turn on", async () => {
    const server = await startServer();
    servers.push(server);
    const w = await world(dir, server.url, "cert-mode-on");
    const host = await w.start(UNCERTIFIED, { now: fast() });
    setCertificationTest(host.db, true);
    await paired(w, host);
    await waitFor(
      "certTestMode in C",
      () =>
        (host.control.state()?.service as { cert?: { certTestMode?: boolean } } | undefined)?.cert
          ?.certTestMode === true,
      60_000,
    );
    expect(host.control.state()?.service).toMatchObject({
      cert: { state: "uncertified", certTestMode: true },
    });
    const rid = await w.ask();
    await waitFor("preview applied", () => w.event(rid)?.state === "applied", 60_000);
    expect(w.shown()).toMatchObject({
      state: "preview",
      list: "LFCP Verify · Work",
      preview: { turnOn: true, blocked: "" },
    });
    const kept = storedPreview(host.db, w.xHex)?.preview;
    if (kept === undefined) throw new Error("no preview kept");
    const on = await w.ask("turn-on", { previewId: kept.id, planHash: kept.planHash });
    await waitFor("turn-on final", () => w.event(on)?.state === "applied", 60_000);
    expect(bindingOf(host, w)).toMatchObject({ state: "active", verification: 1 });
    expect(listsTitled(w, "LFCP Verify · Work")).toHaveLength(1);
    await host.stop();
    await w.close();
  });

  it("no manifest, no mode: the preview without Turn on (unavailable), Turn on rejected, no binding", async () => {
    const { w, host, args } = await previewed("unavailable", UNAVAILABLE);
    expect(host.control.state()?.service).toMatchObject({
      cert: { state: "unavailable", certTestMode: false },
    });
    expect(w.shown()).toMatchObject({
      state: "preview",
      preview: { turnOn: false, blocked: "unavailable" },
    });
    const rid = await w.ask("turn-on", args);
    await waitFor("turn-on final", () => w.event(rid)?.state === "rejected", 60_000);
    expect(w.event(rid)).toMatchObject({ state: "rejected", code: "uncertified" });
    expect(bindingOf(host, w)).toBeUndefined();
    expect(listsTitled(w, "LFCP Verify · Work")).toHaveLength(0);
    expect(listsTitled(w, "LFCP · Work 2")).toHaveLength(0);
    await host.stop();
    await w.close();
  });

  it("certification test mode on a certified OS: the helper stays in verification mode, not verified (A§9.4)", async () => {
    const server = await startServer();
    servers.push(server);
    const w = await world(dir, server.url, "cert-mode-certified");
    const host = await w.start(CERTIFIED, { now: fast() });
    const modes: string[] = [];
    (host.transport as unknown as { setWriteMode: (m: string) => Promise<void> }).setWriteMode =
      async (m) => {
        modes.push(m);
      };
    setCertificationTest(host.db, true);
    await paired(w, host);
    const rid = await w.ask();
    await waitFor("preview applied", () => w.event(rid)?.state === "applied", 60_000);
    const kept = storedPreview(host.db, w.xHex)?.preview;
    if (kept === undefined) throw new Error("no preview kept");
    const on = await w.ask("turn-on", { previewId: kept.id, planHash: kept.planHash });
    await waitFor("turn-on final", () => w.event(on)?.state === "applied", 60_000);
    expect(bindingOf(host, w)).toMatchObject({ state: "active", verification: 1 });
    expect(listsTitled(w, "LFCP Verify · Work")).toHaveLength(1);
    await waitFor("verification mode", () => modes.at(-1) === "verification", 30_000);
    expect(modes).not.toContain("verified");
    await host.stop();
    await w.close();
  });

  it("certification test mode turned on later restricts the running helper for a retained verification binding", async () => {
    const server = await startServer();
    servers.push(server);
    const w = await world(dir, server.url, "cert-mode-later");
    const host = await w.start(CERTIFIED, { now: fast() });
    const modes: string[] = [];
    (host.transport as unknown as { setWriteMode: (m: string) => Promise<void> }).setWriteMode =
      async (m) => {
        modes.push(m);
      };
    setCertificationTest(host.db, true);
    await paired(w, host);
    const rid = await w.ask();
    await waitFor("preview applied", () => w.event(rid)?.state === "applied", 60_000);
    const kept = storedPreview(host.db, w.xHex)?.preview;
    if (kept === undefined) throw new Error("no preview kept");
    const on = await w.ask("turn-on", { previewId: kept.id, planHash: kept.planHash });
    await waitFor("turn-on final", () => w.event(on)?.state === "applied", 60_000);
    expect(bindingOf(host, w)).toMatchObject({ state: "active", verification: 1 });
    // Off: the retained verification binding goes back to the manifest's mode.
    setCertificationTest(host.db, false);
    bumpControl(host.db);
    await waitFor("verified mode", () => modes.at(-1) === "verified", 30_000);
    // On again, with no restart and no new Turn on: the helper is restricted again.
    setCertificationTest(host.db, true);
    bumpControl(host.db);
    await waitFor("verification mode again", () => modes.at(-1) === "verification", 30_000);
    await host.stop();
    await w.close();
  });

  it("an unknown outcome of the list: the binding shows needs-attention", async () => {
    const { w, host, args } = await previewed("unknown", CERTIFIED);
    host.transport.faults.loseNextResponse = 1;
    const rid = await w.ask("turn-on", args);
    await waitFor("turn-on final", () => w.event(rid)?.state === "failed", 120_000);
    expect(w.event(rid)).toMatchObject({ state: "failed", code: "unresolved_work" });
    expect(bindingOf(host, w)).toMatchObject({ state: "bootstrapping", bootstrap_step: "list" });
    await waitFor("needs-attention", () => w.shown()?.state === "needs-attention", 60_000);
    expect(w.shown()).toMatchObject({ needsAttention: { code: "bootstrap.list.unknown" } });
    await host.stop();
    await w.close();
  });
});
