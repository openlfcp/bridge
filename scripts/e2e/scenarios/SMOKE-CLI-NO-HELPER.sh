#!/bin/bash
# SMOKE-CLI-NO-HELPER (L6, E-054.4.5; A§7.3, T§3 R3-3): the CLI never spawns the helper itself. With the app
# stopped, the CLI runs `status`; the process table sampled during the call has no lfcp-reminders-helper
# anywhere below the CLI, and a helper that runs afterwards is a child of the app's host, not of a CLI.
# Needs the stand's E2E_* environment. Runs before SMOKE-UPDATE.
set -euo pipefail
cd "$(dirname "$0")/../../.."
. scripts/e2e/cli-tree.sh
OUT="$E2E_WORK/SMOKE-CLI-NO-HELPER"
fail() { echo "SMOKE-CLI-NO-HELPER FAIL: $*"; exit 1; }

stop_app || fail "the app did not stop"
pgrep -f lfcp-reminders-helper >/dev/null && { sleep 3; pgrep -f lfcp-reminders-helper >/dev/null && fail "a helper outlived the app"; }
for run in 1 2; do
  args=status
  stop_app || fail "the app did not stop"
  cli_tree_run "$OUT/run-$run" "$args"
  [ "$TREE_RC" -le 1 ] || fail "lfcp-bridge $args (run $run) exited $TREE_RC"
  snapshot_covers "$TREE_CLI_PID" "$OUT/run-$run/ps.log" || fail "the process table sampler never saw the CLI (run $run, pid $TREE_CLI_PID)"
  tree="$(descendants_seen "$TREE_CLI_PID" "$OUT/run-$run/ps.log")"
  echo "lfcp-bridge $args (run $run): descendants of the CLI (pid $TREE_CLI_PID):"
  echo "$tree" | sed 's/^/  /'
  echo "$tree" | grep -q "lfcp-reminders-helper" && fail "lfcp-bridge $args (run $run) spawned the helper"
  # The CLI's own tree is node and nothing that talks to Reminders.
  echo "$tree" | grep -qiE "reminders|Contents/MacOS/LFCP Bridge" && fail "lfcp-bridge $args (run $run) has an app or Reminders process below it"
done
# If the helper is up now, its parent chain goes through the app's host, never through the CLI.
sleep 2
for pid in $(pgrep -f lfcp-reminders-helper || true); do
  chain=""
  q="$pid"
  for _ in $(seq 1 8); do q="$(ps -o ppid= -p "$q" | tr -d ' ')"; [ -n "$q" ] && [ "$q" -gt 1 ] || break; chain="$chain $(ps -o comm= -p "$q")"; done
  echo "helper $pid: ancestors:$chain"
  case "$chain" in *lfcp-bridge*) fail "the helper is below an lfcp-bridge process" ;; esac
  case "$chain" in *"LFCP Bridge"*) ;; *) fail "the helper $pid does not descend from the app (ancestors:$chain)" ;; esac
done
echo "SMOKE-CLI-NO-HELPER ok"
