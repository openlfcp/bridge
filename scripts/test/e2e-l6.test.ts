// E-054.1.A3: the L6 report the e2e stand writes validates with verdict.mjs, and a missing ID,
// a skipped one or an infra error gives a non-certified verdict.

import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildReport, runScenario } from "../e2e/l6.mjs";
import { AUTO_LIST, required, type ScenarioList } from "../scenarios/verdict.mjs";

const auto = JSON.parse(readFileSync(AUTO_LIST, "utf8")) as ScenarioList;
const l6 = required(auto, "L6");
const pass = (id: string) => ({ id, status: "pass", evidence: "ok" });
const facts = {
  manifestSha256: "a".repeat(64),
  artifactSliceId: "b".repeat(40),
  arch: "arm64",
  macOS: "15.6",
  osBuild: "24G84",
};
const tmp = mkdtempSync(join(tmpdir(), "lfcp-l6-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("l6.mjs as a module", () => {
  it("is importable by `node -e` that is given its own path, without running the CLI", () => {
    const path = join(__dirname, "../e2e/l6.mjs");
    const r = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        'const { pathToFileURL } = await import("node:url"); const m = await import(pathToFileURL(process.argv[1]).href); console.log(typeof m.manifestFacts)',
        path,
      ],
      { encoding: "utf8" },
    );
    expect(r.stderr).not.toContain("usage:");
    expect(r.stdout.trim()).toBe("function");
    expect(r.status).toBe(0);
  });

  it("still runs the CLI when executed directly: usage error and exit code 2 on bad arguments", () => {
    const path = join(__dirname, "../e2e/l6.mjs");
    const r = spawnSync(process.execPath, [path, "bogus-command"], { encoding: "utf8" });
    expect(r.stderr).toContain("usage:");
    expect(r.status).toBe(2);
  });
});

describe("the L6 report", () => {
  it("carries the machine fields and the certification-test mode", () => {
    const r = buildReport(facts, l6.map(pass));
    expect(r).toMatchObject({
      ...facts,
      mode: "certification-test",
      scenariosVersion: auto.version,
      verdict: "pass",
    });
    expect(r.results.map((x: { id: string }) => x.id)).toEqual(l6);
  });

  it("marks SMOKE-UPDATE's evidence as fixture builds and the rest as the manifest's build", () => {
    const r = buildReport(facts, l6.map(pass));
    expect(r.fixtureBuildScenarios).toEqual(["SMOKE-UPDATE"]);
    for (const x of r.results)
      expect(x.evidenceBuild).toBe(x.id === "SMOKE-UPDATE" ? "fixture" : "manifest");
  });

  it("is not certified for a missing ID, a skipped one or an infra error", () => {
    expect(buildReport(facts, [pass("GATE-PREVIEW")]).verdict).toBe("fail");
    for (const status of ["skipped", "infra-error", "known-failing"]) {
      const r = buildReport(facts, [...l6.slice(1).map(pass), { id: l6[0] as string, status }]);
      expect(r.verdict).toBe("fail");
      expect(r.results[0]?.status).toBe(status);
    }
    expect(buildReport(facts, l6.slice(1).map(pass)).results[0]?.status).toBe("missing");
  });

  it("is read by verdict.mjs --level L6 from the stand's result files", () => {
    const verdictOf = (ids: string[], status = "pass") => {
      const dir = mkdtempSync(join(tmp, "r-"));
      for (const id of ids)
        writeFileSync(join(dir, `${id}.json`), JSON.stringify({ id, status, evidence: "x" }));
      return spawnSync(
        process.execPath,
        [join(import.meta.dirname, "../scenarios/verdict.mjs"), "--level", "L6", dir],
        { encoding: "utf8" },
      );
    };
    expect(verdictOf(l6).status).toBe(0);
    expect(verdictOf(l6, "skipped").status).toBe(1);
    expect(verdictOf(["GATE-PREVIEW"]).status).toBe(1);
  });
});

describe("the scenario runner", () => {
  const script = (id: string, body: string) => {
    writeFileSync(join(tmp, `${id}.sh`), `#!/bin/sh\n${body}\n`);
    chmodSync(join(tmp, `${id}.sh`), 0o755);
  };
  it("takes pass from exit 0, fail from another code, missing from no script", () => {
    mkdirSync(tmp, { recursive: true });
    script("OK-1", "echo fine");
    script("BAD-1", "echo broken; exit 3");
    expect(runScenario("OK-1", {}, tmp)).toEqual({ id: "OK-1", status: "pass", evidence: "fine" });
    expect(runScenario("BAD-1", {}, tmp)).toMatchObject({ status: "fail", evidence: "broken" });
    expect(runScenario("NONE-1", {}, tmp).status).toBe("missing");
    writeFileSync(join(tmp, "NOEXEC-1.sh"), "x");
    expect(runScenario("NOEXEC-1", {}, tmp).status).toBe("infra-error");
  });
});
