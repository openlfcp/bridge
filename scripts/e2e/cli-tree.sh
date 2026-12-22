#!/bin/bash
# Shared by SMOKE-CLI-OPENS-APP and SMOKE-CLI-NO-HELPER (L6, E-054.4.5): runs the installed lfcp-bridge CLI
# with the app stopped while sampling the runner's process table, then reads the table back.
#   . cli-tree.sh; cli_tree_run <out dir> <cli args…>   (sets TREE_RC, TREE_CLI_PID; writes <out dir>/ps.log)
# The sampler needs no hooks: `ps` is the public process tree, and `open -b` starts the app under launchd,
# so the app is never a descendant of the CLI and the helper is only ever a descendant of the app's host.
# Under launchd the shell's command line is relative, so the process is found by its exact name (as stand.sh does).
app_running() { pgrep -x "LFCP Bridge" >/dev/null; }
stop_app() {
  # Quit from the status item as a person does: exit 0 is final for the login-item agent (a SIGTERM is a crash it restarts).
  app_running && { "$E2E_AX" menu org.openlfcp.bridge "Quit LFCP Bridge" >/dev/null || true; }
  for _ in $(seq 1 180); do app_running || return 0; sleep 0.5; done
  return 1
}
cli_tree_run() {
  local dir="$1"
  shift
  mkdir -p "$dir"
  : >"$dir/ps.log"
  # A snapshot is written only when ps succeeded, so a failing sampler leaves no snapshots at all.
  ( while :; do snap="$(ps -axo pid=,ppid=,comm=)" && printf '@@ %s\n%s\n' "$(date +%s)" "$snap" >>"$dir/ps.log"; sleep 0.05; done ) &
  local sampler=$!
  # The CLI starts the app with execFile("open", ...) through PATH: a shim records each call's arguments reliably
  # (a 50 ms ps sample can miss the short-lived open) and runs the real /usr/bin/open.
  mkdir -p "$dir/shim"
  : >"$dir/open.log"
  printf '#!/bin/bash\necho "$*" >>%q\nexec /usr/bin/open "$@"\n' "$dir/open.log" >"$dir/shim/open"
  chmod +x "$dir/shim/open"
  PATH="$dir/shim:$PATH" "$E2E_CLI" "$@" >"$dir/cli.out" 2>&1 &
  TREE_CLI_PID=$!
  TREE_RC=0
  wait "$TREE_CLI_PID" || TREE_RC=$?
  sleep 0.3
  kill "$sampler" 2>/dev/null || true
  wait "$sampler" 2>/dev/null || true
}
# Prints the comm of every process that was ever a descendant of pid $1 in a snapshot of $2, one per line.
descendants_seen() {
  awk -v root="$1" '
    function flush(   p, q, up) {
      for (p in par) { q = p; up = 0
        while (q in par && up++ < 64) { if (par[q] == root) { print nm[p]; break } q = par[q] } }
      delete par; delete nm
    }
    /^@@/ { flush(); next }
    { pid = $1; par[pid] = $2; nm[pid] = $3; for (i = 4; i <= NF; i++) nm[pid] = nm[pid] " " $i }
    END { flush() }
  ' "$2" | sort -u
}
# Succeeds when some snapshot in $2 lists pid $1: only then is "no descendants" a statement about the CLI.
snapshot_covers() {
  awk -v root="$1" '/^@@/ { next } $1 == root { found = 1 } END { exit !found }' "$2"
}
