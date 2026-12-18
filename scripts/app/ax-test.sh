#!/bin/bash
# L5 AX test of LFCP Bridge.app (PLAN §E-008, T§4, research S-5) on a fresh hosted macOS runner,
# driven through AXUIElement (scripts/app/ax/main.swift) with a fake host (scripts/app/fake-host.mjs):
#   1. first run with Reminders denied: Welcome → [Continue] → the shell's real
#      EKEventStore.requestFullAccessToReminders meets a user TCC.db row with auth_value=0 → the
#      denial screen → [Open System Settings] → the row switched to allow → back in the app, the
#      re-check succeeds (✓ Access to Reminders). The real system dialog is L7 (H-2).
#   2. the status item's menu shows the fake host's section rows and question card; its answer
#      button sends `answer` over IPC to the host, and the card goes away.
#
#   scripts/app/ax-test.sh <LFCP Bridge.app built with TEST_HOOKS=1> <work dir>
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
SRC="${1:?usage: ax-test.sh <app> <work dir>}"
WORK="$(mkdir -p "${2:?usage: ax-test.sh <app> <work dir>}" && cd "$2" && pwd)"
APP="/Applications/LFCP Bridge.app"
BID=org.openlfcp.bridge
LOGS="$HOME/Library/Logs/org.openlfcp.bridge"
HOOKS="$LOGS/test-hooks"
UDB="$HOME/Library/Application Support/com.apple.TCC/TCC.db"
SDB="/Library/Application Support/com.apple.TCC/TCC.db"
AX="$WORK/lfcp-ax"

fail() {
  echo "AX FAIL: $*"
  sqlite3 "$UDB" "SELECT client,auth_value FROM access WHERE service='kTCCServiceReminders'" || true
  for f in shell.log host.log test-hooks/commands.jsonl; do
    [ -f "$LOGS/$f" ] && { echo "--- $f"; tail -n 40 "$LOGS/$f"; }
  done
  exit 1
}
ok() { echo "AX ok: $*"; }

echo "== setup"
sw_vers
[ ! -e "$APP" ] && [ ! -e "$LOGS" ] || fail "the test needs a fresh runner"
xcrun swiftc -O -o "$AX" "$ROOT/scripts/app/ax/main.swift"
# The Accessibility row of the runner's responsible process (S-5: hosted-compute-agent), in the
# system TCC.db, without restarting tccd; the driver must then be trusted.
sudo sqlite3 "$SDB" "INSERT OR REPLACE INTO access (service,client,client_type,auth_value,auth_reason,
  auth_version,csreq,policy_id,indirect_object_identifier_type,indirect_object_identifier,
  indirect_object_code_identity,flags,last_modified) VALUES ('kTCCServiceAccessibility',
  '/opt/hca/hosted-compute-agent',1,2,4,1,NULL,NULL,0,'UNUSED',NULL,0,CAST(strftime('%s','now') AS INTEGER));"
"$AX" trusted || fail "the driver is not trusted for Accessibility"
ok "driver trusted for Accessibility"
ditto "$SRC" "$APP"
mkdir -p "$HOOKS"
cp "$ROOT/scripts/app/fake-host.mjs" "$HOOKS/"
sqlite3 "$UDB" "DELETE FROM access WHERE service='kTCCServiceReminders' AND client='$BID'"
# The app's code requirement (ad-hoc: its cdhash), as scripts/l3/tcc-grant.sh.
dr=$(codesign -d -r- "$APP" 2>&1 | sed -n 's/^#* *designated => //p')
[ -n "$dr" ] || dr="cdhash H\"$(codesign -dvvv "$APP" 2>&1 | sed -n 's/^CDHash=//p')\""
echo "$dr" | csreq -r- -b "$WORK/csreq.bin"
CSREQ=$(xxd -p "$WORK/csreq.bin" | tr -d '\n')

echo "== 1. first run, Reminders denied in TCC, then allowed"
open "$APP"
"$AX" text "$BID" first-run-text "LFCP Bridge keeps your shared" || fail "no Welcome screen"
ok "Welcome"
sqlite3 "$UDB" "INSERT OR REPLACE INTO access (service,client,client_type,auth_value,auth_reason,
  auth_version,csreq,policy_id,indirect_object_identifier_type,indirect_object_identifier,
  indirect_object_code_identity,flags,last_modified) VALUES ('kTCCServiceReminders','$BID',0,0,4,1,
  X'$CSREQ',NULL,0,'UNUSED',NULL,0,CAST(strftime('%s','now') AS INTEGER));"
ok "TCC row: kTCCServiceReminders $BID auth_value=0"
"$AX" press "$BID" Continue || fail "Continue"
"$AX" text "$BID" first-run-text "LFCP Bridge can't work without access" || fail "no denial screen"
ok "denial screen after the real request"
"$AX" press "$BID" "Open System Settings" || fail "Open System Settings"
sqlite3 "$UDB" "UPDATE access SET auth_value=2, last_modified=CAST(strftime('%s','now') AS INTEGER)
  WHERE service='kTCCServiceReminders' AND client='$BID'"
ok "TCC row switched to allow (auth_value=2)"
# Back in the app (System Settings may still be opening: Finder in front first, then the app).
"$AX" front com.apple.finder || fail "Finder did not come to the front"
"$AX" front "$BID" || fail "the app did not come to the front"
"$AX" text "$BID" first-run-text "✓ Access to Reminders" || fail "the re-check did not succeed"
ok "re-check: access granted"

echo "== 2. the menu: section rows and a question card from the fake host; an answer over IPC"
"$AX" menu "$BID" >"$WORK/menu.txt" || fail "the menu"
cat "$WORK/menu.txt"
for want in "LFCP · Work · Partly synced" "LFCP · Home · Needs your answer" \
  "2 new reminders in “LFCP · Home”. Add them to “Home”?" "• Milk" "Add them" "Decide later"; do
  grep -qF "$want" "$WORK/menu.txt" || fail "the menu has no “$want”"
done
ok "the menu shows the section rows and the question card"
"$AX" menu "$BID" "Add them" >/dev/null || fail "pressing Add them"
answered() { grep -q '"cmd":"answer"' "$HOOKS/commands.jsonl" 2>/dev/null; }
for _ in $(seq 1 40); do answered && break; sleep 0.25; done
answered || fail "the host got no answer"
grep '"cmd":"answer"' "$HOOKS/commands.jsonl" | jq -e 'select(.questionId == "q1" and .choice == "accept")' ||
  fail "the answer is not q1/accept"
ok "the host got answer q1 accept over IPC"
"$AX" menu "$BID" >"$WORK/menu-after.txt" || fail "the menu after the answer"
grep -qF "Add them" "$WORK/menu-after.txt" && fail "the card is still in the menu"
grep -qF "LFCP · Home · Up to date" "$WORK/menu-after.txt" || fail "the Home row did not clear"
ok "the answered card went away"

pkill -x "LFCP Bridge" || true
echo "== AX: all checks passed"
