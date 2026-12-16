// The base connection's link and callbacks (src/app/connect.ts, A§4.1); the flow itself is L2 in
// connect.live.test.ts.

import { describe, expect, it } from "vitest";
import { BaseConnect, callbackUrl, parseConnectLink } from "../src/app/connect.js";

const C = "ab".repeat(32);
const R = "CD".repeat(32);
const PAIR = "lfcp://pair/v1?i=x#secret=s3cr3t";
const url = (q: string, hash = `#link=${encodeURIComponent(PAIR)}`) =>
  `lfcp-bridge://connect?${q}${hash}`;
const ok = `attempt=a-1&vault=My%20Vault&c=${C}&root=${R}&j=jj`;

describe("parseConnectLink", () => {
  it("reads attempt, vault, C, root and the pairing link", () => {
    expect(parseConnectLink(` ${url(ok)}\n`)).toEqual({
      attempt: "a-1",
      vault: "My Vault",
      c: C,
      root: R.toLowerCase(),
      link: PAIR,
    });
  });

  it("refuses anything else", () => {
    for (const bad of [
      "not a url",
      `lfcp-bridge://other?${ok}#link=${encodeURIComponent(PAIR)}`,
      `https://connect?${ok}#link=${encodeURIComponent(PAIR)}`,
      url(ok.replace("attempt=a-1", "attempt=a%20b")),
      url(ok.replace("vault=My%20Vault", "vault=")),
      url(ok.replace(`c=${C}`, "c=abc")),
      url(ok.replace(`root=${R}`, "root=")),
      url(ok, ""),
      url(ok, "#k=x"),
      url(ok, "#link=%E0%A4%A"),
      url(ok, `#link=${encodeURIComponent("https://example.org")}`),
    ])
      expect(parseConnectLink(bad)).toBeUndefined();
  });
});

describe("callbackUrl", () => {
  it("names the vault and the attempt, or nothing for app-ready", () => {
    expect(callbackUrl("request-ready", { vault: "My Vault&x", attempt: "a-1" })).toBe(
      "obsidian://openlfcp-bridge?vault=My%20Vault%26x&attempt=a-1&event=request-ready",
    );
    expect(callbackUrl("app-ready")).toBe("obsidian://openlfcp-bridge?event=app-ready");
    // already_connected{c} (A§4.1): the C of the active base.
    expect(callbackUrl("already-connected", { vault: "V", attempt: "a-2" }, C)).toBe(
      `obsidian://openlfcp-bridge?vault=V&attempt=a-2&c=${C}&event=already-connected`,
    );
  });
});

describe("BaseConnect.quiesce", () => {
  it("never starts a job queued after it", async () => {
    const touched: string[] = [];
    const db = {
      prepare: () => {
        touched.push("db");
        throw new Error("db touched");
      },
    } as never;
    const c = new BaseConnect({
      db,
      installations: "/nonexistent",
      emit: () => {},
      log: () => {},
    });
    c.quiesce();
    await expect(c.open("lfcp-bridge://connect?bad")).resolves.toBe("failed");
    await expect(c.tick(true)).resolves.toBeUndefined();
    expect(touched).toEqual([]);
  });
});
