// L6 (E-054.4.2, T§4 step 3): the section lifecycle against the installed, unmodified app, driven
// the way the plugin and a person would. A test LFCP client (P, a node installation) stands in
// for Obsidian and asks the ops of C; the Accessibility driver (E2E_AX) reads the status item's
// menu. The stand runs one test per scenario ID, in this order, on one section "Home" kept in
// E2E_WORK/plugin (the connection of SMOKE-CONNECT is the precondition):
//   SMOKE-SECTION          X is made and paired with the bridge (no binding, no menu row yet).
//   SMOKE-PREVIEW-TURN-ON  preview, then Turn on from it; the menu says "Home · Up to date".
//   SMOKE-TURN-OFF-ON      Turn off: C says off and the CLI shows the hold; Turn on again lifts it.
//   SMOKE-REMOVE           Remove from Reminders: the section leaves the menu.
// Each is skipped without E2E_AX.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addToRoster, autoApproveSection, createPairingSession } from "@openlfcp/client";
import { fromHex, generateObjectId, type ResourceId, toBase64url, toHex } from "@openlfcp/core";
import { createTask } from "@openlfcp/shared-objects";
import { SECTIONS_PROFILE_ID } from "@openlfcp/shared-objects/sections";
import type { ServiceControlIntent } from "@openlfcp/shared-objects/service-control";
import { openNodeInstallation } from "@openlfcp/storage-node";
import { describe, expect, it } from "vitest";
import { SectionHost } from "../src/index.js";
import { waitFor } from "./support/server.js";
import { hostC, iso } from "./support/test-host.js";

const skip = process.env.E2E_AX === undefined ? "not the L6 stand (E2E_AX is not set)" : undefined;
const url = process.env.E2E_SERVER_URL as string;
const plugin = join(process.env.E2E_WORK ?? "", "plugin");
const BID = "org.openlfcp.bridge";
const ax = (...a: string[]) =>
  execFileSync(process.env.E2E_AX as string, a, { encoding: "utf8", timeout: 90_000 });
let n = Date.now() % 1e12;
const uuid7 = () => `0196f2a0-0000-7000-8000-${String(++n).padStart(12, "0")}`;
const status = () => execFileSync(process.env.E2E_CLI as string, ["status"], { encoding: "utf8" });
const menu = () => {
  try {
    return ax("menu", BID);
  } catch {
    return ""; // the menu was not ready; asked again
  }
};

type Shown = { state?: string; generation?: number; preview?: { id?: string; planHash?: string } };

/** P's installation, C and the host of P; `X` is the section when a scenario before made it. */
async function open(makeX: boolean) {
  const P = await openNodeInstallation(join(plugin, "root"));
  const principal = P.installation.signer.descriptor.principalId;
  const C = fromHex(readFileSync(join(plugin, "c.txt"), "utf8")) as ResourceId;
  const hostP = new SectionHost({
    url,
    installation: P.installation,
    storage: P.storage,
    secrets: P.secrets,
    tickMs: 100,
  });
  const rootC = await hostP.openControl(C, "root");
  hostP.start();
  await waitFor("P has C", () => rootC.state() !== undefined);
  const X = makeX
    ? (await hostC(P, url, SECTIONS_PROFILE_ID)).C
    : (fromHex(readFileSync(join(plugin, "x-home.txt"), "utf8")) as ResourceId);
  if (makeX) writeFileSync(join(plugin, "x-home.txt"), toHex(X));
  await hostP.open(X);
  const ask = async (op: string, args: Record<string, unknown> = {}, generation?: number) => {
    const rid = uuid7();
    const intent: ServiceControlIntent = {
      intent: "request.create",
      rid,
      request: {
        op,
        binding: toBase64url(X),
        args,
        ...(generation === undefined ? {} : { generation }),
        client: { app: "0.6.0", protocol: 1 },
        at: iso(),
      },
    };
    expect(await rootC.commit([intent], `l6:${uuid7()}`)).not.toMatchObject({ kind: "rejected" });
    return rid;
  };
  const event = (rid: string) => rootC.state()?.events[rid];
  const shown = () => rootC.state()?.bindings[toBase64url(X)] as Shown | undefined;
  /** Asks `op` and waits until the bridge applied it. */
  const run = async (op: string, args: Record<string, unknown> = {}, generation?: number) => {
    const rid = await ask(op, args, generation);
    await waitFor(`${op} applied`, () => event(rid)?.state === "applied", 180_000);
    return rid;
  };
  /**
   * The menu lists a section only from the host's next status, which the host sends when the run
   * state changes: the person pauses and resumes until the menu says what is expected.
   */
  const menuShows = async (what: string, ok: (menu: string) => boolean) => {
    for (let i = 0; ; i++) {
      ax("menu", BID, "Pause syncing");
      await waitFor("Resume syncing in the menu", () => menu().includes("Resume syncing\n"));
      ax("menu", BID, "Resume syncing");
      try {
        await waitFor(`the menu: ${what}`, () => ok(menu()), 40_000);
        return;
      } catch (e) {
        if (i >= 3) throw e;
      }
    }
  };
  const close = async () => {
    await hostP.stop();
    P.close();
  };
  return { P, principal, hostP, rootC, X, ask, run, event, shown, menuShows, close };
}

