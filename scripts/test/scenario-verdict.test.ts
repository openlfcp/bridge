// E-053.A1 and A3: the scenario lists and the verdict rule (T§4 item 4): a missing or skipped ID
// fails the job, and the manual H-IDs live only in attest-v1-human.json.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AUTO_LIST,
  HUMAN_LIST,
  type HumanList,
  listProblems,
  required,
  type ScenarioList,
  verdict,
} from "../scenarios/verdict.mjs";

const auto = JSON.parse(readFileSync(AUTO_LIST, "utf8")) as ScenarioList;
const human = JSON.parse(readFileSync(HUMAN_LIST, "utf8")) as HumanList;
const pass = (id: string) => ({ id, status: "pass", evidence: "ok" });
const l3 = required(auto, "L3");

describe("the versioned lists", () => {
  it("are valid: unique IDs, every automatic ID at a level, H-IDs only in the human list", () => {
    expect(listProblems(auto, human)).toEqual([]);
    expect(auto.version).toBe("scenarios-v1-auto/1");
    expect(human.version).toBe("attest-v1-human/1");
    expect(auto.scenarios.some((s) => s.id.startsWith("H-"))).toBe(false);
    expect(human.checks.map((h) => h.id)).toEqual([
      "H-1",
      "H-2",
      "H-3",
      "H-4",
      "H-5",
      "H-6",
      "H-7",
      "H-8",
    ]);
  });

  it("carry level L3 for every ID that carries L2 (T§2: every L2 scenario also runs at L3)", () => {
    const missing = auto.scenarios
      .filter((s) => s.levels.includes("L2") && !s.levels.includes("L3"))
      .map((s) => s.id);
    expect(missing).toEqual([]);
  });

  it("reject a manual ID in the automatic list, an overlap and a list without a level", () => {
    const bad: ScenarioList = {
      version: "x",
      scenarios: [
        { id: "H-1", levels: ["L3"] },
        { id: "A", levels: [] },
      ],
    };
    expect(listProblems(bad, { version: "y", checks: [{ id: "H-1" }] })).toEqual([
      "H-1: a manual ID in the automatic list",
      "A: no level",
      "H-1 is in both lists",
    ]);
  });

  it("require the GATE-PREVIEW at L6 and the steps at L3", () => {
    expect(required(auto, "L6")).toContain("GATE-PREVIEW");
    expect(l3).toContain("STEP-01");
  });
});

describe("the verdict", () => {
  it("is pass when every required ID passed", () => {
    const v = verdict(auto, "L3", l3.map(pass));
    expect(v.verdict).toBe("pass");
    expect(v.results.map((r) => r.id)).toEqual(l3);
  });

  it("fails on a missing ID", () => {
    const v = verdict(auto, "L3", l3.slice(1).map(pass));
    expect(v.verdict).toBe("fail");
    expect(v.results[0]).toEqual({ id: l3[0], status: "missing", evidence: "no result reported" });
  });

  it("fails on a skipped ID, a failed one, and an unknown status", () => {
    for (const status of ["skipped", "fail", "known-failing"]) {
      const v = verdict(auto, "L3", [...l3.slice(1).map(pass), { id: l3[0] as string, status }]);
      expect(v.verdict).toBe("fail");
      expect(v.results[0]?.status).toBe(status);
    }
  });

  it("counts several results of one ID as one: all must pass", () => {
    const two = [...l3.map(pass), { id: l3[0] as string, status: "fail", evidence: "second" }];
    const v = verdict(auto, "L3", two);
    expect(v.verdict).toBe("fail");
    expect(v.results[0]).toEqual({ id: l3[0], status: "fail", evidence: "second" });
  });

  it("ignores IDs not required at the level, and never asks for a manual one", () => {
    const v = verdict(auto, "L3", [...l3.map(pass), pass("H-1"), pass("GATE-PREVIEW")]);
    expect(v.verdict).toBe("pass");
    expect(v.results.map((r) => r.id)).not.toContain("GATE-PREVIEW");
  });
});

describe("verdict.mjs as the job step", () => {
  it("rejects a level that requires nothing", () => {
    const r = spawnSync(
      process.execPath,
      [join(import.meta.dirname, "../scenarios/verdict.mjs"), "--level", "L33", tmpdir()],
      { encoding: "utf8" },
    );
    expect(r.status).toBe(2);
    expect(r.stdout).not.toContain("pass");
  });

  const run = (dir: string, report: string) =>
    spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, "../scenarios/verdict.mjs"),
        "--level",
        "L3",
        dir,
        "--report",
        report,
      ],
      { encoding: "utf8" },
    );

  it("exits 1 for a missing ID and 0 for a full pass, with the report written", () => {
    const dir = mkdtempSync(join(tmpdir(), "lfcp-verdict-"));
    try {
      const report = join(dir, "report.out");
      const results = join(dir, "results");
      expect(run(join(dir, "none"), report).status).toBe(1);
      expect(JSON.parse(readFileSync(report, "utf8")).results[0].status).toBe("missing");
      spawnSync("mkdir", [results]);
      for (const [n, id] of l3.slice(1).entries())
        writeFileSync(join(results, `${n}.json`), JSON.stringify(pass(id)));
      expect(run(results, report).status).toBe(1);
      writeFileSync(join(results, "x.json"), JSON.stringify(pass(l3[0] as string)));
      expect(run(results, report).status).toBe(0);
      expect(JSON.parse(readFileSync(report, "utf8")).verdict).toBe("pass");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
