U=$(sudo find /private/var/containers/Data/ProtectedSystem -mindepth 6 -maxdepth 6 -type f -path "*/com.apple.TCC/TCC.db" | head -1)
echo "user db rows (AllFiles/Reminders):"; sudo sqlite3 "$U" "select service,client from access where service in ('kTCCServiceSystemPolicyAllFiles','kTCCServiceReminders')"
echo "system db AllFiles:"; sudo sqlite3 "/Library/Application Support/com.apple.TCC/TCC.db" "select client from access where service='kTCCServiceSystemPolicyAllFiles'"
echo "user db rows total: $(sudo sqlite3 "$U" 'select count(*) from access')"
