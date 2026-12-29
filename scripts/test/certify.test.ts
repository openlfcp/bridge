// E-055.A1, A2, A4: a report certifies only when every required ID passes; a failed ID leaves no
// record (the publish command writes nothing); the page lists come from the signed manifest.

import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  parseCertification,
  signCertification,
} from "../../packages/host/src/artifact/certification.js";
import { rawPublicKey } from "../../packages/host/src/artifact/manifest.js";
import {
  assemble,
  type Entry,
  gateProblems,
  INTEL,
  type Manifest,
  NATIVE_IDS,
  nextManifest,
  pages,
  reportProblems,
} from "../certify/certify.mjs";
import { AUTO_LIST, required, type ScenarioList } from "../scenarios/verdict.mjs";

const list = JSON.parse(readFileSync(AUTO_LIST, "utf8")) as ScenarioList;
const sha = "a".repeat(64);
const slice = "b".repeat(40);
const native = ["SMOKE-SECTION", "SMOKE-PREVIEW-TURN-ON", "SMOKE-TURN-OFF-ON", "SMOKE-REMOVE"];
// The bridge stand's report: the four native IDs are never in it (only the obsidian harness runs them).
const bridge = (arch: string, macOS = "26.2", overrides: Record<string, string> = {}) => {
  return {
    manifestSha256: sha,
    artifactSliceId: slice,
    arch,
    macOS,
    osBuild: "25C56",
    mode: "certification-test",
    results: required(list, "L6").map((id) => ({
      id,
      status: overrides[id] ?? (native.includes(id) ? "missing" : "pass"),
      evidence: "ok",
    })),
  };
};
const obsidian = (id: string) =>
  native.includes(id) ? { id, status: "pass", evidence: "native" } : undefined;
const nativeMeta = (over: Record<string, string> = {}) => ({
  manifestSha256: sha,
  artifactSliceId: slice,
  arch: "arm64",
  macOS: "26.2",
  osBuild: "25C56",
  mode: "certification-test",
  scenariosVersion: list.version,
  ...over,
});
const arm = (
  over: Record<string, string> = {},
  os = obsidian,
  meta: Record<string, unknown> | null = nativeMeta(),
) => assemble({ list, bridge: bridge("arm64", "26.2", over), obsidianRow: os, obsidianMeta: meta });

describe("the report (A§9.2)", () => {
  it("carries the key, the scenarios version and the mode, and certifies when all pass", () => {
    const r = arm();
    expect(r).toMatchObject({
      manifestSha256: sha,
      artifactSliceId: slice,
      arch: "arm64",
      macOS: "26.2",
      osBuild: "25C56",
      scenariosVersion: list.version,
      mode: "certification-test",
      certified: true,
    });
    expect(reportProblems(r, list)).toEqual([]);
  });

  it("does not certify with one failed, skipped or known-failing ID, or an ID nobody ran", () => {
    for (const status of ["fail", "skipped", "known-failing", "infra-error"])
      expect(arm({ "STEP-04": status }).certified).toBe(false);
    expect(arm({}, () => undefined).certified).toBe(false); // the native IDs are missing
  });

  it("does not let a passing bridge row hide a failed native row of the same ID", () => {
    const os = (id: string) => ({
      id,
      status: id === "SMOKE-CONNECT" ? "fail" : "pass",
      evidence: "n",
    });
    const r = arm({}, os);
    expect(r.certified).toBe(false);
    expect(r.results.find((x) => x.id === "SMOKE-CONNECT")?.status).toBe("fail");
    const q = arm({}, (id) => ({
      id,
      status: id === "SMOKE-QUESTION-ANSWER" ? "skipped" : "pass",
      evidence: "",
    }));
    expect(q.certified).toBe(false);
  });

  it("counts native rows only from a run of the same key and scenarios version", () => {
    for (const over of [
      { manifestSha256: "c".repeat(64) },
      { artifactSliceId: "d".repeat(40) },
      { osBuild: "25C57" },
      { macOS: "26.1" },
      { arch: "x86_64" },
      { mode: "dev" },
      { scenariosVersion: "v0" },
    ])
      expect(arm({}, obsidian, nativeMeta(over)).certified).toBe(false);
    expect(arm({}, obsidian, null).certified).toBe(false);
    expect(arm().certified).toBe(true);
  });

  it("does not trust the report's own `certified` flag", () => {
    const r = { ...arm({ "STEP-04": "fail" }), certified: true };
    expect(reportProblems(r, list)).toEqual(["STEP-04: fail"]);
  });

  it("needs every fact of the key and the certification-test mode", () => {
    const r = { ...arm(), osBuild: "", mode: "normal" };
    expect(reportProblems(r, list)).toEqual(
      expect.arrayContaining(["no osBuild", "mode is normal, not certification-test"]),
    );
  });
});

