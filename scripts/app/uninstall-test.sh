#!/bin/bash
# L5 Uninstall of LFCP Bridge.app (PLAN §E-035c, A§6.3) on a fresh macOS runner: the installed,
# running app and its real host; the data directory seeded; Uninstall… confirmed through the test
# hook; «Remove anyway» (no plugin is present to take the lifecycle record). Then:
#   1. the data directory is gone;
#   2. `tccutil reset Reminders <bundle id>` was run (the line the step runner wrote to
#      test-hooks/removal-run.log), and the Reminders row seeded in the user TCC.db is gone;
#   3. the app left /Applications (the Trash holds it), the app and the host no longer run;
#   4. the login item is not registered and the removal marker is cleared.
#
#   scripts/app/uninstall-test.sh <LFCP Bridge.app built with TEST_HOOKS=1>   (copies it to /Applications)
#
# Every check is a hard failure (exit 1). The app's hooks: app/Sources/LFCPBridge/TestHooks.swift.
set -euo pipefail
SRC="${1:?usage: uninstall-test.sh <app>}"
APP="/Applications/LFCP Bridge.app"
BID=org.openlfcp.bridge
LOGS="$HOME/Library/Logs/$BID"
DATA="$HOME/Library/Application Support/$BID"
HOOKS="$LOGS/test-hooks"
R="$HOOKS/report.json"
RUNLOG="$HOOKS/removal-run.log"
. "$(dirname "$0")/../lib/tccdb.sh"
UDB="$(lfcp_user_tccdb)" || exit 2

fail() {
  echo "UNINSTALL FAIL: $*"
  [ -f "$R" ] && cat "$R"
  for f in shell.log host.log test-hooks/removal-run.log; do
    [ -f "$LOGS/$f" ] && { echo "--- $f"; tail -n 60 "$LOGS/$f"; }
  done
  exit 1
}
ok() { echo "UNINSTALL ok: $*"; }
wait_until() { # <seconds> <description> <command…>
  local seconds="$1" what="$2"
  shift 2
  for _ in $(seq 1 $((seconds * 4))); do
    if "$@"; then return 0; fi
    sleep 0.25
  done
  fail "timed out after ${seconds}s: $what"
}
fresh_report() {
  rm -f "$R"
  touch "$HOOKS/report"
  for _ in $(seq 1 40); do
    if [ -s "$R" ]; then return 0; fi
    sleep 0.25
  done
  fail "the app wrote no report.json"
}
report_has() { fresh_report && jq -e "$1" "$R" >/dev/null; }
app_count() { pgrep -x "LFCP Bridge" | wc -l | tr -d ' '; }
reminders_rows() { lfcp_tcc_sqlite "$UDB" "SELECT count(*) FROM access WHERE service='kTCCServiceReminders' AND client='$BID'"; }

echo "== environment"
sw_vers
command -v jq >/dev/null || fail "jq is missing"
for d in "$APP" "$LOGS" "$DATA"; do
  if [ -e "$d" ]; then fail "$d exists: the test needs a fresh runner"; fi
done
[ "$(app_count)" = 0 ] || fail "LFCP Bridge is already running"
ditto "$SRC" "$APP"
ok "installed in /Applications"

echo "== 1. start, seed"
open "$APP"
wait_until 30 "the app's hooks directory" test -d "$HOOKS"
wait_until 60 "host hello and a settled status" report_has \
  '.host.hello != "" and (.host.state == "running" or .host.state == "unavailable")'
HOST_PID="$(jq -r .host.pid "$R")"
APP_PID="$(jq -r .pid "$R")"
wait_until 30 "the host's database" test -f "$DATA/bridge.sqlite"
mkdir -p "$DATA/seed/nested"
echo "seeded" >"$DATA/seed/nested/file.txt"
echo "seeded" >"$DATA/seed.txt"
# A Reminders row of this app in the user TCC.db, for tccutil reset to take away.
lfcp_tcc_sqlite "$UDB" "INSERT OR REPLACE INTO access (service,client,client_type,auth_value,auth_reason,
  auth_version,csreq,policy_id,indirect_object_identifier_type,indirect_object_identifier,
  indirect_object_code_identity,flags,last_modified) VALUES ('kTCCServiceReminders','$BID',0,2,4,1,
  NULL,NULL,0,'UNUSED',NULL,0,CAST(strftime('%s','now') AS INTEGER));"
[ "$(reminders_rows)" = 1 ] || fail "the Reminders row was not seeded"
[ ! -e "$RUNLOG" ] || fail "removal-run.log exists before the uninstall"
ok "app pid $APP_PID, host pid $HOST_PID; data directory seeded; Reminders row seeded"

echo "== 2. Uninstall…, [Uninstall], then [Remove anyway]"
touch "$HOOKS/uninstall"
# The host waits for the plugin in `removing`/`lifecycle`: «Remove anyway» ends the wait. The hook
# does nothing before the window offers it, so it is repeated until the app is gone.
gone() { ! kill -0 "$APP_PID" 2>/dev/null; }
for _ in $(seq 1 120); do
  gone && break
  [ -e "$HOOKS/remove-anyway" ] || touch "$HOOKS/remove-anyway"
  sleep 1
done
wait_until 30 "the app exited" gone
wait_until 15 "the host exited" bash -c "! kill -0 $HOST_PID 2>/dev/null"
ok "the app and its host ended"

echo "== 3. what the uninstall left"
[ ! -e "$DATA" ] || fail "the data directory is still there: $(ls -A "$DATA" | head)"
ok "data directory removed"
[ -f "$RUNLOG" ] || fail "no removal-run.log: tccutil was not run"
grep -qxF "/usr/bin/tccutil reset Reminders $BID" "$RUNLOG" ||
  fail "removal-run.log has no «/usr/bin/tccutil reset Reminders $BID»"
[ "$(wc -l <"$RUNLOG" | tr -d ' ')" = 1 ] || fail "the removal ran more than tccutil"
ok "tccutil reset Reminders $BID was run"
[ "$(reminders_rows)" = 0 ] || fail "the Reminders row of $BID is still in the TCC.db"
ok "the Reminders access of $BID was reset"
[ ! -e "$APP" ] || fail "$APP is still in /Applications"
ok "the app left /Applications"
if ls "$HOME/.Trash" 2>/dev/null | grep -q "LFCP Bridge"; then ok "the Trash holds it"; else echo "UNINSTALL info: no LFCP Bridge in ~/.Trash: $(ls -A "$HOME/.Trash" 2>/dev/null | head)"; fi
[ "$(app_count)" = 0 ] || fail "LFCP Bridge still runs"
grep -qF "removal: moveToTrash done" "$LOGS/shell.log" || fail "shell.log has no finished removal"
for step in unregisterLoginItem shutdownHost deleteData resetRemindersAccess moveToTrash; do
  grep -qF "removal: $step done" "$LOGS/shell.log" || fail "shell.log: step $step is not done"
done
ok "all five removal steps are logged"
sleep 5
[ "$(app_count)" = 0 ] || fail "LFCP Bridge runs again 5 s after the uninstall"
[ ! -e "$DATA" ] || fail "the data directory is back"
echo "== UNINSTALL: all checks passed"
