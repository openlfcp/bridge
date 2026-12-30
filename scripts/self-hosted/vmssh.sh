#!/bin/bash
# vmssh.sh <vm> [cmd...]: ssh into a Tart VM as admin with the runner key.
vm=$1; shift
ip=$("$HOME/.local/bin/tart" ip "$vm") || exit 1
exec ssh -i "$HOME/.local/share/lfcp-runner/vm_key" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=5 -o LogLevel=ERROR "admin@$ip" "$@"
