import type { ScenarioList, ScenarioResult } from "../scenarios/verdict.mjs";

export interface CertificationReport {
  manifestSha256: string;
  artifactSliceId: string;
  arch: string;
  macOS: string;
  osBuild: string;
  scenariosVersion: string;
  mode: string;
  results: readonly { id: string; status: string; evidence: string }[];
  certified?: boolean;
}
export interface Entry {
  manifestSha256: string;
  artifactSliceId: string;
  arch: string;
  macos: string;
  osBuilds: string[];
  status: string;
  scenariosVersion: string;
  report: string;
}
export interface Manifest {
  format: string;
  seq: number;
  entries: Entry[];
}
export const INTEL: { level: string; version: string };
export function scope(arch: string, list: ScenarioList): { level: string; version: string };
export function assemble(input: {
  list: ScenarioList;
  bridge: Omit<CertificationReport, "certified" | "scenariosVersion"> & {
    results: readonly ScenarioResult[];
  };
  obsidianRow?: (id: string) => ScenarioResult | undefined;
  obsidianMeta?: Record<string, unknown> | null;
}): CertificationReport & { certified: boolean };
export function nativeMismatch(
  meta: Record<string, unknown> | null | undefined,
  bridge: Record<string, unknown>,
  version: string,
): string;
export const NATIVE_IDS: readonly string[];
export function gateProblems(
  report: CertificationReport | undefined,
  list: ScenarioList,
  options?: { tolerant?: boolean },
): string[];
export function reportProblems(report: unknown, list: ScenarioList): string[];
export function nextManifest(input: {
  previous?: Manifest;
  reports: readonly { report: CertificationReport; url: string }[];
  list: ScenarioList;
}): Manifest;
export function pages(
  manifest: Manifest,
  manifestSha256: string,
): {
  manifestSha256: string;
  seq: number;
  download: { macos: number; archs: string[] }[];
  status: { macos: string; arch: string; status: string }[];
};
export function standIds(
  arch: string,
  list: ScenarioList,
  order: readonly string[],
  dir?: string,
): string[];
export function orderOf(workflowText: string): string[];
