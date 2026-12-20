#!/bin/bash
# The Accessibility row of the runner's responsible process (research S-5: /opt/hca/hosted-compute-agent
# on the GitHub images) in the system TCC.db, without restarting tccd; then the Accessibility driver
# (scripts/app/ax/main.swift, built at <driver>) must be trusted, or the script fails.
#   scripts/app/ax-grant.sh <driver>
set -euo pipefail
SDB="/Library/Application Support/com.apple.TCC/TCC.db"
sudo sqlite3 "$SDB" "INSERT OR REPLACE INTO access (service,client,client_type,auth_value,auth_reason,
  auth_version,csreq,policy_id,indirect_object_identifier_type,indirect_object_identifier,
  indirect_object_code_identity,flags,last_modified) VALUES ('kTCCServiceAccessibility',
  '/opt/hca/hosted-compute-agent',1,2,4,1,NULL,NULL,0,'UNUSED',NULL,0,CAST(strftime('%s','now') AS INTEGER));"
"${1:?usage: ax-grant.sh <driver>}" trusted || { echo "the driver is not trusted for Accessibility" >&2; exit 1; }
