#!/usr/bin/env node
// The certification workflow's tools (A§9.2, A§9.3a, E-055): from the machine reports of the L6 runs
// to a signed public certification manifest, the lists the download and status pages are generated
// from, and the watch over the runner images. Run `pnpm build` first (the manifest format is the host's).
//
//   certify.mjs assemble --bridge-report <l6-report.json> --out <report> [--obsidian-results <dir>]
//       the certification report of one (slice, arch, macOS): the bridge stand's rows, plus the obsidian
//       native harness's rows for the IDs the stand does not run. `certified` is true only when every
//       ID the arch requires is `pass`. Exit 0 when certified, 1 when not, 3 on an infrastructure error.
//   certify.mjs ids <arm64|x86_64>
//       the IDs the bridge stand runs for that arch, in order (GATE-PREVIEW is the stand's own first
//       step, SMOKE-UPDATE replaces the installed app and goes last): the required IDs with a script.
//   certify.mjs gate <report> [--tolerant]
//       the stand job's colour: exit 0 when the report certifies; with --tolerant (push, nightly) also when only
//       the four native-harness IDs are `missing`. Anything else, and an absent report, exits 1.
//   certify.mjs publish --report <report>=<url> ... --key <private.pem> --out <file> [--previous <file> --public-key <b64>]
//       the next public manifest (`seq + 1`) with one `certified` entry per report. Refuses (exit 1, nothing
//       written) when any report is not certified or its fields are incomplete.
//   certify.mjs pages <certification.json> --public-key <b64> [--manifest-sha256 <hex>] --out <file>
//       the list of versions for the download page and the status page, from the verified manifest.
//   certify.mjs watch <certification.json> --public-key <b64> --manifest-sha256 <hex> --slice <cdhash> --arch <arch> --macos <version>
//       whether the runner image's macOS is covered by the manifest (the nightly run's image watch).
//       Exit 0 covered, 1 not (a new minor on the image: the 3-working-day clock of A§9.3a starts).

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { AUTO_LIST, required, verdict } from "../scenarios/verdict.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const cert = await import(join(here, "../../packages/host/dist/artifact/certification.js"));

/** The Intel run's level and version (T§4 item 5): the bridge scenarios with the test LFCP client. */
export const INTEL = { level: "L6-intel", version: "v1-intel" };
const FIELDS = ["manifestSha256", "artifactSliceId", "arch", "macOS", "osBuild"];

/** The level and the scenariosVersion a report of `arch` is judged by. */
export function scope(arch, list) {
  return arch === "x86_64"
    ? { level: INTEL.level, version: INTEL.version }
    : { level: "L6", version: list.version };
}

/** The facts a native run's metadata must repeat for its rows to count toward a report (A§9.2 key + scenarios version). */
const NATIVE_KEY = ["manifestSha256", "artifactSliceId", "arch", "macOS", "osBuild", "mode"];

/** Why the native run described by `meta` (its candidate.json) is not the run of `bridge`'s key (empty: it is). */
export function nativeMismatch(meta, bridge, version) {
  const want = {
    ...Object.fromEntries(NATIVE_KEY.map((k) => [k, bridge[k]])),
    scenariosVersion: version,
  };
  const bad = Object.entries(want)
    .filter(([k, v]) => meta?.[k] !== v)
    .map(([k, v]) => `${k} ${meta?.[k] ?? "absent"}, expected ${v}`);
  return bad.length === 0 ? "" : `native run is not this candidate's: ${bad.join("; ")}`;
}

/**
 * The certification report: the facts, the rows of every ID `arch` requires, and `certified`. An ID both
 * runs report is judged by both (the verdict rule: every contributing row must pass), so a passing bridge
 * row never hides a failed native one. The native rows count only when `obsidianMeta` (the native run's
 * metadata) repeats this report's key and scenarios version; otherwise they are `fail`.
 */
export function assemble({ list, bridge, obsidianRow = () => undefined, obsidianMeta }) {
  const { level, version } = scope(bridge.arch, list);
  const byId = new Map(bridge.results.map((r) => [r.id, r]));
  const mismatch = nativeMismatch(obsidianMeta, bridge, version);
  const results = required(list, level).flatMap((id) => {
    const b = byId.get(id);
    const o = obsidianRow(id);
    const rows = [];
    if (b && b.status !== "missing") rows.push(b);
    if (o) rows.push(mismatch ? { id, status: "fail", evidence: mismatch } : o);
    if (rows.length === 0) return [{ id, status: "missing", evidence: "reported by neither run" }];
    return rows.map((r) => ({ id, status: r.status, evidence: String(r.evidence ?? "") }));
  });
  const v = verdict({ version, scenarios: list.scenarios }, level, results);
  const report = {
    manifestSha256: bridge.manifestSha256,
    artifactSliceId: bridge.artifactSliceId,
    arch: bridge.arch,
    macOS: bridge.macOS,
    osBuild: bridge.osBuild,
    scenariosVersion: version,
    mode: bridge.mode,
    results: v.results,
  };
  return { ...report, certified: reportProblems(report, list).length === 0 };
}

