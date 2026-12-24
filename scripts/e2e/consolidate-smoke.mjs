#!/usr/bin/env node
// One consolidated L6 report over every ID of scenarios-v1-auto.json whose levels include L6
// (STEP-*, SMOKE-*, GATE-PREVIEW; E-054.4.5, E-054.5.6). The bridge stand runs most of them;
// SMOKE-SECTION, SMOKE-PREVIEW-TURN-ON, SMOKE-TURN-OFF-ON and SMOKE-REMOVE only run in the obsidian
// repository's native harness (docs/devel/testing/e2e-stand.md). Each row cites the run it was taken
// from. Nothing is invented: an ID neither run reports is `missing`.
//
//   consolidate-smoke.mjs --bridge-report <l6-report.json> --bridge-run <url> \
//       --obsidian-results <l6-results dir> --obsidian-run <url> [--obsidian-manifest <artifact-manifest.json>] [--out <file>]
//
// The obsidian results dir holds <ID>.json files ({id, status, evidence}, as native.yml uploads them).
// The Dev candidate that run installed ({manifestSha256, artifactSliceId}) comes from candidate.json in that
// dir when present, else from --obsidian-manifest: the signed artifact-manifest.json of the release run that
// native.yml's bridge_run selected (the artifact it installs), read for the bridge report's arch.
// The bridge report carries the same two fields.
// Exit 0 only when every L6 ID is `pass` and both runs used the same Dev candidate. S06-* IDs are
// not at L6 for 0.6 (owner decision, 2026-12-24); the report lists them as `deferred`, never `pass`.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { AUTO_LIST, required } from "../scenarios/verdict.mjs";
import { manifestFacts } from "./l6.mjs";

const readJson = (f) => JSON.parse(readFileSync(f, "utf8"));
const identity = (c) =>
  c && c.manifestSha256 && c.artifactSliceId ? `${c.manifestSha256}/${c.artifactSliceId}` : null;

/** The consolidated report; `obsidianRow(id)` returns a result object or undefined. */
export function consolidate({
  list,
  bridge,
  bridgeRun,
  obsidianRow,
  obsidianCandidate,
  obsidianRun,
}) {
  const ids = required(list, "L6");
  const bridgeRows = new Map(bridge.results.map((r) => [r.id, r]));
  const results = ids.map((id) => {
    const b = bridgeRows.get(id);
    if (b && b.status !== "missing")
      return { id, status: b.status, evidence: b.evidence, run: bridgeRun, source: "bridge e2e" };
    const o = obsidianRow(id);
    if (o)
      return {
        id,
        status: o.status,
        evidence: o.evidence,
        run: obsidianRun,
        source: "obsidian native harness",
      };
    return { id, status: "missing", evidence: "reported by neither run", run: null, source: null };
  });
  const bridgeCandidate = {
    manifestSha256: bridge.manifestSha256,
    artifactSliceId: bridge.artifactSliceId,
  };
  const bi = identity(bridgeCandidate);
  const oi = identity(obsidianCandidate);
  const problems = [];
  if (bi === null) problems.push("the bridge report carries no Dev candidate identity");
  if (oi === null) problems.push("the obsidian run carries no Dev candidate identity");
  if (bi !== null && oi !== null && bi !== oi)
    problems.push(`the runs used different Dev candidates: bridge ${bi}, obsidian ${oi}`);
  for (const r of results) if (r.status !== "pass") problems.push(`${r.id}: ${r.status}`);
  const deferred = list.scenarios
    .filter((s) => s.id.startsWith("S06-") && !s.levels.includes("L6"))
    .map((s) => ({
      id: s.id,
      status: "deferred",
      levels: s.levels,
      reason: "L6 deferred to the next phase (owner decision, 2026-12-24); covered at L2 and L3",
    }));
  return {
    scenariosVersion: bridge.scenariosVersion,
    macOS: bridge.macOS,
    arch: bridge.arch,
    runner: "macos-15",
    runs: { bridge: bridgeRun, obsidian: obsidianRun },
    candidates: { bridge: bridgeCandidate, obsidian: obsidianCandidate ?? null },
    verdict: problems.length === 0 ? "pass" : "fail",
    problems,
    results,
    deferredFromL6: deferred,
  };
}

async function main() {
  const { values: a } = parseArgs({
    options: {
      "bridge-report": { type: "string" },
      "bridge-run": { type: "string" },
      "obsidian-results": { type: "string" },
      "obsidian-run": { type: "string" },
      "obsidian-manifest": { type: "string" },
      out: { type: "string" },
    },
  });
  for (const k of ["bridge-report", "bridge-run", "obsidian-results", "obsidian-run"])
    if (!a[k]) throw new Error(`missing --${k}`);
  const tryJson = (f) => {
    try {
      return readJson(f);
    } catch {
      return undefined;
    }
  };
  const bridge = readJson(a["bridge-report"]);
  const obsidianCandidate =
    tryJson(join(a["obsidian-results"], "candidate.json")) ??
    (a["obsidian-manifest"] ? await manifestFacts(a["obsidian-manifest"], bridge.arch) : undefined);
  const report = consolidate({
    list: readJson(AUTO_LIST),
    bridge,
    bridgeRun: a["bridge-run"],
    obsidianRow: (id) => tryJson(join(a["obsidian-results"], `${id}.json`)),
    obsidianCandidate,
    obsidianRun: a["obsidian-run"],
  });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (a.out) writeFileSync(a.out, text);
  else process.stdout.write(text);
  for (const p of report.problems) console.error(p);
  process.exit(report.verdict === "pass" ? 0 : 1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
