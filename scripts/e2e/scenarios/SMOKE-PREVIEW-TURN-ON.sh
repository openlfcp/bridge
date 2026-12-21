#!/bin/bash
# SMOKE-PREVIEW-TURN-ON (L6, E-054.4.2): the test LFCP client and the AX driver against the installed app
# (packages/host/test/smoke-section.l6.test.ts). Needs the stand's E2E_* environment.
set -euo pipefail
cd "$(dirname "$0")/../../.."
# The whole output goes to the artifact; the runner keeps only its tail as the evidence.
pnpm exec vitest run packages/host/test/smoke-section.l6.test.ts -t "SMOKE-PREVIEW-TURN-ON" 2>&1 | tee "$E2E_WORK/SMOKE-PREVIEW-TURN-ON.log"
