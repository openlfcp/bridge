// L6 (E-054.2, T§4 step 3): the support smoke scenarios against the installed, unmodified app,
// with a test LFCP client (the root P, a node installation) in place of Obsidian and the Accessibility
// driver (scripts/app/ax/main.swift, E2E_AX) as the person at the menu bar. The stand
// (scripts/e2e/stand.sh) runs one test per scenario ID; each is skipped without E2E_AX.
//   SMOKE-CONNECT          the connection link is pasted from the menu, the code is read from the
//                          window, P confirms it, the window says "Connected."
//   SMOKE-QUESTION-ANSWER  X is paired, previewed and turned on by P; a person adds 11 reminders to
//                          its list (> 10 an hour: the import guard), the card's [Add them] is
//                          pressed in the menu and the question is resolved in C.
// P's installation, C and the server outlive the process (E2E_WORK/plugin, the stand's server).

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
import { person } from "./support/eventkit.js";
import { waitFor } from "./support/server.js";
import { connectHost, hostC, iso, type Line } from "./support/test-host.js";

const skip = process.env.E2E_AX === undefined ? "not the L6 stand (E2E_AX is not set)" : undefined;
const url = process.env.E2E_SERVER_URL as string;
const plugin = join(process.env.E2E_WORK ?? "", "plugin");
const BID = "org.openlfcp.bridge";
const ax = (...a: string[]) =>
  execFileSync(process.env.E2E_AX as string, a, { encoding: "utf8", timeout: 90_000 });
let n = Date.now() % 1e12;
const uuid7 = () => `0196f2a0-0000-7000-8000-${String(++n).padStart(12, "0")}`;

/** The code window's text up to the prefix (the driver polls 20 s a call). */
async function windowText(prefix: string, tries = 6): Promise<string> {
  for (let i = 1; ; i++) {
    try {
      return ax("text", BID, "code-text", prefix).trim();
    } catch (e) {
      if (i >= tries) throw e;
    }
  }
}

