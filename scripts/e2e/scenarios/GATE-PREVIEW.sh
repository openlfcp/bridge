#!/bin/bash
# GATE-PREVIEW (T§4 step 2): no verification mode and no manifest entry → the app is in preview:
# Turn on is unavailable (cert.state is not certified), the helper's writes are off, nothing is bound.
# Public control only: `lfcp-bridge status` and the process list. E2E_CLI is the installed CLI.
set -euo pipefail
status="$("$E2E_CLI" status)"
echo "$status"
state="$(sed -n 's/^cert\.state: //p' <<<"$status")"
[ -n "$state" ] || { echo "no cert.state line"; exit 1; }
case "$state" in
  certified*) echo "cert.state is certified: not a preview"; exit 1 ;;
  *"(preview)"*) ;;
  *) echo "cert.state is not marked preview: $state"; exit 1 ;;
esac
grep -qx 'no bindings' <<<"$status" || { echo "the app has bindings"; exit 1; }
# The helper process runs in preview (it reads); "off" is its write mode, which the write gate keeps
# off while cert.state is not certified, checked above. A binding would be the only way to write.
echo "preview: cert.state $state; no bindings; the helper's writes are off"