describe("the stand job's gate", () => {
  const stand = (over: Record<string, string> = {}) => arm(over, () => undefined); // push / nightly: no native rows
  it("tolerates exactly the four native IDs as missing on push and nightly", () => {
    const r = stand();
    expect(r.certified).toBe(false); // the report itself is not weakened
    expect(gateProblems(r, list, { tolerant: true })).toEqual([]);
    expect(NATIVE_IDS).toEqual(native);
  });
  it("stays red for a failed ID, another missing ID, a skipped ID or no report", () => {
    expect(gateProblems(stand({ "STEP-04": "fail" }), list, { tolerant: true })).toEqual([
      "STEP-04: fail",
    ]);
    expect(gateProblems(stand({ "STEP-04": "missing" }), list, { tolerant: true })).toEqual([
      "STEP-04: missing",
    ]);
    expect(gateProblems(stand({ "STEP-04": "skipped" }), list, { tolerant: true })).toEqual([
      "STEP-04: skipped",
    ]);
    expect(gateProblems(undefined, list, { tolerant: true })).not.toEqual([]);
  });
  it("stays red for a native ID that failed, and for a report without facts", () => {
    expect(gateProblems(stand({ "SMOKE-REMOVE": "fail" }), list, { tolerant: true })).toEqual([
      "SMOKE-REMOVE: fail",
    ]);
    expect(gateProblems({ ...stand(), osBuild: "" }, list, { tolerant: true })).toEqual([
      "no osBuild",
    ]);
  });
  it("is strict for workflow_dispatch: the four missing IDs are red", () => {
    expect(gateProblems(stand(), list)).toHaveLength(4);
    expect(gateProblems(arm(), list)).toEqual([]);
  });
});

describe("Intel (T§4 item 5)", () => {
  it("is judged by v1-intel: every L6 ID but the four native ones", () => {
    const r = assemble({ list, bridge: bridge("x86_64", "15.7") });
    expect(r.scenariosVersion).toBe(INTEL.version);
    expect(r.certified).toBe(true);
    expect(r.results).toHaveLength(required(list, "L6").length - 4);
    expect(required(list, INTEL.level)).not.toContain("SMOKE-REMOVE");
    expect(required(list, INTEL.level)).toContain("GATE-PREVIEW");
  });
  it("still fails on one failed ID", () => {
    const b = bridge("x86_64", "15.7", { "STEP-01": "fail" });
    expect(assemble({ list, bridge: b }).certified).toBe(false);
  });
});

describe("the public manifest", () => {
  const key = generateKeyPairSync("ed25519").privateKey;
  const url = "https://example.test/run/1";
  const one = (r: ReturnType<typeof arm>) => [{ report: r, url }];

  it("gets one certified entry per report, seq + 1, signed and readable", () => {
    const m = nextManifest({ reports: one(arm()), list });
    expect(m.seq).toBe(1);
    expect(m.entries).toMatchObject([
      { arch: "arm64", macos: "26.2", status: "certified", osBuilds: ["25C56"] },
    ]);
    const text = signCertification(m as never, key);
    expect(parseCertification(text, [rawPublicKey(key)]).seq).toBe(1);
    const again = nextManifest({ previous: m, reports: one(arm()), list });
    expect(again.seq).toBe(2);
    expect(again.entries).toHaveLength(1);
  });

  it("refuses, adding nothing, when one ID failed", () => {
    expect(() => nextManifest({ reports: one(arm({ "STEP-04": "fail" })), list })).toThrow(
      /STEP-04: fail/,
    );
  });

  it("makes the download and status lists from the manifest", () => {
    const intel = assemble({ list, bridge: bridge("x86_64", "15.7") });
    const m = nextManifest({ reports: [...one(arm()), ...one(intel)], list }) as Manifest;
    const [first] = m.entries as [Entry, ...Entry[]];
    m.entries.push({ ...first, macos: "15.6", status: "withdrawn" });
    const p = pages(m, sha);
    expect(p.download).toEqual([
      { macos: 15, archs: ["x86_64"] },
      { macos: 26, archs: ["arm64"] },
    ]);
    expect(p.status.map((s) => `${s.macos} ${s.arch} ${s.status}`)).toEqual([
      "15.6 arm64 withdrawn",
      "15.7 x86_64 certified",
      "26.2 arm64 certified",
    ]);
  });
});

