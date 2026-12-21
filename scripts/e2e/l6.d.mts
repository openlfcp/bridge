import type { ScenarioResult } from "../scenarios/verdict.mjs";

export const SCENARIOS_DIR: string;
export const FIXTURE_BUILD_IDS: readonly string[];
export function runScenario(
  id: string,
  env?: NodeJS.ProcessEnv,
  dir?: string,
): { id: string; status: string; evidence: string };
export function buildReport(
  facts: {
    manifestSha256: string;
    artifactSliceId: string;
    arch: string;
    macOS: string;
    osBuild: string;
  },
  results: readonly ScenarioResult[],
): {
  manifestSha256: string;
  artifactSliceId: string;
  arch: string;
  macOS: string;
  osBuild: string;
  scenariosVersion: string;
  mode: "certification-test";
  verdict: "pass" | "fail";
  fixtureBuildScenarios: readonly string[];
  results: readonly {
    id: string;
    status: string;
    evidence: string;
    evidenceBuild: "manifest" | "fixture";
  }[];
};
export function manifestFacts(
  file: string,
  arch: string,
): Promise<{ manifestSha256: string; artifactSliceId: string }>;
