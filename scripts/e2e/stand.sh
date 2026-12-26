#!/bin/bash
# The L6 e2e stand (T§4 items 1–4, E-054): the Dev-candidate DMG installed the way a user does, on a
# fresh macOS runner, then the scenarios through public control only (the installed lfcp-bridge CLI
# and the app's own windows; no hooks).
#
#   scripts/e2e/stand.sh <dist dir> <work dir> [ID...]
#
# <dist dir> holds the release chain's artifacts: LFCP-Bridge-*.dmg, artifact-manifest.json and
# artifact-manifest.pub. Steps: the DMG's app against the manifest (cdhashes, file hashes) → copy to
# /Applications → TCC row for the shell → start through launchd → GATE-PREVIEW (the mandatory first
# scenario) → `lfcp-bridge certification-test on` → the scenarios named by ID (the extension point:
# scripts/e2e/l6.mjs) → the L6 report <work dir>/l6-report.json. Exit 0 when every ID it ran passed
# (the report's full verdict is printed; it gates the job once all L6 IDs have scripts). Run after `pnpm build`; CI only.
set -euo pipefail
[ "${GITHUB_ACTIONS:-}" = true ] || { echo "stand: CI only (installs into /Applications)" >&2; exit 2; }
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DIST="$(cd "${1:?usage: stand.sh <dist dir> <work dir> [ID...]}" && pwd)"
WORK="$(mkdir -p "${2:?usage: stand.sh <dist dir> <work dir> [ID...]}" && cd "$2" && pwd)"
shift 2
APP="/Applications/LFCP Bridge.app"
DATA="$HOME/Library/Application Support/org.openlfcp.bridge"
LOGS="$HOME/Library/Logs/org.openlfcp.bridge"
LABEL="gui/$(id -u)/org.openlfcp.bridge.agent"
ARCH="$(uname -m)"
RESULTS="$WORK/results"
L6="$ROOT/scripts/e2e/l6.mjs"
export E2E_CLI="$APP/Contents/Resources/bin/lfcp-bridge" E2E_APP="$APP" E2E_DATA="$DATA"
export E2E_MACOS="$(sw_vers -productVersion)" E2E_RUNNER="${RUNNER_NAME:-}"

fail() {
  echo "E2E FAIL: $*"
  type agent_state >/dev/null 2>&1 && agent_state
  for f in shell.log host.log; do [ -f "$LOGS/$f" ] && { echo "--- $f"; tail -n 60 "$LOGS/$f"; }; done
  exit 1
}
wait_until() { # <seconds> <description> <command…>
  local seconds="$1" what="$2"
  shift 2
  for _ in $(seq 1 $((seconds * 2))); do "$@" && return 0; sleep 0.5; done
  fail "timed out after ${seconds}s: $what"
}
running() { pgrep -f "$APP/Contents/MacOS/" >/dev/null; }
gone() { ! running; }
sock() { test -S "$DATA/support.sock"; }

echo "== environment"
sw_vers
for d in "$APP" "$DATA" "$LOGS"; do [ -e "$d" ] && fail "$d exists: a fresh runner is needed"; done
dmg=("$DIST"/LFCP-Bridge-*.dmg)
[ -f "${dmg[0]}" ] && [ -f "$DIST/artifact-manifest.json" ] || fail "no DMG or artifact-manifest.json in $DIST"

echo "== the DMG's app is the manifest's build"
mnt="$(mktemp -d)"
hdiutil attach -nobrowse -readonly -mountpoint "$mnt" "${dmg[0]}" >/dev/null
trap 'hdiutil detach "$mnt" >/dev/null 2>&1 || true' EXIT
PUB="$(cat "$DIST/artifact-manifest.pub")"
"$ROOT/scripts/release/artifact-manifest.mjs" check "$mnt/LFCP Bridge.app" \
  --manifest "$DIST/artifact-manifest.json" --public-key "$PUB" || fail "the DMG's app is not the manifest's build"

echo "== install: copy from the DMG, check the installed bundle again"
ditto "$mnt/LFCP Bridge.app" "$APP"
hdiutil detach "$mnt" >/dev/null
"$ROOT/scripts/release/artifact-manifest.mjs" check "$APP" \
  --manifest "$DIST/artifact-manifest.json" --public-key "$PUB" || fail "the installed app differs from the manifest"

echo "== TCC row for the shell (Reminders, user TCC.db)"
GRANT_ONLY=1 L3_OUT="$WORK/tcc" "$ROOT/scripts/l3/tcc-grant.sh" "$APP" || fail "TCC row"
"$ROOT/scripts/e2e/tcc-shell-only.sh" || fail "TCC: more than the shell's row"

