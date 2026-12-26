// E-054.5.6: the consolidated L6 report covers every ID the list requires at L6, merges the two
// runs, and fails on a missing or non-pass ID or on different Dev candidates. S06-* are deferred.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { canonicalJson } from "../../packages/host/src/artifact/manifest.js";
import { consolidate } from "../e2e/consolidate-smoke.mjs";
import { AUTO_LIST, required, type ScenarioList } from "../scenarios/verdict.mjs";

const list = JSON.parse(readFileSync(AUTO_LIST, "utf8")) as ScenarioList;
const l6 = required(list, "L6");
const native = ["SMOKE-SECTION", "SMOKE-PREVIEW-TURN-ON", "SMOKE-TURN-OFF-ON", "SMOKE-REMOVE"];
const cand = { manifestSha256: "a".repeat(64), artifactSliceId: "b".repeat(40) };
const ok = (id: string) => ({ id, status: "pass", evidence: "ok" });

function run(opts: { drop?: string; status?: Record<string, string>; obsCand?: typeof cand }) {
  const bridgeRows = l6
    .filter((id) => !native.includes(id) && id !== opts.drop)
    .map((id) => ({ ...ok(id), status: opts.status?.[id] ?? "pass" }));
  const obs = new Map(
    native
      .filter((id) => id !== opts.drop)
      .map((id) => [id, { ...ok(id), status: opts.status?.[id] ?? "pass" }]),
  );
  return consolidate({
    list,
    bridge: { scenariosVersion: list.version, results: bridgeRows, ...cand },
    bridgeRun: "https://example.test/bridge/1",
    obsidianRow: (id) => obs.get(id),
    obsidianCandidate: opts.obsCand ?? cand,
    obsidianRun: "https://example.test/obsidian/2",
  });
}

describe("consolidate", () => {
  it("selects every L6 ID by level: STEP, SMOKE and GATE-PREVIEW", () => {
    const r = run({});
    expect(r.results.map((x) => x.id)).toEqual(l6);
    expect(l6).toContain("GATE-PREVIEW");
    expect(l6.some((id) => id.startsWith("STEP-"))).toBe(true);
    expect(l6.some((id) => id.startsWith("SMOKE-"))).toBe(true);
  });

  it("passes when all pass on one candidate, citing each run", () => {
    const r = run({});
    expect(r.verdict).toBe("pass");
    expect(r.problems).toEqual([]);
    expect(r.results.find((x) => x.id === "SMOKE-REMOVE")?.run).toBe(
      "https://example.test/obsidian/2",
    );
    expect(r.results.find((x) => x.id === "GATE-PREVIEW")?.run).toBe(
      "https://example.test/bridge/1",
    );
  });

  it("fails on a missing ID, from either run", () => {
    for (const drop of ["STEP-01", "SMOKE-REMOVE"]) {
      const r = run({ drop });
      expect(r.verdict).toBe("fail");
      expect(r.results.find((x) => x.id === drop)?.status).toBe("missing");
    }
  });

  it("fails on known-failing, skipped and fail", () => {
    for (const status of ["known-failing", "skipped", "fail"]) {
      const r = run({ status: { "STEP-04": status } });
      expect(r.verdict).toBe("fail");
      expect(r.problems).toContain(`STEP-04: ${status}`);
    }
  });

  it("fails when the two runs used different Dev candidates", () => {
    const r = run({ obsCand: { ...cand, manifestSha256: "c".repeat(64) } });
    expect(r.verdict).toBe("fail");
    expect(r.problems[0]).toMatch(/different Dev candidates/);
  });

  it("fails when a run carries no candidate identity", () => {
    expect(run({ obsCand: {} as typeof cand }).verdict).toBe("fail");
  });

  it("lists the S06 IDs as deferred from L6, never as pass", () => {
    const r = run({});
    const s06 = list.scenarios.filter((s) => s.id.startsWith("S06-")).map((s) => s.id);
    expect(r.deferredFromL6.map((d) => d.id)).toEqual(s06);
    expect(s06.length).toBe(13);
    for (const d of r.deferredFromL6) expect(d.status).toBe("deferred");
    expect(r.results.some((x) => x.id.startsWith("S06-"))).toBe(false);
  });
});

describe("consolidate-smoke.mjs", () => {
  const tmp = mkdtempSync(join(tmpdir(), "lfcp-cons-"));
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));
  const arch = "arm64";
  const manifestOf = (shell: string) => ({ manifest: { slices: { [arch]: { shell } } } });
  const sha = (shell: string) =>
    createHash("sha256")
      .update(canonicalJson(manifestOf(shell).manifest))
      .digest("hex");
  const slice = "b".repeat(40);

  // native.yml uploads only <ID>.json per scenario: no candidate.json.
  const obsDir = join(tmp, "obs");
  mkdirSync(obsDir);
  for (const id of native) writeFileSync(join(obsDir, `${id}.json`), JSON.stringify(ok(id)));
  const rep = join(tmp, "l6-report.json");
  const bridge = (drop?: string) => ({
    scenariosVersion: list.version,
    arch,
    manifestSha256: sha(slice),
    artifactSliceId: slice,
    results: l6.filter((id) => !native.includes(id) && id !== drop).map(ok),
  });
  const go = (manifest?: string) => {
    const args = [
      join(import.meta.dirname, "../e2e/consolidate-smoke.mjs"),
      "--bridge-report",
      rep,
      "--bridge-run",
      "u1",
      "--obsidian-results",
      obsDir,
      "--obsidian-run",
      "u2",
      "--out",
      join(tmp, "out.json"),
    ];
    if (manifest) args.push("--obsidian-manifest", manifest);
    return spawnSync(process.execPath, args, { encoding: "utf8" });
  };
  const manifestFile = (shell: string) => {
    const f = join(tmp, `manifest-${shell.slice(0, 4)}.json`);
    writeFileSync(f, JSON.stringify(manifestOf(shell)));
    return f;
  };

  it("derives the obsidian candidate from the release manifest: 0 on all pass, 1 on a missing ID", () => {
    writeFileSync(rep, JSON.stringify(bridge()));
    expect(go(manifestFile(slice)).status).toBe(0);
    const out = JSON.parse(readFileSync(join(tmp, "out.json"), "utf8"));
    expect(out.candidates.obsidian).toEqual({ manifestSha256: sha(slice), artifactSliceId: slice });
    writeFileSync(rep, JSON.stringify(bridge("STEP-01")));
    expect(go(manifestFile(slice)).status).toBe(1);
  });

  it("fails when the manifest names another candidate or no manifest is given", () => {
    writeFileSync(rep, JSON.stringify(bridge()));
    const other = go(manifestFile("c".repeat(40)));
    expect(other.status).toBe(1);
    expect(other.stderr).toMatch(/different Dev candidates/);
    const none = go();
    expect(none.status).toBe(1);
    expect(none.stderr).toMatch(/no Dev candidate identity/);
  });
});