describe("certify.mjs publish: a failed ID leaves no record", () => {
  const dir = mkdtempSync(join(tmpdir(), "certify-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const { privateKey } = generateKeyPairSync("ed25519");
  const keyFile = join(dir, "key.pem");
  writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }));
  const run = (reports: string[], out: string) =>
    spawnSync(
      process.execPath,
      [
        join(import.meta.dirname, "../certify/certify.mjs"),
        "publish",
        "--key",
        keyFile,
        "--out",
        out,
        ...reports.flatMap((r) => ["--report", `${r}=https://example.test/r`]),
      ],
      { encoding: "utf8" },
    );

  it("writes the manifest for a certified report and nothing for a failed one", () => {
    const good = join(dir, "good.json");
    const bad = join(dir, "bad.json");
    writeFileSync(good, JSON.stringify(arm()));
    writeFileSync(bad, JSON.stringify({ ...arm({ "STEP-04": "fail" }), certified: true }));
    const okOut = join(dir, "ok-cert.json");
    expect(run([good], okOut).status).toBe(0);
    expect(existsSync(okOut)).toBe(true);
    const badOut = join(dir, "bad-cert.json");
    const r = run([good, bad], badOut);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("STEP-04: fail");
    expect(existsSync(badOut)).toBe(false);
  });

  it("generates both page lists from a signed manifest and nothing from an invalid signature", () => {
    const intel = assemble({ list, bridge: bridge("x86_64", "15.7") });
    const m = nextManifest({
      reports: [arm(), intel].map((r) => ({ report: r, url: "https://example.test/r" })),
      list,
    }) as Manifest;
    const [first] = m.entries as [Entry, ...Entry[]];
    m.entries.push({ ...first, macos: "15.6", status: "withdrawn" });
    const signed = join(dir, "signed.json");
    const text = signCertification(m as never, privateKey);
    writeFileSync(signed, text);
    const pub = rawPublicKey(privateKey);
    const runPages = (file: string, key: string, out: string) =>
      spawnSync(
        process.execPath,
        [
          join(import.meta.dirname, "../certify/certify.mjs"),
          "pages",
          file,
          "--public-key",
          key,
          "--manifest-sha256",
          sha,
          "--out",
          out,
        ],
        { encoding: "utf8" },
      );
    const okOut = join(dir, "pages-ok.json");
    expect(runPages(signed, pub, okOut).status).toBe(0);
    const p = JSON.parse(readFileSync(okOut, "utf8"));
    expect(p.download).toEqual([
      { macos: 15, archs: ["x86_64"] },
      { macos: 26, archs: ["arm64"] },
    ]);
    expect(p.status.map((s: Entry) => `${s.macos} ${s.arch} ${s.status}`)).toEqual([
      "15.6 arm64 withdrawn",
      "15.7 x86_64 certified",
      "26.2 arm64 certified",
    ]);

    const badKeyOut = join(dir, "pages-wrong-key.json");
    const other = rawPublicKey(generateKeyPairSync("ed25519").privateKey);
    expect(runPages(signed, other, badKeyOut).status).not.toBe(0);
    expect(existsSync(badKeyOut)).toBe(false);

    const tampered = join(dir, "tampered.json");
    writeFileSync(tampered, text.replace('"certified"', '"withdrawn"'));
    const tamperedOut = join(dir, "pages-tampered.json");
    expect(runPages(tampered, pub, tamperedOut).status).not.toBe(0);
    expect(existsSync(tamperedOut)).toBe(false);
  });
});

