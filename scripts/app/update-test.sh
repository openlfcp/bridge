#!/bin/bash
# L5 update N → N+1 with Sparkle (PLAN §E-056, T§2 L5, T§2 S-1 launch (3)), on a fresh macOS runner:
#   1. N is installed in /Applications, signed with one self-signed certificate (the requirement of
#      N+1 is the same), with a Reminders row in the user TCC.db for its requirement;
#   2. a local appcast (EdDSA, python http.server on 127.0.0.1) offers N+1; a background check
#      (test hook) finds it, Sparkle installs it and relaunches the app — nothing is clicked: a
#      question of Sparkle's would stall the test;
#   3. the host of N ended with shutdown{update} (exit 0, no STOP); /Applications holds N+1; the
#      designated requirement and the TCC row are unchanged;
#   4. the write gate (E-051) was asked again by N+1: the shell answered codeCheck and the host
#      kept a decision, taken against the artifact manifest the appcast item carried (kept by the
#      shell across the relaunch), not against any other. The item's manifest is signed with a key
#      the builds trust but names another build of the host's version (the fixture's cdhashes; a dev app is one
#      slice, no manifest of it exists), so the gate must refuse: shell-cdhash, no writes;
#   5. S-1 (3): the helper, app → node → helper, says fullAccess after the update — in the copy
#      Sparkle relaunched and in the copy launchd starts (launchctl kickstart of the agent).
#
#   scripts/app/update-test.sh [work-dir]       (macOS, after pnpm install --frozen-lockfile)
#
# Every check is a hard failure (exit 1). Logs and the appcast are left in the work directory.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
WORK="$(mkdir -p "${1:-${RUNNER_TEMP:-/tmp}/update-test}" && cd "${1:-${RUNNER_TEMP:-/tmp}/update-test}" && pwd)"
APP="/Applications/LFCP Bridge.app"
LOGS="$HOME/Library/Logs/org.openlfcp.bridge"
DATA="$HOME/Library/Application Support/org.openlfcp.bridge"
HOOKS="$LOGS/test-hooks"
R="$HOOKS/report.json"
HS="$HOOKS/helper-status.json"
UDB="$HOME/Library/Application Support/com.apple.TCC/TCC.db"
PORT=8765
FEED="$WORK/feed"

fail() {
  echo "UPDATE FAIL: $*"
  [ -f "$R" ] && cat "$R"
  for f in shell.log host.log; do [ -f "$LOGS/$f" ] && { echo "--- $f"; tail -n 60 "$LOGS/$f"; }; done
  exit 1
}
ok() { echo "UPDATE ok: $*"; }
wait_until() { # <seconds> <description> <command…>
  local seconds="$1" what="$2"
  shift 2
  for _ in $(seq 1 $((seconds * 2))); do
    if "$@"; then return 0; fi
    sleep 0.5
  done
  fail "timed out after ${seconds}s: $what"
}
fresh_report() { # a new report.json from the running app
  rm -f "$R"
  [ -d "$HOOKS" ] || return 1
  touch "$HOOKS/report"
  for _ in $(seq 1 40); do
    [ -s "$R" ] && return 0
    sleep 0.25
  done
  return 1
}
report_has() { fresh_report && jq -e "$1" "$R" >/dev/null; }
helper_authorization() { # app → node → helper status, through the running app
  rm -f "$HS"
  touch "$HOOKS/helper-status"
  wait_until 30 "the helper's status" test -s "$HS"
  jq -r .authorization "$HS"
}
tcc_row() { sqlite3 "$UDB" "SELECT client, auth_value, hex(csreq) FROM access WHERE service = 'kTCCServiceReminders' AND client = 'org.openlfcp.bridge'"; }
requirement() { codesign -d -r- "$APP" 2>&1 | sed -n 's/^designated => //p'; }
installed_build() { /usr/libexec/PlistBuddy -c "Print :CFBundleVersion" "$APP/Contents/Info.plist"; }
build_is_2() { [ "$(installed_build)" = 2 ]; }
cert_kept() { [ -n "$(cert_gate)" ]; }
cert_gate() { sqlite3 "$DATA/bridge.sqlite" "SELECT value FROM meta WHERE key = 'cert_gate'" 2>/dev/null; }

