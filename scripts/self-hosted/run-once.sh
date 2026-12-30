#!/bin/bash
# run-once.sh (on the Mac that hosts the VMs): one GitHub Actions job in a throwaway macOS 27 VM.
# The just-in-time runner config comes on stdin (minted by lfcp-runner-once on the orchestrator's host);
# no GitHub credential is kept on this Mac. Clone the golden VM, boot it headless, start the runner in the
# VM's GUI session, wait until the job's runner powers the VM off (or JOB_MAX_S passes), delete the clone.
#   lfcp-runner-once ... | run-once.sh <vm-name>
set -uo pipefail
VM="$1"
TART="$HOME/.local/bin/tart"
D="$HOME/.local/share/lfcp-runner"
GOLDEN="${LFCP_GOLDEN:-lfcp-golden-27}"
JOB_MAX_S="${LFCP_JOB_MAX_S:-14400}"   # certify's stand: timeout-minutes 150, plus build and boot
log() { echo "$(date -u +%FT%TZ) $*"; }
jit=$(cat)
[ -n "$jit" ] || { log "no jitconfig on stdin"; exit 2; }

cleanup() { "$TART" stop "$VM" >/dev/null 2>&1; wait "$pid" 2>/dev/null; "$TART" delete "$VM" >/dev/null 2>&1; log "$VM deleted"; }

"$TART" clone "$GOLDEN" "$VM" || { log "clone failed"; exit 1; }
"$TART" run --no-graphics "$VM" >"/tmp/$VM.tart.log" 2>&1 &
pid=$!
trap cleanup EXIT
"$TART" ip --wait 180 "$VM" >/dev/null || { log "no IP"; exit 1; }
for i in $(seq 60); do "$D/vmssh.sh" "$VM" true 2>/dev/null && break; sleep 3; done
printf '%s' "$jit" | "$D/vmssh.sh" "$VM" \
  'umask 077; cat > ~/.jitconfig && launchctl bootstrap gui/$(id -u) ~/lfcp/org.openlfcp.job-runner.plist' ||
  { log "could not start the runner"; exit 1; }
log "$VM: runner started, waiting for its job"
for i in $(seq $((JOB_MAX_S / 10))); do kill -0 "$pid" 2>/dev/null || break; sleep 10; done
kill -0 "$pid" 2>/dev/null && log "$VM: over ${JOB_MAX_S}s, stopping"
log "$VM: finished"
