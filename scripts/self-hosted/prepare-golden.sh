#!/bin/bash
# Run inside the golden VM (user admin, Cirrus Labs vanilla image) once: the tools certify.yml and
# native.yml take from GitHub's hosted image, and the Actions runner. The runner is registered per job
# (just-in-time config), never here.
set -euxo pipefail
RUNNER_VERSION="$1"

# Command Line Tools (clang and the linker for cargo; git).
if ! xcode-select -p >/dev/null 2>&1; then
  sudo touch /tmp/.com.apple.dt.CommandLineTools.installondemand.in-progress
  label=$(softwareupdate -l 2>/dev/null | sed -n 's/^\* Label: \(Command Line Tools for Xcode.*\)$/\1/p' | sort -V | tail -1)
  sudo softwareupdate -i "$label" --verbose
  sudo rm -f /tmp/.com.apple.dt.CommandLineTools.installondemand.in-progress
fi

# Rust through rustup (the server's rust-toolchain.toml picks the version at build time).
[ -x ~/.cargo/bin/rustup ] || curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal
grep -q cargo/env ~/.zprofile 2>/dev/null || echo '. "$HOME/.cargo/env"' >> ~/.zprofile

# gh (the hosted image has it; jq ships with macOS).
mkdir -p ~/.local/bin
if ! [ -x ~/.local/bin/gh ]; then
  v="${GH_VERSION:-2.108.0}"
  curl -fsSL -o /tmp/gh.zip "https://github.com/cli/cli/releases/download/v$v/gh_${v}_macOS_arm64.zip"
  ditto -x -k /tmp/gh.zip /tmp/gh && cp /tmp/gh/gh_*/bin/gh ~/.local/bin/gh
fi
grep -q .local/bin ~/.zprofile || echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zprofile

# The Actions runner (unconfigured; run.sh --jitconfig per job).
if ! [ -x ~/actions-runner/run.sh ]; then
  mkdir -p ~/actions-runner && cd ~/actions-runner
  curl -fsSL -o r.tgz "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-osx-arm64-${RUNNER_VERSION}.tar.gz"
  tar xzf r.tgz && rm r.tgz
fi
# The runner's environment: PATH of a login shell, ImageOS-like facts some actions read.
# .path holds the bare PATH value (no PATH= prefix): run-once's job plist exports it before run.sh.
printf '%s\n' "$HOME/.cargo/bin:$HOME/.local/bin:/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin" > ~/actions-runner/.path
printf 'LANG=en_US.UTF-8\n' > ~/actions-runner/.env

# Never sleep, never lock: the stand's app and Reminders need the live GUI session.
sudo pmset -a sleep 0 displaysleep 0 disksleep 0
defaults -currentHost write com.apple.screensaver idleTime 0

csrutil status
sw_vers
