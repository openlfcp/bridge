// The instance's flags (A§9.4, E-050): `certification_test` marks this bridgeInstanceId as in the
// certification test mode — new bindings are verification bindings (their lists "LFCP Verify · …",
// the helper in mode `verification`), the write gate lets them through, the rest is the normal UI.
// Turning it off leaves the bindings made in it verification bindings (as in 0.5); a person
// can Remove them.

import type { BridgeDatabase } from "./database.js";

export function certificationTest(db: BridgeDatabase): boolean {
  const row = db
    .prepare("SELECT value FROM instance_flags WHERE name = 'certification_test'")
    .get() as { value: number } | undefined;
  return row?.value === 1;
}

export function setCertificationTest(db: BridgeDatabase, on: boolean): void {
  db.prepare(
    "INSERT INTO instance_flags (name, value) VALUES ('certification_test', ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value",
  ).run(on ? 1 : 0);
}
