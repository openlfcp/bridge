// The report of the L3 scenarios (E-053, T§4 item 4): a test that stands for a scenario ID of
// scenarios/scenarios-v1-auto.json writes {id, status, evidence} to $L3_OUT/scenarios/. The job's
// last step (scripts/scenarios/verdict.mjs) turns the files into the verdict: an ID with no file,
// or one that is not `pass`, fails the job whatever the test run says.

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "vitest";

let n = 0;

function record(id: string, status: "pass" | "fail", evidence: string): void {
  const out = process.env.L3_OUT;
  if (out === undefined) return;
  const dir = join(out, "scenarios");
  mkdirSync(dir, { recursive: true });
  n += 1;
  writeFileSync(
    join(dir, `${id}.${process.pid}.${n}.json`),
    `${JSON.stringify({ id, status, evidence })}\n`,
  );
}

/** A test that stands for scenario `id`: it reports pass when `run` returns, fail when it throws. */
export function scenarioIt(id: string, name: string, run: () => Promise<void>): void {
  it(`${id}: ${name}`, async () => {
    try {
      await run();
    } catch (e) {
      record(id, "fail", e instanceof Error ? e.message.slice(0, 500) : String(e));
      throw e;
    }
    record(id, "pass", `${name} (EventKit, ${process.platform}/${process.arch})`);
  });
}
