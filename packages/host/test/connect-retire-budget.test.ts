// A rival's removal (src/app/connect.ts #publishUninstall) connects within the bridge's budget
// (A§5.2): the SectionHost it opens gets the BaseConnect's budget.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hosts: Array<{ budget: unknown }> = [];

vi.mock("../src/lfcp/section-host.js", () => ({
  SectionHost: class {
    constructor(o: { budget: unknown }) {
      hosts.push(o);
    }
    openControl = async () => ({
      state: () => ({}),
      commit: async () => ({ kind: "acknowledged" }),
    });
    start = () => {};
    stop = async () => {};
  },
}));
vi.mock("@openlfcp/client", async (orig) => ({
  ...(await orig<typeof import("@openlfcp/client")>()),
  revocationStatus: async () => ({ kind: "pending" }),
}));

import { BaseConnect } from "../src/app/connect.js";
import { openBridgeDatabase } from "../src/db/database.js";
import type { ConnectionBudget } from "../src/lfcp/budget.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "retire-budget-"));
  hosts.length = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("BaseConnect rival removal", () => {
  it("gives the removal's SectionHost the bridge's connection budget", async () => {
    const db = openBridgeDatabase(join(dir, "bridge.sqlite"));
    const rival = {
      attempt: "a-1",
      vault: "v",
      c: "ab".repeat(32),
      root: "cd".repeat(32),
      installation: "base-rival",
      createdAt: 0,
      operation: "op",
      retiring: "https://example.invalid/c",
      lost: true,
    };
    db.prepare("INSERT INTO meta (key, value) VALUES ('connect.superseded', ?)").run(
      JSON.stringify([rival]),
    );
    const budget = {} as ConnectionBudget;
    const c = new BaseConnect({
      db,
      installations: join(dir, "installations"),
      emit: () => {},
      log: () => {},
      open: async () =>
        ({ close: () => {}, flow: {}, installation: {}, storage: {}, secrets: {} }) as never,
      sectionTickMs: 1,
      budget,
    });
    await c.tick(false);
    expect(hosts).toHaveLength(1);
    expect(hosts[0]?.budget).toBe(budget);
    db.close();
  });
});
