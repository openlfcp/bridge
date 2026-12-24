#!/bin/bash
# STEP-02-03 (L6, E-054.5.1; T§5): the test LFCP client, the EventKit person and the installed app
# (packages/host/test/smoke.l6.test.ts). Needs the stand's E2E_* environment.
set -euo pipefail
cd "$(dirname "$0")/../../.."
pnpm exec vitest run packages/host/test/smoke.l6.test.ts -t "STEP-02-03:" 2>&1 | tee "$E2E_WORK/STEP-02-03.log"