echo "== environment"
sw_vers
command -v jq >/dev/null || fail "jq is missing"
for d in "$APP" "$LOGS" "$DATA"; do
  if [ -e "$d" ]; then fail "$d exists: the test needs a fresh runner"; fi
done
rm -rf "$WORK/n" "$WORK/n1" "$FEED" "$WORK/keychain.log"
mkdir -p "$FEED"

echo "== signing identity, appcast key"
sha1="$("$ROOT/scripts/release/signing-keychain.sh" dev "$WORK/dev.keychain-db")"
export SIGN_IDENTITY="$sha1" SIGN_KEYCHAIN="$WORK/dev.keychain-db"
PUB="$(node "$ROOT/scripts/app/appcast.mjs" keygen "$WORK/ed25519.pem")"
# The builds trust this run's manifest key (this checkout's keys.ts, restored on exit; CI only).
AM="$ROOT/scripts/release/artifact-manifest.mjs"
KEYS="$ROOT/packages/host/src/artifact/keys.ts"
cp "$KEYS" "$WORK/keys.ts"
trap 'cp "$WORK/keys.ts" "$KEYS"; security delete-keychain "$WORK/dev.keychain-db" 2>/dev/null || true; [ -n "${SERVER:-}" ] && kill "$SERVER" 2>/dev/null || true' EXIT
MPUB="$("$AM" keygen "$WORK/manifest-key.pem")"
node "$ROOT/scripts/release/l5-identity.mjs" trust-key "$MPUB"

echo "== build N (build 1) and N+1 (build 2): hooks, automatic updates, the local feed"
export TEST_HOOKS=1 SU_AUTO_UPDATE=1 SU_FEED_URL="http://127.0.0.1:$PORT/appcast.xml" SU_PUBLIC_ED_KEY="$PUB"
APP_VERSION=0.0.1 BUILD_NUMBER=1 "$ROOT/scripts/app/build-dev-app.sh" "$WORK/n" >/dev/null
APP_VERSION=0.0.2 BUILD_NUMBER=2 "$ROOT/scripts/app/build-dev-app.sh" "$WORK/n1" >/dev/null
unset TEST_HOOKS SU_AUTO_UPDATE SU_FEED_URL SU_PUBLIC_ED_KEY
dr_n="$(codesign -d -r- "$WORK/n/LFCP Bridge.app" 2>&1 | sed -n 's/^designated => //p')"
dr_n1="$(codesign -d -r- "$WORK/n1/LFCP Bridge.app" 2>&1 | sed -n 's/^designated => //p')"
[ -n "$dr_n" ] && [ "$dr_n" = "$dr_n1" ] || fail "the requirements differ: '$dr_n' / '$dr_n1'"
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

echo "== install N, grant Reminders to its requirement"
ditto "$WORK/n/LFCP Bridge.app" "$APP"
GRANT_ONLY=1 L3_OUT="$WORK/tcc" "$ROOT/scripts/l3/tcc-grant.sh" "$APP"
ROW_N="$(tcc_row)"
[ -n "$ROW_N" ] || fail "no TCC row for org.openlfcp.bridge"
echo "$ROW_N" | cut -c1-80
DR_BEFORE="$(requirement)"

echo "== start N"
open -a "$APP"
wait_until 60 "N's host and the write gate's code check" report_has \
  '.version == "1" and .host.hello != "" and .codeChecks >= 1 and .updates.running == true and .updates.automatic == true'
PID_N="$(jq -r .pid "$R")"
HOST_N="$(jq -r .host.pid "$R")"
[ "$(helper_authorization)" = fullAccess ] || fail "before the update the helper says $(jq -r .authorization "$HS")"
ok "N (pid $PID_N) runs; the helper says fullAccess; Sparkle is on with automatic installation"
# The decision of the next check is N+1's: nothing kept from N may pass for it.
sqlite3 "$DATA/bridge.sqlite" "DELETE FROM meta WHERE key = 'cert_gate'"

