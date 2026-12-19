export interface ScenarioResult {
  readonly id: string;
  readonly status: string;
  readonly evidence?: string;
}
export interface ScenarioList {
  readonly version: string;
  readonly scenarios: readonly { readonly id: string; readonly levels: readonly string[] }[];
}
export interface HumanList {
  readonly version: string;
  readonly checks: readonly { readonly id: string }[];
}
export interface Verdict {
  readonly scenariosVersion: string;
  readonly level: string;
  readonly verdict: "pass" | "fail";
  readonly results: readonly { id: string; status: string; evidence: string }[];
}
export const AUTO_LIST: string;
export const HUMAN_LIST: string;
export function required(list: ScenarioList, level: string): string[];
export function listProblems(auto: ScenarioList, human: HumanList): string[];
export function verdict(
  list: ScenarioList,
  level: string,
  results: readonly ScenarioResult[],
): Verdict;
export function readResults(dir: string): ScenarioResult[];
