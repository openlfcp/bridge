#!/bin/bash
# Sparkle.framework inside LFCP Bridge.app (A§2.1, A§2.3, research/s-1-tcc-shell.md). Sourced by
# build-dev-app.sh and package-app.sh:
#
#   embed_sparkle <swift-bin-dir> <Contents>   copy the framework SwiftPM built next to the shell
#                                              into Contents/Frameworks; no XPC services (the app
#                                              is not sandboxed, so Sparkle does not need them)
#   sign_sparkle <Contents>                    sign it inside out with the caller's `sign` function
#                                              (the bundle itself is signed last by the caller)

embed_sparkle() {
  local bin="$1" contents="$2" src
  src="$bin/Sparkle.framework"
  if [ ! -d "$src" ]; then
    # Not copied next to the executable: the artifact of the binary target.
    src="$(find "$bin/../../artifacts" -type d -name Sparkle.framework -path '*macos*' 2>/dev/null | head -1)"
  fi
  if [ -z "$src" ] || [ ! -d "$src" ]; then
    echo "embed-sparkle: no Sparkle.framework built under $bin" >&2
    return 1
  fi
  mkdir -p "$contents/Frameworks"
  rm -rf "$contents/Frameworks/Sparkle.framework"
  ditto "$src" "$contents/Frameworks/Sparkle.framework"
  rm -rf "$contents/Frameworks/Sparkle.framework/Versions/B/XPCServices" \
    "$contents/Frameworks/Sparkle.framework/XPCServices"
}

sign_sparkle() {
  local fw="$1/Frameworks/Sparkle.framework"
  sign "$fw/Versions/B/Autoupdate"
  sign "$fw/Versions/B/Updater.app"
  sign "$fw"
}