describe("the packaged support smoke (E-055.A3)", () => {
  const doc = readFileSync(
    join(import.meta.dirname, "../../docs/devel/testing/certify.md"),
    "utf8",
  );
  const ids = [...new Set(doc.match(/\b(?:SMOKE|STEP)-[A-Z0-9-]*[A-Z0-9]\b/g))].filter(
    (id) => id !== "STEP-" && !id.endsWith("-"),
  );
  const l6 = required(list, "L6");
  it("names only IDs that are required at L6 and have a stand script", () => {
    expect(ids.length).toBeGreaterThanOrEqual(10);
    for (const id of ids) {
      if (native.includes(id)) continue; // named as the native harness's, in the Intel paragraph
      expect(l6, id).toContain(id);
      expect(existsSync(join(import.meta.dirname, `../e2e/scenarios/${id}.sh`)), id).toBe(true);
    }
  });
  it("has a row for every code of the runbook's recovery sections", () => {
    const runbook = readFileSync(
      join(import.meta.dirname, "../../docs/support/runbook.md"),
      "utf8",
    );
    const codes = [...runbook.matchAll(/^## `([a-z_.]+)`/gm)].map((m) => m[1]);
    expect(codes.length).toBeGreaterThanOrEqual(10);
    for (const c of codes) expect(doc, c).toContain(`\`${c}\``);
  });
  // Owner decision of 2026-12-29: these six rows are accepted at L2 for 0.6.0; packaged scenarios come in 0.6.1.
  const deferred = [
    "import_ambiguous",
    "bootstrap.list.unknown",
    "helper_unavailable",
    "ownership_lost",
    "foreign_bridge",
    "list_missing",
  ];
  type Unit = { code: string; variant?: string | undefined };
  /** One unit per code of a heading; a code with several headings is split by the heading's first parenthesised word. */
  const unitsOf = (runbook: string): Unit[] => {
    const raw: Unit[] = [];
    for (const m of runbook.matchAll(/^## (`.+)$/gm)) {
      const [head = "", paren = ""] = (m[1] as string).split(/ \((?=[a-z])/);
      const variant = paren.match(/^[a-z]+/)?.[0];
      for (const c of head.matchAll(/`([a-z_.]+)`/g)) raw.push({ code: c[1] as string, variant });
    }
    return raw.map((u) => (raw.filter((o) => o.code === u.code).length > 1 ? u : { code: u.code }));
  };
  /** Every runbook unit must have a packaged L6 ID with a script, or be a deferred row with an L2 case. */
  const accounted = (
    units: Unit[],
    table: string,
    matrixTest: string,
    deferredRows: string[],
  ): string[] => {
    const problems: string[] = [];
    for (const { code: c, variant } of units) {
      const label = variant ? `${c} (${variant})` : c;
      const row =
        table
          .split("\n")
          .find(
            (l) =>
              l.startsWith("|") &&
              l.includes(`\`${c}\``) &&
              (variant === undefined || l.includes(`(${variant}`)),
          ) ?? "";
      const packaged = (row.match(/\b(?:SMOKE|STEP)-[A-Z0-9-]*[A-Z0-9]\b/g) ?? []).filter(
        (id) =>
          l6.includes(id) && existsSync(join(import.meta.dirname, `../e2e/scenarios/${id}.sh`)),
      );
      if (packaged.length > 0) continue;
      if (!deferredRows.includes(c))
        problems.push(`${label}: no packaged L6 ID with a script, not deferred`);
      else if (!new RegExp(`^\\s*it\\(\\s*"${c.replace(/\./g, "\\.")}[:( ]`, "m").test(matrixTest))
        problems.push(`${label}: deferred without an L2 case`);
    }
    return problems;
  };
  const runbookText = readFileSync(
    join(import.meta.dirname, "../../docs/support/runbook.md"),
    "utf8",
  );
  const unitsNow = () => unitsOf(runbookText);
  const matrixTest = readFileSync(
    join(import.meta.dirname, "../../packages/host/test/support-matrix.test.ts"),
    "utf8",
  );
  it("accounts for every A§7.3 row: a packaged L6 ID with a script, or one of the six deferred rows with an L2 case", () => {
    expect(deferred).toHaveLength(6);
    expect(accounted(unitsNow(), doc, matrixTest, deferred)).toEqual([]);
    expect(matrixTest).not.toMatch(/\b(?:it|describe)\.(?:skip|todo)\b/);
  });
  it("fails for a row with neither, and for a deferred row without its L2 case", () => {
    const units = unitsNow();
    expect(units).toContainEqual({ code: "shared_item" });
    expect(units).toContainEqual({ code: "unknown_outcome", variant: "update" });
    expect(units).toContainEqual({ code: "unknown_outcome", variant: "create" });
    expect(accounted([...units, { code: "brand_new_code" }], doc, matrixTest, deferred)).toEqual([
      "brand_new_code: no packaged L6 ID with a script, not deferred",
    ]);
    expect(
      accounted(units, doc, matrixTest.replace(/it\(\s*"list_missing/g, 'it("x'), deferred),
    ).toEqual(["list_missing: deferred without an L2 case"]);
    expect(
      accounted(
        units,
        doc,
        matrixTest,
        deferred.filter((d) => d !== "foreign_bridge"),
      ),
    ).toEqual(["foreign_bridge: no packaged L6 ID with a script, not deferred"]);
    // A code dropped from the table, even one sharing a row or a heading with a covered code, is caught.
    const drop = (re: RegExp) => doc.replace(re, "");
    expect(
      accounted(units, drop(/^\| `ambiguous_match`, `shared_item`.*\n/m), matrixTest, deferred),
    ).toEqual([
      "ambiguous_match: no packaged L6 ID with a script, not deferred",
      "shared_item: no packaged L6 ID with a script, not deferred",
    ]);
    expect(
      accounted(
        units,
        doc.replace("`ambiguous_match`, `shared_item` |", "`ambiguous_match` |"),
        matrixTest,
        deferred,
      ),
    ).toEqual(["shared_item: no packaged L6 ID with a script, not deferred"]);
    expect(
      accounted(units, drop(/^\| `unknown_outcome` \(update.*\n/m), matrixTest, deferred),
    ).toEqual(["unknown_outcome (update): no packaged L6 ID with a script, not deferred"]);
    expect(
      accounted(units, drop(/^\| `unknown_outcome` \(create.*\n/m), matrixTest, deferred),
    ).toEqual(["unknown_outcome (create): no packaged L6 ID with a script, not deferred"]);
  });
});