echo "== start through launchd"
open "$APP"
wait_until 120 "the first start (support.sock)" sock
launchctl print "$LABEL" >/dev/null 2>&1 || fail "the login-item agent $LABEL is not registered"
pkill -TERM -f "$APP/Contents/MacOS/" || true
wait_until 90 "the first start exited" gone
launchctl kickstart -k "$LABEL" || fail "launchctl kickstart $LABEL"
agent_pid() { launchctl print "$LABEL" 2>/dev/null | sed -n 's/^[[:space:]]*pid = //p'; }
under_launchd() { local pid; pid="$(agent_pid)"; [ -n "$pid" ] && pgrep -x "LFCP Bridge" | grep -qx "$pid"; }
agent_state() { launchctl print "$LABEL" 2>&1 | head -n 40; pgrep -lf "LFCP Bridge" || true; }
wait_until 60 "the app runs under launchd" under_launchd
wait_until 120 "the agent's host answers" "$E2E_CLI" status
echo "launchd runs the app (pid $(agent_pid))"

echo "== the test LFCP client's side: the AX driver, the reference server, the person"
export E2E_WORK="$WORK" E2E_AX="$WORK/lfcp-ax" L3_OUT="$WORK/tcc" L3_PERSON_APP="$WORK/person/LFCP L3 Person.app"
xcrun swiftc -O -o "$E2E_AX" "$ROOT/scripts/app/ax/main.swift"
"$ROOT/scripts/app/ax-grant.sh" "$E2E_AX" || fail "the AX driver is not trusted (S-5 row for the runner's responsible process)"
"$ROOT/scripts/l3/build-person.sh" "$WORK/person" >/dev/null
"$ROOT/scripts/l3/tcc-grant.sh" "$L3_PERSON_APP" || fail "Reminders access of the person app"
mkdir -p "$WORK/server/state"
cat >"$WORK/server/server.toml" <<EOF
bind = "127.0.0.1:17410"
state_dir = "$WORK/server/state"
public_urls = ["ws://127.0.0.1:17410/v1/ws"]
heartbeat_ms = 5000
connections_per_ip_per_minute = 0
hosts_per_ip_per_day = 0
# The default of 20 resources per principal runs out after about 20 binds of the one stand.
quota_resources_per_principal = 1000
EOF
"${LFCP_SERVER_BIN:?LFCP_SERVER_BIN: the reference server at server.lock}" --config "$WORK/server/server.toml" >"$WORK/server/server.log" 2>&1 &
SERVER_PID=$!
# The current server's pid: SMOKE-SAFE-MODE-RESET replaces the process and records the new pid here.
echo "$SERVER_PID" >"$WORK/server/server.pid"
trap 'kill "$SERVER_PID" "$(cat "$WORK/server/server.pid" 2>/dev/null)" 2>/dev/null || true; hdiutil detach "$mnt" >/dev/null 2>&1 || true' EXIT
wait_until 30 "the reference server" curl -sf http://127.0.0.1:17410/health
export E2E_SERVER_URL="ws://127.0.0.1:17410/v1/ws"

echo "== GATE-PREVIEW"
rc=0
node "$L6" run "$RESULTS" GATE-PREVIEW || rc=1
echo "== certification-test on"
"$E2E_CLI" certification-test on || fail "certification-test on"
# E-054d-3a: the fault switch reaches the host under launchd without env vars, and its journal entry is
# authored by the support CLI (TESTING §3). Each kind is armed once; the next arm replaces the last.
echo "== certification-test fault"
for kind in lose-next-write-answer lose-next-marker-answer candidate-without-external-id; do
  "$E2E_CLI" certification-test fault "$kind" || fail "certification-test fault $kind"
  armed="$(sqlite3 -readonly "$DATA/bridge.sqlite" \
    "SELECT count(*) FROM journal WHERE key = 'fault.armed' AND json_extract(params_json, '$.fault') = '$kind' AND json_extract(params_json, '$.author') = 'support CLI'")"
  [ "$armed" -ge 1 ] || fail "the journal has no fault.armed for $kind authored by support CLI"
  echo "armed $kind: journal author support CLI"
done
"$E2E_CLI" certification-test off || fail "certification-test off"
if "$E2E_CLI" certification-test fault lose-next-write-answer; then fail "the fault was armed with certification-test off"; fi
"$E2E_CLI" certification-test on || fail "certification-test on"
if [ $# -gt 0 ]; then node "$L6" run "$RESULTS" "$@" || rc=1; fi

# After the scenarios (the helper ran, the support CLI decided): still no row but the shell's.
"$ROOT/scripts/e2e/tcc-shell-only.sh" || { echo "E2E: TCC rows changed during the run"; rc=1; }

echo "== the L6 report (SMOKE-UPDATE's evidence is fixture builds, marked so in the report; the rest is the DMG's build)"
report_rc=0
node "$L6" report "$RESULTS" "$WORK/l6-report.json" --artifact-manifest "$DIST/artifact-manifest.json" \
  --arch "$ARCH" --macos "$(sw_vers -productVersion)" --os-build "$(sw_vers -buildVersion)" || report_rc=$?
case "$report_rc" in
  0) ;;
  1) echo "L6 verdict: not certified (IDs of other parts of E-054 are still missing); the job's gate is the IDs run above" ;;
  *) fail "the L6 report was not produced (exit $report_rc)" ;;
esac
exit "$rc"
