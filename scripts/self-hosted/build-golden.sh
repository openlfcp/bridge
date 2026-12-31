#!/bin/bash
# Build the golden VM lfcp-golden-27 from the Cirrus Labs vanilla macOS 27 image: our ssh key, the tools,
# the runner and its job plist (prepare-golden.sh). Re-runnable: it rebuilds from the image.
#   build-golden.sh [image] [runner-version]
set -euo pipefail
IMAGE="${1:-ghcr.io/cirruslabs/macos-golden-gate-vanilla:27.3}"
RUNNER_VERSION="${2:-2.339.1}"
TART="$HOME/.local/bin/tart"
D="$HOME/.local/share/lfcp-runner"
G=lfcp-golden-27
SSHO=(-i "$D/vm_key" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=5 -o LogLevel=ERROR)

"$TART" stop "$G" >/dev/null 2>&1 || true
"$TART" delete "$G" >/dev/null 2>&1 || true
"$TART" clone "$IMAGE" "$G"
"$TART" set "$G" --cpu 6 --memory 8192
"$TART" run --no-graphics "$G" >/tmp/lfcp-golden.log 2>&1 &
pid=$!
ip=$("$TART" ip --wait 300 "$G")
echo "golden VM at $ip"

# The image's admin/admin password, once, to install our key (expect ships with macOS).
for i in $(seq 60); do nc -z "$ip" 22 2>/dev/null && break; sleep 5; done
PUB=$(cat "$D/vm_key.pub")
expect <<EOF
set timeout 60
spawn ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o PubkeyAuthentication=no admin@$ip "mkdir -p ~/.ssh && chmod 700 ~/.ssh && echo '$PUB' >> ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys"
expect "assword:" { send "admin\r" }
expect eof
EOF
ssh "${SSHO[@]}" "admin@$ip" true

scp "${SSHO[@]}" "$D/prepare-golden.sh" "admin@$ip:/tmp/"
ssh "${SSHO[@]}" "admin@$ip" "mkdir -p ~/lfcp"
scp "${SSHO[@]}" "$D/org.openlfcp.job-runner.plist" "admin@$ip:lfcp/"
ssh "${SSHO[@]}" "admin@$ip" "bash /tmp/prepare-golden.sh $RUNNER_VERSION"
# The admin password stays (the image's sudo is passwordless); ssh is key-only from here on.
ssh "${SSHO[@]}" "admin@$ip" "echo 'PasswordAuthentication no' | sudo tee /etc/ssh/sshd_config.d/99-lfcp.conf >/dev/null; sudo shutdown -h now" || true
wait "$pid" || true

# SIP off, as on GitHub's hosted images (Cirrus Labs' template: Recovery, csrutil disable).
PATH="$HOME/.local/bin:$PATH" packer build -var vm_name="$G" "$D/disable-sip.pkr.hcl"

# GitHub's TCC rows for macOS 27 (actions/runner-images configure-tccdb-macos-27.sh): FDA for /bin/bash
# and sshd, in the system db and in 27's user db under /private/var/containers/Data/ProtectedSystem.
"$TART" run --no-graphics "$G" >/tmp/lfcp-golden.log 2>&1 &
pid=$!
ip=$("$TART" ip --wait 300 "$G")
for i in $(seq 60); do ssh "${SSHO[@]}" "admin@$ip" true 2>/dev/null && break; sleep 5; done
ssh "${SSHO[@]}" "admin@$ip" "mkdir -p ~/lfcp"
scp "${SSHO[@]}" "$D/tccdb.sh" "$D/vm-check.sh" "admin@$ip:lfcp/"
ssh "${SSHO[@]}" "admin@$ip" "cat > /tmp/tcc.sh" < "$D/configure-tccdb-macos-27.sh"
# Accessibility for the processes behind a job here. On GitHub's images scripts/app/ax-grant.sh grants the
# responsible process /opt/hca/hosted-compute-agent; here a job runs under the launchd agent's /bin/bash and the
# runner's Runner.Listener/Runner.Worker. Without these rows L6 stops at "the AX driver is not trusted".
cat > /tmp/lfcp-ax.sh <<'AX'
SDB="/Library/Application Support/com.apple.TCC/TCC.db"
for c in /bin/bash "$HOME/actions-runner/bin/Runner.Listener" "$HOME/actions-runner/bin/Runner.Worker"; do
  sudo sqlite3 "$SDB" "INSERT OR REPLACE INTO access (service,client,client_type,auth_value,auth_reason,
    auth_version,csreq,policy_id,indirect_object_identifier_type,indirect_object_identifier,
    indirect_object_code_identity,flags,last_modified) VALUES ('kTCCServiceAccessibility','$c',1,2,4,1,NULL,
    NULL,0,'UNUSED',NULL,0,CAST(strftime('%s','now') AS INTEGER));"
done
AX
ssh "${SSHO[@]}" "admin@$ip" "cat > /tmp/ax.sh" < /tmp/lfcp-ax.sh
rm -f /tmp/lfcp-ax.sh
ssh "${SSHO[@]}" "admin@$ip" "csrutil status; bash /tmp/tcc.sh; bash /tmp/ax.sh; sudo shutdown -h now" || true
wait "$pid" || true
"$TART" list | grep "$G"
echo "golden ready"
