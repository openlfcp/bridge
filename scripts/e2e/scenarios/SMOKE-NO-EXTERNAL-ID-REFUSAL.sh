#!/bin/bash
# SMOKE-NO-EXTERNAL-ID-REFUSAL (L6, E-054.4.3.2; A§7.3, T§3 R3-3): the test LFCP client, the EventKit person and the installed
# lfcp-bridge with its certification-test fault switch (packages/host/test/smoke.l6.test.ts).
# Needs the stand's E2E_* environment.
set -euo pipefail
cd "$(dirname "$0")/../../.."
pnpm exec vitest run packages/host/test/smoke.l6.test.ts -t "SMOKE-NO-EXTERNAL-ID-REFUSAL" 2>&1 | tee "$E2E_WORK/SMOKE-NO-EXTERNAL-ID-REFUSAL.log"
