#!/usr/bin/env node
// Packs the test host (packages/host/test-host, docs/devel/test-host.md) for another repository's
// L2 tests: one directory that runs with `node` alone, outside this checkout.
//
//   <out>/bridge-test-host.mjs                  the entry, bundled (scripts/bundle-host.mjs)
//   <out>/node_modules/better-sqlite3/          its production subtree, this platform's native module
//   <out>/test-host.json                        the commits it was built from
//
//   node scripts/test-host-pack.mjs --out DIR [--sdk-ts DIR]
//       the whole chain in this checkout: pnpm install --frozen-lockfile, tsc -b, then the
//       bundle. Only while sdk-ts.lock pins the SDK to a commit, the SDK is packed first from an
//       sdk-ts clone that has it (--sdk-ts, default ../sdk-ts; scripts/sdk-ts-pack.mjs)
//   node scripts/test-host-pack.mjs --out DIR --installed
//       this checkout is installed already (pnpm install): tsc -b, then the bundle
//
// Another repository pins this repository by commit: it checks out openlfcp/bridge at its lock's
// commit (and sdk-ts at the commit in that checkout's sdk-ts.lock, if it has one), and runs this
// script there. The host keeps its own SDK pin: it runs as a separate process.

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");

function usage() {
  process.stderr.write(
    "usage: node scripts/test-host-pack.mjs --out DIR [--sdk-ts DIR | --installed]\n",
  );
  process.exit(2);
}

function option(argv, name) {
  const at = argv.indexOf(name);
  if (at === -1) return undefined;
  const v = argv[at + 1];
  if (v === undefined || v.startsWith("--")) usage();
  return v;
}

/** `cmd args` in this checkout; no path on the command line (Windows runs pnpm through cmd.exe). */
function run(cmd, args) {
  execFileSync(cmd, args, { cwd: root, stdio: ["ignore", "inherit", "inherit"] });
}

/** The commit of this checkout, "+dirty" with uncommitted changes; undefined without git. */
function commit() {
  try {
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
    const dirty =
      execFileSync("git", ["status", "--porcelain", "--untracked-files=no"], {
        cwd: root,
        encoding: "utf8",
      }).trim() !== "";
    return dirty ? `${head}+dirty` : head;
  } catch {
    return undefined;
  }
}

/** better-sqlite3 as package-app.sh ships it: no dependency at run time, one native module. */
function copySqlite(out) {
  const fromHost = createRequire(join(root, "packages", "host", "package.json"));
  const src = dirname(fromHost.resolve("better-sqlite3/package.json"));
  const pkg = JSON.parse(readFileSync(join(src, "package.json"), "utf8"));
  const deps = Object.keys(pkg.dependencies ?? {});
  if (deps.join(" ") !== "node-addon-api") {
    process.stderr.write(`test-host-pack: better-sqlite3 depends on '${deps.join(" ")}'\n`);
    process.exit(1);
  }
  const to = join(out, "node_modules", "better-sqlite3");
  mkdirSync(to, { recursive: true });
  for (const f of ["package.json", "LICENSE"]) cpSync(join(src, f), join(to, f));
  cpSync(join(src, "lib"), join(to, "lib"), { recursive: true });
  // lib/binding.js loads prebuilds/<platform>-<arch>.node, else build/Release/better_sqlite3.node.
  const built = join(src, "build", "Release", "better_sqlite3.node");
  const prebuilt = join(src, "prebuilds", `${process.platform}-${process.arch}.node`);
  if (existsSync(built)) {
    mkdirSync(join(to, "build", "Release"), { recursive: true });
    cpSync(built, join(to, "build", "Release", "better_sqlite3.node"));
  } else if (existsSync(prebuilt)) {
    mkdirSync(join(to, "prebuilds"), { recursive: true });
    cpSync(prebuilt, join(to, "prebuilds", `${process.platform}-${process.arch}.node`));
  } else {
    process.stderr.write(
      `test-host-pack: no native better-sqlite3 for ${process.platform}-${process.arch}\n`,
    );
    process.exit(1);
  }
}

async function main(argv) {
  const outArg = option(argv, "--out");
  if (outArg === undefined) usage();
  const out = resolve(outArg);
  const sdkLock = existsSync(join(root, "sdk-ts.lock"))
    ? JSON.parse(readFileSync(join(root, "sdk-ts.lock"), "utf8"))
    : undefined;
  if (!argv.includes("--installed")) {
    const sdk = option(argv, "--sdk-ts") ?? join(root, "..", "sdk-ts");
    if (sdkLock !== undefined)
      run(process.execPath, [join(root, "scripts", "sdk-ts-pack.mjs"), "--checkout", resolve(sdk)]);
    run("pnpm", ["install", "--frozen-lockfile"]);
  }
  // The workspace packages export their dist/: built first (incremental).
  run(process.execPath, [
    createRequire(join(root, "package.json")).resolve("typescript/bin/tsc"),
    "-b",
  ]);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  // Imported only now: it resolves Automerge from the installed packages on import.
  const { bundleHost } = await import("./bundle-host.mjs");
  await bundleHost(
    join(out, "bridge-test-host.mjs"),
    join(root, "packages", "host", "test-host", "main.ts"),
  );
  copySqlite(out);
  const manifest = {
    repository: "openlfcp/bridge",
    commit: commit() ?? null,
    // The sdk-ts commit while sdk-ts.lock pins one; null when the SDK comes from npm.
    sdkTs: sdkLock?.commit ?? null,
    platform: `${process.platform}-${process.arch}`,
    node: process.versions.node,
    entry: "bridge-test-host.mjs",
  };
  writeFileSync(join(out, "test-host.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  process.stdout.write(`test-host-pack: ${join(out, "bridge-test-host.mjs")}\n`);
}

await main(process.argv.slice(2));
