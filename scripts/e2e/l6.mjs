#!/usr/bin/env node
// The L6 scenario runner and the L6 report writer (T§4 items 3–4, E-054). The extension point of the
// e2e stand: later parts of E-054 add scenarios by dropping an executable scripts/e2e/scenarios/<ID>.sh
// (<ID> is an ID of scenarios-v1-auto.json required at L6) and naming the ID to `run`.
//
//   l6.mjs run <results dir> <ID>...      run the scenario script of each ID, one result file per ID
//   l6.mjs report <results dir> <report> --artifact-manifest <file> --arch <arm64|x86_64> \
//          --macos <version> --os-build <build>
//       the L6 machine report; exit 0 when the verdict is pass (every ID required at L6), 1 when the
//       report was written and the verdict is not pass, 3 when the report could not be produced
//
// A scenario script runs with E2E_* in its environment (the stand sets them) and answers with its
// exit code: 0 is `pass`, anything else `fail`; its output tail is the evidence. An ID with no script is
// `missing`, a script that could not start is `infra-error`. Only `pass` counts: there is no skip,
// no known-failing and no continue-on-error (T§4 item 4).

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { AUTO_LIST, readResults, verdict } from "../scenarios/verdict.mjs";

const here = dirname(fileURLToPath(import.meta.url));
export const SCENARIOS_DIR = join(here, "scenarios");

/** Runs the scenario `id`; the result is {id, status, evidence}, never a throw. */
export function runScenario(id, env = process.env, dir = SCENARIOS_DIR) {
  const script = join(dir, `${id}.sh`);
  if (!/^[A-Z0-9-]+$/.test(id) || !existsSync(script))
    return { id, status: "missing", evidence: "no scenario script" };
  const r = spawnSync(script, { env, encoding: "utf8", timeout: 600_000 });
  const last = (t, n) =>
    String(t ?? "")
      .trim()
      .split("\n")
      .slice(-n)
      .join("\n");
  // The script's own lines come last, after a little of the noise of the tools it ran on stderr.
  const tail = `${last(r.stderr, 3)}\n${last(r.stdout, 12)}`.trim();
  // A timeout keeps the partial output: it is the only evidence of where the script stopped.
  if (r.error)
    return {
      id,
      status: "infra-error",
      evidence: `${r.error.message}\n${tail}`.trim().slice(-800),
    };
  return { id, status: r.status === 0 ? "pass" : "fail", evidence: tail.slice(-800) };
}

/**
 * Scenarios whose evidence is NOT the manifest's build: SMOKE-UPDATE replaces the stand's app with
 * fixture-built N and N+1 (scripts/app/update-fixture.sh), because the DMG's app carries the production
 * SUFeedURL and SUPublicEDKey and cannot be updated from a local feed. The report says so per result.
 */
export const FIXTURE_BUILD_IDS = ["SMOKE-UPDATE"];

/** The L6 machine report: the verdict plus what it was taken on (the manifest, the slice, the OS). */
export function buildReport({ manifestSha256, artifactSliceId, arch, macOS, osBuild }, results) {
  const list = JSON.parse(readFileSync(AUTO_LIST, "utf8"));
  const v = verdict(list, "L6", results);
  return {
    manifestSha256,
    artifactSliceId,
    arch,
    macOS,
    osBuild,
    scenariosVersion: v.scenariosVersion,
    mode: "certification-test",
    verdict: v.verdict,
    // manifestSha256/artifactSliceId describe the DMG's build; the scenarios listed here ran on fixture builds.
    fixtureBuildScenarios: FIXTURE_BUILD_IDS,
    results: v.results.map((r) => ({
      ...r,
      evidenceBuild: FIXTURE_BUILD_IDS.includes(r.id) ? "fixture" : "manifest",
    })),
  };
}

/** manifestSha256 and the slice's shell cdhash of a signed artifact-manifest.json ({manifest, signature}). */
export async function manifestFacts(file, arch) {
  const { manifest } = JSON.parse(readFileSync(file, "utf8"));
  // The hash is of the manifest's canonical bytes: the host's own function.
  const m = await import("../../packages/host/dist/artifact/manifest.js");
  return {
    manifestSha256: m.manifestSha256(manifest),
    artifactSliceId: manifest.slices[arch].shell,
  };
}

async function main([cmd, dir, ...rest]) {
  if (cmd === "run" && dir && rest.length > 0) {
    mkdirSync(dir, { recursive: true });
    let bad = 0;
    for (const id of rest) {
      const r = runScenario(id);
      writeFileSync(join(dir, `${id}.json`), `${JSON.stringify(r)}\n`);
      console.log(`${r.status.padEnd(8)} ${id}${r.status === "pass" ? "" : `\n${r.evidence}`}`);
      if (r.status !== "pass") bad = 1;
    }
    return bad;
  }
  if (cmd === "report" && dir && rest[0]) {
    const opt = (n) => rest[rest.indexOf(`--${n}`) + 1];
    const facts = await manifestFacts(opt("artifact-manifest"), opt("arch"));
    const report = buildReport(
      { ...facts, arch: opt("arch"), macOS: opt("macos"), osBuild: opt("os-build") },
      readResults(dir),
    );
    writeFileSync(rest[0], `${JSON.stringify(report, null, 2)}\n`);
    for (const r of report.results) console.log(`${r.status.padEnd(8)} ${r.id}`);
    console.log(`${report.scenariosVersion} L6: ${report.verdict}`);
    return report.verdict === "pass" ? 0 : 1;
  }
  console.error(
    "usage: l6.mjs run <dir> <ID>... | report <dir> <report> --artifact-manifest <f> --arch <a> --macos <v> --os-build <b>",
  );
  return 2;
}

// Under `node -e`/`--eval` argv[1] is the first extra argument, so a caller that imports this file by
// passing its path (openlfcp/obsidian's native.yml does, for manifestFacts) would otherwise run the CLI.
const evaluated = process.execArgv.some((a) => /^(-e|--eval|-p|--print)(=|$)/.test(a));
if (!evaluated && process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch (e) {
    console.error(`l6: infrastructure error: ${e instanceof Error ? e.message : e}`);
    process.exit(3);
  }
}
