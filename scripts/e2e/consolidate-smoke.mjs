#!/usr/bin/env node
// One consolidated L6 report over every SMOKE-* ID of scenarios-v1-auto.json (E-054.4.5).
// The bridge stand runs 13 of them; SMOKE-SECTION, SMOKE-PREVIEW-TURN-ON, SMOKE-TURN-OFF-ON and
// SMOKE-REMOVE only run in the obsidian repository's native harness (docs/devel/testing/e2e-stand.md).
// Each row cites the run it was taken from. Nothing is invented: an ID neither run reports is `missing`.
//
//   consolidate-smoke.mjs --bridge-report <l6-report.json> --bridge-run <url> \
//       --obsidian-results <l6-results dir> --obsidian-run <url> [--out <file>]
//
// Exit 0 only when every SMOKE-* ID is `pass`.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { AUTO_LIST } from "../scenarios/verdict.mjs";

const { values: a } = parseArgs({
  options: {
    "bridge-report": { type: "string" },
    "bridge-run": { type: "string" },
    "obsidian-results": { type: "string" },
    "obsidian-run": { type: "string" },
    out: { type: "string" },
  },
});
for (const k of ["bridge-report", "bridge-run", "obsidian-results", "obsidian-run"])
  if (!a[k]) throw new Error(`missing --${k}`);

const ids = JSON.parse(readFileSync(AUTO_LIST, "utf8"))
  .scenarios.map((s) => s.id)
  .filter((id) => id.startsWith("SMOKE-"));
const bridge = JSON.parse(readFileSync(a["bridge-report"], "utf8"));
const bridgeRows = new Map(bridge.results.map((r) => [r.id, r]));

const results = ids.map((id) => {
  const b = bridgeRows.get(id);
  if (b && b.status !== "missing")
    return {
      id,
      status: b.status,
      evidence: b.evidence,
      run: a["bridge-run"],
      source: "bridge e2e",
    };
  try {
    const o = JSON.parse(readFileSync(join(a["obsidian-results"], `${id}.json`), "utf8"));
    return {
      id,
      status: o.status,
      evidence: o.evidence,
      run: a["obsidian-run"],
      source: "obsidian native harness",
    };
  } catch {
    return { id, status: "missing", evidence: "reported by neither run", run: null, source: null };
  }
});
const report = {
  scenariosVersion: bridge.scenariosVersion,
  macOS: bridge.macOS,
  arch: bridge.arch,
  runner: "macos-15",
  runs: { bridge: a["bridge-run"], obsidian: a["obsidian-run"] },
  verdict: results.every((r) => r.status === "pass") ? "pass" : "fail",
  results,
};
const text = `${JSON.stringify(report, null, 2)}\n`;
if (a.out) writeFileSync(a.out, text);
else process.stdout.write(text);
process.exit(report.verdict === "pass" ? 0 : 1);
