#!/bin/bash
# STEP-07-09 (L6, E-054.5.1; T§5): the test LFCP client, the EventKit person and the installed app
# (packages/host/test/smoke.l6.test.ts). Needs the stand's E2E_* environment.
set -euo pipefail
cd "$(dirname "$0")/../../.."
pnpm exec vitest run packages/host/test/smoke.l6.test.ts -t "STEP-07-09:" 2>&1 | tee "$E2E_WORK/STEP-07-09.log"