describe.skipIf(skip !== undefined)("L6 smoke, the installed app", { timeout: 900_000 }, () => {
  it("SMOKE-CONNECT: paste the link, read the code, P confirms, Connected.", async () => {
    const P = await openNodeInstallation(join(plugin, "root"));
    const lines: Line[] = [];
    // The shell's side of `openURL`: the link on the clipboard, then «Paste connection link…».
    const h = {
      lines,
      send: (cmd: { url: string }) => {
        execFileSync("pbcopy", { input: cmd.url });
        ax("menu", BID, "Paste connection link…");
        void windowText("Your code: ").then((t) => {
          const code = /^Your code: (.+?)\. Confirm/.exec(t)?.[1];
          lines.push({ type: "pairing", state: "code", ...(code === undefined ? {} : { code }) });
        });
      },
    };
    const { C, hostP } = await connectHost({
      h: h as unknown as Parameters<typeof connectHost>[0]["h"],
      P,
      url,
    });
    try {
      await windowText("Connected.");
      writeFileSync(join(plugin, "c.txt"), toHex(C));
    } finally {
      await hostP.stop();
      P.close();
    }
  });

  it("SMOKE-QUESTION-ANSWER: a question card answered from the menu", async () => {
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
    let menu = "";
    hostP.start();
    try {
      await waitFor("P has C", () => rootC.state() !== undefined);
      // The cert.state the installed bridge published after `certification-test on`, per runner.
      await waitFor("C.service.cert", () => rootC.state()?.service?.cert !== undefined);
      const published = JSON.stringify(rootC.state()?.service?.cert);
      console.log(
        `PUBLISHED-CERT ${process.env.E2E_RUNNER ?? ""} macOS ${process.env.E2E_MACOS ?? ""}: ${published}`,
      );
      // X, a section "Work" with two Tasks the default filter includes (unassigned, due).
      const { C: X } = await hostC(P, url, SECTIONS_PROFILE_ID);
      await hostP.open(X);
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
      const createdBy = principal;
      await commitX({ intent: "section.create", sectionId: S, title: "Work", createdBy });
      for (const [title, due] of [
        ["Call the plumber", "2026-12-20"],
        ["Pay the rent", "2026-12-31"],
      ] as const) {
        const task = createTask({ title, createdBy, due }).task;
        await commitX({ intent: "task.create_in_section", task, parent: S, after: last });
        last = task.id;
      }
      await waitFor("P sent", async () => (await P.storage.outbound.list(X)).length === 0);
      // I lists X next to C: the bridge reaches X through it.
      const added = await addToRoster({ ...P.flow, resource: X, url });
      expect(["added", "present"]).toContain(added.kind);

      const ask = async (op: string, args: Record<string, unknown> = {}) => {
        const rid = uuid7();
        const intent: ServiceControlIntent = {
          intent: "request.create",
          rid,
          request: {
            op,
            binding: toBase64url(X),
            args,
            client: { app: "0.6.0", protocol: 1 },
            at: iso(),
          },
        };
        expect(await rootC.commit([intent], `l6:${uuid7()}`)).not.toMatchObject({
          kind: "rejected",
        });
        return rid;
      };
      const event = (rid: string) => rootC.state()?.events[rid];
      const shown = () =>
        rootC.state()?.bindings[toBase64url(X)] as
          | { state?: string; preview?: { id?: string; planHash?: string } }
          | undefined;

      // P toggles X on: the pairing of X with the bridge, approved without the human.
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
      // Preview, then Turn on from it (certification test mode: a verification binding).
      const preview = await ask("preview");
      await waitFor("preview applied", () => event(preview)?.state === "applied", 120_000);
      const kept = shown()?.preview;
      const turnOn = await ask("turn-on", { previewId: kept?.id, planHash: kept?.planHash });
      await waitFor("turn-on applied", () => event(turnOn)?.state === "applied", 180_000);
      await waitFor("P sees on", () => shown()?.state === "on", 60_000);

      // A person adds 11 reminders to the section's list: more than the import limit.
      const lists = ((await person("lists")).lists ?? []) as { id: string; title: string }[];
      const list = lists.find((l) => l.title.includes("Work")) ?? lists[0];
      if (list === undefined) throw new Error("no verification list for the section");
      for (let i = 1; i <= 11; i++) await person("create", list.id, `Human ${i}`);

      // The menu lists a section only from the host's next status, which the host sends when the
      // run state changes (not when a binding is added): the person pauses and resumes to see it.
      await waitFor(
        "the question in C",
        () => Object.keys(rootC.state()?.questions ?? {}).length > 0,
        240_000,
      );
      ax("menu", BID, "Pause syncing");
      await waitFor("Resume syncing in the menu", () => {
        try {
          return ax("menu", BID).includes("Resume syncing\n");
        } catch {
          return false;
        }
      });
      ax("menu", BID, "Resume syncing");

      // The card is in the menu; [Add them] answers it.
      await waitFor(
        "the import card in the menu",
        () => {
          try {
            menu = ax("menu", BID);
          } catch {
            return false; // the menu was not ready; asked again
          }
          return /\d+ new reminders in .*Add them to/.test(menu) && menu.includes("Add them\n");
        },
        240_000,
      );
      console.log(menu);
      ax("menu", BID, "Add them");
      await waitFor(
        "the question resolved in C",
        () => Object.values(rootC.state()?.questions ?? {}).some((q) => q.resolved !== undefined),
        120_000,
      );
      expect(ax("menu", BID)).not.toContain("Add them\n");
    } catch (e) {
      // What C and the app say, for the CI log.
      const cli = process.env.E2E_CLI as string;
      console.log(JSON.stringify(rootC.state()?.events));
      console.log(JSON.stringify(rootC.state()?.questions));
      console.log(menu);
      console.log(execFileSync(cli, ["status"], { encoding: "utf8" }));
      throw e;
    } finally {
      await hostP.stop();
      P.close();
    }
  });
});
