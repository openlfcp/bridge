#!/bin/bash
# The N -> N+1 candidate setup shared by the L5 update test (scripts/app/update-test.sh, built with the
# smoke hooks) and the L6 SMOKE-UPDATE (scripts/e2e/scenarios/SMOKE-UPDATE.sh, no hooks): sourced, then
# `update_fixture`. The caller defines ROOT, WORK, PORT, FEED, fail and ok, and runs
# `update_fixture_cleanup` from its EXIT trap.
#
# Builds N (build 1, 0.0.1) and N+1 (build 2, 0.0.2) with one self-signed certificate (one designated
# requirement), and serves an EdDSA-signed appcast on 127.0.0.1:$PORT that offers N+1 with a signed
# artifact manifest of another build. UPDATE_HOOKS=1: the builds have the smoke hooks and install
# updates automatically. Sets DR (the requirement) and SERVER; the apps are $WORK/n and $WORK/n1.
update_fixture() {
mkdir -p "$FEED"
echo "== signing identity, appcast key"
sha1="$("$ROOT/scripts/release/signing-keychain.sh" dev "$WORK/dev.keychain-db")"
export SIGN_IDENTITY="$sha1" SIGN_KEYCHAIN="$WORK/dev.keychain-db"
PUB="$(node "$ROOT/scripts/app/appcast.mjs" keygen "$WORK/ed25519.pem")"
# The builds trust this run's manifest key (this checkout's keys.ts, restored on exit; CI only).
AM="$ROOT/scripts/release/artifact-manifest.mjs"
KEYS="$ROOT/packages/host/src/artifact/keys.ts"
cp "$KEYS" "$WORK/keys.ts"
KEYS_BACKUP="$WORK/keys.ts" KEYS_FILE="$KEYS"
MPUB="$("$AM" keygen "$WORK/manifest-key.pem")"
node "$ROOT/scripts/release/l5-identity.mjs" trust-key "$MPUB"

echo "== build N (build 1) and N+1 (build 2): hooks, automatic updates, the local feed"
if [ "${UPDATE_HOOKS:-}" = 1 ]; then export TEST_HOOKS=1 SU_AUTO_UPDATE=1; fi
export SU_FEED_URL="http://127.0.0.1:$PORT/appcast.xml" SU_PUBLIC_ED_KEY="$PUB"
APP_VERSION=0.0.1 BUILD_NUMBER=1 "$ROOT/scripts/app/build-dev-app.sh" "$WORK/n" >/dev/null
APP_VERSION=0.0.2 BUILD_NUMBER=2 "$ROOT/scripts/app/build-dev-app.sh" "$WORK/n1" >/dev/null
unset TEST_HOOKS SU_AUTO_UPDATE SU_FEED_URL SU_PUBLIC_ED_KEY
dr_n="$(codesign -d -r- "$WORK/n/LFCP Bridge.app" 2>&1 | sed -n 's/^designated => //p')"
dr_n1="$(codesign -d -r- "$WORK/n1/LFCP Bridge.app" 2>&1 | sed -n 's/^designated => //p')"
[ -n "$dr_n" ] && [ "$dr_n" = "$dr_n1" ] || fail "the requirements differ: '$dr_n' / '$dr_n1'"
DR="$dr_n"
ok "N and N+1 share the designated requirement: $dr_n"
node --input-type=module - "$ROOT" "$WORK/manifest-key.pem" "$WORK/artifact-manifest.json" <<'JS'
import { createPrivateKey } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
const [root, keyFile, out] = process.argv.slice(2);
const m = await import(`${root}/packages/host/dist/artifact/manifest.js`);
const fixture = JSON.parse(
  readFileSync(`${root}/packages/host/test/fixtures/artifact-manifest/artifact-manifest.json`, "utf8"),
);
const hostVersion = /export const VERSION = "([^"]+)"/.exec(
  readFileSync(`${root}/packages/host/src/commands.ts`, "utf8"),
)[1];
const manifest = { ...fixture.manifest, version: hostVersion, build: "2" };
writeFileSync(out, m.signManifest(manifest, createPrivateKey(readFileSync(keyFile))));
JS
ditto -c -k --keepParent "$WORK/n1/LFCP Bridge.app" "$FEED/LFCP-Bridge-0.0.2.zip"
node "$ROOT/scripts/app/appcast.mjs" item "$FEED/LFCP-Bridge-0.0.2.zip" \
  "http://127.0.0.1:$PORT/LFCP-Bridge-0.0.2.zip" 2 0.0.2 "$WORK/ed25519.pem" \
  "$WORK/artifact-manifest.json" > "$FEED/appcast.xml"
ok "the appcast item carries a signed manifest of another build"
python3 -m http.server "$PORT" --bind 127.0.0.1 --directory "$FEED" >"$WORK/feed.log" 2>&1 &
SERVER=$!
}

update_fixture_cleanup() {
[ -n "${KEYS_BACKUP:-}" ] && cp "$KEYS_BACKUP" "$KEYS_FILE"
security delete-keychain "$WORK/dev.keychain-db" 2>/dev/null || true
# The disposable private keys must not outlive the run (the L6 job uploads the work dir).
rm -f "$WORK"/*.pem
[ -n "${SERVER:-}" ] && kill "$SERVER" 2>/dev/null || true
return 0
}
