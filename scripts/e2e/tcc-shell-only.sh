#!/bin/bash
# The packaged smoke's TCC precondition (A§7.3, TESTING §3 R3-3): of the bridge's own code only the
# shell (org.openlfcp.bridge) has a Reminders row in the user TCC.db; the helper and the other nested
# code have none, so everything the support CLI reaches goes through the one grant of the shell.
# The stand's test person (org.openlfcp.bridge.l3-person) is not the bridge's code and is not counted.
#   scripts/e2e/tcc-shell-only.sh
set -euo pipefail
. "$(dirname "$0")/../lib/tccdb.sh"
UDB="$(lfcp_user_tccdb)" || exit 2
rows="$(lfcp_tcc_sqlite "$UDB" "SELECT client FROM access WHERE service='kTCCServiceReminders' AND auth_value=2 AND client LIKE 'org.openlfcp.bridge%' AND client NOT LIKE 'org.openlfcp.bridge.l3-%'" | sort)"
echo "bridge Reminders rows: ${rows//$'\n'/ }"
[ "$rows" = "org.openlfcp.bridge" ] || { echo "TCC: expected exactly org.openlfcp.bridge (the shell), got: ${rows:-none}" >&2; exit 1; }
if lfcp_tcc_sqlite "$UDB" "SELECT client FROM access WHERE service='kTCCServiceReminders' AND client LIKE '%reminders-helper%'" | grep -q .; then
  echo "TCC: the helper has a Reminders row" >&2
  exit 1
fi
