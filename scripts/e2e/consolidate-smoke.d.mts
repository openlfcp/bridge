export function consolidate(input: {
  list: {
    version: string;
    scenarios: readonly { readonly id: string; readonly levels: readonly string[] }[];
  };
  bridge: {
    scenariosVersion?: string;
    macOS?: string;
    arch?: string;
    manifestSha256?: string;
    artifactSliceId?: string;
    results: { id: string; status: string; evidence?: string }[];
  };
  bridgeRun: string;
  obsidianRow: (id: string) => { status: string; evidence?: string } | undefined;
  obsidianCandidate?: { manifestSha256?: string; artifactSliceId?: string };
  obsidianRun: string;
}): {
  verdict: "pass" | "fail";
  problems: string[];
  results: { id: string; status: string; run: string | null; source: string | null }[];
  deferredFromL6: { id: string; status: string }[];
};
