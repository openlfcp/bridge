#!/usr/bin/env node
// The verdict of a scenario run (T§4 item 4): every ID of scenarios-v1-auto.json required at a
// level must have reported `pass`. A missing ID, a `skipped` one, a `fail` or any other status
// fails the job; a green test run proves nothing by itself.
//
//   node scripts/scenarios/verdict.mjs --level L3 <results dir> [--report <file>]
//
// The results dir holds JSON files of one result {id, status, evidence} each (what the L3 tests
// write, packages/host/test/support/scenario.ts). Exit 0 only when the verdict is pass. The report
// is {scenariosVersion, level, verdict, results:[{id, status, evidence}]}: one row per required
// ID, with a missing one reported as `missing`.

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
export const AUTO_LIST = join(here, "../../scenarios/scenarios-v1-auto.json");
export const HUMAN_LIST = join(here, "../../scenarios/attest-v1-human.json");

/** The IDs of `list` that must pass at `level`. */
export function required(list, level) {
  return list.scenarios.filter((s) => s.levels.includes(level)).map((s) => s.id);
}

/** Why a list is not a valid scenarios-v1-auto list (empty: it is). */
export function listProblems(auto, human) {
  const problems = [];
  const seen = new Set();
  for (const s of auto.scenarios) {
    if (seen.has(s.id)) problems.push(`duplicate id ${s.id}`);
    seen.add(s.id);
    if (/^H-/.test(s.id)) problems.push(`${s.id}: a manual ID in the automatic list`);
    if (s.levels.length === 0) problems.push(`${s.id}: no level`);
  }
  const humanIds = new Set();
  for (const h of human.checks) {
    if (!/^H-\d+$/.test(h.id)) problems.push(`${h.id}: a manual ID must look like H-<n>`);
    if (humanIds.has(h.id)) problems.push(`duplicate id ${h.id}`);
    humanIds.add(h.id);
    if (seen.has(h.id)) problems.push(`${h.id} is in both lists`);
  }
  return problems;
}

/**
 * One row per required ID. Several results of one ID (one per test) count as one: it passes when
 * all of them pass; otherwise the first non-pass status is the row's. Anything but `pass`,
 * including no result at all (`missing`) and `skipped`, makes the verdict `fail`.
 */
export function verdict(list, level, results) {
  const byId = new Map();
  for (const r of results) {
    const rows = byId.get(r.id) ?? [];
    rows.push(r);
    byId.set(r.id, rows);
  }
  const rows = required(list, level).map((id) => {
    const got = byId.get(id) ?? [];
    if (got.length === 0) return { id, status: "missing", evidence: "no result reported" };
    const bad = got.find((r) => r.status !== "pass");
    if (bad !== undefined) return { id, status: bad.status, evidence: bad.evidence ?? "" };
    return { id, status: "pass", evidence: got.map((r) => r.evidence ?? "").join("; ") };
  });
  return {
    scenariosVersion: list.version,
    level,
    verdict: rows.every((r) => r.status === "pass") ? "pass" : "fail",
    results: rows,
  };
}

/** The results of every *.json file of `dir`. */
export function readResults(dir) {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
}

function main(argv) {
  const li = argv.indexOf("--level");
  const ri = argv.indexOf("--report");
  const level = li < 0 ? undefined : argv[li + 1];
  const report = ri < 0 ? undefined : argv[ri + 1];
  const dir = argv.find(
    (a, i) =>
      i > 0 && !a.startsWith("--") && argv[i - 1] !== "--level" && argv[i - 1] !== "--report",
  );
  if (level === undefined || dir === undefined) {
    console.error("usage: verdict.mjs --level <L2|L3|L6> <results dir> [--report <file>]");
    return 2;
  }
  const auto = JSON.parse(readFileSync(AUTO_LIST, "utf8"));
  const human = JSON.parse(readFileSync(HUMAN_LIST, "utf8"));
  const problems = listProblems(auto, human);
  if (problems.length > 0) {
    console.error(problems.join("\n"));
    return 1;
  }
  let results = [];
  try {
    results = readResults(dir);
  } catch {
    // No results dir: every required ID is missing.
  }
  if (required(auto, level).length === 0) {
    console.error(`no scenario is required at level ${level}`);
    return 2;
  }
  const v = verdict(auto, level, results);
  if (report !== undefined) writeFileSync(report, `${JSON.stringify(v, null, 2)}\n`);
  for (const r of v.results)
    console.log(`${r.status.padEnd(8)} ${r.id}${r.status === "pass" ? "" : `  ${r.evidence}`}`);
  console.log(`${v.scenariosVersion} ${level}: ${v.verdict}`);
  return v.verdict === "pass" ? 0 : 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(1)));