async function scenario(
  makeX: boolean,
  body: (s: Awaited<ReturnType<typeof open>>) => Promise<void>,
) {
  const s = await open(makeX);
  try {
    await body(s);
  } catch (e) {
    // What C and the app say, for the CI log.
    console.log(JSON.stringify(s.rootC.state()?.events));
    console.log(JSON.stringify(s.shown()));
    console.log(menu());
    console.log(status());
    throw e;
  } finally {
    await s.close();
  }
}

describe.skipIf(skip !== undefined)("L6 smoke, a section's lifecycle", { timeout: 900_000 }, () => {
  it("SMOKE-SECTION: a section is made and paired, the menu lists it", () =>
    scenario(true, async ({ P, principal, hostP, X, ask, event, rootC }) => {
      const S = generateObjectId();
      let last: string | null = null;
      const commitX = async (intent: Record<string, unknown>) =>
        expect(
          await hostP.commitGuarded({
            resource: X,
            intents: [intent as never],
            operationId: `x:${uuid7()}`,
            check: () => true,
          }),
        ).not.toMatchObject({ kind: "rejected" });
      await commitX({
        intent: "section.create",
        sectionId: S,
        title: "Home",
        createdBy: principal,
      });
      for (const [title, due] of [
        ["Water the plants", "2026-12-20"],
        ["Fix the shelf", "2026-12-31"],
      ] as const) {
        const task = createTask({ title, createdBy: principal, due }).task;
        await commitX({ intent: "task.create_in_section", task, parent: S, after: last });
        last = task.id;
      }
      await waitFor("P sent", async () => (await P.storage.outbound.list(X)).length === 0);
      const added = await addToRoster({ ...P.flow, resource: X, url });
      expect(["added", "present"]).toContain(added.kind);

      // The pairing of X with the bridge, approved without the human.
      const session = await createPairingSession(P.flow);
      if (session.kind !== "created") throw new Error(JSON.stringify(session));
      const pair = await ask("pair-section", { link: session.link.reveal() });
      await waitFor("request-ready", () => event(pair)?.state === "request-ready", 90_000);
      await waitFor(
        "P approved X",
        async () => {
          const r = await autoApproveSection({
            ...P.flow,
            session: session.session,
            rid: pair,
            control: rootC.serviceControl,
          });
          if (r.kind === "cancelled" || r.kind === "not-own" || r.kind === "closed")
            throw new Error(JSON.stringify(r));
          return r.kind === "approval" && r.approval.kind === "approved";
        },
        120_000,
      );
      await waitFor("pair-section applied", () => event(pair)?.state === "applied", 120_000);
      // A paired section has no binding yet: the menu lists it from its preview (the next scenario).
      expect(menu()).not.toMatch(/^LFCP Verify · Home · /m);
    }));

  it("SMOKE-PREVIEW-TURN-ON: preview, then Turn on from it", () =>
    scenario(false, async ({ run, shown, menuShows }) => {
      await run("preview");
      const kept = shown()?.preview;
      expect(kept?.id).toBeTruthy();
      await run("turn-on", { previewId: kept?.id, planHash: kept?.planHash });
      await waitFor("P sees on", () => shown()?.state === "on", 60_000);
      await menuShows("Home · Up to date", (m) => /^LFCP Verify · Home · Up to date$/m.test(m));
    }));

  it("SMOKE-TURN-OFF-ON: Turn off, then Turn on again", () =>
    scenario(false, async ({ run, shown, menuShows }) => {
      await run("turn-off", {}, shown()?.generation);
      await waitFor("P sees off", () => shown()?.state === "off", 60_000);
      // The host holds the binding `user_off` (the CLI says so); the menu's row does not show it yet.
      expect(status()).toMatch(/"LFCP Verify · Home".*holds: user_off/);
      await run("resume-binding", {}, shown()?.generation);
      await waitFor("P sees on again", () => shown()?.state === "on", 60_000);
      expect(status()).not.toMatch(/"LFCP Verify · Home".*holds: user_off/);
      await menuShows("Home · Up to date", (m) => /^LFCP Verify · Home · Up to date$/m.test(m));
    }));

  it("SMOKE-REMOVE: Remove from Reminders, the section leaves the menu", () =>
    scenario(false, async ({ run, shown, menuShows }) => {
      expect(menu()).toMatch(/^LFCP Verify · Home · /m);
      await run("remove", {}, shown()?.generation);
      await menuShows(
        "Home is gone",
        (m) => m.includes("Quit LFCP Bridge") && !/^LFCP Verify · Home · /m.test(m),
      );
    }));
});
