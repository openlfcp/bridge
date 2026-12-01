// A shortened, scaled run of the synthetic year of C (docs/devel/testing/c-year.md): runs
// packages/host/test/c-year.live.test.ts at two or more history sizes (LFCP_C_REPORT per size),
// fits each measure's exponent k on the unit count (k ~ 1 is linear, k > 1 is worse than linear)
// and extrapolates it to 365 days against the budget of A§3.5. Nobody has to
// wait for the 3.3 h run to see that cold, admission or RSS grows faster than the history.
//
//   node scripts/c-year-scaled.mjs [--days 14,28,56] [--out DIR] [--reports a.json,b.json]
//
// Needs LFCP_SERVER_BIN (the same as `pnpm c-year`). With --reports it only fits existing figures.
// Exits 1 when a projected measure is over its budget or grows worse than linear (k > 1.15).

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? dflt : process.argv[i + 1];
};
const YEAR_DAYS = 365;
const MAX_EXPONENT = 1.15;
const out = arg("out", join(process.env.TMPDIR ?? "/tmp", "c-year-scaled"));
let reports = arg("reports")?.split(",");
if (reports === undefined) {
  mkdirSync(out, { recursive: true });
  reports = [];
  for (const d of arg("days", "14,28,56").split(",")) {
    const report = join(out, `days-${d}.json`);
    const r = spawnSync("pnpm", ["vitest", "run", "packages/host/test/c-year.live.test.ts"], {
      stdio: "inherit",
      env: {
        ...process.env,
        LFCP_REQUIRE_LIVE: "1",
        LFCP_C_DAYS: d,
        LFCP_C_TRANSITIONS: process.env.LFCP_C_TRANSITIONS ?? "20",
        LFCP_C_REPORT: report,
      },
    });
    // A budget breach of the shortened run is expected (it is what we measure); no report is not.
    try {
      readFileSync(report);
    } catch {
      console.error(`days ${d}: no figures (vitest exit ${r.status})`);
      process.exit(2);
    }
    reports.push(report);
  }
}

const runs = reports
  .map((p) => JSON.parse(readFileSync(p, "utf8")))
  .sort((a, b) => a.days - b.days);
if (runs.length < 2) {
  console.error("need figures at two or more history sizes");
  process.exit(2);
}
const units = (f) => f.units.bridge + f.units.root;
const measures = [
  ["coldMs", (f) => f.coldMs],
  ["admissionMs", (f) => f.admissionMs],
  ["maxRssBytes", (f) => f.maxRssBytes],
  ["historyBytes", (f) => f.historyBytes],
];

// Units per day is steady (the ControlClient writes at most one unit a minute per kind), so the
// year's unit count is the measured rate times 365 days.
const last = runs.at(-1);
const yearUnits = Math.round((units(last) / last.days) * YEAR_DAYS);
console.log(
  `units at ${runs.map((f) => `${f.days} d: ${units(f)}`).join(", ")}; year: ~${yearUnits}`,
);
let failed = false;
for (const [name, get] of measures) {
  const [p, q] = runs.slice(-2);
  // Exponent from the two largest sizes; the smallest carry the fixed start-up cost.
  const k = Math.log(get(q) / get(p)) / Math.log(units(q) / units(p));
  // Worse than linear: the power law. Otherwise a straight line through the two points (a fixed
  // start-up cost, as in RSS, must not be multiplied up).
  const projected =
    k > 1
      ? get(q) * (yearUnits / units(q)) ** k
      : get(q) + ((get(q) - get(p)) / (units(q) - units(p))) * (yearUnits - units(q));
  const budget = last.budget[name];
  const over = projected > budget;
  const superLinear = k > MAX_EXPONENT;
  failed ||= over || superLinear;
  console.log(
    `${name.padEnd(13)} ${runs.map((f) => Math.round(get(f))).join(" -> ")}  exponent ${k.toFixed(2)}${
      superLinear ? " (worse than linear)" : ""
    }  year ~${Math.round(projected)} vs ${budget}  ${over ? "OVER" : "ok"}`,
  );
}
process.exit(failed ? 1 : 0);
