#!/bin/bash
# GATE-PREVIEW (T§4 step 2): no verification mode and no manifest entry → the app is in preview:
# Turn on is unavailable, verification is off, the helper's writes are off. Public control only:
# `lfcp-bridge status`. E2E_CLI is the installed CLI.
# The observations are read from a completed gate decision (cert.state with its reason), awaited up to
# 120 s; "not checked yet" or a failing status is a failure, not a pass. Turn on and the helper's
# write mode follow the gate: writes are on only when cert.state is certified (A§9.2), and with
# certification-test off (the stand turns it on after this scenario) and no binding (the only way
# to a verification write mode) the helper's write mode is off (A§9.4).
set -euo pipefail
status=""
state=""
for _ in $(seq 1 60); do
  if status="$("$E2E_CLI" status 2>&1)"; then
    state="$(sed -n 's/^cert\.state: //p' <<<"$status")"
    case "$state" in "" | "not checked yet"*) ;; *) break ;; esac
  fi
  state=""
  sleep 2
done
echo "$status"
[ -n "$state" ] || { echo "no completed gate decision within 120 s: cannot observe the preview"; exit 1; }
case "$state" in
  uncertified\ \(preview\):*\(no-certification-manifest,* | uncertified\ \(preview\):*\(uncertified,*) ;;
  *) echo "cert.state is not the no-record preview (uncertified, no certification-manifest entry): $state"; exit 1 ;;
esac
grep -qx 'no bindings' <<<"$status" || { echo "the app has bindings: verification is not off"; exit 1; }
echo "preview: cert.state $state; no bindings; Turn on is unavailable and the helper's writes are off"