echo "== 2. the update, silent"
touch "$HOOKS/check-updates"
wait_until 300 "/Applications holds build 2" build_is_2
wait_until 120 "N+1 runs and answers" report_has '.version == "2" and .host.hello != ""'
PID_N1="$(jq -r .pid "$R")"
[ "$PID_N1" != "$PID_N" ] || fail "the same process answers as N"
ok "Sparkle installed build 2 and relaunched the app (pid $PID_N → $PID_N1) with no question asked"

echo "== 3. N's shutdown{update}, the same signature, the same TCC row"
grep -qF "updates: installing 2 now (shutdown update)" "$LOGS/shell.log" || fail "shell.log has no update install"
grep -qF "quitting (update)" "$LOGS/shell.log" || fail "N's shell did not quit with reason update"
grep -qF "app: shutting down (update)" "$LOGS/host.log" || fail "host.log has no shutdown (update)"
if kill -0 "$HOST_N" 2>/dev/null; then fail "N's host (pid $HOST_N) still runs"; fi
[ ! -e "$DATA/STOP" ] || fail "the update wrote STOP"
ok "host of N ended after shutdown{update}; no STOP"
[ "$(requirement)" = "$DR_BEFORE" ] || fail "the designated requirement changed: $(requirement)"
[ "$(tcc_row)" = "$ROW_N" ] || fail "the TCC row changed: $(tcc_row)"
codesign --verify --strict --deep "$APP" || fail "the installed N+1 does not verify"
ok "designated requirement and the Reminders row are unchanged (no new TCC row)"

echo "== 4. the write gate after the update (E-051)"
wait_until 60 "N+1's write gate decision" cert_kept
GATE="$(cert_gate)"
echo "UPDATE info: cert_gate $GATE"
wait_until 30 "N+1's shell answered a code check" report_has '.codeChecks >= 1'
[ "$(echo "$GATE" | jq -r .reason)" != no-identity ] || fail "the shell's code check did not reach the gate"
[ "$(echo "$GATE" | jq -r .state)" != certified ] || fail "a build the feed does not name is certified"
[ -s "$DATA/update-manifest.json" ] || fail "the shell kept no artifact manifest of the feed item"
cmp -s "$DATA/update-manifest.json" "$WORK/artifact-manifest.json" || fail "the kept feed manifest is not the item's"
[ "$(echo "$GATE" | jq -r .reason)" = shell-cdhash ] || fail "the gate did not decide by the feed's manifest: $GATE"
ok "N+1 checked its own code for the gate ($(echo "$GATE" | jq -r '.state + " " + .reason'))"

echo "== 5. S-1 (3): the helper after the update"
[ "$(helper_authorization)" = fullAccess ] || fail "after the update (Sparkle's relaunch) the helper says $(jq -r .authorization "$HS")"
ok "Sparkle's relaunch: helper fullAccess"
touch "$HOOKS/shutdown-update"
wait_until 90 "N+1 exited" bash -c "! kill -0 $PID_N1 2>/dev/null"
LABEL="gui/$(id -u)/org.openlfcp.bridge.agent"
launchctl kickstart "$LABEL" || fail "launchctl kickstart $LABEL"
wait_until 60 "N+1 under launchd" report_has '.version == "2" and .host.hello != ""'
launchctl print "$LABEL" | grep -Eq "^[[:space:]]*pid = $(jq -r .pid "$R")\$" || fail "the answering process is not the agent's"
[ "$(helper_authorization)" = fullAccess ] || fail "under launchd after the update the helper says $(jq -r .authorization "$HS")"
[ "$(tcc_row)" = "$ROW_N" ] || fail "the TCC row changed: $(tcc_row)"
ok "launchd's start of N+1: helper fullAccess, still one TCC row"
touch "$HOOKS/shutdown-update"
echo "== UPDATE TEST: all checks passed"
