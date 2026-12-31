#!/bin/bash
# Run inside the VM: print the TCC rows the golden image carries. tccdb.sh is copied next to it by build-golden.sh.
. "${LFCP_TCCDB_LIB:-$(dirname "$0")/tccdb.sh}"
U=$(lfcp_user_tccdb) || exit 1
echo "user db: $U"
echo "user db rows (AllFiles/Reminders):"; lfcp_tcc_sqlite "$U" "select service,client from access where service in ('kTCCServiceSystemPolicyAllFiles','kTCCServiceReminders')"
echo "system db AllFiles:"; sudo sqlite3 "/Library/Application Support/com.apple.TCC/TCC.db" "select client from access where service='kTCCServiceSystemPolicyAllFiles'"
echo "user db rows total: $(lfcp_tcc_sqlite "$U" 'select count(*) from access')"