/**
 * Why a report is not a certification (empty: it is). The verdict is recomputed from the rows and
 * `certified` in the file is never trusted: a skipped, known-failing or absent ID, or a report that
 * lacks a fact of the key, certifies nothing (A§9.2).
 */
export function reportProblems(report, list) {
  const problems = [];
  for (const f of FIELDS)
    if (typeof report?.[f] !== "string" || report[f] === "") problems.push(`no ${f}`);
  if (report?.mode !== "certification-test")
    problems.push(`mode is ${report?.mode}, not certification-test`);
  if (!["arm64", "x86_64"].includes(report?.arch)) return [...problems, `arch ${report?.arch}`];
  const { level, version } = scope(report.arch, list);
  if (report.scenariosVersion !== version)
    problems.push(`scenariosVersion ${report.scenariosVersion}, expected ${version}`);
  const v = verdict({ version, scenarios: list.scenarios }, level, report.results ?? []);
  for (const r of v.results) if (r.status !== "pass") problems.push(`${r.id}: ${r.status}`);
  return problems;
}

/** The IDs only the obsidian native harness runs: the bridge stand reports them `missing` (T§4 item 4). */
export const NATIVE_IDS = [
  "SMOKE-SECTION",
  "SMOKE-PREVIEW-TURN-ON",
  "SMOKE-TURN-OFF-ON",
  "SMOKE-REMOVE",
];

/**
 * Why the stand job is red (empty: green). Strict (workflow_dispatch): red unless the report certifies.
 * Tolerant (push and the nightly run, which never have the native harness's rows): the same, except that
 * exactly the NATIVE_IDS may be `missing`. Any other non-pass row, a fail, a skipped or known-failing ID,
 * an infrastructure error or an absent report stays red. This only decides the job's colour: `certified`,
 * `assemble` and `publish` are not weakened, and such a report still says `certified: false`.
 */
export function gateProblems(report, list, { tolerant = false } = {}) {
  if (!report) return ["no certification report"];
  const problems = reportProblems(report, list);
  if (!tolerant) return problems;
  const allowed = new Set(NATIVE_IDS.map((id) => `${id}: missing`));
  return problems.filter((p) => !allowed.has(p));
}

/** The next manifest: `seq + 1`, one `certified` entry per report; throws, adding nothing, on a bad report. */
export function nextManifest({ previous, reports, list }) {
  const bad = reports.flatMap(({ report }) =>
    reportProblems(report, list).map((p) => `${report?.arch ?? "?"} ${report?.macOS ?? "?"}: ${p}`),
  );
  if (bad.length > 0) throw new Error(`not certified:\n${bad.join("\n")}`);
  const entries = [...(previous?.entries ?? [])];
  for (const { report: r, url } of reports) {
    const macos = r.macOS.split(".").slice(0, 2).join(".");
    const i = entries.findIndex(
      (e) =>
        e.manifestSha256 === r.manifestSha256 &&
        e.artifactSliceId === r.artifactSliceId &&
        e.arch === r.arch &&
        e.macos === macos,
    );
    const osBuilds = [...new Set([...(i < 0 ? [] : entries[i].osBuilds), r.osBuild])].sort();
    const entry = {
      manifestSha256: r.manifestSha256,
      artifactSliceId: r.artifactSliceId,
      arch: r.arch,
      macos,
      osBuilds,
      status: "certified",
      scenariosVersion: r.scenariosVersion,
      report: url,
    };
    if (i < 0) entries.push(entry);
    else entries[i] = entry;
  }
  return { format: cert.CERTIFICATION_MANIFEST_FORMAT, seq: (previous?.seq ?? 0) + 1, entries };
}

/**
 * The page lists (A§9.3a): for one artifact, per macOS major the architectures with a certified record
 * (what the download page claims) and the withdrawn records (the status page).
 */
export function pages(manifest, manifestSha256) {
  const mine = manifest.entries.filter((e) => e.manifestSha256 === manifestSha256);
  const major = (e) => Number(e.macos.split(".")[0]);
  const certified = [...new Set(mine.filter((e) => e.status === "certified").map(major))].sort(
    (a, b) => a - b,
  );
  return {
    manifestSha256,
    seq: manifest.seq,
    download: certified.map((m) => ({
      macos: m,
      archs: [
        ...new Set(
          mine.filter((e) => e.status === "certified" && major(e) === m).map((e) => e.arch),
        ),
      ].sort(),
    })),
    status: mine
      .map((e) => ({
        macos: e.macos,
        arch: e.arch,
        status: e.status,
        osBuilds: e.osBuilds,
        scenariosVersion: e.scenariosVersion,
        report: e.report,
      }))
      .sort(
        (a, b) =>
          a.macos.localeCompare(b.macos, "en", { numeric: true }) || a.arch.localeCompare(b.arch),
      ),
  };
}

/**
 * The IDs the stand runs for `arch`, in the order of e2e.yml's SCENARIOS (the order matters: several
 * scenarios stop or crash the app, SMOKE-UPDATE replaces it and goes last): the IDs required at the
 * arch's level that have a script. An ID e2e.yml does not name is added before SMOKE-UPDATE.
 */
