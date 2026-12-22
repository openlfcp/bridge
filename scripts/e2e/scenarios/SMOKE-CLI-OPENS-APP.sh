#!/bin/bash
# SMOKE-CLI-OPENS-APP (L6, E-054.4.5; A§7.3, T§3 R3-3): with the app stopped, the installed lfcp-bridge starts it
# through `open -b` and runs the same command. Public control only: the app is stopped like a user quits it,
# then `lfcp-bridge status` runs; the process table shows the app came up under launchd, not as a child of the CLI.
# Needs the stand's E2E_* environment. Runs before SMOKE-UPDATE.
set -euo pipefail
cd "$(dirname "$0")/../../.."
. scripts/e2e/cli-tree.sh
OUT="$E2E_WORK/SMOKE-CLI-OPENS-APP"
fail() { echo "SMOKE-CLI-OPENS-APP FAIL: $*"; exit 1; }

stop_app || fail "the app did not stop"
app_running && fail "the app is still running"
cli_tree_run "$OUT" status
cat "$OUT/cli.out"
[ "$TREE_RC" -eq 0 ] || fail "lfcp-bridge status with the app stopped exited $TREE_RC"
app_running || fail "the app is not running after the CLI returned"
[ -S "$E2E_DATA/support.sock" ] || fail "no support.sock after the CLI returned"
# The same command with the app already running answers the same way.
"$E2E_CLI" status >"$OUT/status-again.out" 2>&1 || fail "status with the app running failed"
diff <(sed 's/[0-9]\{4\}-[0-9-]*T[0-9:.Z+-]*//g' "$OUT/cli.out") <(sed 's/[0-9]\{4\}-[0-9-]*T[0-9:.Z+-]*//g' "$OUT/status-again.out") >/dev/null \
  || echo "note: the two status outputs differ (counters move); not a failure"
# `open -b` hands the start to launchd (LaunchServices): the app is no descendant of the CLI.
tree="$(descendants_seen "$TREE_CLI_PID" "$OUT/ps.log")"
echo "descendants of the CLI (pid $TREE_CLI_PID) seen in the process table:"
echo "$tree" | sed 's/^/  /'
echo "$tree" | grep -q "LFCP Bridge.app/Contents/MacOS/" && fail "the app was a descendant of the CLI (not started through open -b)"
grep -q "^ *[0-9]* *[0-9]* .*/open$" "$OUT/ps.log" || echo "note: no /usr/bin/open sample (it may be shorter than the 50 ms sampling)"
echo "SMOKE-CLI-OPENS-APP ok"
