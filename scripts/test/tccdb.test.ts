// E-065.A2: scripts/lib/tccdb.sh finds the user TCC.db the same way for every script: the old path
// below macOS 27, the active ProtectedSystem database from 27 (the one tccd holds open when several).

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const LIB = resolve(__dirname, "../lib/tccdb.sh");
const tmp = mkdtempSync(join(tmpdir(), "tccdb-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const rel = "Data/Library/Application Support/com.apple.TCC/TCC.db";
function layout(name: string, uuids: string[]): string {
  const root = join(tmp, name);
  for (const u of uuids) {
    mkdirSync(join(root, u, "Data/Library/Application Support/com.apple.TCC"), { recursive: true });
    writeFileSync(join(root, u, rel), "");
  }
  return root;
}
function run(script: string, env: Record<string, string>) {
  return spawnSync("bash", ["-c", `. "${LIB}"; ${script}`], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: "/home/u", LFCP_TCC_SUDO: "", ...env },
  });
}

describe("lfcp_user_tccdb", () => {
  it("macOS 26: the path under ~/Library, whatever is in ProtectedSystem", () => {
    const root = layout("m26", ["A"]);
    const r = run("lfcp_user_tccdb", { LFCP_TCC_MACOS_MAJOR: "26", LFCP_TCC_PROTECTED_ROOT: root });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("/home/u/Library/Application Support/com.apple.TCC/TCC.db");
  });

  it("macOS 15 from sw_vers-style versions: major is the part before the first dot", () => {
    const r = run("lfcp_user_tccdb", { LFCP_TCC_MACOS_MAJOR: "15.8.3" });
    expect(r.stdout.trim()).toBe("/home/u/Library/Application Support/com.apple.TCC/TCC.db");
  });

  it("macOS 27, one database: that one", () => {
    const root = layout("m27-one", ["AAAA-1"]);
    const r = run("lfcp_user_tccdb", {
      LFCP_TCC_MACOS_MAJOR: "27.3",
      LFCP_TCC_PROTECTED_ROOT: root,
    });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(join(root, "AAAA-1", rel));
  });

  it("macOS 27, several: the one tccd holds open", () => {
    const root = layout("m27-many", ["A", "B", "C"]);
    const r = run("lfcp_user_tccdb", {
      LFCP_TCC_MACOS_MAJOR: "27",
      LFCP_TCC_PROTECTED_ROOT: root,
      LFCP_TCC_OPEN_FILES: `/etc/hosts\n${join(root, "B", rel)}\n`,
    });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(join(root, "B", rel));
  });

  it("macOS 27, several and none open: an error, no guess", () => {
    const root = layout("m27-none-open", ["A", "B"]);
    const r = run("lfcp_user_tccdb", {
      LFCP_TCC_MACOS_MAJOR: "27",
      LFCP_TCC_PROTECTED_ROOT: root,
      LFCP_TCC_OPEN_FILES: "/etc/hosts",
    });
    expect(r.status).not.toBe(0);
    expect(r.stdout.trim()).toBe("");
    expect(r.stderr).toContain("holds none");
  });

  it("macOS 27, two open paths: an error, no guess; one path listed twice is fine", () => {
    const root = layout("m27-two-open", ["A", "B"]);
    const env = { LFCP_TCC_MACOS_MAJOR: "27", LFCP_TCC_PROTECTED_ROOT: root };
    const two = run("lfcp_user_tccdb", {
      ...env,
      LFCP_TCC_OPEN_FILES: `${join(root, "B", rel)}\n${join(root, "A", rel)}\n`,
    });
    expect(two.status).not.toBe(0);
    expect(two.stdout.trim()).toBe("");
    expect(two.stderr).toContain("different user TCC.db");
    const dup = run("lfcp_user_tccdb", {
      ...env,
      LFCP_TCC_OPEN_FILES: `${join(root, "B", rel)}\n${join(root, "B", rel)}\n`,
    });
    expect(dup.status).toBe(0);
    expect(dup.stdout.trim()).toBe(join(root, "B", rel));
  });

  it("macOS 27, no database: an error", () => {
    const root = layout("m27-empty", []);
    const r = run("lfcp_user_tccdb", { LFCP_TCC_MACOS_MAJOR: "27", LFCP_TCC_PROTECTED_ROOT: root });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("no user TCC.db");
  });
});

describe("lfcp_tcc_sudo", () => {
  it("no sudo below 27; sudo (the configured prefix) from 27", () => {
    expect(
      run("lfcp_tcc_sudo", { LFCP_TCC_MACOS_MAJOR: "26", LFCP_TCC_SUDO: "sudo" }).stdout.trim(),
    ).toBe("");
    expect(
      run("lfcp_tcc_sudo", { LFCP_TCC_MACOS_MAJOR: "27", LFCP_TCC_SUDO: "sudo" }).stdout.trim(),
    ).toBe("sudo");
  });
});