export function standIds(arch, list, order, dir = join(here, "../e2e/scenarios")) {
  const want = required(list, scope(arch, list).level).filter(
    (id) => id !== "GATE-PREVIEW" && existsSync(join(dir, `${id}.sh`)),
  );
  const ordered = order.filter((id) => want.includes(id));
  const rest = want.filter((id) => !order.includes(id));
  const ids = [...ordered, ...rest];
  return [
    ...ids.filter((id) => id !== "SMOKE-UPDATE"),
    ...ids.filter((id) => id === "SMOKE-UPDATE"),
  ];
}

/** The SCENARIOS of a workflow file's env, as a list. */
export function orderOf(workflowText) {
  return /^\s*SCENARIOS:\s*"([^"]*)"/m.exec(workflowText)?.[1].split(/\s+/).filter(Boolean) ?? [];
}

const readJson = (f) => JSON.parse(readFileSync(f, "utf8"));
const loadVerified = (file, key) => cert.parseCertification(readFileSync(file, "utf8"), [key]);

async function main(argv) {
  const [cmd, ...rest] = argv;
  const { values: a, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      "bridge-report": { type: "string" },
      "obsidian-results": { type: "string" },
      report: { type: "string", multiple: true },
      key: { type: "string" },
      previous: { type: "string" },
      "public-key": { type: "string" },
      "manifest-sha256": { type: "string" },
      slice: { type: "string" },
      arch: { type: "string" },
      macos: { type: "string" },
      out: { type: "string" },
      tolerant: { type: "boolean" },
    },
  });
  const list = readJson(AUTO_LIST);
  if (cmd === "ids") {
    const order = orderOf(readFileSync(join(here, "../../.github/workflows/e2e.yml"), "utf8"));
    console.log(standIds(positionals[0], list, order).join(" "));
    return 0;
  }
  if (cmd === "assemble") {
    const dir = a["obsidian-results"];
    const obsidianRow = (id) => {
      try {
        return dir ? readJson(join(dir, `${id}.json`)) : undefined;
      } catch {
        return undefined;
      }
    };
    let obsidianMeta;
    try {
      obsidianMeta = dir ? readJson(join(dir, "candidate.json")) : undefined;
    } catch {
      obsidianMeta = undefined;
    }
    const r = assemble({ list, bridge: readJson(a["bridge-report"]), obsidianRow, obsidianMeta });
    writeFileSync(a.out, `${JSON.stringify(r, null, 2)}\n`);
    for (const x of r.results) console.log(`${x.status.padEnd(8)} ${x.id}`);
    console.log(
      `${r.scenariosVersion} ${r.arch} ${r.macOS}: ${r.certified ? "certified" : "not certified"}`,
    );
    return r.certified ? 0 : 1;
  }
  if (cmd === "gate") {
    const f = positionals[0];
    const report = f && existsSync(f) ? readJson(f) : undefined;
    const problems = gateProblems(report, list, { tolerant: a.tolerant });
    for (const p of problems) console.error(`gate: ${p}`);
    console.log(problems.length === 0 ? "gate: green" : "gate: red");
    return problems.length === 0 ? 0 : 1;
  }
  if (cmd === "publish") {
    const reports = (a.report ?? []).map((s) => {
      const i = s.indexOf("=");
      return { report: readJson(s.slice(0, i)), url: s.slice(i + 1) };
    });
    if (reports.length === 0) throw new Error("no --report <file>=<url>");
    const previous = a.previous ? loadVerified(a.previous, a["public-key"]) : undefined;
    let next;
    try {
      next = nextManifest({ previous, reports, list });
    } catch (e) {
      console.error(String(e.message));
      return 1;
    }
    const { createPrivateKey } = await import("node:crypto");
    writeFileSync(a.out, cert.signCertification(next, createPrivateKey(readFileSync(a.key))));
    console.log(`certification manifest seq ${next.seq}: ${next.entries.length} entries`);
    return 0;
  }
  if (cmd === "pages") {
    const m = loadVerified(positionals[0], a["public-key"]);
    const sha = a["manifest-sha256"] ?? m.entries.at(-1)?.manifestSha256;
    writeFileSync(a.out, `${JSON.stringify(pages(m, sha), null, 2)}\n`);
    return 0;
  }
  if (cmd === "watch") {
    const m = loadVerified(positionals[0], a["public-key"]);
    const c = cert.coverage(
      m,
      { manifestSha256: a["manifest-sha256"], artifactSliceId: a.slice, arch: a.arch },
      a.macos,
    );
    console.log(JSON.stringify({ macos: a.macos, arch: a.arch, coverage: c.kind }));
    return c.kind === "certified" ? 0 : 1;
  }
  console.error("usage: certify.mjs assemble | gate | publish | pages | watch (see the header)");
  return 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    process.exit(await main(process.argv.slice(2)));
  } catch (e) {
    console.error(`certify: infrastructure error: ${e instanceof Error ? e.message : e}`);
    process.exit(3);
  }
}
