#!/bin/bash
# A copy of the helper app that has no Reminders access, for the L3 "Remove without TCC" scenario
# (E-034.3, T§3 «Lifecycle»): the same build under another bundle id, signed again ad hoc, with no
# kTCCServiceReminders row (tcc-grant.sh grants only the apps it is given). Launched through
# `open`, it reports notDetermined and never asks for access unless told to (access.request).
#   scripts/l3/no-tcc-helper.sh <helper app> <copy>
set -euo pipefail
src=$1
dst=$2
rm -rf "$dst"
mkdir -p "$(dirname "$dst")"
cp -R "$src" "$dst"
plist="$dst/Contents/Info.plist"
bid=$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$plist")
/usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier $bid.l3-no-tcc" "$plist"
codesign --force --sign - "$dst"
codesign --verify --strict "$dst"
# No row left from an earlier run on this machine.
tccutil reset Reminders "$bid.l3-no-tcc" >/dev/null 2>&1 || true
echo "$bid.l3-no-tcc: $dst"
