#!/bin/bash
# The user TCC.db, found one way for every script that reads or writes it (E-065).
#
#   . "$(dirname "$0")/../lib/tccdb.sh"   # sourced; sets no shell options
#   UDB="$(lfcp_user_tccdb)" || exit 2    # prints the path
#   lfcp_tcc_sqlite "$UDB" "SELECT ..."   # sqlite3 with the privilege the database needs
#
# macOS < 27: ~/Library/Application Support/com.apple.TCC/TCC.db, as always.
# macOS >= 27: that path cannot be opened; the user database lives in
#   /private/var/containers/Data/ProtectedSystem/<UUID>/Data/Library/Application Support/com.apple.TCC/TCC.db
# readable without sudo, writable with it (SIP off, as on the hosted runners and the self-hosted VM). With
# several such databases the active one is the one tccd holds open (the rule of actions/runner-images'
# configure-tccdb-macos-27.sh). Hosted runners on 15 and 26 never take the new branch.
#
# Test seams (scripts/test/tccdb.test.ts): LFCP_TCC_MACOS_MAJOR, LFCP_TCC_PROTECTED_ROOT, LFCP_TCC_SUDO
# (empty: no sudo), LFCP_TCC_OPEN_FILES (newline-separated, instead of `lsof -c tccd`).

lfcp_tcc_macos_major() {
  local v="${LFCP_TCC_MACOS_MAJOR:-}"
  [ -n "$v" ] || v="$(sw_vers -productVersion)" || return 1
  echo "${v%%.*}"
}

# The sudo prefix for sqlite3: on macOS >= 27 only (the old database belongs to the user).
lfcp_tcc_sudo() {
  local major
  major="$(lfcp_tcc_macos_major)" || return 1
  if [ "$major" -ge 27 ]; then echo "${LFCP_TCC_SUDO-sudo}"; fi
}

lfcp_user_tccdb() {
  local major root sudo_cmd db open
  local -a found=() active=()
  major="$(lfcp_tcc_macos_major)" || { echo "tccdb: cannot read the macOS version" >&2; return 1; }
  if [ "$major" -lt 27 ]; then
    echo "$HOME/Library/Application Support/com.apple.TCC/TCC.db"
    return 0
  fi
  root="${LFCP_TCC_PROTECTED_ROOT:-/private/var/containers/Data/ProtectedSystem}"
  sudo_cmd="${LFCP_TCC_SUDO-sudo}"
  while IFS= read -r db; do
    [ -n "$db" ] && found+=("$db")
  done < <($sudo_cmd find "$root" -mindepth 6 -maxdepth 6 -type f \
    -path "*/Data/Library/Application Support/com.apple.TCC/TCC.db" -print 2>/dev/null)
  case "${#found[@]}" in
    0) echo "tccdb: no user TCC.db under $root" >&2; return 1 ;;
    1) echo "${found[0]}"; return 0 ;;
  esac
  if [ -n "${LFCP_TCC_OPEN_FILES+x}" ]; then
    open="$LFCP_TCC_OPEN_FILES"
  else
    open="$($sudo_cmd lsof -c tccd -Fn 2>/dev/null | sed -n 's/^n//p')"
  fi
  while IFS= read -r line; do
    for db in "${found[@]}"; do
      if [ "$line" = "$db" ]; then
        case " ${active[*]-} " in *" $db "*) ;; *) active+=("$db") ;; esac
      fi
    done
  done <<<"$open"
  if [ "${#active[@]}" -eq 1 ]; then
    echo "${active[0]}"
    return 0
  fi
  if [ "${#active[@]}" -gt 1 ]; then
    echo "tccdb: tccd holds ${#active[@]} different user TCC.db files open under $root; cannot tell the active one" >&2
    return 1
  fi
  echo "tccdb: ${#found[@]} user TCC.db files under $root and tccd holds none of them open" >&2
  return 1
}

lfcp_tcc_sqlite() {
  local sudo_cmd
  sudo_cmd="$(lfcp_tcc_sudo)" || return 1
  if [ -n "$sudo_cmd" ]; then $sudo_cmd sqlite3 "$@"; else sqlite3 "$@"; fi
}
