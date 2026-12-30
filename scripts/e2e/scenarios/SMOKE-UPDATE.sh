#!/bin/bash
# SMOKE-UPDATE (L6, E-054.4.1; A§7.3, T§4 step 3): the installed app updated N → N+1 through Sparkle's
# own windows, by public control only (the status item's «Check for Updates…» and Sparkle's buttons,
# pressed through Accessibility; the installed lfcp-bridge CLI). No hooks: N and N+1 are Dev builds
# without them (the candidate setup is scripts/app/update-fixture.sh, shared with the L5 test), signed
# with one certificate and with a local feed in Info.plist. It runs LAST: the DMG's app of the stand is
# removed (with its data) and N is installed in its place, so scenarios of later parts go before it.
# Needs the stand's E2E_* environment (E2E_WORK, E2E_AX, E2E_CLI, E2E_APP, E2E_DATA).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../../.." && pwd)"
WORK="$E2E_WORK/update"
APP="$E2E_APP"
BID=org.openlfcp.bridge
PORT=8765
FEED="$WORK/feed"
. "$ROOT/scripts/lib/tccdb.sh"
UDB="$(lfcp_user_tccdb)" || exit 2
LABEL="gui/$(id -u)/org.openlfcp.bridge.agent"
fail() { set +e +o pipefail; echo "SMOKE-UPDATE FAIL: $*"; for f in shell.log host.log; do [ -f "$HOME/Library/Logs/$BID/$f" ] && { echo "--- $f"; tail -n 40 "$HOME/Library/Logs/$BID/$f"; }; done; { echo "--- feed server"; pgrep -fl http.server || true; lsof -nP -iTCP:$PORT 2>&1 | head -5; curl -sS -m 5 -o /dev/null -w "curl feed: %{http_code}\n" "http://127.0.0.1:$PORT/appcast.xml" 2>&1; env | grep -i proxy || true; echo "--- feed.log"; tail -n 20 "$WORK/feed.log" 2>/dev/null; echo "--- unified log"; /usr/bin/log show --last 15m --style compact --predicate 'process == "LFCP Bridge" AND (eventMessage CONTAINS[c] "update" OR eventMessage CONTAINS[c] "appcast" OR eventMessage CONTAINS[c] "sparkle")' 2>/dev/null | tail -n 60; } >"$WORK/diag.log" 2>&1; exit 1; }
ok() { echo "SMOKE-UPDATE ok: $*"; }
build() { /usr/libexec/PlistBuddy -c "Print :CFBundleVersion" "$APP/Contents/Info.plist"; }
requirement() { codesign -d -r- "$APP" 2>&1 | sed -n 's/^designated => //p'; }
tcc_row() { lfcp_tcc_sqlite "$UDB" "SELECT auth_value, hex(csreq) FROM access WHERE service = 'kTCCServiceReminders' AND client = '$BID'"; }
answers() { "$E2E_CLI" status >/dev/null 2>&1; }
# shellcheck source=../../app/update-fixture.sh
. "$ROOT/scripts/app/update-fixture.sh"
trap update_fixture_cleanup EXIT
rm -rf "$WORK"
mkdir -p "$WORK" "$FEED"

update_fixture

echo "== replace the stand's app with N (build 1), same TCC grant"
launchctl bootout "$LABEL" 2>/dev/null || true
# Everything that runs from the app bundle (the app, its host and node, the helper) must be gone before the data
# is removed; a host still writing makes `rm -rf` fail with "Directory not empty" (seen on the slower Intel runner).
pkill -TERM -f "$APP/Contents/" || true
for _ in $(seq 1 60); do pgrep -f "$APP/Contents/" >/dev/null || break; sleep 1; done
pkill -KILL -f "$APP/Contents/" || true
for _ in $(seq 1 10); do
  rm -rf "$APP" "$E2E_DATA" "$HOME/Library/Logs/$BID" 2>/dev/null && break
  sleep 1
done
rm -rf "$APP" "$E2E_DATA" "$HOME/Library/Logs/$BID" || fail "cannot remove the stand's app and data"
ditto "$WORK/n/LFCP Bridge.app" "$APP"
GRANT_ONLY=1 L3_OUT="$WORK/tcc" "$ROOT/scripts/l3/tcc-grant.sh" "$APP"
ROW="$(tcc_row)"
[ -n "$ROW" ] || fail "no TCC row for $BID"
[ "$(build)" = 1 ] || fail "N is not build 1"
open "$APP"
for _ in $(seq 1 120); do answers && break; sleep 1; done
answers || fail "N's host does not answer"
PID_N="$(pgrep -x "LFCP Bridge" | head -n 1)"
ok "N (build 1, pid $PID_N) runs"
# The wiped data dir dropped the stand's instance flag; the L6 report declares the mode (T§4 steps 2-4).
"$E2E_CLI" certification-test on || fail "certification-test on"

echo "== Check for Updates… and Sparkle's buttons"
# The feed server answers late on the Intel runner (a connect timed out at first, then worked): Sparkle's one
# attempt would fail with «request timed out», so the check starts only once the feed has answered.
feed=000
for _ in $(seq 1 60); do
  feed="$(curl -s -m 5 -o /dev/null -w "%{http_code}" "http://127.0.0.1:$PORT/appcast.xml" || true)"
  [ "$feed" = 200 ] && break
  sleep 2
done
[ "$feed" = 200 ] || fail "the local feed does not answer (HTTP $feed)"
# The menu's titles go to the evidence: on a runner that never starts the check, they say what the app offered.
"$E2E_AX" menu "$BID" "Check for Updates…" | tr '\n' '|'; echo
# Sparkle 2's standard window offers «Install Update», then «Install and Relaunch» once downloaded.
# A button that is not there (yet, or this build asks no second question) is not a failure.
# Bounded in time, not in turns: an absent button costs `press` its 20 s search, twice per turn.
deadline=$((SECONDS + 300))
while [ "$SECONDS" -lt "$deadline" ]; do
  [ "$(build)" = 2 ] && break
  "$E2E_AX" press "$BID" "Install Update" 2>/dev/null || "$E2E_AX" press "$BID" "Install and Relaunch" 2>/dev/null || true
  sleep 3
done
[ "$(build)" = 2 ] || fail "/Applications still holds build $(build)"
pid=""
for _ in $(seq 1 120); do
  pid="$(pgrep -x "LFCP Bridge" | head -n 1 || true)"
  [ -n "$pid" ] && [ "$pid" != "$PID_N" ] && answers && break
  sleep 1
done
answers && [ -n "$pid" ] && [ "$pid" != "$PID_N" ] || fail "N+1 does not run and answer"
ok "build 2 installed and relaunched (pid $PID_N → $pid)"

echo "== same signature, same TCC row, bundle verifies"
[ "$(requirement)" = "$DR" ] || fail "the designated requirement changed: $(requirement)"
[ "$(tcc_row)" = "$ROW" ] || fail "the TCC row changed"
codesign --verify --strict --deep "$APP" || fail "N+1 does not verify"
ok "requirement and Reminders row unchanged"
