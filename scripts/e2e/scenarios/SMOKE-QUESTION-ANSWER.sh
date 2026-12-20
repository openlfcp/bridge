#!/bin/bash
# SMOKE-QUESTION-ANSWER (L6, E-054.2): the test LFCP client and the AX driver against the installed app
# (packages/host/test/smoke.l6.test.ts). Needs the stand's E2E_* environment.
set -euo pipefail
cd "$(dirname "$0")/../../.."
# The whole output goes to the artifact; the runner keeps only its tail as the evidence.
pnpm exec vitest run packages/host/test/smoke.l6.test.ts -t "SMOKE-QUESTION-ANSWER" 2>&1 | tee "$E2E_WORK/SMOKE-QUESTION-ANSWER.log"
